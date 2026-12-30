/**
 * The Axolotl runner: P4 → P5 → P6 for one job at a time (#197b).
 *
 * The runner owns the lifecycle and the worker owns the GPU. That split is the reason P5 executes
 * `docker exec` rather than leaving a marker file for the worker to poll: a polled marker is a second
 * state machine, invisible in the record, where the API believes one thing and the worker another —
 * and the disagreement surfaces as a job stuck in `running` forever. Here the verdict is an exit code
 * plus a directory listing, both of which are outside this process and cannot lie about themselves.
 *
 * Single-flight by construction: one card, one running job, claimed oldest-`created_at` first.
 *
 * `run` is injectable because this gateway reaches the Docker daemon as a host process — there is no
 * socket mounted into the container, and adding one would hand the training API root-equivalent
 * control of the host. Inside a container the runner reports `worker_unavailable` instead of failing a
 * job for an infrastructure choice it cannot see past.
 */
import { Service } from 'cordis'
import type { GpuProbe } from '@saip/shared'
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { AdapterDefinition, KnowledgeCursor, LearningJobRecord, RunCorrelation, StorageProvider } from '@saip/shared'
import { JobStore } from '../lib/job-store.js'
import { jobTransitionHook, type MetricsLike } from '../lib/lifecycle-metrics.js'
import { materializeConfig, resolveSequenceLen } from '../lib/axolotl-config.js'
import { expectedAdapterShape, pinnedWarmStartParent, prepareWarmStart, requireAcceptedWarmStartParent, resolvePinnedWarmStartParent, WarmStartError, warmStartRequested } from '../lib/warm-start.js'
import { redactSecrets } from '../lib/secret-scan.js'
import { sharedTrackioSink, type TrackioBridge } from '../lib/trackio-bridge.js'
import { collectTrainingEvidence, planValidationSplit, validationEvaluationDecision } from '../lib/phase5-training.js'
import { hostPath, containerOutputPath, containerPath } from '../lib/workspace.js'
import { runRetention } from '../lib/artifact-retention.js'
import { exportDataset } from '../lib/dataset-export.js'
import { KnowledgeCursorError } from '../lib/knowledge-cursor.js'
import type { TrainingStrategyPlugin } from '../lib/strategy.js'
import { CorrectiveSftService, asPlugin } from './strategy-corrective-sft.js'
import { Context } from 'cordis'

declare module 'cordis' {
  interface Context {
    axolotlRunner?: AxolotlRunnerService
  }
  interface Events {
    /** P6 done, P7 waiting: promotion (#198b) consumes this and nothing else. */
    'learning/adapter-trained'(payload: { adapter: string; job_id: string; path: string; parent?: string; optuna_trial?: number; optuna_study?: string; cursor?: KnowledgeCursor; correlation?: RunCorrelation }): void
  }
}

export interface RunResult { code: number; stdout: string; stderr: string }
export type RunCommand = (command: string, args: string[], opts: { env?: Record<string, string> }) => Promise<RunResult>

export interface AxolotlRunnerConfig {
  /** Optional Trackio bridge override for hermetic tests; production derives it from env. */
  trackioBridge?: TrackioBridge
  /** Optional workflow observation hub; absent in unit callers. */
  workflowMetrics?: { observe(observation: any): void | Promise<void> }
  /**
   * Values this deployment treats as credentials (resolved from `SCANNED_SECRET_NAMES`). Every recorded
   * worker log tail passes through `redactSecrets` with these before it reaches the job record (#258).
   * Supplied rather than resolved here because the runner must not become a second secrets consumer; the
   * composition root already knows which names are in play.
   */
  secretValues?: Array<string | undefined>
  storage: StorageProvider
  adapters?: AdapterDefinition[]
  config?: {
    training?: Record<string, unknown> & { methods?: Record<string, Record<string, unknown>> }
    adapter?: { default_rank?: number; default_alpha?: number; target_modules?: string[] }
  }
  /** Directory that the worker mounts as /app/data. */
  dataDir?: string
  /** Directory that the worker mounts as /app/output (the `adapter-output` volume). */
  outputDir?: string
  /**
   * VRAM feasibility gate (#345). Injected as the existing `GpuProbe` seam rather than a copy: the platform
   * already asks this question for `saip status`/`saip profiles` and never asked it at the moment of claiming,
   * so an infeasible job was started and died ~10 minutes later as `failed`.
   *
   * Optional in the type because unit callers construct the runner without a GPU; when absent the gate is
   * skipped and the previous behaviour stands (never "assumed sufficient"). The production composition root
   * always passes `NvidiaSmiProbe`.
   */
  gpu?: GpuProbe
  /** Override the minimum free memory (MiB) required to start a job; otherwise per-strategy defaults apply. */
  minFreeMiB?: number
    /** Container name executing the training. */
  container?: string
  /**
   * `PATH` to force inside the container. Leave unset for images that declare their own environment —
   * `docker exec` inherits image `ENV`, which is the correct mechanism. Set it only for third-party
   * images that do not put their training interpreter on the default `PATH`.
   */
  workerPath?: string
  /** The metrics sink, so its JobStore's transitions are counted (#417). */
  metrics?: MetricsLike
  /** Injectable execution; defaults to spawning `docker`. */
  run?: RunCommand
  /** Injectable strategy plugins; defaults to what this build ships. */
  strategies?: TrainingStrategyPlugin[]
  /**
   * Artifact retention (#409): after every successful job, prune the derivable bulk (optimizer
   * checkpoints, merged full-model weights) of older PROMOTED job outputs. Optional in the type so
   * unit callers without a retention opinion keep the previous behaviour; the composition root
   * always supplies it. `isPromoted` is injectable for tests; production reads the registry.
   */
  retention?: {
    keepLastN?: number
    dryRun?: boolean
    enabled?: boolean
    extraRoots?: string[]
    isPromoted?: (jobId: string) => Promise<boolean>
  }
}

/**
 * `training.methods.weighted_kto.magnitude_weights` — the per-|reward| multipliers the platform already
 * documents. The export turns them into dataset weights because Axolotl cannot weight rows; when the
 * profile declares none, the documented defaults apply and the manifest records which source was used.
 */
function magnitudeWeightsFrom(config?: { training?: { methods?: Record<string, Record<string, unknown>> } }): Record<string, number> | undefined {
  const w = config?.training?.methods?.weighted_kto?.magnitude_weights
  if (!w || typeof w !== 'object') return undefined
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(w as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) out[k] = v
  }
  return Object.keys(out).length ? out : undefined
}

