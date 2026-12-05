/**
 * CompositeMergeService — executes a `weighted_linear` LoRA merge in the training worker (#245).
 *
 * §A's Serve box ends at "composites recompile". #244 made staleness observable; this turns that
 * observation into an artifact. The arithmetic runs inside `saip-axolotl:worker-…`, which already holds
 * torch/peft/safetensors and is already reached with `docker exec` by AxolotlRunnerService — so the
 * gateway orchestrates and the container computes, exactly the P5 arrangement, rather than a second
 * Node implementation of tensor math.
 *
 * The merge itself is exact rather than approximate: `Σ wᵢsᵢ·(BᵢAᵢ) = [B₁…Bₙ]·[A₁;…;Aₙ]` with each
 * component's `wᵢ·αᵢ/rᵢ·gain` folded into its `Aᵢ`, giving a rank-sum adapter. Verified numerically
 * against two real adapters from the 3080 run: worst relative error 2.24e-3 over 128 modules, which is
 * bf16 storage rounding (see training/scripts/merge_lora.py).
 *
 * Three rules this file is built around, each learned the expensive way elsewhere:
 *
 * 1. **Container paths only.** Every path handed to `docker exec` must be the one the container can
 *    stat. #197b wrote a host path into a file the worker reads and training found no dataset; here the
 *    same mistake would be a command argument. So the mapping goes through `lib/workspace.ts`, the module
 *    that exists to keep the two views in agreement, and a test asserts the host directory never appears.
 * 2. **No silent fallback.** `ties`/`dare` are declared in `shared/src/types.ts` with no executor. They
 *    are refused by name before anything runs, because degrading to `weighted_linear` would produce a
 *    confident, wrong adapter — the #230/#233/#239 family.
 * 3. **Publish like r2-sync.** Bytes, then a manifest with per-file `sha256`, then the index **last**, and
 *    the recorded `composition` is what #244 compares against. An index naming bytes that are not there is
 *    Review #9's failure; a composite without a composition record is `never_compiled` forever.
 */
import { Service } from 'cordis'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
// #335: the same tail-preserving bounded capture the axolotl runner uses, shared rather than duplicated —
// two copies of a cap is how one of them ends up unbounded.
import { appendBounded } from './axolotl-runner.js'
import type { CompilePlan, CompositionRecord, StorageProvider } from '@saip/shared'
import { adapterVersionDir, padAdapterVersion } from '@saip/shared'
import { CONTAINER_DATA_ROOT } from '../lib/workspace.js'

/** The training-data volume as the worker mounts it (same root the dataset and config use). */
const CONTAINER_DATA_DIR = CONTAINER_DATA_ROOT

export interface MergeRunResult { code: number; stdout: string; stderr: string }
export type MergeRunCommand = (cmd: string, args: string[]) => Promise<MergeRunResult>

export interface CompositeMergeConfig {
  storage: StorageProvider
  /** Host directory bind-mounted at the worker's /app/data. */
  dataDir?: string
  container?: string
  /** Injectable execution; defaults to spawning `docker`, like AxolotlRunnerService. */
  run?: MergeRunCommand
  /** Where a compiled composite version lands in the bucket. */
  compositePrefix?: string
}

export interface MergeResult {
  artifactId: string
  version: number
  composition: CompositionRecord
  files: Array<{ name: string; sha256: string; size: number }>
}

export type MergeErrorCode =
  | 'merge_unsupported'
  | 'merge_component_missing'
  | 'merge_worker_unavailable'
  | 'merge_failed'
  | 'merge_artifact_missing'

export class MergeError extends Error {
  constructor(message: string, readonly code: MergeErrorCode) {
    super(message)
    this.name = 'MergeError'
  }
}

/** Tail, not head: the reason a merge failed is the last line the script printed (#228). */
function tail(text: string, chars = 1200): string {
  const t = text.trim()
  return t.length > chars ? `…${t.slice(-chars)}` : t
}

export class CompositeMergeService extends Service {
  static readonly provide = 'compositeMerge'

  private readonly dataDir: string
  private readonly container: string
  private readonly run: MergeRunCommand
  private seq = 0

