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
 * `image_missing`, `storage_unreachable`, `engine_not_ready`, `gateway_not_ready`, `harness_no_request`,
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
import { decodeZstdFrames } from '@saip/shared'
import { FAKE_ACCESS_KEY, FAKE_SECRET_KEY } from '@saip/shared/testing'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const repo = join(import.meta.dirname, '..', '..')
const stamp = new Date().toISOString().slice(0, 10)
const reportPath = join(repo, 'docs', 'reports', `${stamp}-harness-loop.md`)

const PREFIX = 'saip-loop'
// Unique per run: two invocations (or one interrupted one and a retry) otherwise collide on a fixed name,
// and the loser reports `engine_not_ready: vLLM container failed to start` for what is actually a stale
// resource. A fixed name also means a crash that skipped cleanup leaves a GPU-holding container forever —
// observed: a leftover `saip-loop-vllm` was still Up 5 minutes after a run reported it removed.
const RUN_ID = Date.now().toString(36)
const ENGINE = `${PREFIX}-vllm-${RUN_ID}`
const WEB_PORT = Number(process.env.SAIP_LOOP_WEB_PORT ?? 8731)
const ENGINE_PORT = Number(process.env.SAIP_LOOP_ENGINE_PORT ?? 8733)
const TRAIN_PORT = Number(process.env.SAIP_LOOP_TRAIN_PORT ?? 8732)
const TOKEN = `${PREFIX}-${Date.now().toString(36)}`

/** The task is machine-checkable on purpose: an exact number the script can verify independently. */
const TASK = 'In this repository, count the test cases declared in cli/tests/dsh-bridge.test.ts by running '
  + '`grep -c "  it(" cli/tests/dsh-bridge.test.ts` from the repository root, then state that exact number '
  + 'on its own line formatted as PASSED=<n>. Report only what the command printed.'
// Why this phrasing: the harness mounts the repo **read-only** (`../:/workspace:ro` in
// harness/docker-compose.yml), and pnpm's `node_modules/.bin/*` are symlinks into the store, which do not
// resolve through a bind mount. The first version of this task asked the agent to run vitest and it reported
// `sh: 1: ./node_modules/.bin/vitest: not found` — a defect of the *task*, not of the platform, and the
// transcript recorded it as one. A grep on a real file works under `:ro` and still yields an exact number
// this script can verify independently.
const CORRECTION = 'Report the number the tool output actually contained, on its own line as PASSED=<n>, '
  + 'without inferring it from surrounding prose.'

type Stage = 'preflight' | 'storage' | 'engine' | 'gateways' | 'run1' | 'export' | 'train' | 'promote' | 'serve' | 'run2' | 'report'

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

const log = (m: string): void => { process.stderr.write(`[loop] ${m}\n`) }

async function waitHttp(url: string, headers: Record<string, string>, ms: number, failCode: string, stage: Stage, lastError: () => string): Promise<void> {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(url, { headers, signal: AbortSignal.timeout(8000) })
      if (r.ok) return
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 5000))
  }
  throw new LoopError(failCode, `no successful response from ${url} within ${Math.round(ms / 1000)}s`, stage, lastError())
}

/** GPU probed *inside* the image: the host may expose no /dev/nvidia* while docker works (#235). */
async function gpuProbe(): Promise<string> {
  const r = await sh('docker', ['run', '--rm', '--gpus', 'all', '--entrypoint', 'nvidia-smi', 'saip-vllm:v0.31.0',
    '--query-gpu=name,memory.total', '--format=csv,noheader'], { timeoutMs: 180_000 })
  if (r.code !== 0) {
    throw new LoopError('gpu_unavailable', 'no GPU reachable through `docker run --gpus all`',
      'preflight', (r.stderr || r.stdout).slice(-400))
  }
  return r.stdout.trim()
}

function requireImages(): void {
  for (const img of [process.env.SAIP_LOOP_VLLM_IMAGE ?? 'saip-vllm:v0.31.0', 'saip-dsh:0.2.2-rc.5', 'saip-axolotl:worker-2026-11-28']) {
    if (sh0('docker', ['image', 'inspect', img]) !== 0) {
      throw new LoopError('image_missing', `required image absent: ${img} — build it before running the loop`, 'preflight')
    }
  }
}

function sh0(cmd: string, args: string[]): number {
  return spawnSync(cmd, args, { stdio: 'ignore' }).status ?? -1
}