const LOG_TAIL_CHARS = 3000

/**
 * History, because it explains the shape of the command below.
 *
 * The runner used to hardcode `/root/miniconda3/envs/py3.11/bin:…` because `winglian/axolotl:main-latest`
 * puts torch/axolotl in a conda env that `docker exec` does not activate, and ships no `axolotl` console
 * script at all. That workaround is gone: the SAIP worker image (`training/Dockerfile.worker`) declares
 * `ENV PATH=/opt/axolotl/bin:$PATH`, so `docker exec` inherits it and the image — not the caller — owns
 * its own environment. An operator pointing at a different image can still set `workerPath`.
 *
 * `python -m axolotl.cli.train <cfg>` remains, because that is axolotl's entry point; there is no
 * `axolotl train` subcommand to call.
 */

/**
 * `-e` flags for `docker exec`, built as one list (#288).
 *
 * These were previously assembled by inserting the token pair at a fixed index (`args.splice(2, 0, …)`)
 * after a *conditional* spread for `PATH`. With `workerPath` set — which is how the worker runs — the
 * insertion landed between `-e` and its value, so docker read the next token as the container name and the
 * job died as `Error response from daemon: No such container: HF_TOKEN`. Observed on a live §C run
 * against real R2: engine ready, gateways verified, dsh session exported, then training failed with an
 * argv error that had nothing to do with training.
 *
 * A positional assumption about an array that changes length is the bug; construction removes it. The
 * forward-by-name rule (#244) is unchanged: `-e NAME` copies from the client environment, so the secret
 * never enters argv, `ps`, or the recorded command.
 */
export function workerEnvFlags(workerPath?: string): string[] {
  const flags = ['-e', 'HF_HOME=/root/.cache/huggingface']
  if (workerPath) flags.unshift('-e', `PATH=${workerPath}`)
  if (process.env.SAIP_HF_TOKEN) flags.push('-e', 'HF_TOKEN')
  // #403 phase 2: the trackio client inside the worker reads TRACKIO_SERVER_URL; forwarded BY NAME
  // exactly like HF_TOKEN so the URL never enters argv or the recorded command.
  if (process.env.SAIP_TRACKIO_URL) flags.push('-e', 'TRACKIO_SERVER_URL')
  if (process.env.SAIP_TRACKIO_WRITE_TOKEN) flags.push('-e', 'TRACKIO_WRITE_TOKEN')
  return flags
}

/**
 * Trackio run reporting (#403 phase 2): when a Trackio server is configured, every training run
 * reports to it under a fixed project with the JOB ID as run name, so a run traces back to its
 * record without a lookup table. Job-supplied values win — including an explicit `use_trackio:
 * false`, which is how an experiment opts out of a deployment default.
 */
export function trackioParamsFor(
  env: NodeJS.ProcessEnv,
  jobId: string,
  params: Record<string, unknown> = {},
): Record<string, unknown> {
  // BOTH the server URL and a write token: self-hosted trackio REFUSES client logs without one
  // (ValueError at init), so injecting use_trackio with only a URL would turn "reporting is off"
  // into "training fails at step 0". Absent either, runs report nowhere and nothing changes.
  if (!env.SAIP_TRACKIO_URL || !env.SAIP_TRACKIO_WRITE_TOKEN) return params
  if (params.use_trackio !== undefined) return params
  return { ...params, use_trackio: true, trackio_project_name: 'saip', trackio_run_name: jobId }
}

/**
 * Free memory a job needs before it is worth starting, in MiB, per strategy (#345).
 *
 * Seeded from measurement on this machine rather than guessed: corrective SFT peaked at **11,042 MiB**
 * (#298) and weighted_kto at **14,603 MiB** with `micro_batch_size: 2` (#331) on a 16,384 MiB card, while a
 * loaded serving engine holds about **14,354 MiB** idle (#342). The extra margin above the peak covers the
 * worker's own CUDA context plus fragmentation — without it the gate would wave through the exact run that
 * OOMs. A requirement is a floor, not a prediction: an oversized dataset can still exceed it.
 */
// **Too high a floor is as harmful as none.** My first cut derived 13,000/15,000 MiB from whole-GPU samples
// that included the desktop session. Measured per process, a live KTO run's python process held ~3.5 GiB
// (`nvidia-smi --query-compute-apps`, PID 24622: 3,564 MiB) with the card at 6,980 MiB total — so those floors
// would have deferred work that fits comfortably and the platform would simply never train. The numbers below
// are a worst-case policy, not a prediction of this configuration; an adapter can raise its own via
// `training.params.min_free_mib`, and `SAIP_TRAINING_MIN_FREE_MIB` overrides globally (#345).
const MIN_FREE_MIB: Record<string, number> = {
  corrective_sft: 12_000,
  weighted_kto: 12_000,
  knowledge_embedding: 12_000,
}
const DEFAULT_MIN_FREE_MIB = 12_000

export class AxolotlRunnerService extends Service {
  static readonly provide = 'axolotlRunner'
  private readonly store: JobStore
  private readonly adapters: AdapterDefinition[]
  private readonly strategies: TrainingStrategyPlugin[]
  private readonly run: RunCommand
  private busy = false

  constructor(ctx: any, private readonly cfg: AxolotlRunnerConfig) {
    super(ctx, 'axolotlRunner')
    this.store = new JobStore(cfg.storage, { onTransition: jobTransitionHook(cfg.metrics) })
    this.adapters = cfg.adapters ?? []
    this.strategies = cfg.strategies ?? [asPlugin(new CorrectiveSftService(new Context()))]
    this.run = cfg.run ?? defaultRun
  }

  /**
   * Promotion evidence for retention: a job is prunable only when a PUBLISHED version's manifest
   * names it as `training_run`. The index decides published; the manifest decides provenance.
   * A staged-but-deferred version does not count — its raw output may still be the only copy the
   * operator can re-promote from.
   */
  private async isJobPromoted(jobId: string): Promise<boolean> {
    const rec = await this.store.get(jobId)
    if (!rec) return false
    const idxRaw = await this.cfg.storage.get('adapters/_index.json')
    if (!idxRaw) return false
    let idx: { adapters?: Record<string, { versions?: Record<string, unknown> }> }
    try { idx = JSON.parse(idxRaw) } catch { return false }
    const versions = Object.keys(idx.adapters?.[rec.adapter]?.versions ?? {})
    for (const v of versions) {
      const raw = await this.cfg.storage.get(`adapters/${rec.adapter}/v${String(v).padStart(6, '0')}/manifest.json`)
      if (!raw) continue
      try {
        if ((JSON.parse(raw) as { training_run?: string }).training_run === jobId) return true
      } catch { /* corrupt manifest is not evidence */ }
    }
    return false
  }

