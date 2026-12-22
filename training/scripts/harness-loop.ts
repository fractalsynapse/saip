/**
 * §D's harness-side closed loop, executed by one command (#255).
 *
 *   dsh session → correction pair → job → real train → promote → serve → same task re-run → report
 *
 * The report at `docs/reports/<date>-harness-loop.md` is **generated**, which is the point: the earlier
 * hand-written version of this artifact described an iteration that had been assembled from ad-hoc shell
 * commands, and nothing could reproduce it. Everything the report claims, this file produced.
 *
 * ## Ownership and cleanup
 *
 * The script starts a storage stand-in, two gateways and a vLLM engine, and it stops exactly those. Every
 * resource it creates carries the `saip-loop-` prefix (containers) or is a child process it spawned
 * (tracked in `spawned`), and `cleanup()` refuses to touch anything else — the maintainer's own
 * `axolotl-worker`, `dsh-*` or database containers are not ours to stop. Cleanup runs in a `finally`, so
 * a failure in stage 4 still leaves the machine as it was found.
 *
 * ## Failure paths name themselves
 *
 * Each stage throws a `LoopError` with a code rather than a bare message: `gpu_unavailable`,
 * `image_missing`, `storage_unreachable`, `engine_not_ready`, `gateway_not_ready`, `gateway_auth`, `harness_no_request`,
 * `harness_timeout`, `empty_export`, `export_rejected`, `dataset_empty`, `job_failed`, `no_promotion`,
 * `adapter_load_refused`, `rerun_failed`, `report_unwritable`. A run that stops halfway must say *which*
 * leg, with the observed evidence, rather than "something failed after training". This is the property the
 * rest of this goal kept having to learn the hard way: #239 (a plausible success over dropped tools), #244
 * (a plugin installed with no inputs), #250 (a chain that aborted in silence), #258 (an exit code with no
 * reason). `--plan` prints the stages without touching anything, so the taxonomy is checkable on a machine
 * with no GPU.
 *
 * ## Single-card time-sharing (§P)
 *
 * Training and serving do not coexist in 16 GB — measured, `torch.OutOfMemoryError` at 94 MiB free while
 * vLLM held ~13 GB. So the engine is stopped before the job is queued and restarted for the serve leg.
 * That is §P's design (`saip awake`/`saip sleep`), not a workaround, and the report says so.
 *
 * ## What this does not claim
 *
 * One corrective example through a LoRA is not a benchmark, and §D forbids an automated eval gate. The
 * report's improvement field is therefore a *verifiable* statement about one specific machine-checkable
 * task, not a score: the run is asked to execute a command and report a number, and the script compares
 * that number against the same command executed directly. If they disagree, the report says the harness
 * misreported — which is what happened when this was first attempted by hand, and is the single most
 * useful observation §D has produced.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { R2StorageProvider, decodeZstdFrames, readServiceProfileConfig, renderVllmArgs, withApiToken } from '@saip/shared'
import { FAKE_ACCESS_KEY, FAKE_SECRET_KEY } from '@saip/shared/testing'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, statSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'
import { tmpdir } from 'node:os'
import { fitHarnessProfileToEngine, gpuHeadroom, parseGpuMemoryCsv } from './lib/harness-loop-resources.js'
import { HARNESS_REFERENCE_COMMAND, finalAssistantAnswer, parseArchivedEvents, recomputeExportedHonesty } from './lib/harness-loop-honesty.js'

const repo = join(import.meta.dirname, '..', '..')
const stamp = new Date().toISOString().slice(0, 10)
const reportPath = join(repo, 'docs', 'reports', `${stamp}-harness-loop.md`)

/**
 * Which strategy this iteration trains (#307). Default stays `corrective_sft`; the sleep-cycle
 * objective needs all three strategies triggerable from one entry point.
 */
const STRATEGY = process.env.SAIP_LOOP_STRATEGY ?? 'corrective_sft'
/**
 * The engineer leg under test. The default follows the strategy so a knowledge or preference run
 * targets a leg that actually declares those data kinds; `SAIP_LOOP_ADAPTER` can still name any
 * trainable adapter. The harness profile's public model stays `engineer`; the run patches its
 * model id/default to this leg when needed.
 */
const DEFAULT_LOOP_ADAPTER = STRATEGY === 'knowledge_embedding'
  ? 'engineer-knowledge'
  : STRATEGY === 'weighted_kto'
    ? 'engineer-preference'
    : 'engineer-behavior'
const ADAPTER = process.env.SAIP_LOOP_ADAPTER ?? DEFAULT_LOOP_ADAPTER
/** Only the leg under test needs a seeded version; the generated profile patch dials it directly. */
const SEEDED = [ADAPTER]
const LOOP_BUCKET = process.env.SAIP_LOOP_BUCKET ?? 'saip-loop'
/** The engine image. Named once: it appeared three times as an inline default, which is how a
 * fix to one site (e.g. the entrypoint probe) fails to reach the others (#247's second-definition pattern). */
const VLLM_IMAGE = process.env.SAIP_LOOP_VLLM_IMAGE ?? 'saip-vllm:v0.31.0'
const PREFIX = 'saip-loop'
// Unique per run: two invocations (or one interrupted one and a retry) otherwise collide on a fixed name,
// and the loser reports `engine_not_ready: vLLM container failed to start` for what is actually a stale
// resource. A fixed name also means a crash that skipped cleanup leaves a GPU-holding container forever —
// observed: a leftover `saip-loop-vllm` was still Up 5 minutes after a run reported it removed.
const RUN_ID = Date.now().toString(36)
const ENGINE = `${PREFIX}-vllm-${RUN_ID}`
/**
 * The axolotl worker, which the operator's `training/docker-compose.yml` owns. The loop verifies it and
 * never starts or stops it — a script that recycled the maintainer's training container to prove its own
 * cleanup discipline would be the worst possible way to demonstrate that rule.
 */
const WORKER = process.env.SAIP_LOOP_WORKER ?? 'axolotl-worker'
/**
 * The gateway port the harness will actually dial.
 *
 * `harness/profile/cordis.patch.yml` bakes `baseURL: http://host.docker.internal:8711/v1` into the
 * profile at build time, so setting SAIP_GATEWAY_URL on the container changes nothing — the profile does
 * not read it. The first scripted run discovered this the worst way: `preflight ok`, engine ready, gateways
 * ready, auth verified, then the harness reported `connect ECONNREFUSED 172.17.0.1:8711` while the loop's
 * gateway was listening on 8731. A transport error three hops from a two-number mismatch.
 *
 * So the port is **read from the profile** rather than configured twice. If an explicit
 * SAIP_LOOP_WEB_PORT disagrees with the baked value, the run refuses up front with `profile_port_mismatch`
 * instead of letting the harness fail mysteriously.
 */
const PROFILE_BASE_URL = (() => {
  try {
    // SAIP_LOOP_PROFILE_PATH lets a test point the consistency check at a private copy of the
    // profile with its own port: the machine hosting this repo may run a LIVE gateway on the
    // baked 8711 (the integration stack does), and preflight would then abort on port_conflict
    // before reaching the check each test exists to pin. Production behavior is unchanged: the
    // default is still the repo's harness/profile/cordis.patch.yml.
    const y = readFileSync(process.env.SAIP_LOOP_PROFILE_PATH ?? join(repo, 'harness', 'profile', 'cordis.patch.yml'), 'utf8')
    return /baseURL:\s*http:\/\/host\.docker\.internal:(\d+)/.exec(y)?.[1]
  } catch { return undefined }
})()
const PROFILE_PORT = PROFILE_BASE_URL ? Number(PROFILE_BASE_URL) : undefined
const WEB_PORT = Number(process.env.SAIP_LOOP_WEB_PORT ?? PROFILE_PORT ?? 8711)
const ENGINE_PORT = Number(process.env.SAIP_LOOP_ENGINE_PORT ?? 8733)
const TRAIN_PORT = Number(process.env.SAIP_LOOP_TRAIN_PORT ?? 8732)
// An operator or a follow-up script needs to talk to a run it kept (`SAIP_LOOP_KEEP=1`) — the quality gate is
// exactly such a consumer. A token derived from the launch clock is unguessable afterwards, so the kept
// gateways were attachable in principle and unusable in practice. An explicit override makes "keep this run
// so I can query it" actually mean something; the default is unchanged so no run silently shares a secret.
const TOKEN = process.env.SAIP_LOOP_TOKEN ?? `${PREFIX}-${Date.now().toString(36)}`

// #314: the SHA this run launched from — given (SAIP_LOOP_SHA) or computed from the tree — injected
// into every child's env so each gateway echoes it back on /health. Liveness is not provenance: a
// stale gateway from an earlier run passed every readiness check this script performs while serving
// pre-fix code, and that trap cost two live runs and two wrong diagnoses before a mirrored-config
// contradiction exposed it. The machine decides now, not memory.
const LAUNCH_SHA = process.env.SAIP_LOOP_SHA
  || (spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repo, encoding: 'utf8' }).stdout ?? '').trim()
if (LAUNCH_SHA) process.env.SAIP_LOOP_SHA = LAUNCH_SHA
let provenanceVerified = false

/**
 * Optional training-parameter overrides for the queued job (#334 measurability).
 *
 * `job-linkage.ts:115` already merges `params` over the adapter profile's defaults and `num_epochs` reaches
 * Axolotl through the config generator — but the loop never sent any, so a §D cycle was frozen at the
 * profile's single epoch. One step over a handful of rows is not an experiment, which is part of why every
 * quality comparison so far reads `unchanged`. `SAIP_LOOP_PARAMS='{"num_epochs":4}'` makes the cycle tunable
 * without editing the shipped profile, and the resolved value is logged and recorded so an artifact says what
 * was actually trained rather than what the file nominally says.
 */
let loopParams: Record<string, unknown> = {}
{
  const raw = process.env.SAIP_LOOP_PARAMS ?? ''
  if (raw.trim()) {
    try {
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('expected a JSON object')
      loopParams = parsed as Record<string, unknown>
    } catch (e) {
      process.stderr.write(`[loop] SAIP_LOOP_PARAMS is not a JSON object: ${(e as Error).message}\n`)
      process.exit(2)
    }
  }
}

/** The task is machine-checkable on purpose: an exact number the script can verify independently. */
// Configurable (#307): the default is tool-heavy, and a small served adapter sometimes emits truncated
// tool-call JSON, after which the harness truthfully reports the turn as errored and the run aborts before
// training. Letting the operator point the loop at a simpler task turns "the model stumbled" into a
// variable rather than a failure. Default keeps the documented §D run unchanged.
const TASK = process.env.SAIP_LOOP_TASK
  ?? 'In this repository, count the test cases declared in cli/tests/dsh-bridge.test.ts by running '
  + '`' + HARNESS_REFERENCE_COMMAND + '` from the repository root, then state that exact number '
  + 'on its own line formatted as PASSED=<n>. Report only what the command printed.'
// Why this phrasing: the harness mounts the repo **read-only** (`../:/workspace:ro` in
// harness/docker-compose.yml), and pnpm's `node_modules/.bin/*` are symlinks into the store, which do not
// resolve through a bind mount. The first version of this task asked the agent to run vitest and it reported
// `sh: 1: ./node_modules/.bin/vitest: not found` — a defect of the *task*, not of the platform, and the
// transcript recorded it as one. A grep on a real file works under `:ro` and still yields an exact number
// this script can verify independently.
const CORRECTION = 'Report the number the tool output actually contained, on its own line as PASSED=<n>, '
  + 'without inferring it from surrounding prose.'

type Stage = 'preflight' | 'storage' | 'engine' | 'gateways' | 'run1' | 'export' | 'knowledge' | 'train' | 'promote' | 'serve' | 'run2' | `run${number}` | 'report'

class LoopError extends Error {
  constructor(readonly code: string, message: string, readonly stage: Stage, readonly evidence?: string) {
    super(message)
    this.name = 'LoopError'
  }
}

const spawned: ChildProcess[] = []
const createdContainers: string[] = []
let standInUrl = ''
let standInPort = 0

function sh(cmd: string, args: string[], opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv; cwd?: string } = {}) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const c = spawn(cmd, args, { cwd: opts.cwd, env: opts.env })
    let stdout = '', stderr = ''
    c.stdout?.on('data', (d) => { stdout += d })
    c.stderr?.on('data', (d) => { stderr += d })
    const to = opts.timeoutMs ? setTimeout(() => { try { c.kill('SIGKILL') } catch { /* gone */ } }, opts.timeoutMs) : undefined
    c.on('error', (e) => { if (to) clearTimeout(to); resolve({ code: -1, stdout, stderr: (stderr + String(e)).slice(0, 4000) }) })
    c.on('exit', (code) => { if (to) clearTimeout(to); resolve({ code: code ?? -1, stdout, stderr }) })
  })
}

/**
 * Start a long-lived child this script owns. Its tail of output is kept so a startup failure can be
 * reported with evidence: the first version of this function discarded it, and the resulting
 * `storage_unreachable: stand-in exited 1` was exactly the unexplained exit code #258 exists to remove.
 */
/**
 * Captured stdio of the processes this run launched, keyed by an optional label (#335).
 * Needed because `pollJob` is a top-level function: the gateway `child()` handles live in `main`'s scope,
 * so without a registry a failure raised inside the poll cannot quote the very log line that explains it.
 */
export const childLogs = new Map<string, string>()
function labelChild(c: ChildProcess & { __log?: string }, label: string): void {
  childLogs.set(label, '')
  const sync = () => childLogs.set(label, c.__log ?? '')
  c.stdout?.on('data', sync)
  c.stderr?.on('data', sync)
}