  constructor(ctx: any, private readonly cfg: CompositeMergeConfig) {
    super(ctx, 'compositeMerge')
    this.dataDir = cfg.dataDir ?? '/app/data'
    this.container = cfg.container ?? 'axolotl-worker'
    this.run = cfg.run ?? ((cmd, args) => this.spawn(cmd, args))
  }

  private async spawn(cmd: string, args: string[]): Promise<MergeRunResult> {
    const { spawn } = await import('node:child_process')
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args)
      let stdout = ''
      let stderr = ''
      // #335: same starvation risk as the axolotl runner — `merge_lora.py` prints progress and this runs
      // INSIDE the gateway during a recompile, so an unbounded `+=` here can block the route that reports
      // it. Tail-preserving for the same reason: the recorded tail is the evidence (#258).
      child.stdout?.on('data', (c) => { stdout = appendBounded(stdout, c.toString()) })
      child.stderr?.on('data', (c) => { stderr = appendBounded(stderr, c.toString()) })
      child.on('error', reject)
      child.on('exit', (code) => resolve({ code: code ?? -1, stdout, stderr }))
    })
  }

  /** Validate the plan against what the bucket actually holds, before executing anything. */
  private async checkPlan(plan: CompilePlan): Promise<void> {
    if (plan.merge !== 'weighted_linear') {
      throw new MergeError(
        `merge "${plan.merge}" has no executor in this build (only "weighted_linear"); refusing rather than substituting a different algorithm`,
        'merge_unsupported',
      )
    }
    if (plan.components.length < 2) {
      throw new MergeError(`composite "${plan.name}" needs at least two components, got ${plan.components.length}`, 'merge_component_missing')
    }
    for (const c of plan.components) {
      const key = `adapters/${c.id}/${adapterVersionDir(c.version)}/adapter_model.safetensors`
      if ((await this.cfg.storage.getBytes(key)) === undefined) {
        throw new MergeError(
          `component "${c.id}" has no promoted artifact at ${key}; promote it before compiling "${plan.name}"`,
          'merge_component_missing',
        )
      }
    }
  }

  /**
   * Merge `plan` into a new composite version and publish it.
   *
   * Output layout is deliberately the same `adapters/<name>/vNNNNNN/` shape the serving side already
   * loads (#233), so a composite needs no special path in the gateway: `default-agent@latest` resolves
   * through the same index and materializes through the same verifier.
   */
  async merge(plan: CompilePlan): Promise<MergeResult> {
    await this.checkPlan(plan)

    const version = await this.nextVersion(plan.name)
    // Not `hostPath()` from lib/workspace: that helper is job-scoped (`jobs/<id>/…`), and reusing it for
    // a composites directory would produce `jobs/composites/…`. The two views are still paired by a single
    // expression below so the host directory and the container directory cannot drift — #197b's bug was
    // precisely one side of such a pair being written by hand.
    const relComposites = `composites/${plan.name}/${adapterVersionDir(version)}`
    const hostOut = join(this.dataDir, relComposites)
    const containerOut = `${CONTAINER_DATA_DIR}/${relComposites}`
    mkdirSync(hostOut, { recursive: true })

    // Wrapped in a shell with `umask 022` for the same reason AxolotlRunnerService does, and caught the
    // same way the first time it ran here: the worker is root, and its output landed `0600 root` on the
    // bind mount, so the host process that has to hash and upload it got EACCES (#240's ownership trap,
    // reproduced by my own new code a day after I documented it). Paths stay positional rather than
    // interpolated, so the script text is a constant.
    const script = 'umask 0022; python /usr/local/bin/saip-merge-lora.py "$@"; rc=$?; chmod -R a+rX "$OUT" 2>/dev/null; exit $rc'
    const args = [
      'exec',
      '-e', `OUT=${containerOut}`,
      this.container,
      'bash', '-c', script, '_',
      '--out', containerOut,
      '--gain', String(plan.gain),
      '--merge', plan.merge,
      ...plan.components.map((c) => `${CONTAINER_DATA_DIR}/adapters/${c.id}/${adapterVersionDir(c.version)}/adapter_model.safetensors=${c.weight}`),
      // OUT is passed as an env var so the chmod covers the directory whatever the script named inside it.
    ]

    let res: MergeRunResult
    try {
      res = await this.run('docker', args)
    } catch (e) {
      // Distinct from a failed merge: the container being absent is an operator-actionable state
      // ("start the worker"), not a numerical one. Same taxonomy discipline as #233's adapter codes.
      throw new MergeError(`merge worker "${this.container}" is not reachable: ${(e as Error).message}`, 'merge_worker_unavailable')
    }
    if (res.code !== 0) {
      throw new MergeError(
        `merge failed (exit ${res.code}): ${tail(res.stderr || res.stdout) || '(no output)'}`,
        'merge_failed',
      )
    }

    return this.publish(plan, version, hostOut)
  }

  /** Read what the worker produced, hash it, upload bytes, then manifest, then the index. */
  private async publish(plan: CompilePlan, version: number, hostOut: string): Promise<MergeResult> {
    const names = readdirSync(hostOut).filter((n) => n.endsWith('.safetensors') || n === 'adapter_config.json')
    if (!names.includes('adapter_model.safetensors') || !names.includes('adapter_config.json')) {
      // Exit 0 with nothing to show is the P6 trap AxolotlRunnerService documents; the same discipline
      // applies here or the index would name an empty prefix.
      throw new MergeError(`merge reported success but produced no adapter in ${hostOut}`, 'merge_artifact_missing')
    }

    const prefix = `adapters/${plan.name}/${adapterVersionDir(version)}/`
    const files: Array<{ name: string; sha256: string; size: number }> = []
    for (const name of names) {
      const buf = readFileSync(join(hostOut, name))
      const sha256 = createHash('sha256').update(buf).digest('hex')
      await this.cfg.storage.put(`${prefix}${name}`, new Uint8Array(buf))
      files.push({ name, sha256, size: buf.length })
    }

    const composition: CompositionRecord = {
      gain: plan.gain,
      merge: plan.merge,
      components: plan.components.map((c) => ({ id: c.id, version: c.version, weight: c.weight })),
    }
    const at = new Date().toISOString()
    await this.cfg.storage.put(`${prefix}manifest.json`, JSON.stringify({
      id: `${plan.name}@${padAdapterVersion(version)}`,
      adapter: plan.name,
      version,
      base_model: plan.base ?? '',
      training_run: `compile-${Date.now().toString(36)}-${this.seq++}`,
      compiled: true,
      composition,
      files,
      created_at: at,
    }, null, 2))

    // Index last, merged so other adapters survive the write.
    const raw = await this.cfg.storage.get('adapters/_index.json')
    const index = raw ? JSON.parse(raw) : { adapters: {} }
    index.adapters ??= {}
    index.adapters[plan.name] = {
      latest: version,
      versions: {
        ...(index.adapters[plan.name]?.versions ?? {}),
        [String(version)]: {
          job_id: `compile-${version}`,
          base_model: plan.base ?? '',
          trained_at: at,
          composition,
        },
      },
    }
    await this.cfg.storage.put('adapters/_index.json', JSON.stringify(index, null, 2))

    return { artifactId: `${plan.name}@${padAdapterVersion(version)}`, version, composition, files }
  }

  private async nextVersion(name: string): Promise<number> {
    const raw = await this.cfg.storage.get('adapters/_index.json')
    if (!raw) return 1
    try {
      const idx = JSON.parse(raw)
      return (idx.adapters?.[name]?.latest ?? 0) + 1
    } catch {
      return 1
    }
  }

  /** Whether this build can execute merges at all — a route must not report progress it cannot make. */
  get available(): boolean { return existsSync('/usr/local/bin/saip-merge-lora.py') || this.cfg.run !== undefined }
}

/**
 * Bucket-relative adapter path as the worker sees it.
 *
 * Components live under `adapters/<name>/vNNNNNN/` in the same volume the merge reads, so the path is
 * built from the shared version helper rather than reformatted here — three packages once had their own
 * padStart(6) and that drift is what made a composite unreachable by name (#239's follow-up note).
 */