  /** Best-effort retention sweep; every failure is logged, none propagates. */
  private async sweepArtifacts(): Promise<void> {
    const r = this.cfg.retention
    if (r?.enabled === false) return
    try {
      const root = this.cfg.outputDir ?? '/var/lib/saip/adapter-output'
      const report = await runRetention([root, ...(r?.extraRoots ?? [])], {
        keepLastN: r?.keepLastN ?? 3,
        dryRun: r?.dryRun ?? false,
        isPromoted: r?.isPromoted ?? ((id) => this.isJobPromoted(id)),
      })
      if (report.pruned.length || report.dryRun) {
        process.stderr.write(
          `[saip-training] retention${report.dryRun ? ' (dry-run)' : ''}: ${report.pruned.length} job output(s),`
          + ` ${(report.totalBytes / 1024 ** 3).toFixed(2)} GiB ${report.dryRun ? 'would be reclaimed' : 'reclaimed'}`
          + ` [${report.pruned.map((p) => p.jobId).join(', ')}]\n`)
      }
    } catch (e) {
      process.stderr.write(`[saip-training] retention sweep failed (ignored): ${(e as Error).message}\n`)
    }
  }

  /** The job's artifact directory on the host side of the volume. */
  private outputFor(jobId: string): string {
    return join(this.cfg.outputDir ?? '/var/lib/saip/adapter-output', jobId)
  }

  /** Path inside the worker container, which mounts dataDir as /app/data. */
  private containerConfigPath(jobId: string): string {
    return containerPath(jobId, 'axolotl.yaml')
  }

  /**
   * Claim and execute the oldest queued job, if one exists.
   *
   * Returns undefined when there is nothing to do or another job is in flight — the GPU is one card,
   * and two concurrent `axolotl train` runs on it do not both succeed.
   */
  /** Scrub known credential values from a log tail before it is stored (#258). */
  private redact(text: string): string {
    return redactSecrets(text, this.cfg.secretValues ?? [])
  }

  async runNext(): Promise<{ jobId: string; status: 'succeeded' | 'failed' } | undefined> {
    if (this.busy) return undefined
    // #335: `nextQueued` instead of `list`. The old call read EVERY job record from storage to filter one,
    // measured at 1,876 reads / 98 MB per minute on this bucket — the claim loop was the heaviest thing the
    // gateway did, and it ran every few seconds all night during exactly the sleep cycles this platform is
    // meant to use.
    //
    // #362: a deferral must not end the tick. Strategy priority puts weighted_kto at rank 0, and the #345
    // gate defers what the card cannot hold — combined naively, one deferred KTO job would starve every
    // claimable job behind it for as long as it stayed queued. So the tick keeps asking with what it
    // declined excluded, and claims the first candidate the card CAN hold. Declining stays what it was:
    // not failing, and not a reason to give up on the rest of the queue.
    const declined: string[] = []
    for (;;) {
      const next = await this.store.nextQueued({ exclude: declined })
      if (!next) return undefined

      // #345: ask the card before starting the work. Deliberately placed AFTER selecting the job and BEFORE
      // `busy`/`execute()`, so a deferred job stays `queued` for the next tick and no worker exec is issued —
      // declining and failing are different outcomes and must not share a record state.
      if (this.cfg.gpu) {
        // Resolution order: runner config (env) → the adapter profile's own declared floor → the per-strategy
        // measured default. A deployment training with longer sequences can raise its number without touching
        // global config, and the applied value is written into the deferral so the record explains itself.
        const profileAdapter = (this.cfg.adapters ?? []).find((a) => a.name === next.adapter) as
          { training?: { params?: Record<string, unknown> } } | undefined
        const profileMin = Number(profileAdapter?.training?.params?.min_free_mib ?? NaN)
        const requirement = this.cfg.minFreeMiB
          ?? (Number.isFinite(profileMin) && profileMin > 0 ? profileMin : undefined)
          ?? MIN_FREE_MIB[next.strategy ?? ''] ?? DEFAULT_MIN_FREE_MIB
        let freeMiB: number | undefined
        try {
          const info = await this.cfg.gpu.probe()
          freeMiB = Math.round(Number(info.free_gib) * 1024)
          if (!Number.isFinite(freeMiB)) freeMiB = undefined
        } catch (e) {
          // **Unknown capacity does not block the platform.** My first cut deferred here, and the existing
          // default-composition test (no GPU in CI, no `nvidia-smi` binary) failed: a gate that cannot read
          // the card would permanently stall every GPU-less deployment and the hermetic loop-e2e job. So the
          // gate only refuses what it can *prove* will not fit, and records that it was blind — a deployment
          // that wants the opposite policy sets SAIP_TRAINING_MIN_FREE_MIB alongside a probe it trusts (#320).
          // Warned, not recorded: `history` is a state-change log (P5's contract, asserted by exact sequence in
          // the composition tests), and an unreadable card is an observation, not a transition. A real deferral
          // below DOES append, because being declined is a thing that happened to the job.
          process.stderr.write(`[saip-training] WARNING: gpu_probe_unavailable (${(e as Error).message})`
            + ` — proceeding for ${next.id} without a feasibility check\n`)
          freeMiB = undefined
        }
        if (freeMiB !== undefined && freeMiB < requirement) {
          // **Record the deferral once, not once per tick.** The claim loop runs every few seconds, so appending
          // unconditionally wrote a fresh history entry every interval — measured live: 12 identical entries in
          // 45 s, which over an eight-hour sleep cycle would bloat the job record to ~7,000 entries and make the
          // same storage the problem #335 was about. A repeated identical condition updates nothing: the job is
          // already showing why it is waiting.
          const last = (next.history ?? []).at(-1)
          const detail = `deferred: insufficient_free_vram — needs ${requirement} MiB free, card reports ${freeMiB} MiB.`
            + ' Move to sleep mode (`saip sleep`) or stop the serving engine; the job stays queued.'
          if (last?.detail !== detail) await this.store.transition(next.id, 'queued', {}, detail)
          declined.push(next.id) // #362: keep asking — the next candidate may fit
          continue
        }
      }

      this.busy = true
      const started = Date.now()
      try {
        const result = await this.execute(next)
        void this.cfg.workflowMetrics?.observe({
          workflow: 'training', stage: 'job.completed', source: 'training', outcome: result.status,
          dimensions: { strategy: next.strategy, state: result.status },
          measures: { jobs: 1, duration_seconds: Math.max(0, (Date.now() - started) / 1000) },
        })
        {
          const sink = sharedTrackioSink(process.env, next.id, `${next.profile ?? 'unprofiled'}/${next.adapter}`, { bridge: this.cfg.trackioBridge })
          if (sink) {
            const durationSeconds = Math.max(0, (Date.now() - started) / 1000)
            await sink.trace('train', {
              messages: [{ role: 'assistant', content: `training job ${next.id} ${result.status}` }],
              metadata: { stage: 'train', job_id: next.id, status: result.status },
              spans: [{
                id: 'train', name: 'axolotl-train', kind: 'span', status: result.status,
                duration_ms: Math.round(durationSeconds * 1000), metadata: { job_id: next.id, strategy: next.strategy },
              }],
            })
            await sink.metric('saip.train_duration_seconds', durationSeconds)
            if (result.status === 'failed') {
              let errorText = ''
              try {
                const raw = await this.cfg.storage.get(`jobs/${next.id}.json`)
                errorText = raw ? String((JSON.parse(raw) as { error?: { message?: string } }).error?.message ?? '') : ''
              } catch { /* best-effort alert detail */ }
              if (/out of memory|cuda oom|oom|memoryerror/i.test(errorText)) await sink.alert('error', 'training_oom', errorText.slice(0, 500))
              if (/nan|infinity|loss.*inf/i.test(errorText)) await sink.alert('error', 'loss_nonfinite', errorText.slice(0, 500))
              await sink.alert('error', 'training_failed', errorText.slice(0, 500) || 'training job failed')
            }
          }
        }
        return result
      } finally {
        this.busy = false
      }
    }
  }