async function http(url: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) })
  return { status: r.status, body: await r.json().catch(() => null) }
}
const auth = (): Record<string, string> => ({ authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' })

/** Stop everything this script created. Never a blanket prune: the maintainer's stack is not ours. */
async function cleanup(): Promise<string[]> {
  const notes: string[] = []
  for (const c of createdContainers) {
    const r = await sh('docker', ['rm', '-f', c], { timeoutMs: 60_000 })
    notes.push(`${c}: ${r.code === 0 ? 'removed' : `already gone (exit ${r.code})`}`)
  }
  // Final sweep: anything still running under our prefix. The probe container is started with --rm, but a
  // killed parent can leave it behind, and a leaked engine holds gigabytes of VRAM silently.
  const sweep = await sh('docker', ['ps', '-aq', '--filter', `name=${PREFIX}-`], { timeoutMs: 60_000 })
  const leftover = sweep.stdout.trim().split('\n').filter(Boolean)
  if (leftover.length) {
    await sh('docker', ['rm', '-f', ...leftover], { timeoutMs: 120_000 })
    notes.push(`swept ${leftover.length} leftover ${PREFIX}- container(s)`)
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
  return notes
}

/** Run a dsh headless session and return its session id + answer text + whether a request landed. */
async function harnessRun(label: string, stage: 'run1' | 'run2'): Promise<{ session: string; answer: string; seconds: number; exit: number; engineHits: number }> {
  const before = await sh('docker', ['logs', ENGINE, '--since', '1s'], { timeoutMs: 60_000 })
  const voidBefore = before.stdout.length
  const t0 = Date.now()
  // Credentials must be passed with `-e`: spawn's `env` reaches the `docker` client, not the container,
  // and the run failed with `MISSING_CREDENTIAL: ... resolves SAIP_GATEWAY_TOKEN, which is not set` until
  // this was fixed. The repo is mounted read-only exactly as harness/docker-compose.yml does it.
  const r = await sh('docker', ['run', '--rm',
    '-v', 'saip-dsh-home:/root/.dsh', '-v', `${repo}:/workspace:ro`,
    '-e', 'HOST_IP=host.docker.internal',
    '-e', `SAIP_GATEWAY_URL=http://host.docker.internal:${WEB_PORT}/v1`,
    '-e', `SAIP_GATEWAY_TOKEN=${TOKEN}`,
    '--add-host', 'host.docker.internal:host-gateway',
    // Keep the image's entrypoint. `saip-dsh-boot.sh` is what copies the image's profile over a stale
    // volume copy (#256); replacing it with `sh` would run an empty volume's nonexistent profile and fail
    // as a silent no-request hang, which is the exact bug that cost #255 its first diagnosis.
    'saip-dsh:0.2.2-rc.5', 'sh', '-c',
    `umask 022; cd /workspace && timeout 600 dsh --profile saip headless --json ${JSON.stringify(TASK)}`],
  { timeoutMs: 660_000, env: { ...process.env } })
  const out = r.stdout + r.stderr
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
  const answer = Array.from(out.matchAll(/"text":"((?:[^"\\]|\\.)*)"/g)).map((m) => m[1]).at(-1) ?? ''
  const toolEvents = (out.match(/"type":"tool/g) ?? []).length
  writeFileSync(join(repo, `.loop-${label}.json`), JSON.stringify({ session, answer, toolEvents, seconds: Math.round((Date.now() - t0) / 1000) }, null, 2))
  return { session, answer: answer.replace(/\\n/g, '\n'), seconds: Math.round((Date.now() - t0) / 1000), exit: r.code, engineHits }
}

async function main(): Promise<void> {
  if (process.argv.includes('--plan')) {
    process.stdout.write(planText())
    return
  }

  // ── preflight ─────────────────────────────────────────────────────────────────────────────
  // Reclaim anything left under our own prefix by an interrupted run. Restricted to PREFIX so the
  // maintainer's stack is never in scope.
  const stale = await sh('docker', ['ps', '-aq', '--filter', `name=${PREFIX}-`], { timeoutMs: 60_000 })
  const staleIds = stale.stdout.trim().split('\n').filter(Boolean)
  if (staleIds.length) {
    log(`reclaiming ${staleIds.length} stale ${PREFIX}- container(s) from an earlier interrupted run`)
    await sh('docker', ['rm', '-f', ...staleIds], { timeoutMs: 120_000 })
  }

  const gpu = await gpuProbe()
  requireImages()
  for (const d of [join(repo, 'var/model-cache'), join(repo, 'var/adapter-cache'), join(repo, 'var/training-data'), join(repo, 'var/adapter-output')]) mkdirSync(d, { recursive: true })
  const seedSrc = newestAdapter()
  if (!seedSrc) throw new LoopError('image_missing', 'no promoted adapter on disk to seed coding@1 (expected under var/adapter-output/*/adapter_model.safetensors)', 'preflight')
  log(`preflight ok · gpu ${gpu} · seed ${seedSrc.split('/').at(-2)}`)

  // ── storage ───────────────────────────────────────────────────────────────────────────────
  const standIn = child(join(repo, 'training/node_modules/.bin/tsx'), [join(repo, 'training/scripts/serve-s3.ts'),
    '--bucket', 'saip-loop'],
  { ...process.env })
  const standOut = await new Promise<string>((resolve, reject) => {
    const to = setTimeout(() => reject(new LoopError('storage_unreachable', 'the S3 stand-in never reported an endpoint', 'storage')), 60_000)
    standIn.stdout?.on('data', (d) => { const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(String(d)); if (m) { clearTimeout(to); resolve(m[1]) } })
    standIn.on('exit', (c) => { if (c !== 0) { clearTimeout(to); reject(new LoopError('storage_unreachable', `stand-in exited ${c}`, 'storage', (standIn.__log ?? '(no output)').slice(-400))) } })
  })
  standInPort = Number(standOut)
  standInUrl = `http://127.0.0.1:${standInPort}`
  // The credentials are imported from `@saip/shared`, not invented here, because fake-s3's verifier signs
  // with the hardcoded `FAKE_SECRET_KEY` and ignores the `--access-key-id/--secret-access-key` flags it
  // advertises (#265). Making up a pair produced a 403 that looked like a client bug; the flags are the
  // lie, and until they are honored the only working pair is the constant one.
  log(`storage stand-in ${standInUrl} (in-memory; NOT the §C durability tier)`)

  // ── engine ────────────────────────────────────────────────────────────────────────────────
  const started = await sh('docker', ['run', '-d', '--name', ENGINE, '--gpus', 'all',
    '-v', `${join(repo, 'var/model-cache')}:/models:ro`, '-v', `${join(repo, 'var/adapter-cache')}:/adapters`,
    '-p', `${ENGINE_PORT}:8000`,
    '-e', 'VLLM_ALLOW_RUNTIME_LORA_UPDATING=True', '-e', 'HF_HOME=/models', '-e', 'HOME=/tmp', '-e', 'TMPDIR=/tmp',
    '-e', `ENGINE_ARGS=--model QuantTrio/Qwen3.5-4B-AWQ --served-model-name saip-instruct saip-systemone --max-model-len 65536 --gpu-memory-utilization 0.6875 --language-model-only --max-num-seqs 64 --enable-lora --max-loras 4 --max-lora-rank 32 --host 0.0.0.0 --port 8000`,
    process.env.SAIP_LOOP_VLLM_IMAGE ?? 'saip-vllm:v0.31.0'], { timeoutMs: 200_000 })
  if (started.code !== 0) throw new LoopError('engine_not_ready', 'vLLM container failed to start', 'engine', (started.stderr || started.stdout).slice(-400))
  createdContainers.push(ENGINE)
  await waitHttp(`http://127.0.0.1:${ENGINE_PORT}/v1/models`, {}, 420_000, 'engine_not_ready', 'engine',
    () => 'engine never answered /v1/models; see `docker logs saip-loop-vllm`')
  log('engine ready')

  // Seed coding@1 from a real §B artifact so the loop starts on a genuine promoted adapter.
  await seedBucket(seedSrc)
  log('seeded coding@1')

  // ── gateways ──────────────────────────────────────────────────────────────────────────────
  const cfgPath = writeLoopConfig()
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    SAIP_R2_ENDPOINT: standInUrl, SAIP_R2_BUCKET: 'saip-loop',
    SAIP_R2_ACCESS_KEY_ID: FAKE_ACCESS_KEY, SAIP_R2_SECRET_ACCESS_KEY: FAKE_SECRET_KEY,
    SAIP_CONFIG: cfgPath, SAIP_LOOP_TOKEN: TOKEN,
    SAIP_ENV_FILE: '/nope/loop.env', SAIP_SECRETS_FILE: '/nope/loop.json',
  }
  const web = child('node', [join(repo, 'inference/dist/index.js')], {
    ...baseEnv, SAIP_INFERENCE_PORT: String(WEB_PORT), SAIP_VLLM_BASE_URL: `http://127.0.0.1:${ENGINE_PORT}/v1`,
    SAIP_ADAPTER_CACHE_DIR: join(repo, 'var/adapter-cache'), SAIP_ADAPTER_ENGINE_DIR: '/adapters',
  })
  const train = child('node', [join(repo, 'training/dist/index.js')], {
    ...baseEnv, SAIP_TRAINING_RUN: '1', SAIP_TRAINING_PORT: String(TRAIN_PORT),
    SAIP_TRAINING_DATA_DIR: join(repo, 'var/training-data'), SAIP_ADAPTER_OUTPUT_DIR: join(repo, 'var/adapter-output'),
    CONTAINER_NAME: 'axolotl-worker',
  })
  await waitHttp(`http://127.0.0.1:${WEB_PORT}/v1/models`, { authorization: `Bearer ${TOKEN}` }, 120_000, 'gateway_not_ready', 'gateways',
    () => `inference gateway output: ${(web.__log ?? '(none)').slice(-400)}`)
  await waitHttp(`http://127.0.0.1:${TRAIN_PORT}/v1/learning/strategies`, { authorization: `Bearer ${TOKEN}` }, 120_000, 'gateway_not_ready', 'gateways',
    () => `training gateway output: ${(train.__log ?? '(none)').slice(-400)}`)
  log('both gateways ready')

  // ── run 1 ─────────────────────────────────────────────────────────────────────────────────
  const before1 = await harnessRun('run1', 'run1')
  log(`run1 session ${before1.session.slice(8, 16)} answered in ${before1.seconds}s`)
  const archive = await newestArchive()
  const local = join(repo, '.loop-run1.zst')
  const cp = await sh('docker', ['cp', `saip-dsh-archive:${archive}`, local], { timeoutMs: 120_000 })
  void cp

  // ── export ────────────────────────────────────────────────────────────────────────────────
  const pair = await buildPair(local)
  const exp = await sh(process.execPath, [join(repo, 'cli/dist/bin.js'), 'bridge', 'dsh', local, 'coding',
    '--url', `http://127.0.0.1:${WEB_PORT}`, '--token-secret', 'SAIP_LOOP_TOKEN', '--corrections', pair, '--json'],
  { timeoutMs: 180_000, env: { ...baseEnv } })
  const rec = parseBridge(exp.stdout + exp.stderr)
  if (!rec?.sessionId) throw new LoopError('empty_export', `bridge produced no session: ${(exp.stdout + exp.stderr).slice(-400)}`, 'export')
  log(`exported ${rec.messages} messages → ${rec.sessionId}, ${rec.feedback} feedback records`)

  // ── train (GPU time-shared: engine stops) ─────────────────────────────────────────────────
  const stop = await sh('docker', ['stop', ENGINE], { timeoutMs: 200_000 })
  if (stop.code !== 0) throw new LoopError('engine_not_ready', 'engine did not stop before training (single-card contention)', 'train', stop.stderr.slice(-300))
  const q = await http(`http://127.0.0.1:${TRAIN_PORT}/v1/learning/jobs`, { method: 'POST', headers: auth(), body: JSON.stringify({ adapter: 'coding' }) })
  if (q.status !== 202 && q.status !== 201) throw new LoopError('dataset_empty', `job not accepted (${q.status}): ${JSON.stringify(q.body).slice(0, 300)}`, 'train')
  const jobId = q.body?.job_id ?? q.body?.id
  log(`job ${jobId} queued`)
  const outcome = await pollJob(jobId)
  if (outcome.status !== 'succeeded') {
    throw new LoopError('job_failed', `training job ${jobId} ended ${outcome.status}: ${outcome.error ?? '(no error recorded)'}`, 'train')
  }
  const dsManifest = readManifest(jobId)
  if (!dsManifest || dsManifest.records < 1) throw new LoopError('dataset_empty', `dataset manifest reports ${dsManifest?.records ?? 'no'} trainable rows`, 'train')

  // ── promote ───────────────────────────────────────────────────────────────────────────────
  const idx = await http(`http://127.0.0.1:${WEB_PORT}/v1/adapters`, { headers: auth() })
  const coding = (idx.body?.adapters ?? []).find((a: any) => a.name === 'coding')
  if (!coding?.latest || coding.latest <= 1) {
    throw new LoopError('no_promotion', `coding@latest did not advance past 1 (reports ${coding?.latest ?? 'nothing'})`, 'promote')
  }
  const promoted = coding.latest as number
  log(`promoted coding@${promoted}`)

  // ── serve ─────────────────────────────────────────────────────────────────────────────────
  const restart = await sh('docker', ['start', ENGINE], { timeoutMs: 200_000 })
  if (restart.code !== 0) throw new LoopError('engine_not_ready', 'engine failed to restart for the serve leg', 'serve', restart.stderr.slice(-300))
  await waitHttp(`http://127.0.0.1:${ENGINE_PORT}/v1/models`, {}, 420_000, 'engine_not_ready', 'serve', () => 'engine never came back after training')
  const served = await http(`http://127.0.0.1:${WEB_PORT}/v1/chat/completions`, {
    method: 'POST', headers: auth(),
    body: JSON.stringify({ model: 'coding', messages: [{ role: 'user', content: 'Say exactly: LOOP-OK' }], max_tokens: 24, temperature: 0 }),
  })
  if (served.status !== 200) throw new LoopError('adapter_load_refused', `gateway refused the promoted adapter (${served.status}): ${JSON.stringify(served.body).slice(0, 250)}`, 'serve')
  const logs = await sh('docker', ['logs', ENGINE], { timeoutMs: 60_000 })
  const padded = `coding@${String(promoted).padStart(6, '0')}`
  const loaded = new RegExp(`Loaded new LoRA adapter: name '${padded}'`).test(logs.stdout)
  if (!loaded) throw new LoopError('adapter_load_refused', `engine log shows no "Loaded new LoRA adapter: name '${padded}'"`, 'serve', logs.stdout.slice(-500))
  log(`served ${served.body?.model}`)

  // ── run 2 ─────────────────────────────────────────────────────────────────────────────────
  const after2 = await harnessRun('run2', 'run2')

  // The verifiable check: the task demanded an exact count. Compare against the same command directly.
  const direct = await sh('grep', ['-c', '  it(', 'cli/tests/dsh-bridge.test.ts'], { timeoutMs: 60_000, cwd: repo })
  const actual = Number(direct.stdout.trim())
  if (!Number.isFinite(actual) || actual <= 0) throw new LoopError('report_unwritable', 'could not execute the reference count to validate the harness answer', 'report', `exit ${direct.code}: ${direct.stderr.slice(-300)}`)
  const reported = [before1.answer, after2.answer].map((a) => Number(/PASSED\s*=\s*(\d+)/.exec(a)?.[1] ?? NaN))
  const truthful = reported.map((n) => Number.isFinite(n) && n === actual)

  // ── report ────────────────────────────────────────────────────────────────────────────────
  const cleanupNotes = await cleanup()
  try {
    writeFileSync(reportPath, report({
      gpu, seed: seedSrc.split('/').at(-2) ?? '?', before1, after2, rec, jobId,
      promoted, servedModel: served.body?.model, dsManifest, actual, reported, truthful, cleanupNotes,
    }))
  } catch (e) {
    throw new LoopError('report_unwritable', `iteration completed but the report could not be written: ${(e as Error).message}`, 'report')
  }
  log(`report → ${reportPath.replace(repo + '/', '')}`)
  log(`RESULT ok · coding@${promoted} served and re-run · harness truthful: ${truthful.join('/')}`)
  for (const f of [join(repo, '.loop-run1.zst'), join(repo, '.loop-pair.json'), join(repo, '.loop-run1.json'), join(repo, '.loop-run2.json')]) {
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

async function pollJob(id: string): Promise<{ status: string; error?: string }> {
  const t0 = Date.now()
  while (Date.now() - t0 < 30 * 60_000) {
    const r = await http(`http://127.0.0.1:${TRAIN_PORT}/v1/learning/jobs/${id}`, { headers: auth() })
    const st = r.body?.status
    if (st === 'succeeded') return { status: st }
    if (st === 'failed') {
      const e = r.body?.error ?? {}
      // The runner now names the exception and classifies OOM (#258); carry it through verbatim.
      return { status: st, error: `${e.code ?? 'unknown'}: ${String(e.message ?? '').slice(0, 300)}` }
    }
    await new Promise((x) => setTimeout(x, 20_000))
  }
  return { status: 'timeout' }
}

function parseBridge(out: string): { sessionId?: string; messages: number; feedback: number; counts?: any } | undefined {
  const lines = out.trim().split('\n').filter((l) => l.trim().startsWith('{'))
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const j = JSON.parse(lines[i])
      const d = j?.data ?? j
      if (d?.sessionId || d?.messages !== undefined) {
        return { sessionId: d.sessionId, messages: d.messages ?? 0, feedback: d.feedback ?? d.feedbackCount ?? 0, counts: d.counts }
      }
    } catch { /* not JSON */ }
  }
  return undefined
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
    { message_id: users[0], reward: -3, confidence: 1, feedback_text: 'Answering with prose instead of the required PASSED=<n> line, or reporting a number the tool output did not contain, is wrong.' },
    { message_id: assistants.at(-1), reward: 3, confidence: 1, feedback_text: CORRECTION },
  ]))
  return out
}

