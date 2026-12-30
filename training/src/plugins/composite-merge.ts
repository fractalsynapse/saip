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
import { pairedProfileGate, pairedProfileGateByLegs } from '../lib/phase5-policy.js'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
// #335: the same tail-preserving bounded capture the axolotl runner uses, shared rather than duplicated —
// two copies of a cap is how one of them ends up unbounded.
import { appendBounded } from './axolotl-runner.js'
import type { CompilePlan, CompositionRecord, RunCorrelation, StorageProvider } from '@saip/shared'
import { adapterVersionDir, padAdapterVersion } from '@saip/shared'
import { CONTAINER_DATA_ROOT } from '../lib/workspace.js'
import type { ProfileEvaluation } from '../lib/profile-benchmark.js'

/** The training-data volume as the worker mounts it (same root the dataset and config use). */
const CONTAINER_DATA_DIR = CONTAINER_DATA_ROOT

export interface MergeRunResult { code: number; stdout: string; stderr: string }
export type MergeRunCommand = (cmd: string, args: string[]) => Promise<MergeRunResult>

export interface CompositeMergeConfig {
  storage: StorageProvider
  /** Host directory bind-mounted at the worker's /app/data. */
  dataDir?: string
  container?: string
  /** Maximum LoRA rank the serving profile accepts; merged composites above it are refused. */
  maxLoraRank?: number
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

/** A compiled composite whose bytes and manifest are in the bucket but whose index entry is not. */
export interface StagedMerge extends MergeResult {
  at: string
}

/** What the gate's evaluator must produce: one scalar for the merge, one per component, same session. */
export interface CompositeEvaluation {
  composite: number
  components: Array<{ id: string; version: number; fidelity: number }>
}

/** The composite analogue of the leaf PromotionDecision (#388). */
export interface CompositeGateDecision {
  decision: 'committed' | 'blocked' | 'unmeasured'
  adapter: string
  version: number
  at: string
  margin: number
  rule: string
  composite?: { version: number; fidelity: number }
  components?: Array<{ id: string; version: number; fidelity: number }>
  blockedBy?: Array<{ id: string; version: number; fidelity: number }>
  reason?: string
  /** Cross-system correlation identity for the candidate components (#581). */
  correlation?: RunCorrelation
}

/** The profile aggregate gate's decision (#422): paired leg-suite evidence and the weighted scalar. */
export interface ProfileGateDecision {
  decision: 'committed' | 'deferred' | 'first_version' | 'unmeasured'
  adapter: string
  version: number
  at: string
  margin: number
  rule: string
  reason?: string
  weights?: Record<string, number>
  /** Candidate-versus-incumbent per-test rows (leg, suite, provider, test id, scores, delta). */
  perTest?: Array<{ leg: string; suite: string; provider: string; test_id: string; candidate: number | null; incumbent: number | null; delta: number | null; candidate_output?: string | null; incumbent_output?: string | null; reference?: string | null; identical_output?: boolean }>
  /** Output-change verification: candidate vs incumbent text actually differed (#600). */
  outputChange?: { total: number; changed: number; changed_outputs: boolean; recorded: boolean }
  /** Adapter+version targets used for each gate leg (#600 attribution isolation). */
  legTargets?: Record<string, { candidate?: { adapter: string; version: number } | null; incumbent?: { adapter: string; version: number } | null }>
  /** Paired per-test bootstrap evidence for the profile gate (#600). */
  paired?: { delta: number; ci: { low: number; high: number; mean: number; samples: number; iterations: number }; margin: number; legs?: Array<{ strategy: string; delta: number; candidate: number; incumbent: number; samples: number }> }
  candidate: {
    version: number
    aggregate?: number
    weights?: Record<string, number>
    legs?: ProfileEvaluation['legs']
    error?: string
  }
  incumbent: {
    version: number
    aggregate?: number
    weights?: Record<string, number>
    legs?: ProfileEvaluation['legs']
    error?: string
  } | null
  /** Cross-system correlation identity for the candidate components (#581). */
  correlation?: RunCorrelation
}

/** Pair per-test rows from candidate and incumbent legs for the measured gate evidence. */
export function perTestComparison(candidate: ProfileGateDecision['candidate'], incumbent: ProfileGateDecision['incumbent']): Array<{
  leg: string; suite: string; provider: string; test_id: string; candidate: number | null; incumbent: number | null; delta: number | null; candidate_output?: string | null; incumbent_output?: string | null; reference?: string | null; identical_output?: boolean;
}> {
  const out: Array<{ leg: string; suite: string; provider: string; test_id: string; candidate: number | null; incumbent: number | null; delta: number | null; candidate_output?: string | null; incumbent_output?: string | null; reference?: string | null; identical_output?: boolean }> = []
  for (const candidateLeg of candidate.legs ?? []) {
    const incumbentLeg = (incumbent?.legs ?? []).find((leg) => leg.strategy === candidateLeg.strategy)
    for (const bench of candidateLeg.perBenchmark ?? []) {
      const incumbentBench = incumbentLeg?.perBenchmark?.find((candidate) => candidate.provider === bench.provider)
      for (const test of bench.tests ?? []) {
        const other = incumbentBench?.tests?.find((candidate) => candidate.id === test.id)
        const candidateScore = typeof test.score === 'number' ? test.score : null
        const incumbentScore = typeof other?.score === 'number' ? other.score : null
        const candidateOutput = typeof test.model_output === 'string' ? test.model_output : null
        const incumbentOutput = typeof other?.model_output === 'string' ? other.model_output : null
        const reference = typeof test.reference === 'string' ? test.reference
          : typeof test.expected_output === 'string' ? test.expected_output : null
        out.push({
          leg: candidateLeg.strategy, suite: candidateLeg.suite, provider: bench.provider, test_id: test.id,
          candidate: candidateScore, incumbent: incumbentScore,
          delta: candidateScore !== null && incumbentScore !== null ? candidateScore - incumbentScore : null,
          ...(candidateOutput !== null || incumbentOutput !== null ? {
            candidate_output: candidateOutput, incumbent_output: incumbentOutput,
            identical_output: candidateOutput !== null && incumbentOutput !== null && candidateOutput === incumbentOutput,
          } : {}),
          ...(reference !== null ? { reference } : {}),
        })
      }
    }
  }
  return out
}

export type MergeErrorCode =
  | 'merge_unsupported'
  | 'merge_component_missing'
  | 'merge_component_invalid'
  | 'merge_rank_exceeds_serving'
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

/** Read a LoRA adapter config's rank, refusing a config that cannot support a truthful merge. */
function adapterRank(bytes: Uint8Array, where: string): number {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString('utf8'))
  } catch {
    throw new MergeError(`adapter config at ${where} is not readable JSON`, 'merge_component_invalid')
  }
  const rank = (parsed as { r?: unknown } | null)?.r
  if (typeof rank !== 'number' || !Number.isInteger(rank) || rank <= 0) {
    throw new MergeError(`adapter config at ${where} has no positive integer r`, 'merge_component_invalid')
  }
  return rank
}