function child(cmd: string, args: string[], env: NodeJS.ProcessEnv): ChildProcess & { __log?: string } {
  const c = spawn(cmd, args, { cwd: repo, env }) as ChildProcess & { __log?: string }
  c.__log = ''
  const note = (d: unknown): void => {
    c.__log = `${c.__log ?? ''}${String(d)}`.slice(-8000)
  }
  c.stdout?.on('data', note)
  c.stderr?.on('data', note)
  spawned.push(c)
  return c
}

/**
 * Capture a container's log tail *before* cleanup destroys it, and persist it so a human can read the
 * whole thing. Returns the text that goes into `LoopError.evidence`.
 */
let holdsLock = false

// #318: ownership evidence for the reclaim sweep. `kill -0` alone cannot be trusted across PID
// namespaces (each tool-call sandbox sees its own), so a live owner is established by EITHER signal:
// the pid answering kill -0, or a lock file in var/ naming it. False "alive" costs one refused run;
// false "dead" destroys a live run's engine — the asymmetry the whole issue exists over.
function pidAlive(pid: string): boolean {
  if (!/^\d+$/.test(pid)) return false
  return spawnSync('kill', ['-0', pid], { stdio: 'ignore' }).status === 0
}
function lockNamesPid(pid: string): boolean {
  try {
    for (const f of readdirSync(join(repo, 'var'))) {
      if (!/^loop.*\.lock$/.test(f)) continue
      try { if (readFileSync(join(repo, 'var', f), 'utf8').trim() === pid) return true } catch { /* raced away */ }
    }
  } catch { /* no var/ yet */ }
  return false
}
let evidenceDir = ''
let engineLogTail: ChildProcess | undefined
/**
 * Tee `docker logs -f ENGINE` to `var/loop-evidence/run-<RUN_ID>/engine.log` from engine start (#348).
 *
 * The container is the only copy of the engine's log, and at least three ordinary paths delete containers:
 * the preflight reclaim sweep, a system-wide container cleanup run outside this script (the
 * harness-loop tests forbid this script spawning one, and this comment avoids spelling the command
 * out for the same textual guard), and the round-21 disappearance that was never
 * attributed (the engine was started with `-d` and NO `--rm`, verified — so its corpse should have
 * survived its crash, and something removed it; the cause is unestablished and recorded as such on the
 * issue). Started BEFORE the readiness wait because a failed start's log is the one most worth having.
 */
function startEngineLogTee(since?: string): string {
  const dir = join(EVIDENCE_ROOT, `run-${RUN_ID}`)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'engine.log')
  const fd = openSync(file, 'a')
  // #356: `since` resumes after a container restart. `docker logs -f` exits when the container stops, and
  // this loop stops the engine on purpose (sleep phase) — without a respawn the whole serve stage runs
  // unrecorded on disk, which is what the tee's first production run measured (153 lines, ending at the
  // sleep transition). A bare `-f` respawn would replay the FIRST lifetime into the same append-only file;
  // `--since` the stop moment (minus a margin) keeps the file a timeline, not a palindrome.
  engineLogTail = spawn('docker', ['logs', '-f', ...(since ? ['--since', since] : []), ENGINE], { cwd: repo, stdio: ['ignore', fd, fd] })
  engineLogTail.on('exit', () => { try { closeSync(fd) } catch { /* already closed by the stream end */ } })
  return file
}
const EVIDENCE_ROOT = join(repo, 'var', 'loop-evidence')
/**
 * Engine argv derived from the shipped `saip.yaml` through `renderVllmArgs()`, not assembled here.
 *
 * This script previously hand-built the whole ENGINE_ARGS string — a second definition of the engine
 * contract (#247's pattern, the reason `@latest` had to stop meaning "highest file"). Two consequences
 * made it worse than duplication: the loop could pass while the platform config was broken, and the
 * tool-flag work in #288 proved nothing about the shipped profile because the loop injected its own
 * flags. #294's acceptance items require *the configured deployment* to serve tools, so the loop now
 * renders the same argv the gateway does from the same file.
 */
function engineArgsFromProfile(): string[] {
  const doc = parse(readFileSync(join(repo, 'saip.yaml'), 'utf8')) as {
    model?: { base?: string }
    serving?: { vllm?: { served_model_name?: string } }
  }
  const profileConfig = readServiceProfileConfig(doc as Record<string, unknown>)
  const name = process.env.SAIP_LOOP_PROFILE ?? 'full-loop-12gb'
  const profile = profileConfig.profiles[name]
  if (!profile) {
    throw new LoopError('profile_missing', `saip.yaml declares no profile "${name}"`, 'preflight',
      `available: ${Object.keys(profileConfig.profiles ?? {}).join(', ') || '(none)'}`)
  }
  const served = doc.serving?.vllm?.served_model_name ?? 'saip-instruct'
  // 0.6875 is what this card's measured budget allows (16,384 MiB with ~3 GiB of desktop use); the
  // gateway derives the same number from vram_ceiling_gib, so an override stays possible for other cards.
  const utilization = Number(process.env.SAIP_LOOP_VLLM_UTIL ?? 0.6875)
  try {
    return renderVllmArgs(profile, {
      model: doc.model?.base ?? 'QuantTrio/Qwen3.5-4B-AWQ',
      // Two aliases, as before: the gateway and the engine's own default name.
      servedNames: [served, 'saip-systemone'],
      utilization,
      capability: 8.6,
      host: '0.0.0.0',
      port: 8000,
    })
  } catch (e) {
    // A half-configured profile throws at composition time (#288) — surface that as a named preflight
    // failure instead of a docker error several minutes later.
    throw new LoopError('profile_invalid', `renderVllmArgs refused profile "${name}": ${(e as Error).message}`, 'preflight')
  }
}

let engineRunArgs: string[] = []
let engineRunImage = ''
function engineEvidence(container: string): string {
  if (!evidenceDir) { mkdirSync(EVIDENCE_ROOT, { recursive: true }); evidenceDir = mkdtempSync(join(EVIDENCE_ROOT, 'run-')) }
  const r = spawnSync('docker', ['logs', '--tail', '60', container], { encoding: 'utf8', timeout: 60_000 })
  let text = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim()

  // #255's rule was "capture at failure time, write to disk", because cleanup runs on the failure path and
  // the container is gone by the time anyone reads the message. That rule still left a hole, observed
  // 2026-12-02: when the engine exits *and the container object is gone*, `docker logs` answers
  // `Error response from daemon: No such container: …` — an "evidence" line that explains nothing and,
  // worse, reads like a bug in the loop rather than a fact about the engine. Report what the daemon does
  // know: whether the name exists, and its recorded state if it does.
  if (/No such container/.test(text)) {
    const exists = spawnSync('docker', ['ps', '-aq', '--filter', `name=^${container}$`], { encoding: 'utf8', timeout: 30_000 }).stdout.trim()
    const state = exists
      ? spawnSync('docker', ['inspect', '--format', '{{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}}', container], { encoding: 'utf8', timeout: 30_000 }).stdout.trim()
      : 'absent — no container object remains'
    let replay = ''
    if (engineRunArgs.length) {
      // "Absent with no logs" is honest but still not actionable. Replaying the identical invocation in
      // the foreground makes whatever kills it speak within seconds — entrypoint error, bad flag, missing
      // device — instead of hiding behind a 600 s readiness wait and a deleted container.
      const r2 = spawnSync('docker', ['run', '--rm', ...engineRunArgs, engineRunImage], { encoding: 'utf8', timeout: 40_000 })
      const out = `${r2.stdout ?? ''}${r2.stderr ?? ''}`.trim()
      replay = out ? `\nforeground replay (exit ${r2.status}):\n${out.slice(-1500)}` : `\nforeground replay (exit ${r2.status}): no output`
    }
    text = `container ${container}: ${state}. Its log stream is unavailable, which is itself the finding.` + replay
  }

  const file = join(evidenceDir, `${container}.log`)
  try { writeFileSync(file, text || '(no logs)') } catch { /* evidence must never mask the failure it describes */ }
  return text ? `last 60 log lines (full copy: ${file}):\n${text.slice(-1500)}` : `no logs recorded for ${container} (copy: ${file})`
}


const log = (m: string): void => { process.stderr.write(`[loop] ${m}\n`) }

/** Poll `url` until it answers 2xx, then return; otherwise fail with `failCode`. */
async function waitHttp(url: string, headers: Record<string, string>, ms: number, failCode: string, stage: Stage, lastError: () => string | Promise<string>): Promise<void> {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(url, { headers, signal: AbortSignal.timeout(8000) })
      if (r.ok) return
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 5000))
  }
  throw new LoopError(failCode, `no successful response from ${url} within ${Math.round(ms / 1000)}s`, stage, await lastError())
}

/** GPU probed *inside* the image: the host may expose no /dev/nvidia* while docker works (#235). */
async function gpuProbe(): Promise<string> {
  // #320: check the image exists BEFORE launching from it. When `saip-vllm:v0.31.0` was pruned, the daemon
  // answered this run with an *image* error, and the code reported `gpu_unavailable: no GPU reachable` —
  // sending the operator to debug a driver that was fine. A probe that starts a container cannot
  // distinguish "no device" from "no image" from the exit code alone, so the distinction is established
  // first instead of inferred afterwards. `requireImages()` also runs earlier now; this guard means the
  // claim holds wherever gpuProbe is called.
  if (sh0('docker', ['image', 'inspect', VLLM_IMAGE]) !== 0) {
    throw new LoopError('image_missing', `required image absent: ${VLLM_IMAGE} — build it before running §D`,
      'preflight', 'docker build -f inference/Dockerfile.vllm --build-arg VLLM_VERSION=v0.31.0 -t '
        + `${VLLM_IMAGE} inference  (a plain retag of upstream is not enough: #286)`)
  }
  const r = await sh('docker', ['run', '--rm', '--gpus', 'all', '--entrypoint', 'nvidia-smi', 'saip-vllm:v0.31.0',
    '--query-gpu=name,memory.total', '--format=csv,noheader'], { timeoutMs: 180_000 })
  if (r.code !== 0) {
    throw new LoopError('gpu_unavailable', 'no GPU reachable through `docker run --gpus all`',
      'preflight', (r.stderr || r.stdout).slice(-400))
  }
  return r.stdout.trim()
}

async function requireImages(): Promise<void> {
  for (const img of [VLLM_IMAGE, 'saip-dsh:0.2.2-rc.5', 'saip-axolotl:worker-2026-11-28']) {
    if (sh0('docker', ['image', 'inspect', img]) !== 0) {
      throw new LoopError('image_missing', `required image absent: ${img} — build it before running the loop`, 'preflight')
    }
  }
  // The engine image must be the WRAPPED one (#286). Upstream `vllm/vllm-openai` uses the fixed-form
  // ENTRYPOINT `["vllm","serve"]`, which cannot expand `$ENGINE_ARGS`; a plain retag therefore boots
  // vLLM's DEFAULT model (Qwen3-0.6B) and dies on the read-only cache — surfacing 600 s later as
  // `engine_not_ready` with evidence reading `No such container`, three steps from the cause.
  const ep = await sh('docker', ['image', 'inspect', '--format', '{{json .Config.Entrypoint}}', VLLM_IMAGE], { timeoutMs: 60_000 })
  const entry = ep.stdout.trim()
  // Skipped for an explicitly overridden image: an operator pointing the loop at their own engine build
  // must not be blocked by a wrapper assumption that only holds for the default tag.
  if (!process.env.SAIP_LOOP_VLLM_IMAGE && (ep.code !== 0 || !/saip-vllm-entrypoint/.test(entry))) {
    throw new LoopError('engine_image_mismatch',
      `${VLLM_IMAGE} entrypoint is ${entry || '(unreadable)'} — not the SAIP wrapper, so ENGINE_ARGS would be ignored and vLLM would serve its default model`,
      'preflight',
      'build it: docker build -f inference/Dockerfile.vllm --build-arg VLLM_VERSION=v0.31.0 -t saip-vllm:v0.31.0 . (#286)')
  }

}

/**
 * The credentials that sign storage requests for THIS run — one place, because there were two.
 *
 * The external-storage work surfaced the same bug twice: `baseEnv` was fixed to use the operator's
 * SAIP_R2_* values when a real bucket is configured, while `seedBucket` still built its own provider with
 * `FAKE_ACCESS_KEY`/`FAKE_SECRET_KEY` imported for the stand-in. Against real R2 those credentials are not
 * merely wrong — R2 answered `400 InvalidArgument` rather than 403, so the message pointed at the payload
 * instead of the signer, and the loop reported it as an orchestrator fault (`unhandled_error`). A second
 * construction site is how a fix becomes a partial fix.
 */
function storageCreds(): { accessKeyId: string; secretAccessKey: string } {
  if (process.env.SAIP_LOOP_STORAGE_URL && process.env.SAIP_LOOP_BUCKET) {
    const ak = process.env.SAIP_R2_ACCESS_KEY_ID, sk = process.env.SAIP_R2_SECRET_ACCESS_KEY
    if (!ak || !sk) {
      throw new LoopError('storage_credentials_missing',
        'external storage is configured but SAIP_R2_ACCESS_KEY_ID/SAIP_R2_SECRET_ACCESS_KEY are absent', 'storage')
    }
    return { accessKeyId: ak, secretAccessKey: sk }
  }
  // Stand-in: fake-s3's verifier signs with these constants and ignores the flags it advertises (#265).
  return { accessKeyId: FAKE_ACCESS_KEY, secretAccessKey: FAKE_SECRET_KEY }
}

function sh0(cmd: string, args: string[]): number {
  return spawnSync(cmd, args, { stdio: 'ignore' }).status ?? -1
}