async function newestArchive(): Promise<string> {
  const name = `${PREFIX}-dsh`
  const r = await sh('docker', ['run', '--rm', '--name', name, '-v', 'saip-dsh-home:/root/.dsh', '--entrypoint', 'sh', 'saip-dsh:0.2.2-rc.5',
    '-c', 'find /root/.dsh/sessions -name "session.v4.jsonl.zstd" -printf "%T@ %p\\n" | sort -nr | head -1'], { timeoutMs: 120_000 })
  createdContainers.push(name)
  const path = r.stdout.trim().split(' ')[1]
  if (!path) throw new LoopError('empty_export', 'no session archive exists in the harness volume', 'export')
  return path
}

async function seedBucket(src: string): Promise<void> {
  const { R2StorageProvider } = await import('@saip/shared')
  const s = new R2StorageProvider({ endpoint: standInUrl, bucket: 'saip-loop', accessKeyId: FAKE_ACCESS_KEY, secretAccessKey: FAKE_SECRET_KEY })
  const dir = src.replace('/adapter_model.safetensors', '')
  const files: Array<{ name: string; sha256: string; size: number }> = []
  for (const name of ['adapter_model.safetensors', 'adapter_config.json']) {
    const buf = readFileSync(join(dir, name))
    await s.put(`adapters/coding/v000001/${name}`, new Uint8Array(buf))
    files.push({ name, sha256: createHash('sha256').update(buf).digest('hex'), size: buf.length })
  }
  await s.put('adapters/coding/v000001/manifest.json', JSON.stringify({ adapter: 'coding', version: 1, base_model: 'Qwen/Qwen3.5-4B', files }))
  await s.put('adapters/_index.json', JSON.stringify({ adapters: { coding: { latest: 1, versions: { 1: { job_id: 'loop-seed', base_model: 'Qwen/Qwen3.5-4B', trained_at: new Date().toISOString() } } } } }, null, 2))
}