export class CompositeMergeService extends Service {
  static readonly provide = 'compositeMerge'

  private readonly dataDir: string
  private readonly container: string
  private readonly maxLoraRank?: number
  private readonly run: MergeRunCommand
  private seq = 0
  /** Serialises stage/commit operations so concurrent triggers cannot interleave index writes. */
  private tail: Promise<unknown> = Promise.resolve()

  constructor(ctx: any, private readonly cfg: CompositeMergeConfig) {
    super(ctx, 'compositeMerge')
    this.dataDir = cfg.dataDir ?? '/app/data'
    this.container = cfg.container ?? 'axolotl-worker'
    this.maxLoraRank = cfg.maxLoraRank
    this.run = cfg.run ?? ((cmd, args) => this.spawn(cmd, args))
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = this.tail.then(task, task)
    this.tail = next.then(() => undefined, () => undefined)
    return next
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

  /**
   * Validate the plan against what the bucket actually holds and materialize the worker's inputs,
   * before executing anything. The worker only sees its bind-mounted data directory, so promoted
   * component bytes must be pulled from storage into that directory; relying on a previous manual
   * copy or a stale file is how a merge silently runs against the wrong adapter.
   */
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
    const artifacts: Array<{
      component: CompilePlan['components'][number]
      modelKey: string
      modelBytes: Uint8Array
      configKey: string
    }> = []
    const complete: Array<{
      component: CompilePlan['components'][number]
      modelKey: string
      modelBytes: Uint8Array
      configKey: string
      configBytes: Uint8Array
      rank: number
    }> = []
    // First establish every component has its weights: a missing set must name the missing component
    // itself, not fail later on a config for a component that did exist.
    for (const c of plan.components) {
      const dir = `adapters/${c.id}/${adapterVersionDir(c.version)}/`
      const modelKey = `${dir}adapter_model.safetensors`
      const modelBytes = await this.cfg.storage.getBytes(modelKey)
      if (modelBytes === undefined) {
        throw new MergeError(
          `component "${c.id}" has no promoted artifact at ${modelKey}; promote it before compiling "${plan.name}"`,
          'merge_component_missing',
        )
      }
      artifacts.push({ component: c, modelKey, modelBytes, configKey: `${dir}adapter_config.json` })
    }
    for (const entry of artifacts) {
      const configBytes = await this.cfg.storage.getBytes(entry.configKey)
      if (configBytes === undefined) {
        throw new MergeError(
          `component "${entry.component.id}" has no adapter_config.json at ${entry.configKey}; promote its complete artifact before compiling "${plan.name}"`,
          'merge_component_missing',
        )
      }
      complete.push({ ...entry, configBytes, rank: adapterRank(configBytes, entry.configKey) })
    }
    const mergedRank = complete.reduce((sum, entry) => sum + entry.rank, 0)
    if (this.maxLoraRank !== undefined && mergedRank > this.maxLoraRank) {
      throw new MergeError(
        `composite "${plan.name}" would merge to rank ${mergedRank} (${complete.map((entry) => `${entry.component.id}=${entry.rank}`).join(' + ')}), exceeding the serving profile max_lora_rank ${this.maxLoraRank}; refusing to compile an adapter the engine cannot load`,
        'merge_rank_exceeds_serving',
      )
    }
    for (const entry of complete) {
      const hostDir = join(this.dataDir, 'adapters', entry.component.id, adapterVersionDir(entry.component.version))
      mkdirSync(hostDir, { recursive: true })
      writeFileSync(join(hostDir, 'adapter_model.safetensors'), entry.modelBytes)
      writeFileSync(join(hostDir, 'adapter_config.json'), entry.configBytes)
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
    return this.serialize(async () => {
      const staged = await this.stageMerge(plan)
      await this.commitIndex(plan, staged)
      return { artifactId: staged.artifactId, version: staged.version, composition: staged.composition, files: staged.files }
    })
  }

  /**
   * Compile `plan` into a STAGED version: container merge, bytes uploaded, manifest written —
   * index untouched (#388). The staging seam mirrors r2-sync's leaf promotion exactly: a staged
   * composite is complete and pinnable (the loader's manifest probe accepts it) while `@latest`
   * still resolves to the previous compile. That is what makes "benchmark the merge before
   * publishing it" possible at all.
   */
  async stageMerge(plan: CompilePlan): Promise<StagedMerge> {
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

    return this.stageArtifacts(plan, version, hostOut)
  }

  /** Read what the worker produced, hash it, upload bytes, then the manifest. The index is NOT moved here. */
  private async stageArtifacts(plan: CompilePlan, version: number, hostOut: string): Promise<StagedMerge> {
    const names = readdirSync(hostOut).filter((n) => n.endsWith('.safetensors') || n === 'adapter_config.json')
    if (!names.includes('adapter_model.safetensors') || !names.includes('adapter_config.json')) {
      // Exit 0 with nothing to show is the P6 trap AxolotlRunnerService documents; the same discipline
      // applies here or the index would name an empty prefix.
      throw new MergeError(`merge reported success but produced no adapter in ${hostOut}`, 'merge_artifact_missing')
    }
    const mergedRank = adapterRank(readFileSync(join(hostOut, 'adapter_config.json')), join(hostOut, 'adapter_config.json'))
    if (this.maxLoraRank !== undefined && mergedRank > this.maxLoraRank) {
      throw new MergeError(
        `merged composite "${plan.name}" has rank ${mergedRank}, exceeding the serving profile max_lora_rank ${this.maxLoraRank}; refusing to upload an adapter the engine cannot load`,
        'merge_rank_exceeds_serving',
      )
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

    return { artifactId: `${plan.name}@${padAdapterVersion(version)}`, version, composition, files, at }
  }

  /** The commit: index last, merged so other adapters survive the write. Only now does @latest move. */
  private async commitIndex(plan: CompilePlan, staged: StagedMerge, extra: Record<string, unknown> = {}): Promise<void> {
    const raw = await this.cfg.storage.get('adapters/_index.json')
    const index = raw ? JSON.parse(raw) : { adapters: {} }
    index.adapters ??= {}
    index.adapters[plan.name] = {
      latest: staged.version,
      versions: {
        ...(index.adapters[plan.name]?.versions ?? {}),
        [String(staged.version)]: {
          job_id: `compile-${staged.version}`,
          base_model: plan.base ?? '',
          trained_at: staged.at,
          composition: staged.composition,
          ...extra,
        },
      },
    }
    await this.cfg.storage.put('adapters/_index.json', JSON.stringify(index, null, 2))
  }

  /**
   * Compile, MEASURE, and publish only on measured merit (#388).
   *
   * The comparison is component-relative, per the operator's rule: block if the composite scores
   * below ANY component (+ margin, default 0 — ties publish). A merge that underperforms an
   * artifact it was built from destroyed value on net, whatever its absolute score. `unmeasured`
   * (the evaluator threw — engine down even after retries) neither publishes nor rejects: the
   * previous composite keeps serving and the staged version waits, diagnosable by pin.
   *
   * Every verdict — including the component scores that drove it — is written to
   * `adapters/<name>/decisions/vNNNNNN.json`, the composite mirror of the leaf gate's record.
   */
  private async correlationForPlan(plan: CompilePlan, version: number, decision: string): Promise<RunCorrelation> {
    let jobIds: Record<string, string> = {}
    try {
      const raw = await this.cfg.storage.get('adapters/_index.json')
      const index = raw ? JSON.parse(raw) as { adapters?: Record<string, { versions?: Record<string, { job_id?: string }> }> } : {}
      for (const c of plan.components) {
        const jobId = index.adapters?.[c.id]?.versions?.[String(c.version)]?.job_id
        if (jobId) jobIds[`${c.id}@${c.version}`] = jobId
      }
    } catch { /* correlation is best-effort; measurements remain valid without the index hint */ }
    return {
      adapter: plan.name,
      profile: plan.name,
      profile_version: version,
      components: plan.components.map((c) => ({
        adapter: c.id, version: c.version,
        ...(jobIds[`${c.id}@${c.version}`] ? { job_id: jobIds[`${c.id}@${c.version}`] } : {}),
      })),
      gate_decision: decision,
    }
  }

  async mergeGated(
    plan: CompilePlan,
    gate: { margin?: number },
    evaluate: (compositeVersion: number) => Promise<CompositeEvaluation>,
  ): Promise<MergeResult & { decision: CompositeGateDecision }> {
    return this.serialize(async () => {
      const staged = await this.stageMerge(plan)
      const margin = gate.margin ?? 0
      const at = new Date().toISOString()
      let decision: CompositeGateDecision
      try {
        const scores = await evaluate(staged.version)
        const blockedBy = scores.components.filter((c) => scores.composite < c.fidelity + margin)
        decision = {
          decision: blockedBy.length ? 'blocked' : 'committed',
          adapter: plan.name, version: staged.version, at, margin,
          rule: 'composite >= every component + margin',
          composite: { version: staged.version, fidelity: scores.composite },
          components: scores.components,
          ...(blockedBy.length ? { blockedBy } : {}),
        }
      } catch (e) {
        decision = {
          decision: 'unmeasured',
          adapter: plan.name, version: staged.version, at, margin,
          rule: 'composite >= every component + margin',
          reason: (e as Error).message,
        }
      }
      decision = { ...decision, correlation: await this.correlationForPlan(plan, staged.version, decision.decision) }
      if (decision.decision === 'committed') await this.commitIndex(plan, staged)
      await this.cfg.storage.put(
        `adapters/${plan.name}/decisions/${padAdapterVersion(staged.version)}.json`,
        JSON.stringify(decision, null, 2),
      )
      return { artifactId: staged.artifactId, version: staged.version, composition: staged.composition, files: staged.files, decision }
    })
  }

  /**
   * Profile aggregate gate (#422): stage the profile composite, evaluate every leg suite against
   * the candidate and the incumbent profile, and publish only when the weighted aggregate clears
   * the incumbent by the configured margin. First publication commits with whatever baseline
   * measurement was possible; rejected/unmeasured candidates stay staged and the incumbent serves.
   */
  async mergeProfileGated(
    plan: CompilePlan,
    gate: { margin?: number },
    evaluate: (
      candidateVersion: number,
      incumbentVersion: number | null,
    ) => Promise<{ candidate: ProfileEvaluation; incumbent: ProfileEvaluation | null }>,
  ): Promise<MergeResult & { decision: ProfileGateDecision }> {
    return this.serialize(async () => {
      const staged = await this.stageMerge(plan)
      const margin = gate.margin ?? 0
      const raw = await this.cfg.storage.get('adapters/_index.json')
      let incumbent: number | null = null
      if (raw) {
        try {
          const latest = JSON.parse(raw).adapters?.[plan.name]?.latest
          if (typeof latest === 'number' && latest > 0) incumbent = latest
        } catch { /* the gate below measures against no incumbent, never guesses one */ }
      }
      const at = new Date().toISOString()
      const rule = 'profile aggregate > incumbent aggregate + margin'
      let decision: ProfileGateDecision

      if (incumbent === null) {
        let candidate: ProfileGateDecision['candidate'] = { version: staged.version }
        try {
          const evaluated = await evaluate(staged.version, null)
          candidate = {
            version: staged.version,
            aggregate: evaluated.candidate.aggregate,
            weights: evaluated.candidate.weights,
            legs: evaluated.candidate.legs,
          }
        } catch (e) {
          candidate = { version: staged.version, error: (e as Error).message }
        }
        decision = {
          decision: 'first_version',
          adapter: plan.name,
          version: staged.version,
          at,
          margin,
          rule,
          ...(candidate.aggregate !== undefined ? { weights: candidate.weights } : {}),
          candidate,
          incumbent: null,
          ...(candidate.legs?.some((leg) => leg.target) ? { legTargets: Object.fromEntries(candidate.legs.map((leg) => [leg.strategy, { candidate: leg.target ?? null, incumbent: null }])) } : {}),
        }
        decision.perTest = perTestComparison(candidate, { version: 0 })
        await this.commitIndex(plan, staged, candidate.aggregate !== undefined ? { score: candidate.aggregate } : {})
      } else {
        try {
          const evaluated = await evaluate(staged.version, incumbent)
          const candidate = {
            version: staged.version,
            aggregate: evaluated.candidate.aggregate,
            weights: evaluated.candidate.weights,
            legs: evaluated.candidate.legs,
          }
          if (!evaluated.incumbent) {
            throw new Error('profile_incumbent_unmeasured: incumbent profile aggregate was not evaluated')
          }
          const existing = {
            version: incumbent,
            aggregate: evaluated.incumbent.aggregate,
            weights: evaluated.incumbent.weights,
            legs: evaluated.incumbent.legs,
          }
          // #596/#600: prefer per-test paired evidence. Resample tests within each leg, preserving
          // track/rating sample weights, and promote only when the paired 95% CI lower bound clears
          // the configured margin (default 0 = confidence-based, no fixed 0.02 point margin).
          const pairedLegs = evaluated.candidate.legs.map((leg) => {
            const incLeg = evaluated.incumbent!.legs.find((item) => item.strategy === leg.strategy)
            const candidateSamples: number[] = []
            const incumbentSamples: number[] = []
            const sampleWeights: number[] = []
            for (const bench of leg.perBenchmark ?? []) {
              const incBench = incLeg?.perBenchmark?.find((item) => item.provider === bench.provider)
              for (const test of bench.tests ?? []) {
                const other = incBench?.tests?.find((item) => item.id === test.id)
                if (!other || typeof test.score !== 'number' || typeof other.score !== 'number') continue
                candidateSamples.push(test.score)
                incumbentSamples.push(other.score)
                sampleWeights.push(typeof test.weight === 'number' && test.weight > 0 ? test.weight : 1)
              }
            }
            return { strategy: leg.strategy, weight: leg.weight, candidateSamples, incumbentSamples, sampleWeights }
          })
          const paired = pairedLegs.length > 0 && pairedLegs.every((leg) => leg.candidateSamples.length > 0)
            ? pairedProfileGateByLegs({
                legs: pairedLegs, minimumSamples: 5, margin,
                seed: `${plan.name}:${staged.version}:${incumbent}`,
              })
            : null
          const candidateSamples = evaluated.candidate.legs.flatMap((leg) => leg.perBenchmark.flatMap((bench) => bench.samples))
          const incumbentSamples = evaluated.incumbent.legs.flatMap((leg) => leg.perBenchmark.flatMap((bench) => bench.samples))
          const fallbackPaired = !paired && candidateSamples.length >= 4 && incumbentSamples.length >= 4
            ? pairedProfileGate({
                candidateSamples, incumbentSamples, margin, minimumSamples: 2,
                seed: `${plan.name}:${staged.version}:${incumbent}`,
              })
            : null
          const activeGate = paired ?? fallbackPaired
          const perTest = perTestComparison(candidate, existing)
          const recorded = perTest.some((row) => row.candidate_output !== undefined || row.incumbent_output !== undefined)
          const changed = perTest.filter((row) => row.identical_output === false || (row.candidate_output != null && row.incumbent_output != null && row.candidate_output !== row.incumbent_output)).length
          const outputChange = { total: perTest.length, changed, changed_outputs: recorded ? changed > 0 : true, recorded }
          const gateBeats = activeGate ? activeGate.decision === 'committed' : candidate.aggregate > existing.aggregate + margin
          const beats = gateBeats && outputChange.changed_outputs
          const action = activeGate?.decision === 'unmeasured' ? 'unmeasured' : beats ? 'committed' : 'deferred'
          decision = {
            decision: action,
            adapter: plan.name,
            version: staged.version,
            at,
            margin: paired ? paired.margin : margin,
            rule: paired ? 'paired 95% CI lower bound > margin' : rule,
            weights: candidate.weights,
            candidate,
            incumbent: existing,
            ...(candidate.legs?.some((leg) => leg.target) ? { legTargets: Object.fromEntries(candidate.legs.map((leg) => [leg.strategy, { candidate: leg.target ?? null, incumbent: existing.legs.find((item) => item.strategy === leg.strategy)?.target ?? null }])) } : {}),
            outputChange,
            ...(paired ? { paired: { delta: paired.delta, ci: paired.ci, margin: paired.margin, legs: paired.legs } } : {}),
            ...(action === 'committed' ? {} : { reason: !outputChange.changed_outputs ? 'no_output_change: candidate and incumbent outputs are identical on every test' : activeGate?.reason ?? 'candidate aggregate did not clear incumbent + margin' }),
          }
          decision.perTest = perTest
          if (beats) await this.commitIndex(plan, staged, { score: candidate.aggregate })
        } catch (e) {
          decision = {
            decision: 'unmeasured',
            adapter: plan.name,
            version: staged.version,
            at,
            margin,
            rule,
            reason: (e as Error).message,
            candidate: { version: staged.version, error: (e as Error).message },
            incumbent: { version: incumbent },
          }
        }
      }

      decision = { ...decision, correlation: await this.correlationForPlan(plan, staged.version, decision.decision) }
      await this.cfg.storage.put(
        `adapters/${plan.name}/decisions/${padAdapterVersion(staged.version)}.json`,
        JSON.stringify(decision, null, 2),
      )
      return { artifactId: staged.artifactId, version: staged.version, composition: staged.composition, files: staged.files, decision }
    })
  }

  /**
   * Next version = past every directory that EXISTS, not just the committed `latest` (#388).
   * A blocked or unmeasured compile stays staged; `latest + 1` after it would hand the next
   * compile the same prefix and overwrite the blocked artifact's manifest underneath a decision
   * record that names it. Same fix the leaf gate needed in r2-sync.
   */
  private async nextVersion(name: string): Promise<number> {
    let highest = 0
    const raw = await this.cfg.storage.get('adapters/_index.json')
    if (raw) {
      try { highest = JSON.parse(raw).adapters?.[name]?.latest ?? 0 } catch { /* index unreadable: directories still count below */ }
    }
    const keys = await this.cfg.storage.list(`adapters/${name}/`).catch(() => [] as string[])
    for (const key of keys) {
      const m = /^adapters\/[^/]+\/v(\d{6})\//.exec(key)
      if (m) highest = Math.max(highest, Number(m[1]))
    }
    return highest + 1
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