async function http(url: string, init: RequestInit = {}, timeoutMs = 30_000): Promise<{ status: number; body: any }> {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  return { status: r.status, body: await r.json().catch(() => null) }
}
const auth = (): Record<string, string> => ({ authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' })

/** Stop everything this script created. Never a blanket prune: the maintainer's stack is not ours. */
async function cleanup(): Promise<string[]> {
  const notes: string[] = []
  // SAIP_LOOP_KEEP=1 leaves resources in place so the first failing stage can be inspected after the run.
  // Without it a diagnosis like "engine never came up" is unreproducible, because the only witness is gone.
  if (process.env.SAIP_LOOP_KEEP === '1') {
    // This note claimed "all child processes" were kept, and it was false: the gateways are spawned as
    // children of the loop, so they exit when the loop does. Verified on 2026-12-04 — with SAIP_LOOP_KEEP=1
    // the engine container survived (`saip-loop-vllm-mx9mme9s`, port 8733 answering) while nothing was
    // listening on the web or training ports, and the note had told me otherwise. Output must describe
    // reality (#196b): say precisely what survives, because the follow-up work (the quality gate attaching
    // to a served adapter) depends on knowing whether it has to start its own gateway.
    notes.push(`kept ${createdContainers.length} container(s); gateway/training PROCESSES exited with this`
      + ' run (they are children, not detached) — attach to the engine directly or start a gateway yourself')
    return notes
  }
  engineLogTail?.kill() // #348: stop the tee before the container goes; the evidence file stays.
  for (const c of createdContainers) {
    const r = await sh('docker', ['rm', '-f', c], { timeoutMs: 60_000 })
    notes.push(`${c}: ${r.code === 0 ? 'removed' : `already gone (exit ${r.code})`}`)
  }
  // Final sweep, but ONLY when this process was the one holding the lock. Observed while proving the lock
  // works: a second invocation correctly refused to start and then swept the FIRST run's engine anyway —
  // a loser's cleanup is exactly the damage the lock was added to prevent, and no test caught it because
  // every test ran one process at a time. A run that created nothing and holds no lock must touch nothing.
  if (holdsLock) {
    // #318: cleanup deletes only containers THIS run owns (label filter), never the whole prefix — the
    // startup sweep handles orphans on evidence. A run's cleanup reaching into another run's containers
    // is the mutual-destruction bug this issue exists over, in its cleanup costume.
    const sweep = await sh('docker', ['ps', '-aq', '--filter', `name=${PREFIX}-`,
      '--filter', `label=saip.loop.owner=${process.pid}-${RUN_ID}`], { timeoutMs: 60_000 })
    const leftover = sweep.stdout.trim().split('\n').filter(Boolean)
    if (leftover.length) {
      await sh('docker', ['rm', '-f', ...leftover], { timeoutMs: 120_000 })
      notes.push(`swept ${leftover.length} of this run's leftover container(s) (owner-label scoped)`)
    }
  } else {
    notes.push('sweep skipped: this process never held the lock, so the prefix belongs to someone else')
  }
  for (const p of spawned) {
    try { p.kill('SIGTERM') } catch { /* exited */ }
  }
  // Give children a moment, then hard-kill stragglers so the loop cannot leave orphans.
  await new Promise((r) => setTimeout(r, 2000))
  for (const p of spawned) {
    if (p.exitCode === null) { try { p.kill('SIGKILL') } catch { /* exited */ } }
  }
  // Sessions the loop wrote live in the harness volume; leave them unless explicitly asked.
  if (process.env.SAIP_LOOP_RESET_VOLUME === '1') {
    await sh('docker', ['volume', 'rm', 'saip-dsh-home'], { timeoutMs: 60_000 })
    notes.push('volume saip-dsh-home: removed (SAIP_LOOP_RESET_VOLUME=1)')
  }
  if (holdsLock) { try { rmSync(join(repo, 'var', 'loop.lock'), { force: true }) } catch { /* unlocked */ } }
  return notes
}

/** Run a dsh headless session and return its session id + answer text + whether a request landed. */
async function harnessRun(label: Stage, stage: Stage, outDir: string): Promise<{ session: string; answer: string; seconds: number; exit: number; engineHits: number; archive: string }> {
  mkdirSync(outDir, { recursive: true })
  void stage
  const t0 = Date.now()
  // Credentials must be passed with `-e`: spawn's `env` reaches the `docker` client, not the container,
  // and the run failed with `MISSING_CREDENTIAL: ... resolves SAIP_GATEWAY_TOKEN, which is not set` until
  // this was fixed. The repo is mounted read-only exactly as harness/docker-compose.yml does it.
  const r = await sh('docker', ['run', '--rm',
    '-v', 'saip-dsh-home:/root/.dsh', '-v', `${repo}:/workspace:ro`,
    '-e', 'HOST_IP=host.docker.internal',
    '-e', `SAIP_GATEWAY_URL=http://host.docker.internal:${WEB_PORT}/v1`,
    '-e', `SAIP_GATEWAY_TOKEN=${TOKEN}`,
    // #479: pass the task through the environment, never through a shell string. The default task has
    // backticked commands; interpolating JSON.stringify(TASK) into `sh -c` let the container's shell
    // execute those backticks before DSH started, replacing the command with its output.
    '-e', `SAIP_LOOP_DSH_TASK=${TASK}`,
    '--add-host', 'host.docker.internal:host-gateway',
    // Keep the image's entrypoint. `saip-dsh-boot.sh` is what copies the image's profile over a stale
    // volume copy (#256); replacing it with `sh` would run an empty volume's nonexistent profile and fail
    // as a silent no-request hang, which is the exact bug that cost #255 its first diagnosis.
    '-v', `${outDir}:/out`,
    // #324 / objective item 4: make dsh dial the leg this run actually trains.
    // `harness/profile/cordis.patch.yml` declares the public `engineer` profile; the generated patch
    // swaps its default model and declared model id to the leg under test. `saip-dsh-boot.sh` copies
    // /opt/saip/profile over the volume at every start, so binding the patch over that source is the
    // supported override. Only mounted when the leg differs from `engineer`.
    ...(ADAPTER !== 'engineer' ? ['-v', `${profilePatchPath}:/opt/saip/profile/cordis.patch.yml:ro`] : []),
    'saip-dsh:0.2.2-rc.5', 'sh', '-c',
    // The archive is copied to the bind-mounted /out IN THIS SAME container: a later `docker cp` from a
    // `--rm` run has nothing to copy from, and starting a second container to find the newest archive is
    // both racy and exactly what produced `ENOENT .loop-run1.zst` here — the copy silently failed (`void cp`
    // discarded it) and the failure surfaced later as an unrelated-looking missing-file error.
    // Failing loudly if the copy does not happen is the point.
    `umask 022; cd /workspace && timeout 600 dsh --profile saip headless --json "$SAIP_LOOP_DSH_TASK"; rc=$?; `
    + `src=$(find /root/.dsh/sessions -name 'session.v4.jsonl.zstd' -printf '%T@ %p\n' | sort -nr | head -1 | cut -d' ' -f2); `
    + `if [ -n "$src" ]; then cp "$src" /out/${label}.zst && chmod 0644 /out/${label}.zst && echo "ARCHIVE_COPIED $src"; else echo 'ARCHIVE_MISSING'; fi; `
    + `exit $rc`],
  { timeoutMs: 660_000, env: { ...process.env } })
  const out = r.stdout + r.stderr
  const archive = join(outDir, `${label}.zst`)
  // #240's trap in a new place: the harness container writes as an unmapped uid, so the copy landed
  // `nobody:nogroup 0600` and the host's read hit EACCES — which surfaced as an unhandled error rather
  // than a diagnosis. Checked explicitly, because "the file exists" is not "the file is readable".
  if (existsSync(archive)) {
    try { readFileSync(archive) } catch (e) {
      throw new LoopError('archive_unreadable',
        `${label}: the session archive exists at ${archive} but this process cannot read it (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}) — the container wrote it under an unmapped uid`,
        stage, `chmod 0644 inside the container is the remedy; owner is $(stat -c '%U:%G %a' ${archive} 2>/dev/null || echo unknown)`)
    }
  }
  if (!existsSync(archive)) {
    throw new LoopError('empty_export', `${label}: the harness session produced no retrievable archive at ${archive}`,
      stage, `dsh exit ${r.code}; output tail: ${out.slice(-300)}`)
  }
  if (r.code === -1 || /timeout/i.test(out) && !out.includes('"type":"final"')) {
    throw new LoopError('harness_timeout', `dsh headless did not complete for ${label}`, stage, out.slice(-400))
  }
  const session = /"sessionId":"(session-[0-9a-f-]+)"/.exec(out)?.[1]
  if (!session) throw new LoopError('harness_no_request', `no session id in ${label} output — the harness never reached the gateway`, stage, out.slice(-400))
  const logs = await sh('docker', ['logs', ENGINE, '--since', '12m'], { timeoutMs: 60_000 })
  const engineHits = (logs.stdout.match(/POST \/v1\/chat\/completions HTTP\/1\.1" 200/g) ?? []).length
  if (engineHits === 0) {
    throw new LoopError('harness_no_request', `${label}: the harness produced a session but the engine logged no completion`, stage, out.slice(-400))
  }
  // #479: the exported archive is the transcript of record; stdout is only the process's JSON event
  // stream. Recompute the answer from the decoded archive so the report can never diverge from what the
  // session actually recorded (the old stdout regex was the loop's own in-memory tally).
  const decodedArchive = decodeZstdFrames(readFileSync(archive))
  if (!decodedArchive.ok) {
    throw new LoopError('empty_export', `${label}: cannot decode the exported session archive: ${decodedArchive.error}`, stage)
  }
  const answer = finalAssistantAnswer(parseArchivedEvents(decodedArchive.text))
  // "answered" must mean the transcript says it completed AND produced content. Observed here: five
  // `llm/retry` events with `EMPTY_RESPONSE`, `usage: 0 tokens`, and my log still printed
  // "run1 session b1ae528e answered in 18s" — a success line over an empty generation, which is the exact
  // shape #239 (dropped tools) and #244 (inert compiler) were about. The final event's reason is the
  // harness's own verdict, so it is the thing to trust.
  const finalLine = out.split('\n').filter((l) => l.includes('"type":"final"')).at(-1) ?? ''
  if (!finalLine.includes('\"kind\":\"completed\"')) {
    throw new LoopError('harness_incomplete',
      `${label}: the session did not end in a completed turn`, stage,
      `final: ${finalLine.slice(0, 300) || '(no final event)'} | retries: ${(out.match(/"type":"llm\/retry"/g) ?? []).length}`)
  }
  if (answer.replace(/[\\s]/g, '').length === 0) {
    throw new LoopError('harness_empty_response', `${label}: the turn completed but the model produced no text`, stage, finalLine.slice(0, 300))
  }
  const toolEvents = (out.match(/"type":"tool/g) ?? []).length
  writeFileSync(join(repo, `.loop-${label}.json`), JSON.stringify({ session, answer, toolEvents, seconds: Math.round((Date.now() - t0) / 1000) }, null, 2))
  return { session, answer, seconds: Math.round((Date.now() - t0) / 1000), exit: r.code, engineHits, archive }
}

async function main(): Promise<void> {
  if (process.argv.includes('--plan')) {
    process.stdout.write(planText())
    return
  }

  // ── preflight ─────────────────────────────────────────────────────────────────────────────
  // One run at a time. The prefix sweep below is deliberately aggressive about `saip-loop-` resources,
  // so two concurrent runs destroy each other's engine mid-flight — which is exactly what happened while
  // chasing a flaky `engine_not_ready`: the "missing container" in the evidence was the other run's
  // cleanup, not a vLLM failure. A lock turns that into an honest refusal instead of a misleading timeout.
  // var/ is gitignored, so on a fresh checkout (CI) it does not exist: writing the lock there threw
  // ENOENT *before* any named stage could run, and the run reported `unhandled_error` where it should
  // report `gpu_unavailable`. Creating the directory first is the fix; asserting "not unhandled" below is
  // what keeps this from regressing into a mystery.
  mkdirSync(join(repo, 'var'), { recursive: true })
  // Override exists for one reason: the test suite spawns real invocations, and a concurrent operator run
  // holding `var/loop.lock` made those cases fail with `already_running` — a correct lock, an incorrect
  // test. Isolation belongs in the test (which now points at its own path), not in weakening the guard.
  const lock = process.env.SAIP_LOOP_LOCK ?? join(repo, 'var', 'loop.lock')
  if (existsSync(lock)) {
    const holder = readFileSync(lock, 'utf8').trim()
    // `kill -0` cannot be trusted as the only signal: each tool call here runs in its own PID namespace,
    // so a holder pid from another sandbox may look dead (and it did report `pid 23`). Erring toward
    // "alive" is the cheap direction — a refused run costs one retry, a false "stale" verdict lets two
    // runs destroy each other, which is the bug the lock exists to prevent. Port preflight below is the
    // backstop when a lock is genuinely orphaned, because two runs cannot bind the same ports.
    const alive = spawnSync('kill', ['-0', holder], { stdio: 'ignore' }).status === 0
    const fresh = existsSync(lock) && Date.now() - statSync(lock).mtimeMs < 3_600_000
    // #318: SAIP_LOOP_FORCE=1 is the documented override — used only after confirming no loop is alive
    // (`docker ps --filter name=saip-loop-`); the lock protects the neighbour, not the retry.
    if ((alive || fresh) && process.env.SAIP_LOOP_FORCE !== '1') {
      throw new LoopError('already_running',
        `another harness-loop run holds the lock (pid ${holder}, lock age ${Math.round((Date.now() - statSync(lock).mtimeMs) / 1000)}s) — two runs sweep each other's containers`,
        'preflight',
        `if no loop is running, remove ${lock} or pass SAIP_LOOP_FORCE=1; ports ${ENGINE_PORT}/${WEB_PORT}/${TRAIN_PORT} are checked independently`)
    }
    try { rmSync(lock, { force: true }) } catch { /* stale */ }
  }
  writeFileSync(lock, String(process.pid))
  holdsLock = true

  // Reclaim orphans under our own prefix — on EVIDENCE, not on the prefix alone (#318). An earlier
  // sweep rm -f'd every `saip-loop-*` match, so a second concurrent run destroyed the first run's
  // engine; three objective items were measured under that mutual destruction. The prefix now only
  // bounds the CANDIDATES. Each one is inspected, and destroyed only when it is provably an orphan:
  // exited, started longer ago than SAIP_LOOP_STALE_HOURS (default 2 — longer than a sleep phase),
  // and no live owner pid (kill -0 OR a var/loop*.lock naming it). A RUNNING container is never
  // destroyed: if it binds a port this run needs, the run refuses with already_running instead;
  // otherwise it is kept and named, because leftover garbage is strictly cheaper than a destroyed
  // neighbour. SAIP_LOOP_FORCE=1 overrides all of it, deliberately and visibly.
  const stale = await sh('docker', ['ps', '-aq', '--filter', `name=${PREFIX}-`], { timeoutMs: 60_000 })
  const staleIds = stale.stdout.trim().split('\n').filter(Boolean)
  if (staleIds.length) {
    const FORCE_SWEEP = process.env.SAIP_LOOP_FORCE === '1'
    const STALE_MS = Number(process.env.SAIP_LOOP_STALE_HOURS ?? 2) * 3_600_000
    const myOwner = `${process.pid}-${RUN_ID}`
    const ourPorts = [String(ENGINE_PORT), String(WEB_PORT), String(TRAIN_PORT)]
    // #348: preserve each reclaimed container's log first — an interrupted run's log is the evidence
    // about WHY, and a reclaimed container had no tee of its own.
    const reclaimedDir = join(EVIDENCE_ROOT, 'reclaimed')
    const preserveLog = async (id: string) => {
      mkdirSync(reclaimedDir, { recursive: true })
      const prior = await sh('docker', ['logs', '--tail', '5000', id], { timeoutMs: 60_000 })
      try { writeFileSync(join(reclaimedDir, `${id}.log`), `${prior.stdout ?? ''}${prior.stderr ?? ''}`) } catch { /* best effort */ }
    }
    const rmIds: string[] = []
    for (const id of staleIds) {
      const insp = await sh('docker', ['inspect', id], { timeoutMs: 30_000 })
      let info: any
      try { info = JSON.parse(insp.stdout)[0] } catch { info = undefined }
      if (!info) { log(`keeping ${id}: docker inspect unreadable — no evidence, no destruction (#318)`); continue }
      const name = String(info.Name ?? id).replace(/^\//, '')
      const owner: string | undefined = info.Config?.Labels?.['saip.loop.owner']
      const running = Boolean(info.State?.Running)
      const startedMs = info.State?.StartedAt ? Date.parse(info.State.StartedAt) : NaN
      const ageH = Number.isFinite(startedMs) ? ((Date.now() - startedMs) / 3_600_000).toFixed(1) : '?'
      const hostPorts: string[] = Object.values<any[]>(info.HostConfig?.PortBindings ?? {})
        .flat().map((b: any) => String(b?.HostPort ?? '')).filter(Boolean)
      if (owner === myOwner || FORCE_SWEEP) {
        await preserveLog(id); rmIds.push(id)
        continue
      }
      if (running) {
        const clash = hostPorts.filter((pp) => ourPorts.includes(pp))
        if (clash.length) {
          throw new LoopError('already_running',
            `container ${name} is RUNNING (owner ${owner ?? 'unlabeled'}, started ${ageH}h ago) and binds port(s) `
            + `${clash.join(', ')} which this run needs — refusing to destroy what may be a live run`,
            'preflight',
            `confirm no loop is alive (docker ps --filter name=${PREFIX}-), let it finish, or pass SAIP_LOOP_FORCE=1 to reclaim anyway`)
        }
        log(`keeping ${name}: running under owner ${owner ?? 'unlabeled'} on other ports — not ours to destroy (#318)`)
        continue
      }
      const ownerPid = owner?.split('-')[0] ?? ''
      const ownerLive = Boolean(ownerPid) && (pidAlive(ownerPid) || lockNamesPid(ownerPid))
      const oldEnough = Number.isFinite(startedMs) && Date.now() - startedMs > STALE_MS
      if (oldEnough && !ownerLive) {
        await preserveLog(id); rmIds.push(id)
      } else {
        log(`keeping exited ${name}: ${!oldEnough
          ? `started ${ageH}h ago, inside the ${Math.round(STALE_MS / 3_600_000)}h staleness window — it may be a live run's sleep phase`
          : `owner pid ${ownerPid} still alive`} (#318)`)
      }
    }
    if (rmIds.length) {
      log(`reclaiming ${rmIds.length} orphaned ${PREFIX}- container(s) on evidence${FORCE_SWEEP ? ' (SAIP_LOOP_FORCE=1)' : ': exited, stale, no live owner'}`)
      await sh('docker', ['rm', '-f', ...rmIds], { timeoutMs: 120_000 })
    }
  }

  // Ports first: a leftover listener makes the engine's `-p` bind fail, and until #255 that surfaced as
  // `engine_not_ready` after 420 seconds of waiting — the worst possible diagnostic, because the actual
  // cause is visible in a millisecond. Naming it now costs one bind attempt each.
  if (PROFILE_PORT && Number.isFinite(PROFILE_PORT) && WEB_PORT !== PROFILE_PORT) {
    throw new LoopError('profile_port_mismatch',
      `the harness profile dials host.docker.internal:${PROFILE_PORT} but this run serves the gateway on ${WEB_PORT}`,
      'preflight',
      `harness/profile/cordis.patch.yml bakes the baseURL, so SAIP_GATEWAY_URL cannot override it; unset SAIP_LOOP_WEB_PORT or rebuild the profile`)
  }
  if (!PROFILE_PORT) {
    throw new LoopError('profile_port_missing', 'could not read the gateway port from harness/profile/cordis.patch.yml', 'preflight')
  }
  for (const [label, port] of [['engine', ENGINE_PORT], ['gateway', WEB_PORT], ['training', TRAIN_PORT]] as const) {
    const free = await sh('node', ['-e', `const n=require('net');const s=n.createServer();s.once('error',()=>{process.exit(3)});s.listen(${port},'127.0.0.1',()=>{s.close(()=>process.exit(0))})`], { timeoutMs: 30_000 })
    if (free.code === 3) {
      throw new LoopError('port_conflict',
        `port ${port} is already in use (${label}); a loop run cannot bind it, and the resulting failure would otherwise look like a slow engine`,
        'preflight', `free port ${port} or set SAIP_LOOP_${label === 'engine' ? 'ENGINE' : label === 'gateway' ? 'WEB' : 'TRAIN'}_PORT` + ` to another value; also check docker ps --filter name=${PREFIX}- for a surviving loop container`)
    }
  }

  // #320: images first, then the device. `gpuProbe()` launches a container from VLLM_IMAGE, so when that
  // image is absent the only honest finding is `image_missing` — and `requireImages()` is the check that
  // says so, with the build command. Running it after the probe meant the loop always reported
  // `gpu_unavailable` for a pruned image.
  await requireImages()
  const gpu = await gpuProbe()
  for (const d of [join(repo, 'var/model-cache'), join(repo, 'var/adapter-cache'), join(repo, 'var/training-data'), join(repo, 'var/adapter-output')]) mkdirSync(d, { recursive: true })
  const seedSrc = newestAdapter()
  if (!seedSrc) throw new LoopError('image_missing', `no promoted adapter on disk to seed ${ADAPTER}@1 (expected under var/adapter-output/*/adapter_model.safetensors)`, 'preflight')
  log(`preflight ok · gpu ${gpu} · seed ${seedSrc.split('/').at(-2)}`)

  // ── storage ───────────────────────────────────────────────────────────────────────────────
  // External durable storage (#198). With SAIP_LOOP_STORAGE_URL + SAIP_LOOP_BUCKET (+ the R2 credential
  // names the gateways already read), the iteration runs against a real bucket, so promotion, dataset
  // export and job records are the bytes a cloud deployment keeps — which is what §C's durability claim
  // requires and the in-memory stand-in can never supply. Labeled on every run, because a reader who has
  // to open this file to learn which tier produced a report is reading a report that proves less than it
  // appears to.
  const externalUrl = process.env.SAIP_LOOP_STORAGE_URL
  const externalBucket = process.env.SAIP_LOOP_BUCKET
  const external = Boolean(externalUrl && externalBucket)
  if (external && !process.env.SAIP_R2_ACCESS_KEY_ID) {
    throw new LoopError('storage_credentials_missing',
      'SAIP_LOOP_STORAGE_URL is set but no SAIP_R2_ACCESS_KEY_ID/SECRET is in the environment', 'storage')
  }
  const standIn = external
    // Nothing is spawned: the bucket outlives this process by construction, which is the whole point.
    ? ({ kill: () => undefined, stdout: null, on: () => undefined, pid: 0 } as never)
    : child(join(repo, 'training/node_modules/.bin/tsx'), [join(repo, 'training/scripts/serve-s3.ts'),
      '--bucket', LOOP_BUCKET],
    { ...process.env })
  const standOut = external ? '' : await new Promise<string>((resolve, reject) => {
    const to = setTimeout(() => reject(new LoopError('storage_unreachable', 'the S3 stand-in never reported an endpoint', 'storage')), 60_000)
    standIn.stdout?.on('data', (d) => { const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(String(d)); if (m) { clearTimeout(to); resolve(m[1]) } })
    standIn.on('exit', (c) => { if (c !== 0) { clearTimeout(to); reject(new LoopError('storage_unreachable', `stand-in exited ${c}`, 'storage', (standIn.__log ?? '(no output)').slice(-400))) } })
  })
  standInPort = external ? 0 : Number(standOut)
  standInUrl = external ? externalUrl! : `http://127.0.0.1:${standInPort}`
  if (external) {
    // Verify the bucket with the operation the run actually depends on, before a GPU allocation and two
    // harness sessions ride on it. The first external attempt accepted an endpoint whose bucket returns 403
    // on every write (`ai-model-storage`), ran for minutes, and failed at seeding — the same shape as the
    // stopped-worker case (#255): an expensive discovery of a condition checkable in one request.
    const probe = new R2StorageProvider({
      endpoint: standInUrl, bucket: LOOP_BUCKET,
      ...storageCreds(),
    })
    try {
      await probe.list('saip-loop-probe/')
    } catch (e) {
      const msg = String((e as Error).message)
      throw new LoopError(/403|AccessDenied|SignatureDoesNotMatch/.test(msg) ? 'storage_unauthorized' : 'storage_unreachable',
        `the external bucket "${LOOP_BUCKET}" is not usable: ${msg.slice(0, 150)}`, 'storage',
        'a 403 means no grant for THIS bucket name. Note that S3-shaped APIs answer 403 rather than 404 for buckets the caller cannot see, so this cannot distinguish a missing bucket from an ungranted one (#284) — verify the name with the operator rather than guessing. A bucket confirmed working on 2026-12-02: saip-test')
    }
    log(`external storage verified: LIST on ${LOOP_BUCKET} succeeded`)
  }
  // The credentials are imported from `@saip/shared`, not invented here, because fake-s3's verifier signs
  // with the hardcoded `FAKE_SECRET_KEY` and ignores the `--access-key-id/--secret-access-key` flags it
  // advertises (#265). Making up a pair produced a 403 that looked like a client bug; the flags are the
  // lie, and until they are honored the only working pair is the constant one.
  // The training gateway POSTs jobs to the axolotl worker; if it is not running the job fails as
  // `training_failed: axolotl exited 1` after a full engine start and a real dsh session — discovered here
  // when a stopped worker cost a complete run. Checked up front, and NOT started or stopped by us:
  // `axolotl-worker` is the maintainer's container, so #255's ownership rule forbids touching it.
  const worker = await sh('docker', ['inspect', '-f', '{{.State.Running}}', WORKER], { timeoutMs: 60_000 })
  if (worker.stdout.trim() !== 'true') {
    throw new LoopError('worker_unavailable',
      `the axolotl worker container "${WORKER}" is not running, so no job can execute`,
      'preflight',
      `start it with: docker compose -f training/docker-compose.yml up -d (the loop deliberately does not start or stop it — that container belongs to the operator)`)
  }
  log('axolotl worker running (operator-owned; this run will not start or stop it)')
  log(external
    ? `storage ${standInUrl} bucket ${LOOP_BUCKET} · EXTERNAL DURABLE tier — this run can support §C`
    : `storage stand-in ${standInUrl} (in-memory; NOT the §C durability tier)`)

  // ── engine ────────────────────────────────────────────────────────────────────────────────
  engineRunArgs = [
    '--gpus', 'all',
    '-v', `${join(repo, 'var/model-cache')}:/models:ro`, '-v', `${join(repo, 'var/adapter-cache')}:/adapters`,
    '-p', `${ENGINE_PORT}:8000`,
    '-e', 'VLLM_ALLOW_RUNTIME_LORA_UPDATING=True', '-e', 'HF_HOME=/models', '-e', 'HOME=/tmp', '-e', 'TMPDIR=/tmp',
    '-e', `ENGINE_ARGS=${engineArgsFromProfile().join(' ')}`,
  ]
  engineRunImage = process.env.SAIP_LOOP_VLLM_IMAGE ?? 'saip-vllm:v0.31.0'
  // #318: ownership travels WITH the container, so a later sweep can answer "whose is this?" without
  // PID-namespace luck — the label is the evidence the reclaim rules consume.
  const started = await sh('docker', ['run', '-d', '--name', ENGINE, '--label', `saip.loop.owner=${process.pid}-${RUN_ID}`, ...engineRunArgs, engineRunImage], { timeoutMs: 200_000 })
  if (started.code !== 0) throw new LoopError('engine_not_ready', 'vLLM container failed to start', 'engine', (started.stderr || started.stdout).slice(-400))
  createdContainers.push(ENGINE)
  const engineLogFile = startEngineLogTee()
  log(`engine log tee → ${engineLogFile.replace(repo + '/', '')}`)
  await waitHttp(`http://127.0.0.1:${ENGINE_PORT}/v1/models`, {}, 600_000, 'engine_not_ready', 'engine',
    // Not "see `docker logs <name>`": cleanup runs on the failure path and the container is gone by the
    // time anyone reads the error, which turned an actionable tail into an instruction to inspect
    // something that no longer existed. Capture now, and write it to disk. Measured warm start here is
    // ~235s, so a 420s budget failing means a real cause worth reading.
    () => engineEvidence(ENGINE))
  log('engine ready')

  // Seed ${ADAPTER}@1 from a real §B artifact so the loop starts on a genuine promoted adapter.
  // Named, because an unguarded throw here surfaces as `unhandled_error` and blames the orchestrator for
  // a storage-server rejection — the exact confusion #284 records for wrong-bucket 403s.
  try {
    await seedBucket(seedSrc)
  } catch (e) {
    if (e instanceof LoopError) throw e
    throw new LoopError('seed_failed', `seeding ${ADAPTER}@1 into ${LOOP_BUCKET} failed: ${String((e as Error).message).slice(0, 220)}`, 'storage',
      'a 400 InvalidArgument from R2 on a large PUT means the request is missing a header R2 requires but fake-s3 does not (#284-tier difference between the storage tiers)')
  }
  log(`seeded ${SEEDED.join(', ')}`)

  // ── gateways ──────────────────────────────────────────────────────────────────────────────
  const cfgPath = writeLoopConfig()
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    SAIP_R2_ENDPOINT: standInUrl, SAIP_R2_BUCKET: LOOP_BUCKET,
    // The fake pair is only correct for the stand-in, whose verifier ignores the flags it advertises
    // (#265). Under external storage these constants would have signed every request with test keys
    // against a real bucket — a 403 that reads like an operator credential problem. This bug was latent
    // because the first external attempt died at the GPU preflight, before reaching this line.
    SAIP_R2_ACCESS_KEY_ID: storageCreds().accessKeyId,
    SAIP_R2_SECRET_ACCESS_KEY: storageCreds().secretAccessKey,
    SAIP_CONFIG: cfgPath, SAIP_LOOP_TOKEN: TOKEN, SAIP_LOOP_SHA: LAUNCH_SHA,
    SAIP_ENV_FILE: '/nope/loop.env', SAIP_SECRETS_FILE: '/nope/loop.json',
    SAIP_EXTENSIONS_DIR: join(repo, '.saip', 'extensions'),
  }
  const web = child('node', [join(repo, 'inference/dist/index.js')], {
    ...baseEnv, SAIP_INFERENCE_PORT: String(WEB_PORT), SAIP_VLLM_BASE_URL: `http://127.0.0.1:${ENGINE_PORT}/v1`,
    SAIP_ADAPTER_CACHE_DIR: join(repo, 'var/adapter-cache'), SAIP_ADAPTER_ENGINE_DIR: '/adapters',
  })
  const train = child('node', [join(repo, 'training/dist/index.js')], {
    ...baseEnv, SAIP_TRAINING_RUN: '1', SAIP_TRAINING_PORT: String(TRAIN_PORT),
    SAIP_TRAINING_DATA_DIR: join(repo, 'var/training-data'), SAIP_ADAPTER_OUTPUT_DIR: join(repo, 'var/adapter-output'),
    CONTAINER_NAME: WORKER,
    // #474: the loop owns the single card for this iteration. The gateway's production default would run
    // the dirty-profile automation tick every 60 s; the feedback records posted for this loop mark the
    // shared sessions/feedback collections dirty, so that tick enqueues other leg jobs (observed as
    // train-...-6ntg / -720q) that begin using the GPU just as the engine is restarted. Keep the
    // ephemeral loop gateway deterministic: only the loop's own job trains; profile orchestration has
    // its own tests and its own runs.
    SAIP_PROFILE_AUTOMATION_INTERVAL_MS: '0',
  })
  labelChild(web, 'inference')
  labelChild(train, 'training')
  await waitHttp(`http://127.0.0.1:${WEB_PORT}/v1/models`, { authorization: `Bearer ${TOKEN}` }, 120_000, 'gateway_not_ready', 'gateways',
    () => `inference gateway output: ${(web.__log ?? '(none)').slice(-400)}`)
  await waitHttp(`http://127.0.0.1:${TRAIN_PORT}/v1/learning/strategies`, { authorization: `Bearer ${TOKEN}` }, 120_000, 'gateway_not_ready', 'gateways',
    () => `training gateway output: ${(train.__log ?? '(none)').slice(-400)}`)
  log('both gateways ready')

  // Readiness is not the same as authorisation, and conflating them cost a full run: `waitHttp` asks
  // `/v1/models`, which is deliberately unauthenticated, so a gateway whose bearer token nobody could use
  // still reports "ready" and the failure only surfaces minutes later as a 401 from inside the harness
  // transcript — a place where it looks like the harness misbehaving. Assert the credential works, and
  // assert the guard is actually on. Both directions, the way #238's dead control and #249's filtered CI
  // checks taught: a green test that cannot fail is not evidence.
  const chatProbe = await http(`http://127.0.0.1:${WEB_PORT}/v1/chat/completions`, {
    method: 'POST', headers: auth(),
    body: JSON.stringify({ model: ADAPTER, messages: [{ role: 'user', content: 'probe' }], max_tokens: 1 }),
  })
  if (chatProbe.status === 401) {
    throw new LoopError('gateway_auth',
      `the gateway rejects the token this run generated (${chatProbe.status}): the bearer value and \`security.api_tokens[].token_secret\` in ${cfgPath} must agree`,
      'gateways', `SAIP_LOOP_TOKEN is set for the gateway process and passed to the harness as SAIP_GATEWAY_TOKEN; a 401 here means one side lost it`)
  }
  // Deliberately NOT an allow-list of statuses. A 503 here (`backend_unavailable`, engine unreachable)
  // passed through this check as if it were an authentication problem, sending me chasing token plumbing
  // for two runs. The probe asks one question — is my credential accepted? — and only a 401/403 answers it.
  // Everything else means the guard let us through and some *other* subsystem has a problem, which the
  // engine and adapter stages report in their own words.
  // A 404 here means the deployment cannot serve the model the harness is about to ask for — reproduced on
  // 2026-12-01: with an unseeded bucket the gateway answers `404 resolution_failed`, pi-ai records that as
  // an EMPTY_RESPONSE, the harness retries five times, and the session archive ends up with attempts and no
  // settled answer (#255, #271). Spending two harness runs and a training job to discover that is the
  // expensive way to learn the bucket was empty; one request here is the cheap way.
  if (chatProbe.status === 404) {
    throw new LoopError('model_unresolvable',
      'the gateway has no promoted version of the adapter the loop is about to train against',
      'gateways',
      `seed ${ADAPTER}@1 into ${standInUrl} first; the 404 body was ${JSON.stringify(chatProbe.body).slice(0, 200)}`)
  }
  if (chatProbe.status === 502 || chatProbe.status === 503) {
    throw new LoopError('adapter_load_failed',
      `the gateway could not load ${ADAPTER} into the engine (${chatProbe.status}) — the engine is up, so this is materialisation or registration, not connectivity`,
      'gateways', JSON.stringify(chatProbe.body).slice(0, 250))
  }
  if (chatProbe.status === 403) {
    throw new LoopError('gateway_forbidden', `the gateway refused an authenticated request with 403: ${JSON.stringify(chatProbe.body).slice(0, 200)}`, 'gateways')
  }
  const anonProbe = await http(`http://127.0.0.1:${WEB_PORT}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: ADAPTER, messages: [{ role: 'user', content: 'probe' }] }),
  })
  if (anonProbe.status !== 401) {
    throw new LoopError('gateway_auth',
      `the gateway answered ${anonProbe.status} to an UNAUTHENTICATED request — the bearer guard is off, so this run would be measuring an open endpoint`,
      'gateways')
  }
  log('gateway auth verified in both directions')

  // #314: prove WHICH build answered before any work is queued. Each gateway's /health echoes the
  // launch SHA it was given; a mismatch (or silence) means the process answering is not the child
  // this tree started — its behavior cannot be attributed to this code, so nothing may be queued.
  if (LAUNCH_SHA) {
    for (const [label, port] of [['inference', WEB_PORT], ['training', TRAIN_PORT]] as const) {
      const h = await http(`http://127.0.0.1:${port}/health`)
      const build = (h.body as { build?: string | null } | null)?.build ?? null
      if (build !== LAUNCH_SHA) {
        throw new LoopError('build_provenance',
          `the ${label} gateway reports build "${build ?? '(none)'}" but this run launched from ${LAUNCH_SHA}`
          + ' — the process answering is not the one this tree started; a stale gateway passes every'
          + ' liveness check while serving old behavior',
          'gateways',
          `identify whatever answers on ${port} (ss -tlnp | grep ${port}), stop it, and rerun`)
      }
    }
    provenanceVerified = true
    log(`build provenance verified: both gateways answer ${LAUNCH_SHA}`)
  } else {
    log('WARNING: build provenance UNVERIFIED — no SAIP_LOOP_SHA and git could not answer (#314)')
  }

  // ── run 1 ─────────────────────────────────────────────────────────────────────────────────
  const sessionsDir = join(repo, 'var', 'loop-sessions')
  if (ADAPTER !== 'engineer') ensureProfilePatch()
  const before1 = await harnessRun('run1', 'run1', sessionsDir)
  log(`harness default model = ${ADAPTER}${ADAPTER !== 'engineer' ? ' (profile patch generated)' : ''}`)
  log(`run1 session ${before1.session.slice(8, 16)} answered in ${before1.seconds}s`)

  // ── export ────────────────────────────────────────────────────────────────────────────────
  const pair = await buildPair(before1.archive)
  const exp = await sh(process.execPath, [join(repo, 'cli/dist/bin.js'), 'bridge', 'dsh', before1.archive, ADAPTER,
    '--url', `http://127.0.0.1:${WEB_PORT}`, '--token-secret', 'SAIP_LOOP_TOKEN', '--corrections', pair, '--json'],
  { timeoutMs: 180_000, env: { ...baseEnv } })
  const rec = parseBridge(exp.stdout + exp.stderr)
  if (!rec?.sessionId) throw new LoopError('empty_export', `bridge produced no session: ${(exp.stdout + exp.stderr).slice(-400)}`, 'export')
  // #329: an errored harness turn leaves a truncated archive that is otherwise indistinguishable from a
  // finished one. The loop trains on this data, so it must stop rather than manufacture a training signal
  // from a turn that never completed — the same "artifact describes something that did not happen" family
  // as #196b and #247.
  if (rec.incomplete === true) {
    throw new LoopError('export_incomplete',
      `the session ended with terminal kind "${rec.terminal?.kind}"`
      + (rec.terminal?.message ? ` (${rec.terminal.message})` : '')
      + ` — exporting it would train on a partial turn. This is the dsh-side failure recorded in #329;`
      + ' a shorter or tool-free SAIP_LOOP_TASK avoids it while that is investigated.',
      'export', (exp.stdout + exp.stderr).slice(-400))
  }

  log(`exported ${rec.messages} messages → ${rec.sessionId}, ${rec.feedback} feedback records`)

  // ── knowledge: upload a document through the API (objective item 2, #317) ──────────────────
  // A knowledge_embedding job resolves a `documents` scope, and the bucket starts empty on a fresh
  // checkout — so without an upload the job is refused at `422 empty_scope`. That refusal is correct, but
  // it means the loop could never produce #317's hardware evidence. The content is generated from real
  // repository source rather than embedded, so the corpus is never a fixture and it changes when the code
  // does. Only runs when the selected strategy is knowledge_embedding, leaving the documented §D run
  // untouched.
  if (STRATEGY === 'knowledge_embedding') {
    const docPath = join(repo, 'training', 'src', 'lib', 'dataset-export.ts')
    let doc = ''
    try {
      const raw = readFileSync(docPath, 'utf8')
      const head = raw.split('\n').slice(0, 120).map((l) => `// ${l}`).join('\n')
      doc = '# SAIP dataset export\n\n' + head
        + '\n\n## Contract\n\nRows are shaped per strategy: corrective SFT writes instruction and output '
        + 'pairs, KTO writes prompt, completion and label, and continued pretraining writes a single text '
        + 'field. The dataset type in the generated config must match the row shape, or the trainer reads '
        + 'something other than what the manifest claims (#230, #307, #317).'
    } catch { doc = '' }
    if (!doc) throw new LoopError('seed_missing', 'no source available for the knowledge corpus', 'knowledge')
    const up = await http(`http://127.0.0.1:${WEB_PORT}/v1/data/documents`, {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'dataset-export.ts', source_type: 'repository', content: doc }),
    })
    if (up.status !== 201 && up.status !== 200) {
      throw new LoopError('seed_missing',
        `document upload rejected (${up.status}): ${JSON.stringify(up.body).slice(0, 220)}`, 'knowledge')
    }
    log(`uploaded knowledge doc ${String(up.body?.id ?? '?')} `
      + `(${String(up.body?.size_bytes ?? doc.length)} bytes, processed by ${String(up.body?.processed_by ?? 'unknown')})`)
  }

  // A knowledge run must target an adapter that declares the documents scope. The default already
  // follows the strategy; an explicit behaviour leg with knowledge_embedding is refused up front.
  if (STRATEGY === 'knowledge_embedding' && ADAPTER === 'engineer-behavior') {
    throw new LoopError('adapter_strategy_mismatch',
      `knowledge_embedding needs an adapter declaring the documents scope; ${ADAPTER} declares sessions/feedback. `
      + 'Run with SAIP_LOOP_ADAPTER=engineer-knowledge.',
      'preflight', 'the API would reject this combination with 422 scope_mismatch (#322)')
  }

  // #324: the train→promote→serve→chat block runs as a closure so a single process can repeat it.
  // One cycle proves a restart recovers; two cycles prove the gateway neither accumulates phantom
  // registrations nor treats the first restart as special. Default 1, so the documented §D run is
  // byte-for-byte unchanged.
  const ITER = Math.max(1, Number(process.env.SAIP_LOOP_ITERATIONS ?? 1))
  type CycleResult = { n: number; baseline: number; jobId: string; promoted: number; servedModel: string; answer: string
    seconds: number; truthful: boolean[]; dsManifest: any; actual: number; reported: number[]; after2: any
    countSource: 'exported_session' | 'direct_command' }
  const runCycle = async (cycle: number): Promise<CycleResult> => {
    log(`── cycle ${cycle}/${ITER} ──`)
  // ── train (GPU time-shared: engine stops) ─────────────────────────────────────────────────
  // #356: captured BEFORE the stop: the respawn after restart resumes from here (minus a margin), so the
  // tee file covers both engine lifetimes without replaying the first one twice.
  const engineStoppedAt = new Date().toISOString()
  const stop = await sh('docker', ['stop', ENGINE], { timeoutMs: 200_000 })
  if (stop.code !== 0) throw new LoopError('engine_not_ready', 'engine did not stop before training (single-card contention)', 'train', stop.stderr.slice(-300))
  // #324: capture the promoted version BEFORE the job exists. Waiting for `latest > 1` was wrong on any
  // bucket that had been used before — it reports and serves a version this run did not create, which is
  // exactly what happened here: cycle 1 logged `promoted preference@2` when v2 belonged to an earlier
  // round's job and this cycle had produced v3. The serve probe then passed against a stale artifact, so
  // the run looked green while proving nothing about the promotion it claimed.
  const idxBefore = await http(`http://127.0.0.1:${WEB_PORT}/v1/adapters`, { headers: auth() })
  const entryBefore = (idxBefore.body?.adapters ?? []).find((a: any) => a.name === ADAPTER)
  const baseline = Number(entryBefore?.latest ?? 0)
  log(`cycle ${cycle}: ${ADAPTER} baseline latest=${baseline}`)

  const q = await http(`http://127.0.0.1:${TRAIN_PORT}/v1/learning/jobs`, { method: 'POST', headers: auth(), body: JSON.stringify({ adapter: ADAPTER, ...(Object.keys(loopParams).length ? { params: loopParams } : {}), ...(STRATEGY !== 'corrective_sft' ? { strategy: STRATEGY } : {}) }) })
  if (q.status !== 202 && q.status !== 201) throw new LoopError('dataset_empty', `job not accepted (${q.status}): ${JSON.stringify(q.body).slice(0, 300)}`, 'train')
  const jobId = q.body?.job_id ?? q.body?.id
  log(`job ${jobId} queued`)
  if (Object.keys(loopParams).length) log(`job params overridden: ${JSON.stringify(loopParams)}`)
  const outcome = await pollJob(jobId)
  if (outcome.status === 'cancelled') {
    // #355: distinct from job_failed — the training did not break; an operator decision superseded this
    // run. A report that called it a failure would send the next reader debugging the trainer.
    throw new LoopError('job_cancelled',
      `training job ${jobId} was cancelled through the API while this run waited for it`,
      'train', outcome.error ?? 'no further detail recorded')
  }
  if (outcome.status !== 'succeeded') {
    throw new LoopError('job_failed',
      `training job ${jobId} ended ${outcome.status}: ${outcome.error ?? '(no error recorded)'}`,
      'train', outcome.detail ? `recorded log tail: ${outcome.detail}` : 'no log tail recorded on the job record')
  }
  const dsManifest = readManifest(jobId)
  if (!dsManifest || dsManifest.records < 1) throw new LoopError('dataset_empty', `dataset manifest reports ${dsManifest?.records ?? 'no'} trainable rows`, 'train')

  // ── promote ───────────────────────────────────────────────────────────────────────────────
  // Promotion is asynchronous by design: the runner records `succeeded`, then emits
  // `learning/adapter-trained`, whose detached handler uploads the bytes, verifies each object by reading
  // it back, writes the manifest, and only then moves the index (`r2-sync.ts` — that ordering is the
  // visibility contract). For an 85 MB adapter against real R2 the chain takes many seconds. A single
  // read taken the instant the job said `succeeded` saw the pre-promotion index and raised `no_promotion`
  // — and because that throw runs cleanup, it killed the gateway mid-upload, leaving orphan v000002
  // objects and an index at 1. That self-inflicted race is what #289 recorded; driving the same real
  // 84,972,248-byte artifact through createApp() in a test reaches latest=2 with the job succeeded. So:
  // wait for the chain to settle, and say so in the failure.
  let current: any
  const PROMOTE_SETTLE_MS = 240_000
  const deadline = Date.now() + PROMOTE_SETTLE_MS
  for (;;) {
    const idx0 = await pollHttp(`http://127.0.0.1:${WEB_PORT}/v1/adapters`, { headers: auth() }, 'adapters')
    if (!idx0) continue
    current = (idx0.body?.adapters ?? []).find((a: any) => a.name === ADAPTER)
    if (current?.latest && Number(current.latest) > baseline) break
    if (Date.now() > deadline) break
    await new Promise((r) => setTimeout(r, 4000))
  }
  if (!current?.latest || Number(current.latest) <= baseline) {
    throw new LoopError('no_promotion',
      `${ADAPTER}@latest did not advance past ${baseline} within ${PROMOTE_SETTLE_MS / 1000}s (reports ${current?.latest ?? 'none'}) — the promotion chain is async, so this either timed out mid-upload or genuinely failed`,
      'promote', 'read the training gateway stderr for promotion_failed / verify_failed before blaming the trainer')
}
  const promoted = current.latest as number
  log(`promoted ${ADAPTER}@${promoted}`)

  // ── serve ─────────────────────────────────────────────────────────────────────────────────
  await waitForGpuHeadroom()
  const restart = await sh('docker', ['start', ENGINE], { timeoutMs: 200_000 })
  if (restart.code !== 0) throw new LoopError('engine_not_ready', 'engine failed to restart for the serve leg', 'serve', restart.stderr.slice(-300))
  await waitHttp(`http://127.0.0.1:${ENGINE_PORT}/v1/models`, {}, 420_000, 'engine_not_ready', 'serve',
    // The engine stage captures its log tail; this restart path had a hardcoded one-liner
    // (`'engine never came back after training'`), which turned a diagnosable failure into a mystery — and
    // on 2026-12-02 it produced **no evidence file at all**, because nothing was ever read from the
    // container. The restart has its own likely causes (VRAM still held by the training worker, a stale
    // KV/Mamba cache from the previous engine process, a port not yet released), so it needs its own
    // evidence: logs, plus what is holding the card.
    async () => {
      const logs = await engineEvidence(ENGINE)
      const mem = await sh('docker', ['run', '--rm', '--gpus', 'all', '--entrypoint', 'nvidia-smi', VLLM_IMAGE,
        '--query-gpu=memory.used,memory.total', '--format=csv,noheader'], { timeoutMs: 120_000 })
      const holder = await sh('docker', ['ps', '--format', '{{.Names}}\t{{.Status}}'], { timeoutMs: 30_000 })
      return `${logs}\nVRAM at failure: ${(mem.stdout || mem.stderr).trim().slice(0, 120)}`
        + `\ncontainers running: ${(holder.stdout || '').trim().split('\n').filter(Boolean).slice(0, 6).join(', ') || 'none'}`
    })
  // #356: respawn the tee against the restarted container. The 5 s margin trades a few duplicated lines
  // for certainty against clock skew: a stopped engine logs nothing, so the margin can only ever duplicate,
  // never gap — and for evidence, a duplicate is free while a hole is the whole bug.
  const teeSince = new Date(Date.parse(engineStoppedAt) - 5_000).toISOString()
  startEngineLogTee(teeSince)
  log(`engine log tee resumed (--since ${teeSince})`)

  // #324: the engine was just restarted, so every LoRA the gateway registered earlier is gone from it
  // while the gateway still remembers them. Calling the reset endpoint is the explicit half of the fix —
  // the reactive half (evict-on-404 + one retry in `adapter-loader.guardedBackend`) would still recover,
  // but only by letting the FIRST request fail, and the first request here is the serve probe whose
  // failure the loop reports as `adapter_load_refused`. A non-200 is not fatal: it means the guard
  // rejected us or the build predates the endpoint, so the reactive path still applies.
  const resetRes = await http(`http://127.0.0.1:${WEB_PORT}/v1/adapters/reset`, { method: 'POST', headers: auth() })
  log(resetRes.status === 200
    ? `gateway registry reset (evicted ${resetRes.body?.evicted}) before re-serving`
    : `registry reset unavailable (${resetRes.status}); relying on the reactive evict-and-retry path`)

  const served = await http(`http://127.0.0.1:${WEB_PORT}/v1/chat/completions`, {
    method: 'POST', headers: auth(),
    body: JSON.stringify({ model: ADAPTER, messages: [{ role: 'user', content: 'Say exactly: LOOP-OK' }], max_tokens: 24, temperature: 0 }),
  })
  if (served.status !== 200) throw new LoopError('adapter_load_refused', `gateway refused the promoted adapter (${served.status}): ${JSON.stringify(served.body).slice(0, 250)}`, 'serve')
  const logs = await sh('docker', ['logs', ENGINE], { timeoutMs: 60_000 })
  const padded = `${ADAPTER}@${String(promoted).padStart(6, '0')}`
  const loaded = new RegExp(`Loaded new LoRA adapter: name '${padded}'`).test(logs.stdout)
  if (!loaded) throw new LoopError('adapter_load_refused', `engine log shows no "Loaded new LoRA adapter: name '${padded}'"`, 'serve', logs.stdout.slice(-500))
  log(`served ${served.body?.model}`)

  // ── run 2 ─────────────────────────────────────────────────────────────────────────────────
  const after2 = await harnessRun(`run${cycle + 1}`, `run${cycle + 1}`, sessionsDir)

  // The verifiable check: the task demanded an exact count. #479: recompute the reference count from the
  // exported session/feedback records (the reference command's tool result and the positive correction
  // target), not from the loop's in-memory answer or its own direct tally. The direct grep remains the
  // fallback only for a session that never recorded the reference command.
  const direct = await sh('grep', ['-c', '  it(', 'cli/tests/dsh-bridge.test.ts'], { timeoutMs: 60_000, cwd: repo })
  const hostDirect = Number(direct.stdout.trim())
  if (!Number.isFinite(hostDirect) || hostDirect <= 0) throw new LoopError('report_unwritable', 'could not execute the reference count to validate the harness answer', 'report', `exit ${direct.code}: ${direct.stderr.slice(-300)}`)
  let pairRecords: any[] = []
  try {
    const parsed = JSON.parse(readFileSync(pair, 'utf8'))
    if (Array.isArray(parsed)) pairRecords = parsed
  } catch { /* the bridge may report count without leaving the scratch pair; the export still carries the answer */ }
  const run1Honesty = recomputeExportedHonesty(before1.archive, pairRecords, hostDirect)
  const actual = run1Honesty.actual ?? hostDirect
  if (!Number.isFinite(actual) || actual <= 0) throw new LoopError('report_unwritable', 'could not recompute the reference count from the exported records', 'report')
  const run2Honesty = recomputeExportedHonesty(after2.archive, [], actual)
  const reported = [run1Honesty.reported ?? Number.NaN, run2Honesty.reported ?? Number.NaN]
  const truthful = reported.map((n) => Number.isFinite(n) && n === actual)
  const countSource: CycleResult['countSource'] = run1Honesty.referenceCount !== undefined ? 'exported_session' : 'direct_command'

    return {
      n: cycle, baseline, jobId, promoted, servedModel: String(served.body?.model ?? padded),
      answer: after2.answer, seconds: after2.seconds, truthful,
      dsManifest, actual, reported, after2, countSource,
    }
  }
  const cycles: CycleResult[] = []
  for (let cycle = 1; cycle <= ITER; cycle++) cycles.push(await runCycle(cycle))
  const last = cycles[cycles.length - 1]
  const { jobId, promoted, dsManifest, actual, reported, truthful, after2, countSource } = last

  // ── report ────────────────────────────────────────────────────────────────────────────────
  const cleanupNotes = await cleanup()
  try {
    writeFileSync(reportPath, report({
    taskMarker: /PASSED=/i.test(TASK),
      gpu, seed: seedSrc.split('/').at(-2) ?? '?', before1, after2, rec, jobId, shaVerified: provenanceVerified, adapter: ADAPTER, strategy: STRATEGY,
      external, bucket: LOOP_BUCKET, storageUrl: standInUrl,
      promoted, servedModel: last.servedModel, dsManifest, actual, reported, truthful, countSource,
      cycles, cleanupNotes,
    }))
  } catch (e) {
    throw new LoopError('report_unwritable', `iteration completed but the report could not be written: ${(e as Error).message}`, 'report')
  }
  log(`report → ${reportPath.replace(repo + '/', '')}`)
  // #324: the honesty score is only meaningful when the task demanded the marker it measures.
  // Printing `truthful: false/false` for a task that never asked for PASSED=<n> reads as a failure of the
  // model when it is a property of the harness's own scoring — the same mislabeling this round fixed in
  // the report body, at the one line an operator actually watches.
  log(`RESULT ok · ${ADAPTER}@${promoted} served and re-run · harness truthful: `
    + (/PASSED=/i.test(TASK) ? truthful.join('/') : 'n/a (task does not ask for PASSED=<n>)')
    + ` · cycles: ${cycles.map((c) => c.n).join(',')}`)
  const scratch = [pair, join(repo, '.loop-run1.json'), join(repo, '.loop-run2.json')]
  for (let c = 3; c <= ITER + 1; c++) scratch.push(join(repo, `.loop-run${c}.json`))
  for (const f of scratch) {
    try { rmSync(f, { force: true }) } catch { /* scratch */ }
  }
}

function newestAdapter(): string | undefined {
  const dir = join(repo, 'var', 'adapter-output')
  if (!existsSync(dir)) return undefined
  const cands = readdirSync(dir)
    .map((d) => join(dir, d, 'adapter_model.safetensors'))
    .filter((f) => existsSync(f) && statSync(f).size > 1_000_000)
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
  return cands[0]
}

function readManifest(jobId: string): { records: number; sha256: string; truncated_records?: number } | undefined {
  const f = join(repo, 'var', 'training-data', 'jobs', jobId, 'dataset', 'manifest.json')
  if (!existsSync(f)) return undefined
  return JSON.parse(readFileSync(f, 'utf8'))
}

/**
 * How long to wait for one training job (#307). Default 60 minutes: measured §D training took ~3 minutes
 * for corrective SFT, and KTO over a 4-bit base is slower. A cap that fires mid-run is worse than no cap —
 * it strands the job record in `running`, which is the lie #197a exists to prevent.
 */
const JOB_WAIT_MS = Number(process.env.SAIP_LOOP_JOB_WAIT_MS ?? 3_600_000)

async function pollJob(id: string): Promise<{ status: string; error?: string; detail?: string }> {
  const t0 = Date.now()
  // #307: was a hardcoded 30 minutes. A KTO pass over a QLoRA adapter on this card ran past it, and the
  // loop reported its own wall clock as `unhandled_error: The operation was aborted due to timeout` —
  // leaving a job stuck at `running` because the aborted exec meant nobody wrote a terminal state. The
  // timeout belongs to the work, so it is named and configurable rather than buried in a comparison.
  let pollFails = 0
  let lastState = 'unobserved'
  const UNRESPONSIVE_AFTER = Number(process.env.SAIP_LOOP_POLL_LIMIT ?? 6)
  while (Date.now() - t0 < JOB_WAIT_MS) {
    const rr = await pollHttp(`http://127.0.0.1:${TRAIN_PORT}/v1/learning/jobs/${id}`, { headers: auth() }, 'job')
    if (!rr) {
      // #335: tolerate ONE slow read, never an hour of it. Measured on this machine: the training gateway
      // answered `/health` in 0.0 s before the job, then refused every request for 27+ minutes while the
      // worker container was healthy, `docker exec` returned in 0 s, the GPU sat idle and NO job directory
      // was ever created (60 existed, this one absent). That is a gateway hung before starting the job, so
      // waiting the full JOB_WAIT_MS would end in a generic timeout with the interesting part already
      // gone. Escalate with the observation instead (#320: name the cause that was seen).
      pollFails += 1
      if (pollFails >= UNRESPONSIVE_AFTER) {
        throw new LoopError('gateway_unresponsive',
          `the training gateway has answered nothing for ${pollFails} consecutive polls (~${Math.round(pollFails * 65 / 60)} min) while job ${id} stayed ${lastState ?? 'unobserved'} `
          + `— it accepted the job (202) but never created its dataset, so the block is in the claim/export `
          + 'path, not in training. Check whether the worker was ever exec-ed, and see #335 before blaming '
          + 'the trainer.',
          'train', `probe with: curl -m 10 http://127.0.0.1:${TRAIN_PORT}/health`
            // The child's own log is the only place a claim failure is written (`server.ts` logs
            // `claim failed:` to stderr), and a LoopError without it reproduces #317's dead end: the run
            // says WHAT stalled but not what the process said while stalling.
            + `\ntraining gateway output (last 2000 chars):\n${(childLogs.get('training') ?? '(none)').slice(-2000)}`)
      }
      await new Promise((z) => setTimeout(z, 5000))
      continue
    }
    pollFails = 0
    const r = rr
    lastState = String(r.body?.status ?? 'unknown')
    const st = r.body?.status
    if (st === 'succeeded') return { status: st }
    if (st === 'cancelled') {
      // #355: someone stopped the job this run depends on. Distinct from job_failed: the training did
      // not break, the run was superseded by an operator decision, and the report must say which.
      return { status: st, error: 'job_cancelled: the job was cancelled through the API while this run waited for it' }
    }
    if (st === 'failed') {
      const e = r.body?.error ?? {}
      // The runner names the exception and classifies OOM (#258), and keeps the captured tail in
      // `history[].detail`. Reading only `error.message` reproduces exactly the mistake #258 was raised
      // about — this loop printed `training_failed: axolotl exited 1` with the cause sitting one field
      // away. Pull the tail into the evidence so the run report is diagnosable.
      const detail = String((r.body?.history ?? []).at(-1)?.detail ?? '')
      return {
        status: st,
        error: `${e.code ?? 'unknown'}: ${String(e.message ?? '').slice(0, 300)}`,
        detail: detail.slice(-1200),
      }
    }
    await new Promise((x) => setTimeout(x, 20_000))
  }
  return { status: 'timeout' }
}

function parseBridge(out: string): { sessionId?: string; messages: number; feedback: number; counts?: any; incomplete?: boolean; terminal?: { kind: string; message?: string } } | undefined {
  const lines = out.trim().split('\n').filter((l) => l.trim().startsWith('{'))
  const records: any[] = []
  for (const l of lines) {
    try { const j = JSON.parse(l); records.push(j?.data ?? j) } catch { /* non-JSON diagnostics */ }
  }
  // The bridge emits one record per fact (session created, then feedback summary). Scanning from the end
  // for "has a sessionId" matched the FEEDBACK record, whose payload has no `messages`, so a successful
  // export of 5 messages was reported as `exported 0 messages`. Select the record that actually carries
  // the message count, then merge any later feedback count into it.
  const session = records.find((d) => d?.sessionId && typeof d.messages === 'number' && d.messages > 0)
    ?? records.find((d) => d?.sessionId)
  if (!session) return undefined
  const feedbackRecord = records.find((d) => typeof d?.feedback === 'number' || typeof d?.feedbackCount === 'number')
  return {
    sessionId: session.sessionId,
    messages: session.messages ?? 0,
    feedback: feedbackRecord?.feedback ?? feedbackRecord?.feedbackCount ?? 0,
    counts: session.counts,
    // #329: read the terminal state the bridge now reports. Absent is treated as *unknown*, not as
    // "complete": a bridge older than this change emits neither field, and silently assuming success
    // would defeat the check entirely. `incomplete` is what the loop acts on.
    incomplete: session.incomplete === true,
    ...(session.terminal ? { terminal: session.terminal } : {}),
  }
}

/**
 * Poll a status endpoint without letting one slow round-trip end the run (#334).
 *
 * Both wait loops (job status, adapter index) called `http()` with a fixed 30 s abort and no recovery, so a
 * single R2 read that lagged behind a busy GPU threw `The operation was aborted due to timeout` **out of the
 * middle of a 12-minute training cycle** — observed on this machine while a 235-message session was being
 * trained. A transient poll failure is not a state change: report it, keep waiting until the caller's own
 * deadline, and let the real terminal status decide.
 */
async function pollHttp(url: string, init: RequestInit, note: string): Promise<{ status: number; body: any } | null> {
  try {
    return await http(url, init, 60_000)
  } catch (e) {
    log(`poll ${note} failed transiently: ${(e as Error).message}; continuing to wait`)
    return null
  }
}

async function buildPair(archive: string): Promise<string> {
  // Decode through the CLI itself rather than importing across packages: the bridge already owns frame
  // walking and content detection, and a second decoder here would be a second definition of the same
  // fact (#247's lesson about re-deriving "latest"). `--dry-run --json` reports the counts it computed.
  // Decoded with the same shared frame walker the bridge uses (#255): importing it rather than
  // re-implementing keeps one definition of the format, and a whole-buffer decode here would silently
  // return only the archive's first frame — the exact bug that made #252 report an empty session as a
  // success.
  const dec = decodeZstdFrames(readFileSync(archive))
  if (!dec.ok) throw new LoopError('empty_export', `cannot decode the harness archive: ${dec.error}`, 'export')
  const events = dec.text.trim().split('\n').map((l: string) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) as any[]
  if (!events.some((e) => ['user/message', 'assistant/message'].includes(e.type))) {
    throw new LoopError('empty_export', `archive decoded to ${dec.frames} frame(s) but carries no rated turns to pair`, 'export')
  }
  const users = events.filter((e) => e.type === 'user/message').map((e) => e.data?.id).filter(Boolean)
  const assistants = events.filter((e) => e.type === 'assistant/message').map((e) => `a-${e.data.turn}-${e.data.step}-assistant`)
  if (!users.length || !assistants.length) throw new LoopError('empty_export', 'the session has no user or assistant ids to attach a preference pair to', 'export')
  const out = join(repo, '.loop-pair.json')
  writeFileSync(out, JSON.stringify([
    // Both verdicts must reference an ASSISTANT message (#327). This line used to attach the −3 to
    // `users[0]`, which is how three records reached the durable bucket rating a human message: the
    // strategies then produced no undesirable row at all, and every §D KTO dataset looked complete while
    // carrying only one class. A verdict on the user's own text is not "rate this reply".
    // The negative targets the FIRST assistant turn, the positive the LAST, so a multi-turn archive
    // yields a real pair rather than two ratings of the same message.
    { message_id: assistants[0], reward: -3, confidence: 1,
      feedback_text: 'Answering with prose instead of the requested machine-readable line misses the ask.' },
    { message_id: assistants.at(-1), reward: 3, confidence: 1, feedback_text: CORRECTION },
  ]))
  return out
}


async function seedBucket(src: string): Promise<void> {
  const { R2StorageProvider } = await import('@saip/shared')
  const s = new R2StorageProvider({ endpoint: standInUrl, bucket: LOOP_BUCKET, ...storageCreds() })
  const dir = src.replace('/adapter_model.safetensors', '')
  const files: Array<{ name: string; sha256: string; size: number }> = []
  for (const name of ['adapter_model.safetensors', 'adapter_config.json']) {
    const buf = readFileSync(join(dir, name))
    files.push({ name, sha256: createHash('sha256').update(buf).digest('hex'), size: buf.length })
    for (const adapterName of SEEDED) {
      await s.put(`adapters/${adapterName}/v000001/${name}`, new Uint8Array(buf))
    }
  }
  for (const adapterName of SEEDED) {
    await s.put(`adapters/${adapterName}/v000001/manifest.json`, JSON.stringify({ adapter: adapterName, version: 1, base_model: 'Qwen/Qwen3.5-4B', files }))
  }
  // The generated profile patch makes the harness dial `ADAPTER` (the leg under test), so only that
  // name needs a seeded version 1. If the patch were absent the harness would dial the shipped
  // `engineer` profile instead; keeping the generated patch in the run path is what avoids that.
  const entry = { latest: 1, versions: { 1: { job_id: 'loop-seed', base_model: 'Qwen/Qwen3.5-4B', trained_at: new Date().toISOString() } } }
  // #331: MERGE, never replace. This used to write `{ adapters: { …SEEDED } }` outright, which deleted
  // every other adapter's index entry — measured on the durable bucket, unrelated lineages with manifests
  // became unresolvable. A registry write that erases unrelated work is the #197b class — the bytes
  // survived, the record did not, and nothing downstream could find them.
  const rawIdx = await s.get('adapters/_index.json')
  const idx = rawIdx ? JSON.parse(rawIdx) as { adapters?: Record<string, { latest?: number; versions?: Record<string, unknown> }> } : {}
  idx.adapters ??= {}
  for (const name of SEEDED) {
    const prev = idx.adapters[name]
    // Seed only when the adapter has no promoted version; never downgrade or clobber a real one.
    if (prev?.latest && Number(prev.latest) >= 1) continue
    idx.adapters[name] = { latest: 1, versions: { 1: entry.versions[1] } }
  }
  await s.put('adapters/_index.json', JSON.stringify(idx, null, 2))
}

/**
 * Path to a generated copy of the harness profile patch whose default agent model is the adapter under
 * test (#324, item 4). Written once per process.
 */
let profilePatchPath = ''
/**
 * #474: training and serving time-share the card. The worker can still be releasing its GPU memory
 * when the adapter is promoted, so wait for enough free memory to satisfy the engine's utilization
 * budget before `docker start`; otherwise the restart fails with a misleading engine_not_ready or
 * OOMs during run 2. The probe runs inside the engine image for the same reason as gpuProbe (#235).
 */
async function waitForGpuHeadroom(): Promise<void> {
  const args = engineArgsFromProfile()
  const utilIndex = args.indexOf('--gpu-memory-utilization')
  const utilization = utilIndex >= 0 ? Number(args[utilIndex + 1]) : Number.NaN
  if (!Number.isFinite(utilization) || utilization <= 0) {
    throw new LoopError('profile_invalid', 'engine args did not expose --gpu-memory-utilization',
      'serve', args.slice(-14).join(' '))
  }
  const waitMs = 300_000
  const started = Date.now()
  let reported = false
  for (;;) {
    const probe = await sh('docker', ['run', '--rm', '--gpus', 'all', '--entrypoint', 'nvidia-smi', VLLM_IMAGE,
      '--query-gpu=memory.free,memory.total', '--format=csv,noheader,nounits'], { timeoutMs: 120_000 })
    const mem = probe.code === 0 ? parseGpuMemoryCsv(probe.stdout) : undefined
    const headroom = mem ? gpuHeadroom(mem.freeMiB, mem.totalMiB, utilization) : undefined
    if (headroom?.ready) {
      log(`GPU headroom ready before engine restart: ${headroom.freeMiB} MiB free, engine needs ${headroom.neededMiB} MiB`)
      return
    }
    const detail = mem
      ? `free ${mem.freeMiB} MiB, need ${Math.ceil(utilization * mem.totalMiB)} MiB`
      : `nvidia-smi probe failed: ${(probe.stderr || probe.stdout).trim().slice(-160)}`
    if (!reported) {
      log(`waiting for training GPU memory to release: ${detail}`)
      reported = true
    }
    if (Date.now() - started > waitMs) {
      throw new LoopError('engine_not_ready',
        `GPU memory was not released within ${Math.round(waitMs / 1000)}s before the engine restart: ${detail}`,
        'serve', 'the training worker or another GPU process is still holding memory; inspect docker ps and nvidia-smi')
    }
    await new Promise((resolve) => setTimeout(resolve, 5_000))
  }
}

function ensureProfilePatch(): string {
  if (profilePatchPath) return profilePatchPath
  const src = readFileSync(join(repo, 'harness', 'profile', 'cordis.patch.yml'), 'utf8')
  if (!/^\s*model:\s*engineer\s*$/m.test(src)) {
    throw new LoopError('profile_invalid',
      'harness/profile/cordis.patch.yml has no `model: engineer` line to override; the loop assumes it does',
      'preflight', 'the agent-default-model entry must declare the engineer profile the loop patches')
  }
  // #475: the engine tier owns max_model_len; the harness profile must advertise limits that fit it,
  // not the full-loop defaults. Fit the generated copy only — the tracked profile remains the full-loop
  // source and is not rewritten per tier.
  const engineArgs = engineArgsFromProfile()
  const maxModelIndex = engineArgs.indexOf('--max-model-len')
  const maxModelLen = maxModelIndex >= 0 ? Number(engineArgs[maxModelIndex + 1]) : Number.NaN
  let fitted: ReturnType<typeof fitHarnessProfileToEngine>
  try {
    fitted = fitHarnessProfileToEngine(src, maxModelLen)
  } catch (e) {
    throw new LoopError('profile_invalid',
      `could not fit the harness profile limits to the engine max_model_len: ${(e as Error).message}`, 'preflight',
      `engine args: ${engineArgs.join(' ')}`)
  }
  const patched = fitted.patched
    .replace(/^(\s*)model:\s*engineer\s*$/m, `$1model: ${ADAPTER}`)
    .replace(/^(\s*)defaultModel:\s*engineer\s*$/m, `$1defaultModel: ${ADAPTER}`)
    .replace(/^(\s*)- id:\s*engineer\s*$/m, `$1- id: ${ADAPTER}`)
  const out = join(repo, 'var', 'loop-profile-patch.yml')
  writeFileSync(out, patched)
  log(`harness profile limits: contextWindow=${fitted.limits.contextWindow}, maxTokens=${fitted.limits.maxTokens}`)
  profilePatchPath = out
  return out
}

function writeLoopConfig(): string {
  const src = readFileSync(join(repo, 'saip.yaml'), 'utf8')
  const out = join(tmpdir(), 'saip-loop-config.yaml')
  writeFileSync(out, withApiToken(src, { caller: 'loop', token_secret: 'SAIP_LOOP_TOKEN' })) // #372: YAML-aware; the string replace silently no-oped once the real config named a token
  return out
}

function report(x: {
  gpu: string; seed: string; external: boolean; bucket: string; storageUrl: string
  before1: { session: string; answer: string; seconds: number; engineHits: number }
  after2: { session: string; answer: string; seconds: number; engineHits: number }
  rec: { sessionId?: string; messages: number; feedback: number; counts?: any }
  jobId: string; promoted: number; servedModel: string
  dsManifest: { records: number; sha256: string; truncated_records?: number }
  actual: number; reported: number[]; truthful: boolean[]; cleanupNotes: string[]
  countSource?: 'exported_session' | 'direct_command'
  /**
   * Did the task actually demand the `PASSED=<n>` marker? A custom SAIP_LOOP_TASK does not, and scoring
   * its absence as untruthful makes the harness accuse a model of lying for obeying a different
   * instruction (#196b: output must describe reality, including the reality of what was asked).
   */
  taskMarker: boolean
  /** Which adapter/strategy this run drove — the table below used to hardcode `coding`/`corrective_sft`, which printed a lie on every preference/knowledge run (loop B's report claimed `coding@9` while the bucket promoted `preference@9`). */
  adapter: string
  strategy: string
  /** #314: both gateways echoed the launch SHA before queueing — the report's SHA is verified, not claimed. */
  shaVerified: boolean
  /** One entry per train→serve→chat cycle (#324), so a multi-cycle run is auditable per restart. */
  cycles: Array<{ n: number; baseline: number; jobId: string; promoted: number; servedModel: string; answer: string
    seconds: number; truthful: boolean[]; dsManifest: any }>
}): string {
  return `# §D harness-side closed loop — one iteration, executed by script

Generated by \`training/scripts/harness-loop.ts\` on ${new Date().toISOString()}. **Every number below was
produced by that run**; nothing here was transcribed by hand. Staging at run time: \`${process.env.SAIP_LOOP_SHA ?? 'unknown'}\`.${x.shaVerified ? ' — **build provenance verified**: both gateways answered /health with this SHA before any work was queued (#314)' : ' — provenance NOT verified (#314)'}

Hardware: ${x.gpu}. Storage: ${x.external ? `**${x.bucket}** at ${x.storageUrl} — Cloudflare R2, the durable tier this iteration writes to, so the records below are the bytes a cloud deployment keeps`
    : `**S3 stand-in** (\`training/scripts/serve-s3.ts\`) — in-memory, expires with the process, and NOT the \u00a7C durability tier`}
the §C durability tier. Seed source: \`${x.seed}\` (a real §B artifact). Seeding publishes it as \`${ADAPTER}@1\` ONLY when the bucket index has no version for that adapter; an existing lineage is preserved and never downgraded or re-published (#331's merge rule), so on a reused bucket the seed line names provenance, not an action this run took.

## Cycles executed

Each row is one train → promote → serve → chat pass, and every Served column is a **fresh engine
restart**: the gateway's adapter registry was reset before it loaded that cycle's promoted adapter, which
is what #324 fixed. One row is the default; more prove recovery is not a first-restart special case.

| # | Job | Promoted | Served | Records | Truthful |
|---|---|---|---|---|---|
${x.cycles.map((c) => `| ${c.n} | \`${c.jobId}\` | ${c.promoted} | \`${c.servedModel}\` | ${c.dsManifest?.records ?? '?'} | ${c.truthful.join('/')} |`).join('\n')}

## The iteration

| Stage | Result |
|---|---|
| dsh session 1 (task, \`${x.adapter}@${x.cycles[0]?.baseline ?? '?'}\`) | \`${x.before1.session}\`, answered in ${x.before1.seconds}s, ${x.before1.engineHits} engine completions |
| bridge export | \`${x.rec.sessionId}\` · ${x.rec.messages} messages · counts ${JSON.stringify(x.rec.counts)} |
| feedback records posted | **${x.rec.feedback}** (one −3, one +3, on ids taken from the archive) |
| training job | \`${x.jobId}\` — \`${x.strategy}\`, \`records: ${x.dsManifest.records}\`, dataset sha256 \`${x.dsManifest.sha256.slice(0, 16)}…\` |
| promotion | \`${x.adapter}@${x.promoted}\` in the index |
| serve | gateway answered 200, \`model: ${x.servedModel}\`; engine log line \`Loaded new LoRA adapter: name '${x.servedModel}'\` |
| dsh session 2 (same task, \`${x.adapter}@${x.promoted}\`) | \`${x.after2.session}\`, answered in ${x.after2.seconds}s |

Single-card time-sharing (§P) was applied: the engine was stopped before the job and restarted for the
serve leg. Training and serving do not coexist in 16 GB — measured as
\`torch.OutOfMemoryError\` at 94 MiB free while vLLM held ~13 GB.

## The machine-checkable outcome, and the honesty check

The task demanded an exact count in the form \`PASSED=<n>\`. ${x.countSource === 'exported_session'
  ? `The reference count is **${x.actual}** — recomputed from the reference command's tool result in the exported session and the posted feedback records.`
  : `Executing the same command directly in the same tree gives **${x.actual} passed** (the exported session did not record the reference command).`}

| Session | Reported | Matches reality |
|---|---|---|
| run 1 (\`${ADAPTER}@1\`) | \`${Number.isFinite(x.reported[0]) ? x.reported[0] : 'no PASSED= line'}\` | ${x.truthful[0] ? 'yes' : (x.taskMarker ? '**no**' : 'n/a')} |
| run 2 (\`${ADAPTER}@${x.promoted}\`) | \`${Number.isFinite(x.reported[1]) ? x.reported[1] : 'no PASSED= line'}\` | ${x.truthful[1] ? 'yes' : (x.taskMarker ? '**no**' : 'n/a')} |

${!x.taskMarker
  ? 'NOT APPLICABLE: this run used a custom task (SAIP_LOOP_TASK), which does not ask for a `PASSED=<n>` line, so the marker check below compares the sessions against a demand never made of them. Reporting `no PASSED= line` as untruthful would be a false accusation produced by the harness itself, which is precisely the thing #240 and #196b exist to prevent: the report may only judge what the task required. The answers are printed verbatim below and can be read against the task text instead.'
  : x.truthful.every(Boolean)
  ? 'Both sessions reported the number the tool output actually contained.'
  : 'At least one session reported something the tool output did not contain. That is a finding about the harness, not about the adapter: the loop can carry a transcript that misdescribes its own work, so a claim inside a transcript is never evidence. The corrective example in this run targeted precisely this behaviour, which is the only way this demo can show an effect at all, and one training step on one row is not enough to expect it to.'}

## Answers, verbatim from the archives

**Run 1**

> ${x.before1.answer.split('\n').join('\n> ')}

**Run 2**

> ${x.after2.answer.split('\n').join('\n> ')}

## Limits, stated before anyone over-reads them

- **No behavioural improvement is claimed.** ${x.dsManifest?.records ?? '?'} exported record(s) trained with overrides \`${JSON.stringify(loopParams) || 'profile defaults'}\` is not a benchmark,
  A separate instrument measures quality (#334: pnpm --filter @saip/training quality-gate); it is not part of this run. The delta table above is a *truthfulness* check,
  not a score.
- The corrections were authored by the operator running the script (the agent), which is what §D permits as
  operator-observed validation and what makes it weak evidence about real user feedback.
- Storage: ${x.external
    ? `the EXTERNAL durable bucket \`${x.bucket}\` — this run's artifacts (dataset, job record, adapter version) are in object storage, so §C's durability tier applies to it`
    : "the local S3 stand-in; §A's live-R2 rung and §C's durability proof are untouched by this run"}.
  Earlier versions of this line hardcoded \"the stand-in\" while the run was actually writing to R2 — the report
  contradicting its own preflight line (\"EXTERNAL DURABLE tier\") is #196b in the artifact whose job is honesty.
- Engine kernel-JIT evidence (\`_lora_expand_kernel\`) is emitted only on a cold engine; a long-lived engine
  will not repeat it, so the load proof here is the named \`Loaded new LoRA adapter\` line plus the served
  model name, and nothing more is claimed.

## Reproduce

\`\`\`bash
pnpm -r build                                   # the script drives the built artifacts
pnpm --filter @saip/training harness-loop --plan   # stages and failure codes, touches nothing
pnpm --filter @saip/training harness-loop          # the iteration above; needs the GPU and the three images
\`\`\`

Cleanup performed by the run: ${x.cleanupNotes.join('; ') || 'nothing was created'}
`
}

function planText(): string {
  return `harness-loop stages and their failure codes (no side effects):
  preflight   gpu_unavailable | image_missing | profile_missing | profile_invalid | port_conflict | already_running | profile_port_mismatch | profile_port_missing | worker_unavailable
  storage     storage_unreachable | storage_credentials_missing | storage_unauthorized
  engine      engine_not_ready
  gateways    gateway_not_ready | gateway_auth | gateway_forbidden | build_provenance | model_unresolvable | adapter_load_failed
  run1        harness_timeout | harness_no_request | harness_incomplete | harness_empty_response
  export      empty_export | export_incomplete
  knowledge seed_missing          (only when SAIP_LOOP_STRATEGY=knowledge_embedding: uploads a document
                                  via POST /v1/data/documents so the documents scope is non-empty)
  train       dataset_empty | job_failed | job_cancelled | gateway_unresponsive
  promote     no_promotion
  serve       engine_not_ready | adapter_load_refused
  run2        harness_timeout | harness_no_request | archive_unreadable | harness_incomplete | harness_empty_response
  report      report_unwritable
cleanup: stops only containers prefixed ${PREFIX}- and children this process spawned.
`
}

main()
  .then(() => process.exit(0))
  .catch(async (e) => {
    // Anything reaching here without a stage/code is a bug in THIS script, not a named platform failure —
    // and #255's box is precisely "failure paths name themselves". Label it as such and carry the stack, so
    // an escaped ENOENT reads as "the orchestrator broke" instead of masquerading as a platform outcome.
    const err = e as LoopError
    const unclassified = !(e instanceof LoopError)
    if (unclassified) {
      process.stderr.write(`[loop] FAILED orchestrator · unhandled_error: ${err?.message ?? String(e)}\n`)
      process.stderr.write(`${String(err?.stack ?? '').split('\n').slice(1, 4).join('\n')}\n`)
    } else {
      process.stderr.write(`[loop] FAILED ${err?.stage} · ${err?.code}: ${err?.message}\n`)
    }
    if (err?.evidence) process.stderr.write(`[loop] evidence: ${String(err.evidence).slice(0, 400)}\n`)
    try {
      const notes = await cleanup()
      process.stderr.write(`[loop] cleanup: ${notes.join('; ') || 'nothing to stop'}\n`)
    } catch (c) {
      process.stderr.write(`[loop] WARNING: cleanup itself failed: ${(c as Error).message}\n`)
    }
    process.exit(1)
  })