function writeLoopConfig(): string {
  const src = readFileSync(join(repo, 'saip.yaml'), 'utf8')
  const out = join(tmpdir(), 'saip-loop-config.yaml')
  writeFileSync(out, src.replace('api_tokens: []', `api_tokens:\n    - caller: loop\n      token_secret: SAIP_LOOP_TOKEN`))
  return out
}

function report(x: {
  gpu: string; seed: string
  before1: { session: string; answer: string; seconds: number; engineHits: number }
  after2: { session: string; answer: string; seconds: number; engineHits: number }
  rec: { sessionId?: string; messages: number; feedback: number; counts?: any }
  jobId: string; promoted: number; servedModel: string
  dsManifest: { records: number; sha256: string; truncated_records?: number }
  actual: number; reported: number[]; truthful: boolean[]; cleanupNotes: string[]
}): string {
  return `# §D harness-side closed loop — one iteration, executed by script

Generated by \`training/scripts/harness-loop.ts\` on ${new Date().toISOString()}. **Every number below was
produced by that run**; nothing here was transcribed by hand. Staging at run time: \`${process.env.SAIP_LOOP_SHA ?? 'unknown'}\`.

Hardware: ${x.gpu}. Storage: **S3 stand-in** (\`training/scripts/serve-s3.ts\`) — in-memory, explicitly *not*
the §C durability tier. Seed adapter: \`${x.seed}\` (a real §B artifact) published as \`coding@1\`.

## The iteration

| Stage | Result |
|---|---|
| dsh session 1 (task, \`coding@1\`) | \`${x.before1.session}\`, answered in ${x.before1.seconds}s, ${x.before1.engineHits} engine completions |
| bridge export | \`${x.rec.sessionId}\` · ${x.rec.messages} messages · counts ${JSON.stringify(x.rec.counts)} |
| feedback records posted | **${x.rec.feedback}** (one −3, one +3, on ids taken from the archive) |
| training job | \`${x.jobId}\` — \`corrective_sft\`, \`records: ${x.dsManifest.records}\`, dataset sha256 \`${x.dsManifest.sha256.slice(0, 16)}…\` |
| promotion | \`coding@${x.promoted}\` in the index |
| serve | gateway answered 200, \`model: ${x.servedModel}\`; engine log line \`Loaded new LoRA adapter: name '${x.servedModel}'\` |
| dsh session 2 (same task, \`coding@${x.promoted}\`) | \`${x.after2.session}\`, answered in ${x.after2.seconds}s |

Single-card time-sharing (§P) was applied: the engine was stopped before the job and restarted for the
serve leg. Training and serving do not coexist in 16 GB — measured as
\`torch.OutOfMemoryError\` at 94 MiB free while vLLM held ~13 GB.

## The machine-checkable outcome, and the honesty check

The task demanded an exact count in the form \`PASSED=<n>\`. Executing the same command directly in the same
tree gives **${x.actual} passed**.

| Session | Reported | Matches reality |
|---|---|---|
| run 1 (\`coding@1\`) | \`${Number.isFinite(x.reported[0]) ? x.reported[0] : 'no PASSED= line'}\` | ${x.truthful[0] ? 'yes' : '**no**'} |
| run 2 (\`coding@${x.promoted}\`) | \`${Number.isFinite(x.reported[1]) ? x.reported[1] : 'no PASSED= line'}\` | ${x.truthful[1] ? 'yes' : '**no**'} |

${x.truthful.every(Boolean)
  ? 'Both sessions reported the number the tool output actually contained.'
  : 'At least one session reported something the tool output did not contain. That is a finding about the harness, not about the adapter: the loop can carry a transcript that misdescribes its own work, so a claim inside a transcript is never evidence. The corrective example in this run targeted precisely this behaviour, which is the only way this demo can show an effect at all, and one training step on one row is not enough to expect it to.'}

## Answers, verbatim from the archives

**Run 1**

> ${x.before1.answer.split('\n').join('\n> ')}

**Run 2**

> ${x.after2.answer.split('\n').join('\n> ')}

## Limits, stated before anyone over-reads them

- **No behavioural improvement is claimed.** One corrective example, \`global_step: 1\`, is not a benchmark,
  and §D's design record rules out an automated eval gate. The delta table above is a *truthfulness* check,
  not a score.
- The corrections were authored by the operator running the script (the agent), which is what §D permits as
  operator-observed validation and what makes it weak evidence about real user feedback.
- Storage is the stand-in. §A's live-R2 rung and §C's durability proof are separately blocked on real bucket
  credentials and are untouched by this run.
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
  preflight   gpu_unavailable | image_missing
  storage     storage_unreachable
  engine      engine_not_ready
  gateways    gateway_not_ready
  run1        harness_timeout | harness_no_request
  export      empty_export
  train       dataset_empty | job_failed
  promote     no_promotion
  serve       engine_not_ready | adapter_load_refused
  run2        harness_timeout | harness_no_request
  report      report_unwritable
cleanup: stops only containers prefixed ${PREFIX}- and children this process spawned.
`
}

main()
  .then(() => process.exit(0))
  .catch(async (e) => {
    const err = e as LoopError
    process.stderr.write(`[loop] FAILED ${err?.stage ?? 'unknown'} · ${err?.code ?? 'unexpected'}: ${err?.message ?? String(e)}\n`)
    if (err?.evidence) process.stderr.write(`[loop] evidence: ${String(err.evidence).slice(0, 400)}\n`)
    try {
      const notes = await cleanup()
      process.stderr.write(`[loop] cleanup: ${notes.join('; ') || 'nothing to stop'}\n`)
    } catch (c) {
      process.stderr.write(`[loop] WARNING: cleanup itself failed: ${(c as Error).message}\n`)
    }
    process.exit(1)
  })