  private async execute(job: LearningJobRecord): Promise<{ jobId: string; status: 'succeeded' | 'failed' }> {
    const dataDir = this.cfg.dataDir ?? '/app/data'
    const outDir = this.outputFor(job.id)
    mkdirSync(outDir, { recursive: true })

    const adapter = this.adapters.find((a) => a.name === job.adapter)
    if (!adapter) {
      await this.store.transition(job.id, 'failed', { error: { code: 'adapter_not_found', message: `adapter "${job.adapter}" is not in the registry` } })
      return { jobId: job.id, status: 'failed' }
    }

    // running first, persisted before the worker is touched: a job whose process died mid-launch must
    // be visible as interrupted at next boot, not as queued-and-never-started.
    let running = await this.store.transition(job.id, 'running') ?? job

    // P1b warm-start lineage (#577): resolve the parent the serving profile gate accepted, validate
    // its shape against this job, and stage its bytes where the worker can read them. This happens
    // before dataset export so a missing/incompatible parent fails in seconds, not after a full rebuild.
    let warmStart: Awaited<ReturnType<typeof prepareWarmStart>> | undefined
    if (warmStartRequested(adapter, running)) {
      try {
        const pinned = pinnedWarmStartParent(adapter, running)
        const parent = pinned
          ? await resolvePinnedWarmStartParent({ storage: this.cfg.storage, legAdapter: adapter.name, id: pinned })
          : await requireAcceptedWarmStartParent({
              storage: this.cfg.storage,
              adapters: this.cfg.adapters ?? [],
              legAdapter: adapter.name,
            })
        warmStart = await prepareWarmStart({
          storage: this.cfg.storage,
          parent,
          expected: expectedAdapterShape({ config: this.cfg.config, adapter, job: running }),
          dataDir,
          jobId: job.id,
        })
        const annotated = await this.store.annotate(job.id, { warm_start_parent: warmStart.parent.id })
        if (annotated) running = annotated
      } catch (e) {
        const code = e instanceof WarmStartError ? e.code : 'warm_start_failed'
        await this.store.transition(job.id, 'failed', {
          error: { code, message: (e as Error).message },
        }, this.redact(tail(e)))
        return { jobId: job.id, status: 'failed' }
      }
    }

    // P2–P3 dataset
    let dataset
    const exportStarted = Date.now()
    try {
      dataset = await exportDataset({
        job: running, storage: this.cfg.storage, strategies: this.strategies, mirrorDir: dataDir,
        // SFT magnitude-bucket sampling fractions, when present — see lib/dataset-export.ts. KTO uses
        // per-example row weights and ignores these dataset weights.
        magnitudeWeights: magnitudeWeightsFrom(this.cfg.config),
        // The same `sequence_len` the config generator writes below, resolved through the same helper:
        // filtering rows against a different limit than the trainer uses would recreate #230's drift
        // (a declared key nothing read) on the data side instead of the config side (#255).
        maxInstructionChars: resolveSequenceLen(this.cfg.config ?? {}, running, adapter),
      })
    } catch (e) {
      const code = e instanceof KnowledgeCursorError
        ? e.code
        : /no strategy plugin/.test((e as Error).message) ? 'unknown_strategy' : 'no_dataset_rows'
      await this.store.transition(job.id, 'failed', { error: { code, message: (e as Error).message } }, this.redact(tail(e)))
      return { jobId: job.id, status: 'failed' }
    }

    // Validation split (#600): Axolotl rejects val_set_size for pretraining_dataset, so split the
    // exported rows deterministically and mount the validation file as test_datasets. The training
    // file keeps only train rows; the validation rows are never trained.
    let validationPlan: undefined | ReturnType<typeof planValidationSplit>
    let validationEvaluation: undefined | ReturnType<typeof validationEvaluationDecision>
    let validationDataset: { key: string; sha256: string; records: number; role: 'target'; type: string } | undefined
    let configDatasets = dataset.files.filter((f) => f.role === 'target')
    if (job.strategy === 'knowledge_embedding' && dataset.records >= 10) {
      validationPlan = planValidationSplit(dataset.records, Number(job.params?.validation_fraction ?? 0.1), `${job.adapter}|${job.id}`)
      validationEvaluation = validationEvaluationDecision(validationPlan)
      const target = configDatasets[0]
      if (target && validationEvaluation.enabled && validationPlan.validation_count > 0) {
        const baseName = target.key.split('/').pop()!
        const trainPath = hostPath(dataDir, job.id, `dataset/${baseName}`)
        if (existsSync(trainPath)) {
          const rows = readFileSync(trainPath, 'utf8').split('\n').filter((line) => line.trim().length > 0)
          const valSet = new Set(validationPlan.validation_indexes)
          const trainRows = rows.filter((_, index) => !valSet.has(index))
          const valRows = rows.filter((_, index) => valSet.has(index))
          if (trainRows.length > 0 && valRows.length > 0) {
            writeFileSync(trainPath, `${trainRows.join('\n')}\n`, 'utf8')
            const valName = baseName.replace(/\.jsonl$/, '') + '.validation.jsonl'
            // Axolotl's streaming/pretrain eval path does not tensorize the overflowing pretrain rows,
            // so the held-out file is emitted in the alpaca continuation form the SFT eval collator
            // handles: the validation loss is the held-out continuation loss on the training text.
            const validationLines = valRows.map((line) => {
              const row = JSON.parse(line) as { text?: string }
              return JSON.stringify({ instruction: 'Continue the following text.', input: '', output: row.text ?? line })
            })
            writeFileSync(join(dirname(trainPath), valName), `${validationLines.join('\n')}\n`, 'utf8')
            configDatasets = configDatasets.map((file) => file === target ? { ...file, records: trainRows.length } : file)
            validationDataset = { key: target.key.replace(baseName, valName), sha256: target.sha256, records: valRows.length, role: 'target', type: 'pretrain' }
          }
        }
      }
    }

    // #581 Phase 2: export and graph-context observations (aggregate only; corpus detail stays in manifests).
    {
      const exportDuration = Math.max(0, (Date.now() - exportStarted) / 1000)
      const cursorWindow = dataset.cursor?.window
      const dataQuality = (dataset as { data_quality?: Record<string, unknown> }).data_quality ?? {}
      void this.cfg.workflowMetrics?.observe({
        workflow: 'dataset-preparation', stage: 'dataset.exported', source: 'training', outcome: 'succeeded',
        dimensions: { strategy: running.strategy, profile: running.profile, role: 'window', reason: 'pre_export' },
        measures: {
          exports: 1,
          rows: dataset.records,
          duration_seconds: exportDuration,
          ...(dataset.skipped?.length ? { skipped_rows: dataset.skipped.length } : {}),
          ...(typeof dataQuality.new_row_coverage === 'number' ? { new_row_coverage: dataQuality.new_row_coverage } : {}),
          ...(typeof dataQuality.replay_fraction === 'number' ? { replay_fraction: dataQuality.replay_fraction } : {}),
          ...(cursorWindow ? { selected_rows: cursorWindow.selected_rows } : {}),
        },
      })
      if (cursorWindow) {
        void this.cfg.workflowMetrics?.observe({
          workflow: 'dataset-preparation', stage: 'dataset.cursor', source: 'training', outcome: 'succeeded',
          dimensions: { strategy: running.strategy, profile: running.profile, kind: 'selected' },
          measures: { selected_rows: cursorWindow.selected_rows, new_row_coverage: cursorWindow.new_row_coverage, replay_fraction: cursorWindow.replay_fraction },
        })
      }
      const graph = dataset.graph_context as Record<string, any> | undefined
      const coverage = graph?.coverage ?? {}
      const graphCollection = (running.collections ?? []).join('+') || 'none'
      if (typeof coverage.documents_requested === 'number') {
        for (const [state, value] of [
          ['requested', coverage.documents_requested],
          ['covered', coverage.documents_covered ?? 0],
          ['missing', coverage.documents_missing ?? 0],
        ] as Array<[string, number]>) {
          void this.cfg.workflowMetrics?.observe({
            workflow: 'knowledge-graph', stage: 'graph.context', source: 'training', outcome: 'succeeded',
            dimensions: { collection: graphCollection, state },
            measures: { documents: value, ...(state === 'requested' ? { unresolved_links: coverage.unresolved_links ?? 0 } : {}) },
          })
        }
      }
      if (typeof dataQuality.graph_envelope_ratio === 'number') {
        void this.cfg.workflowMetrics?.observe({
          workflow: 'chunking-linking', stage: 'dataset.chunks', source: 'training', outcome: 'succeeded',
          dimensions: { strategy: running.strategy, format: 'mixed', chunker: 'strategy-default', reason: 'char_budget' },
          measures: {
            graph_envelope_ratio: dataQuality.graph_envelope_ratio,
            ...(typeof dataQuality.chunk_chars === 'number' ? { chunk_chars: dataQuality.chunk_chars } : {}),
            ...(typeof dataQuality.truncation_risk === 'number' ? { truncation_risk: dataQuality.truncation_risk } : {}),
            ...(typeof dataQuality.chunk_count === 'number' ? { chunks: dataQuality.chunk_count, documents: dataQuality.document_count } : {}),
          },
        })
      }
    }

    // #581 Phase 3: one Trackio run per job, named by the job id and grouped by profile/leg.
    {
      const sink = sharedTrackioSink(process.env, running.id, `${running.profile ?? 'unprofiled'}/${running.adapter}`, { bridge: this.cfg.trackioBridge })
      if (sink) {
        const graph = (dataset.graph_context ?? {}) as Record<string, any>
        const coverage = graph.coverage ?? {}
        const dataQuality = (dataset.data_quality ?? {}) as Record<string, any>
        const cursorWindow = dataset.cursor?.window
        const correlation = dataset.correlation
        const config = {
          'saip.job_id': running.id,
          'saip.profile': running.profile ?? null,
          'saip.profile_run_id': running.profile_run_id ?? null,
          'saip.leg': running.adapter,
          'saip.adapter': running.adapter,
          'saip.strategy': running.strategy,
          'saip.base_model': running.params?.base_model ?? null,
          'saip.parent': running.warm_start_parent ?? dataset.cursor?.trained_with_parent ?? null,
          'saip.dataset_key': dataset.key,
          'saip.dataset_sha256': dataset.sha256,
          'saip.dataset_records': dataset.records,
          'saip.cursor_key': dataset.cursor ? dataset.key : null,
          'saip.cursor_window': cursorWindow ?? null,
          'saip.cursor_collection_digest': dataset.cursor?.collection_digest ?? null,
          'saip.graph_snapshot_id': graph.snapshot_id ?? null,
          'saip.graph_digest': graph.graph_digest ?? null,
          'saip.graph_coverage': graph.coverage ?? null,
          'saip.graph_context_fingerprint': graph.context_fingerprint ?? null,
          'saip.collection_digests': dataset.cursor ? { collection_digest: dataset.cursor.collection_digest, collections: (dataset.cursor.collections ?? []).map((c: any) => ({ name: c.name, digest: c.digest })) } : null,
          'saip.optuna_study': running.optuna_study ?? null,
          'saip.optuna_trial': running.optuna_trial ?? null,
          'saip.benchmark_suite': running.params?.benchmark_suite ?? correlation?.test_set_digest ?? null,
          'saip.benchmark_test_digest': correlation?.test_set_digest ?? null,
          'saip.git_commit': process.env.SAIP_GIT_COMMIT ?? process.env.GIT_COMMIT ?? null,
          'saip.profile_weights': running.params?.profile_weights ?? correlation?.components ?? null,
          'saip.correlation': correlation ?? null,
        }
        await sink.open(config)
        await sink.table('saip_cursor_window', ['field', 'value'], cursorWindow ? Object.entries(cursorWindow).map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v) : v]) : [['state', 'no cursor']])
        await sink.table('saip_graph_coverage', ['field', 'value'], Object.entries(coverage).length ? Object.entries(coverage).map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v) : v]) : [['state', 'no graph context']])
        await sink.table('saip_dataset_chunks', ['doc_id', 'chunks', 'chars', 'max_chunk_chars'], Array.isArray(dataQuality.documents) ? dataQuality.documents.slice(0, 200).map((doc: any) => [doc.id, doc.chunks, doc.chars, doc.max_chunk_chars]) : [])
        const datasetManifest = await this.cfg.storage.get(dataset.key).catch(() => undefined)
        if (datasetManifest) await sink.artifact({ name: 'dataset_manifest', type: 'dataset-manifest', description: 'Exported dataset manifest', files: [{ name: 'manifest.json', content: datasetManifest }] })
        if (dataset.cursor) await sink.artifact({ name: 'cursor_state', type: 'cursor-state', description: 'Knowledge cursor proposal/window', files: [{ name: 'cursor.json', content: JSON.stringify(dataset.cursor, null, 2) }] })
        if (dataset.graph_context) await sink.artifact({ name: 'graph_metadata', type: 'graph-metadata', description: 'Graph context coverage and snapshot identity', files: [{ name: 'graph_metadata.json', content: JSON.stringify(dataset.graph_context, null, 2) }] })
        for (const stage of ['import', 'parse', 'graph', 'chunk', 'dataset'] as const) {
          await sink.trace(stage, {
            messages: [{ role: 'assistant', content: `SAIP workflow stage ${stage} for ${running.id}` }],
            metadata: { stage, job_id: running.id, profile: running.profile ?? null, leg: running.adapter },
            spans: [{
              id: `workflow-${stage}`, name: stage, kind: 'span', status: 'ok',
              metadata: { job_id: running.id, dataset_sha256: dataset.sha256, graph_snapshot_id: graph.snapshot_id ?? null, cursor_selected: cursorWindow?.selected_rows ?? null },
            }],
          })
        }
        if (cursorWindow && cursorWindow.selected_rows > 0 && cursorWindow.new_rows === 0) {
          await sink.alert('warn', 'cursor_stall', `cursor window selected ${cursorWindow.selected_rows} rows with zero new rows`)
        }
        if (graph.snapshot_id && Number(coverage.documents_missing ?? 0) > 0) {
          await sink.alert('warn', 'graph_stale', `graph coverage missing ${coverage.documents_missing} of ${coverage.documents_requested ?? '?'} documents`)
        }
      }
    }

    // P4 config
    let config
    try {
      config = await materializeConfig({
        // Trackio defaults are merged for the CONFIG only; the stored record keeps the params the
        // caller submitted, and the generated yaml on disk is the provenance for what trained.
        job: { ...running, params: trackioParamsFor(process.env, running.id, running.params) },
        adapter, config: this.cfg.config ?? {}, dataDir, storage: this.cfg.storage, mirrorDir: dataDir,
        // Only the trained buckets. The rejected sidecar exists in the export but must never appear
        // here: listing it would feed the model its own mistakes as the answer to imitate.
        datasets: configDatasets,
        ...(validationDataset ? { validationDatasets: [validationDataset] } : {}),
        ...(warmStart ? { warmStartLoraDir: warmStart.containerDir } : {}),
      })
    } catch (e) {
      const code = (e as { code?: string }).code ?? 'config_failed'
      await this.store.transition(job.id, 'failed', { error: { code, message: (e as Error).message } }, this.redact(tail(e)))
      return { jobId: job.id, status: 'failed' }
    }

    // Artifact hashes are recorded, not announced as a transition: the job was already running.
    // The proposed data cursor travels with the dataset manifest and the job record (#579); only a
    // committing leaf gate writes it into adapter lineage.
    await this.store.annotate(job.id, { dataset, config, ...(dataset.cursor ? { cursor: dataset.cursor } : {}), ...(dataset.correlation ? { correlation: dataset.correlation } : {}) })

    // P5 execution. The token is handed to the worker as an environment variable, never written into
    // the stored config bytes.
    const container = this.cfg.container ?? 'axolotl-worker'
    // Verified against `winglian/axolotl:main-latest`, not copied from the design record. That image
    // has the `axolotl` python module but NO `axolotl` console script, so the record's
    // `docker exec axolotl-worker axolotl train <cfg>` fails with
    // `exec: "axolotl": executable file not found` — `docker exec` does not run a login shell, so the
    // image's conda activation never happens. Two changes, both required:
    //   - invoke the module: `python -m axolotl.cli.train <cfg>` (axolotl takes the config
    //     positionally; there is no `train` subcommand on this entry point either)
    //   - pass the env's PATH explicitly, rather than wrapping in `bash -lc`, so no shell has to
    //     interpolate our path and the runner's argv stays a plain argv vector.
    const args = [
      'exec',
      ...workerEnvFlags(this.cfg.workerPath),
      container,
      // Outputs must be readable by the API process that later harvests and hashes them. The worker
      // runs as root and the adapter it produced landed `nobody:nogroup 0600` on the bind mount: that
      // run trained for 112 seconds and then reported `no_artifact`. `umask 0022` covers files created
      // with default permissions, the trailing `chmod` covers whatever a library wrote with an
      // explicit mode, and both have to happen inside the container — the host process has no
      // permission to repair files it does not own.
      //
      // Paths are passed as positional parameters, never interpolated into the script text, so the
      // shell here stays injection-safe: `bash -c <literal> _ <config> <output>`.
      'bash', '-c',
      'ulimit -n 65536 2>/dev/null || true; umask 0022; python -m axolotl.cli.train "$1"; rc=$?; chmod -R a+rX "$2" 2>/dev/null; exit $rc',
      '_',
      this.containerConfigPath(job.id),
      containerOutputPath(job.id),
    ]
    // Forward BY NAME: `docker exec -e HF_TOKEN` copies the value from the client environment, so the
    // secret never enters argv (visible in `ps`, and in the job's recorded command). The name matters
    // too — huggingface_hub reads `HF_TOKEN` (falling back to `HUGGING_FACE_HUB_TOKEN`); the previous
    // `HF_HUB_TOKEN` was read by nothing, so gated checkpoints failed with a confusing auth error
    // while the config claimed a token was supplied.
    const env: Record<string, string> = {}
    // `docker exec -e NAME` reads the value from the *client* process env, which is this process, so
    // the pair above is sufficient; setting it here keeps the injection seam honest for tests that
    // replace `run` and assert on env instead of argv.
    if (process.env.SAIP_HF_TOKEN) env.HF_TOKEN = process.env.SAIP_HF_TOKEN
    if (process.env.SAIP_TRACKIO_URL) env.TRACKIO_SERVER_URL = process.env.SAIP_TRACKIO_URL
    if (process.env.SAIP_TRACKIO_WRITE_TOKEN) env.TRACKIO_WRITE_TOKEN = process.env.SAIP_TRACKIO_WRITE_TOKEN

    let result: RunResult
    try {
      result = await this.run('docker', args, { env })
    } catch (e) {
      await this.store.transition(job.id, 'failed', {
        error: { code: 'worker_unavailable', message: `cannot reach the training worker: ${(e as Error).message}` },
      }, this.redact(tail(e)))
      return { jobId: job.id, status: 'failed' }
    }

    if (result.code !== 0) {
      // #258. Two separate things were wrong here. `error.message` said only "axolotl exited N", while the
      // captured output went exclusively into `history[].detail` — so the field an operator (and `saip
      // status`) reads first was the one that explained nothing, and #255's diagnosis required re-running
      // the command by hand inside the worker. And a fixed-size tail is not the same as the last error:
      // axolotl keeps logging after the traceback, so the retained window ended on a telemetry line with
      // `torch.OutOfMemoryError` already scrolled past it.
      const combined = `${result.stderr ?? ''}\n${result.stdout ?? ''}`
      const why = lastException(combined)
      const oom = /CUDA out of memory|out of memory|CUBLAS_STATUS_ALLOC_FAILED|allocat.*failed/i.test(combined)
      await this.store.transition(job.id, 'failed', {
        error: oom
          ? {
              // §P's single-card time-sharing makes OOM the *expected* failure on one 3080: serving holds
              // most of the card. Naming the remedy distinguishes it from a config typo, which is what the
              // same code used to imply.
              code: 'training_oom',
              // Deliberately not an assertion about the cause. The original text said
              // "training cannot fit the GPU while the engine is serving", which on 2026-12-03 was
              // FALSE: the loop had already stopped vLLM, and training still needed 10.78 GiB
              // because bf16 loads the 4.56B base as ~9.1 GiB of weights. Naming one suspect
              // stops the reader checking the others, so this ranks them with the test that
              // distinguishes each.
              message: `CUDA out of memory during training: ${why ? why : 'torch.OutOfMemoryError'}.`
                + ' Check in order: (1) is the serving engine still holding memory - stop it with `saip sleep` (docker ps / nvidia-smi to confirm);'
                + ' (2) is the profile bf16 where 4-bit fits (training.precision: 4bit loads the base at'
                + ' ~2.5 GiB instead of ~9.1 on a 16 GB card); (3) lower the strategy sequence_len or batch size.',
            }
          : {
              code: 'training_failed',
              message: why ? `axolotl exited ${result.code}: ${why}` : `axolotl exited ${result.code}`,
            },
      }, this.redact(tail(result)))
      return { jobId: job.id, status: 'failed' }
    }

    // P6 validation: the exit code is not the verdict, the artifact is.
    const trainingEvidence = collectTrainingEvidence(outDir, { patience: Number(job.params?.early_stopping_patience ?? 3) })
    // When validation evaluation selected an earlier checkpoint, publish THAT adapter at the job root.
    const bestStep = trainingEvidence.checkpoint.best_step
    if (bestStep !== null) {
      const bestDir = join(outDir, `checkpoint-${bestStep}`)
      for (const file of ['adapter_model.safetensors', 'adapter_config.json']) {
        if (existsSync(join(bestDir, file)) && statSync(join(bestDir, file)).size > 0) {
          // Axolotl writes root adapters as root:0644; copyFileSync cannot overwrite a root-owned
          // destination from the API user. The job output directory is API-owned, so unlink first.
          const destination = join(outDir, file)
          if (existsSync(destination)) rmSync(destination, { force: true })
          copyFileSync(join(bestDir, file), destination)
        }
      }
    }
    const missing = ['adapter_config.json', 'adapter_model.safetensors'].filter(
      (f) => !existsSync(join(outDir, f)) || statSync(join(outDir, f)).size === 0,
    )
    if (missing.length) {
      await this.store.transition(job.id, 'failed', {
        error: { code: 'no_artifact', message: `worker exited 0 but wrote no ${missing.join(' or ')}` },
      }, this.redact(tail(result)))
      return { jobId: job.id, status: 'failed' }
    }

    const evidence = { ...trainingEvidence, ...(validationPlan ? { validation: validationPlan } : {}), ...(validationEvaluation ? { validation_evaluation: validationEvaluation } : {}) }
    try { writeFileSync(join(outDir, 'training_evidence.json'), JSON.stringify(evidence, null, 2), 'utf8') } catch { /* artifact evidence is best-effort */ }
    const correlationWithEvidence = dataset.correlation
      ? { ...dataset.correlation, checkpoint: evidence.checkpoint as unknown as Record<string, unknown>, ...(validationPlan ? { validation: validationPlan as unknown as Record<string, unknown> } : {}), ...(evidence.retention ? { retention: evidence.retention as unknown as Record<string, unknown> } : {}) }
      : undefined
    const artifact = { prefix: outDir, base_model: adapter.base ?? '', checkpoint: evidence.checkpoint, ...(evidence.retention ? { retention: evidence.retention } : {}), ...(validationPlan ? { validation: validationPlan } : {}), ...(validationEvaluation ? { validation_evaluation: validationEvaluation } : {}) }
    await this.store.transition(job.id, 'succeeded', { artifact }, `exit 0; artifact at ${outDir}`)
    {
      const sink = sharedTrackioSink(process.env, job.id, `${job.profile ?? 'unprofiled'}/${job.adapter}`, { bridge: this.cfg.trackioBridge })
      if (sink) {
        await sink.metrics({
          'saip.training.best_checkpoint_step': evidence.checkpoint.best_step ?? 0,
          ...(evidence.checkpoint.best_metric !== null ? { 'saip.training.best_checkpoint_metric': evidence.checkpoint.best_metric } : {}),
          ...(evidence.retention ? { 'saip.training.retention_ratio': evidence.retention.retention_ratio, 'saip.training.retention_forgetting': evidence.retention.forgetting_delta } : {}),
        })
        await sink.table('training_checkpoints', ['field', 'value'], Object.entries(evidence.checkpoint).map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v) : v]))
        await sink.artifact({ name: 'training_evidence', type: 'training-evidence', description: 'Checkpoint selection, validation split and retention probes', files: [{ name: 'training_evidence.json', content: JSON.stringify(evidence, null, 2) }] })
      }
    }
    this.ctx.emit('learning/adapter-trained', {
      adapter: job.adapter, job_id: job.id, path: outDir,
      ...(warmStart ? { parent: warmStart.parent.id } : {}),
      ...(running.optuna_trial !== undefined ? { optuna_trial: running.optuna_trial } : {}),
      ...(running.optuna_study ? { optuna_study: running.optuna_study } : {}),
      ...(dataset.cursor ? { cursor: dataset.cursor } : {}),
      ...(correlationWithEvidence ? { correlation: correlationWithEvidence } : {}),
    })
    // Retention (#409) runs on completion, automatically — the disk-full incident's manual cleanup
    // is now a sweep. Best-effort by construction: maintenance is not a verdict, and a failure here
    // must never turn a succeeded job into a failed one. THIS job is inside the keep window; the
    // sweep prunes older promoted outputs whose adapters the registry already holds.
    await this.sweepArtifacts()
    return { jobId: job.id, status: 'succeeded' }
  }

  /** Write a stub artifact set — used by the opt-in hardware tier to prove the plumbing without a GPU. */
  writeStubArtifact(jobId: string, files: Record<string, string>): string {
    const dir = this.outputFor(jobId)
    mkdirSync(dir, { recursive: true })
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body, 'utf8')
    return dir
  }
}

/**
 * The last exception-looking line, which is the cause; a tail is only a window.
 *
 * Matched per line rather than greedily across the whole log, and length-capped, because this string ends
 * up in a UI cell. Tracebacks print the exception last, but axolotl keeps logging afterwards (telemetry,
 * shutdown), which is exactly the case that defeated the tail alone.
 */
function lastException(text: string): string | undefined {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/[A-Za-z_.]*(Error|Exception):\s/?.test(lines[i])) {
      return lines[i].length > 300 ? `${lines[i].slice(0, 300)}…` : lines[i]
    }
  }
  return undefined
}

function tail(x: unknown): string {
  const text = x instanceof Error
    ? x.message
    : [`${(x as RunResult)?.stderr ?? ''}`, `${(x as RunResult)?.stdout ?? ''}`].filter(Boolean).join('\n')
  // Keep the END of the output, not the start: a training failure's cause is the last exception
  // line, and a head-truncated log reads as a warning banner with no conclusion.
  return text.length > LOG_TAIL_CHARS ? `…${text.slice(-LOG_TAIL_CHARS)}` : text
}

/**
 * The default command runner.
 *
 * **Output is capped at `MAX_CAPTURE_CHARS` per stream, keeping the TAIL** (#335). Measured on this machine:
 * while a `corrective_sft` job ran, every route in the training gateway — including `/health`, which reads
 * no job state — timed out at 70 s, with load 2.83 on 20 cores. Axolotl's tqdm progress line reaches hundreds
 * of MB, and `stdout += c.toString()` reallocates and copies the whole growing string on every chunk; the
 * result is only ever consumed as a tail (`LOG_TAIL_CHARS`) that then goes through `redact`. Unbounded
 * accumulation therefore bought no evidence and starved the event loop — so a human watching a run cannot
 * tell training from a wedge, and `saip sleep` cannot poll while busy.
 *
 * Tail-preserving on purpose: #258's redaction and the job record quote this content, so keeping the head
 * would present the wrong part of the log as the failure. The cap must stay well above `LOG_TAIL_CHARS` so
 * normal logs lose nothing.
 */
export const MAX_CAPTURE_CHARS = 1_000_000

/** Append `chunk` to a bounded tail buffer, trimming in one step rather than per byte. */
export function appendBounded(current: string, chunk: string): string {
  if (chunk.length >= MAX_CAPTURE_CHARS) return chunk.slice(-MAX_CAPTURE_CHARS)
  const next = current + chunk
  // Trim straight to the cap: the copy is bounded at MAX_CAPTURE_CHARS per chunk instead of growing with
  // the log, which is the whole point. A looser threshold (trim at 1.5×) was my first cut and made the
  // "bounded" claim depend on chunk timing — a bound you cannot assert exactly is a bound you cannot use.
  return next.length > MAX_CAPTURE_CHARS ? next.slice(-MAX_CAPTURE_CHARS) : next
}

export const defaultRun: RunCommand = (command, args, opts) => new Promise((resolve, reject) => {
  const child = spawn(command, args, { env: { ...process.env, ...(opts.env ?? {}) } })
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (c) => { stdout = appendBounded(stdout, c.toString()) })
  child.stderr?.on('data', (c) => { stderr = appendBounded(stderr, c.toString()) })
  child.on('error', reject)
  child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }))
})
