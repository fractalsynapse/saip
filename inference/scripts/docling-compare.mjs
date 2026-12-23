#!/usr/bin/env node
/**
 * Bounded live comparison harness for the Docling V2 PDF parser (#489).
 *
 * Preconditions:
 *   - `pnpm -r build` has produced `inference/dist` and `shared/dist`.
 *   - The live gateway has read access to the source PDF keys (R2 env loaded with --env-file=.env).
 *   - The Docling service is reachable at SAIP_DOCLING_BASE_URL, or --start is passed after the
 *     preflight grants enough RAM/VRAM headroom.
 *
 * The harness never mutates the live knowledge collections: both parsers run through an in-process
 * gateway with MemoryStorage, while the source PDF bytes are read from R2. That keeps the trial
 * bounded and lets us compare PDF.js and Docling on the exact same source bytes.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { freemem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { capabilityLimit, computeBoundedCapMB, parseCgroupMemoryStats, verifyBoundedContainer } from './docling-bounded.mjs'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, '../..')
const composePath = join(repoRoot, 'inference/docker-compose.yml')
const configPath = join(repoRoot, 'saip.yaml')
const extensionsDir = join(repoRoot, '.saip/extensions')

const DEFAULT_IDS = '2602.07590v1,2603.11249v4'
const DEFAULT_OUT = 'var/docling-comparison'
const DEFAULT_BOUNDED_IDS = '2602.07590v1'
const DEFAULT_BOUNDED_OUT = 'var/docling-bounded-trial'
const DEFAULT_BOUNDED_TIMEOUT_MS = 1_800_000
const DEFAULT_BOUNDED_THREADS = 1
const DEFAULT_BOUNDED_CPUS = 1
const DEFAULT_WARMUP_TIMEOUT_MS = 600_000
const DOCLING_IMAGE = 'quay.io/docling-project/docling-serve-cpu:v1.43.0'
const DOCLING_MODEL_VOLUMES = {
  'ibm-granite/granite-docling-v2-500m': 'saip-docling-granite-500m',
  'ibm-granite/granite-docling-v2-2b': 'saip-docling-granite-2b',
}
const DEFAULT_MIN_AVAILABLE_MB = 12 * 1024
const DEFAULT_MIN_FREE_VRAM_MB = 4 * 1024

const help = `Usage: node --env-file=.env inference/scripts/docling-compare.mjs [options]

Options:
  --ids <rev,rev>            arXiv source revisions to compare (default: ${DEFAULT_IDS})
  --out <dir>                Output directory (default: ${DEFAULT_OUT})
  --gateway <url>            Live gateway URL (default: SAIP_GATEWAY_URL or http://127.0.0.1:8711)
  --base-url <url>           Docling base URL (default: SAIP_DOCLING_BASE_URL or http://127.0.0.1:5001)
  --preset <preset>          Docling VLM preset (default: SAIP_DOCLING_VLM_PRESET or granite_docling_v2_500m)
  --min-available-mb <mb>    Required MemAvailable (default: ${DEFAULT_MIN_AVAILABLE_MB})
  --min-free-vram-mb <mb>    Required free VRAM if nvidia-smi is available (default: ${DEFAULT_MIN_FREE_VRAM_MB})
  --check                    Print preflight headroom and exit; never starts anything
  --start                    Start the pinned docling Compose profile after preflight grants headroom
  --bounded                  Constrained-host trial: one paper, hard-capped CPU container, timeout;
                             starts and removes its own container, and is NOT full comparison evidence
  --bounded-mem-limit-mb <mb>  Override the bounded memory cap (default: 65% of MemAvailable+SwapFree,
                             max 6144 MiB, at least 1024 MiB, with 512 MiB host reserve)
  --timeout-ms <ms>          Bounded parser timeout (default: SAIP_DOCLING_BOUNDED_TIMEOUT_MS or 1800000)
  --warmup-timeout-ms <ms>   Model warm-up/readiness timeout (default: SAIP_DOCLING_WARMUP_TIMEOUT_MS or 600000)
  --bounded-threads <n>      Bounded torch/OpenMP/MKL intra-op threads (default: 1; one worker stays fixed)
  --bounded-cpus <n>         Bounded CPU quota in CPUs (default: 1; memory cap stays unchanged)
  --help                     Show this help

Low headroom refuses both --start and the comparison; it never silently runs the model under
memory pressure. The comparison reads source PDFs from R2 and writes processed Markdown, structure,
assets and metrics under --out for each parser.

Bounded mode is deliberately separate: it uses MemAvailable+SwapFree instead of the full 12 GiB/4 GiB
gates, sets a hard cgroup memory cap and one worker/thread, converts only 2602.07590v1, and stops on a
timeout or OOM. Its single-paper output is never accepted for the collection apply.
`

function parseArgs(argv) {
  const args = {
    ids: DEFAULT_IDS, out: DEFAULT_OUT, gateway: process.env.SAIP_GATEWAY_URL || 'http://127.0.0.1:8711',
    baseUrl: process.env.SAIP_DOCLING_BASE_URL || 'http://127.0.0.1:5001',
    preset: process.env.SAIP_DOCLING_VLM_PRESET || 'granite_docling_v2_500m',
    minAvailableMB: Number(process.env.SAIP_DOCLING_MIN_AVAILABLE_MB || DEFAULT_MIN_AVAILABLE_MB),
    minFreeVramMB: Number(process.env.SAIP_DOCLING_MIN_FREE_VRAM_MB || DEFAULT_MIN_FREE_VRAM_MB),
    bounded: false, boundedMemLimitMB: process.env.SAIP_DOCLING_BOUNDED_MEM_LIMIT_MB,
    boundedThreads: Number(process.env.SAIP_DOCLING_BOUNDED_THREADS || DEFAULT_BOUNDED_THREADS),
    boundedCpus: Number(process.env.SAIP_DOCLING_BOUNDED_CPUS || DEFAULT_BOUNDED_CPUS),
    timeoutMs: undefined, outExplicit: false, idsExplicit: false,
    warmupTimeoutMs: Number(process.env.SAIP_DOCLING_WARMUP_TIMEOUT_MS || DEFAULT_WARMUP_TIMEOUT_MS),
    check: false, start: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`)
      return argv[++i]
    }
    if (arg === '--help' || arg === '-h') { console.log(help); process.exit(0) }
    else if (arg === '--check') args.check = true
    else if (arg === '--start') args.start = true
    else if (arg === '--bounded') args.bounded = true
    else if (arg === '--bounded-mem-limit-mb') args.boundedMemLimitMB = Number(next())
    else if (arg === '--timeout-ms') args.timeoutMs = Number(next())
    else if (arg === '--warmup-timeout-ms') args.warmupTimeoutMs = Number(next())
    else if (arg === '--bounded-threads') args.boundedThreads = Number(next())
    else if (arg === '--bounded-cpus') args.boundedCpus = Number(next())
    else if (arg === '--ids') { args.ids = next(); args.idsExplicit = true }
    else if (arg === '--out') { args.out = next(); args.outExplicit = true }
    else if (arg === '--gateway') args.gateway = next()
    else if (arg === '--base-url') args.baseUrl = next()
    else if (arg === '--preset') args.preset = next()
    else if (arg === '--min-available-mb') args.minAvailableMB = Number(next())
    else if (arg === '--min-free-vram-mb') args.minFreeVramMB = Number(next())
    else throw new Error(`unknown argument: ${arg}`)
  }
  args.gateway = args.gateway.replace(/\/+$/, '')
  args.baseUrl = args.baseUrl.replace(/\/+$/, '')
  args.ids = args.ids.split(',').map((id) => id.trim()).filter(Boolean)
  if (args.bounded) {
    if (!args.idsExplicit) args.ids = DEFAULT_BOUNDED_IDS.split(',')
    if (args.ids.length !== 1) throw new Error('--bounded accepts exactly one arXiv source revision')
    if (!args.outExplicit) args.out = DEFAULT_BOUNDED_OUT
    args.timeoutMs = args.timeoutMs ?? Number(process.env.SAIP_DOCLING_BOUNDED_TIMEOUT_MS || DEFAULT_BOUNDED_TIMEOUT_MS)
    if (!Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0) throw new Error('invalid --timeout-ms')
    if (!Number.isInteger(args.boundedThreads) || args.boundedThreads < 1 || args.boundedThreads > 64) {
      throw new Error('invalid --bounded-threads')
    }
    if (!Number.isInteger(args.boundedCpus) || args.boundedCpus < 1 || args.boundedCpus > 64) {
      throw new Error('invalid --bounded-cpus')
    }
    if (args.boundedMemLimitMB !== undefined && args.boundedMemLimitMB !== null && args.boundedMemLimitMB !== ''
      && (!Number.isFinite(Number(args.boundedMemLimitMB)) || Number(args.boundedMemLimitMB) <= 0)) {
      throw new Error('invalid --bounded-mem-limit-mb')
    }
  }
  if (!args.ids.length) throw new Error('at least one arXiv source revision is required')
  if (!Number.isFinite(args.minAvailableMB) || args.minAvailableMB < 0) throw new Error('invalid --min-available-mb')
  if (!Number.isFinite(args.minFreeVramMB) || args.minFreeVramMB < 0) throw new Error('invalid --min-free-vram-mb')
  if (!Number.isFinite(args.warmupTimeoutMs) || args.warmupTimeoutMs <= 0) throw new Error('invalid --warmup-timeout-ms')
  return args
}

function memoryInfo() {
  let availableMB = null
  let swapFreeMB = 0
  try {
    const meminfo = readFileSync('/proc/meminfo', 'utf8')
    const available = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB$/m)
    const swap = meminfo.match(/^SwapFree:\s+(\d+)\s+kB$/m)
    if (available) availableMB = Math.round(Number(available[1]) / 1024)
    if (swap) swapFreeMB = Math.round(Number(swap[1]) / 1024)
  } catch { /* fall back below */ }
  if (availableMB === null) availableMB = Math.round(freemem() / 1024 / 1024)
  return { availableMB, swapFreeMB }
}

function vramFreeMB() {
  const result = spawnSync('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits'], { encoding: 'utf8' })
  if (result.status !== 0 || !result.stdout.trim()) return null
  const values = result.stdout.trim().split(/\s+/).map(Number).filter(Number.isFinite)
  return values.length ? Math.min(...values) : null
}

function qemuCount() {
  const result = spawnSync('pgrep', ['-c', 'qemu-system-x86'], { encoding: 'utf8' })
  if (result.status !== 0) return 0
  return Number(result.stdout.trim()) || 0
}

function preflight(args) {
  const memory = memoryInfo()
  const availableMB = memory.availableMB
  const vramMB = vramFreeMB()
  if (args.bounded) {
    const cap = computeBoundedCapMB({
      availableMB,
      swapFreeMB: memory.swapFreeMB,
      overrideMB: args.boundedMemLimitMB === undefined || args.boundedMemLimitMB === null || args.boundedMemLimitMB === ''
        ? undefined : Number(args.boundedMemLimitMB),
    })
    return {
      mode: 'bounded',
      ok: cap.ok,
      availableMB,
      swapFreeMB: memory.swapFreeMB,
      capMB: cap.capMB,
      defaultCapMB: cap.defaultCapMB,
      budgetMB: cap.budgetMB,
      reserveMB: cap.reserveMB,
      fraction: cap.fraction,
      minCapMB: 1024,
      maxCapMB: 6144,
      capReasons: cap.reasons,
      vramFreeMB: vramMB,
      qemuGuests: qemuCount(),
    }
  }
  const ok = availableMB !== null && availableMB >= args.minAvailableMB
    && (vramMB === null || vramMB >= args.minFreeVramMB)
  return {
    mode: 'full',
    ok,
    availableMB,
    swapFreeMB: memory.swapFreeMB,
    minAvailableMB: args.minAvailableMB,
    vramFreeMB: vramMB,
    minFreeVramMB: args.minFreeVramMB,
    qemuGuests: qemuCount(),
  }
}

function printPreflight(report) {
  console.log(JSON.stringify({ preflight: report }, null, 2))
  if (!report.ok) {
    console.error(report.mode === 'bounded'
      ? `Bounded Docling trial refused: ${report.capReasons?.join(', ') || 'insufficient memory budget'}; the Docling container was not started and no conversion ran.`
      : 'Docling trial refused: not enough RAM/VRAM headroom; the Docling service was not started and no conversion ran.')
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function serviceReady(baseUrl, timeoutMs = 30_000, abortCheck) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (abortCheck) {
      const reason = abortCheck()
      if (reason) {
        const error = new Error(reason)
        error.code = 'bounded_container_aborted'
        throw error
      }
    }
    try {
      const res = await fetch(`${baseUrl}/ready`, { signal: AbortSignal.timeout(5_000) })
      if (res.ok) return true
      if (res.status !== 404) { /* retry while the model warms */ }
    } catch { /* retry */ }
    await sleep(5_000)
  }
  return false
}

async function startService(args, envOverrides = {}, options = {}) {
  if (!options.forceRecreate && await serviceReady(args.baseUrl, 2_000)) return true
  let port = '5001'
  try { port = new URL(args.baseUrl).port || port } catch { /* use default */ }
  console.error(`Starting pinned docling Compose profile on host port ${port} ...`)
  const upArgs = ['compose', '-f', composePath, '--profile', 'docling', 'up', '-d']
  if (options.forceRecreate) upArgs.push('--force-recreate')
  upArgs.push('docling')
  const result = spawnSync('docker', upArgs, {
    stdio: 'inherit',
    env: { ...process.env, SAIP_DOCLING_PORT: process.env.SAIP_DOCLING_PORT || port, ...envOverrides },
  })
  if (result.status !== 0) throw new Error(`docker compose failed with exit ${result.status}`)
  if (options.waitReady === false) return true
  return serviceReady(args.baseUrl, Number(process.env.SAIP_DOCLING_READY_TIMEOUT_MS || 900_000), options.abortCheck)
}

function composeContainerId() {
  const result = spawnSync('docker', ['compose', '-f', composePath, '--profile', 'docling', 'ps', '-a', '-q', 'docling'], { encoding: 'utf8' })
  if (result.status !== 0) return null
  return result.stdout.trim().split(/\s+/).filter(Boolean)[0] || null
}

function inspectDockerContainer(id) {
  const result = spawnSync('docker', ['inspect', id], { encoding: 'utf8' })
  if (result.status !== 0) return null
  try {
    const parsed = JSON.parse(result.stdout)
    return Array.isArray(parsed) ? parsed[0] : parsed
  } catch { return null }
}

function cgroupMemoryStats(pid) {
  if (!pid) return { memoryMaxBytes: null, memoryPeakBytes: null, oomKillEvents: 0, oomEvents: 0, cgroup: null }
  try {
    const line = readFileSync(`/proc/${pid}/cgroup`, 'utf8').split('\n').find((entry) => entry.startsWith('0::'))
    if (!line) return { memoryMaxBytes: null, memoryPeakBytes: null, oomKillEvents: 0, oomEvents: 0, cgroup: null }
    const cgroup = line.slice(3).trim()
    const base = `/sys/fs/cgroup${cgroup}`
    const read = (name) => {
      try { return readFileSync(`${base}/${name}`, 'utf8') } catch { return null }
    }
    return { ...parseCgroupMemoryStats(read('memory.max'), read('memory.peak'), read('memory.events')), cgroup }
  } catch {
    return { memoryMaxBytes: null, memoryPeakBytes: null, oomKillEvents: 0, oomEvents: 0, cgroup: null }
  }
}

function inspectContainerResource(capMB) {
  const id = composeContainerId()
  if (!id) {
    return {
      found: false,
      verification: {
        ok: false,
        failures: [{ code: 'bounded_container_missing', message: 'the bounded docling container does not exist' }],
      },
    }
  }
  const inspect = inspectDockerContainer(id)
  if (!inspect?.State) {
    return {
      found: false, id,
      verification: {
        ok: false,
        failures: [{ code: 'bounded_container_uninspectable', message: 'docker inspect did not return container state' }],
      },
    }
  }
  const state = inspect.State
  const host = inspect.HostConfig ?? {}
  const cgroup = cgroupMemoryStats(state.Pid)
  const verification = verifyBoundedContainer({
    capMB,
    hostMemoryBytes: host.Memory,
    hostMemorySwapBytes: host.MemorySwap,
    cgroupMemoryMaxBytes: cgroup.memoryMaxBytes,
    cgroupMemoryPeakBytes: cgroup.memoryPeakBytes,
    cgroupOomKillEvents: cgroup.oomKillEvents,
    oomKilled: state.OOMKilled,
    exitCode: state.ExitCode,
    running: state.Running,
  })
  const threadEnv = {}
  for (const entry of inspect.Config?.Env ?? []) {
    if (/^(UVICORN_WORKERS|DOCLING_SERVE_ENG_LOC_NUM_WORKERS|DOCLING_SERVE_ENG_LOC_SHARE_MODELS|DOCLING_NUM_THREADS|OMP_NUM_THREADS|MKL_NUM_THREADS|DOCLING_PERF_)/.test(entry)) {
      const index = entry.indexOf('=')
      if (index > 0) threadEnv[entry.slice(0, index)] = entry.slice(index + 1)
    }
  }
  return {
    found: true,
    id,
    verification,
    state: {
      running: Boolean(state.Running),
      oomKilled: Boolean(state.OOMKilled),
      exitCode: state.ExitCode,
      restartCount: inspect.RestartCount ?? 0,
    },
    limits: { hostMemoryBytes: host.Memory, hostMemorySwapBytes: host.MemorySwap, nanoCpus: host.NanoCpus },
    cgroup,
    threadEnv,
  }
}

function containerAbortCheck() {
  const id = composeContainerId()
  if (!id) return 'bounded docling container is missing'
  const inspect = inspectDockerContainer(id)
  if (!inspect?.State) return 'cannot inspect bounded docling container'
  if (inspect.State.OOMKilled) return 'bounded docling container was OOM-killed'
  if (!inspect.State.Running) return `bounded docling container exited with code ${inspect.State.ExitCode}`
  return null
}

function stopBoundedContainer() {
  const stop = spawnSync('docker', ['compose', '-f', composePath, '--profile', 'docling', 'stop', 'docling'], { encoding: 'utf8' })
  const rm = spawnSync('docker', ['compose', '-f', composePath, '--profile', 'docling', 'rm', '-f', 'docling'], { encoding: 'utf8' })
  return {
    stopStatus: stop.status,
    stopError: stop.stderr.trim() || undefined,
    removeStatus: rm.status,
    removeError: rm.stderr.trim() || undefined,
  }
}

function containerLogTail(id, lines = 5000) {
  if (!id) return undefined
  const result = spawnSync('docker', ['logs', '--tail', String(lines), id], { encoding: 'utf8' })
  const text = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
  if (!text) return undefined
  const meaningful = text.split('\n')
    .filter((line) => !/GET \/v1\/status\/poll|TENANT_ID|GET \/ready|GET \/v1\/capabilities|GET \/version/.test(line))
    .join('\n')
    .trim()
  return (meaningful || text).slice(-24_000)
}

async function serviceDiagnosticInfo(args) {
  const read = async (path) => {
    const response = await fetch(`${args.baseUrl}${path}`, { signal: AbortSignal.timeout(5_000) })
    if (!response.ok) throw new Error(`${path} returned ${response.status}`)
    return await response.json()
  }
  const capabilities = await read('/v1/capabilities')
  let version = null
  try { version = await read('/version') } catch { /* version is optional */ }
  return { capabilities, version }
}

function containerModelCache(id) {
  if (!id) return { error: 'no container id' }
  const script = [
    'import glob, json, os',
    'roots = [os.environ.get("HF_HOME", "/cache/huggingface"), "/opt/app-root/src/.cache/docling/models"]',
    'matches = []',
    'for root in roots:',
    '    if os.path.isdir(root):',
    '        matches.extend(sorted(glob.glob(os.path.join(root, "**", "*granite*docling*"), recursive=True)))',
    'matches = [path for path in sorted(set(matches)) if os.path.isdir(path) and os.path.exists(os.path.join(path, "config.json")) and os.path.exists(os.path.join(path, "model.safetensors")) and os.path.exists(os.path.join(path, "tokenizer.json"))]',
    'print(json.dumps({"roots": roots, "matches": matches[:80]}))',
  ].join('\n')
  const result = spawnSync('docker', ['exec', id, 'python', '-c', script], { encoding: 'utf8' })
  if (result.status !== 0) {
    return { error: (result.stderr || result.stdout || `docker exec failed with ${result.status}`).trim().slice(0, 2_000) }
  }
  try { return JSON.parse(result.stdout.trim()) } catch {
    return { error: `could not parse model cache listing: ${result.stdout.trim().slice(0, 500)}` }
  }
}

const MODEL_REPOS_BY_PRESET = {
  default: 'ibm-granite/granite-docling-v2-500m',
  granite_docling_v2_500m: 'ibm-granite/granite-docling-v2-500m',
  granite_docling_v2_2b: 'ibm-granite/granite-docling-v2-2b',
}

function ensureModelWeights(id, args) {
  if (!id) return { skipped: true, reason: 'no managed Docling container' }
  const repo = MODEL_REPOS_BY_PRESET[args.preset]
  if (!repo) return { skipped: true, reason: `preset ${args.preset} has no known HF repo mapping` }
  const artifactsPath = '/opt/app-root/src/.cache/docling/models'
  const modelDir = `${artifactsPath}/${repo.replace('/', '--')}`
  const artifactsCheck = spawnSync('docker', ['exec', id, 'test', '-d', artifactsPath], { encoding: 'utf8' })
  if (artifactsCheck.status !== 0) {
    return { skipped: true, reason: 'image has no artifacts_path directory; Docling will auto-download', repo }
  }
  const hasWeights = () => spawnSync(
    'docker',
    ['exec', id, 'sh', '-c', `test -f '${modelDir}/config.json' && test -f '${modelDir}/model.safetensors' && test -f '${modelDir}/tokenizer.json'`],
    { encoding: 'utf8' },
  ).status === 0
  const presentBefore = hasWeights()
  if (presentBefore) return { repo, modelDir, presentBefore: true, downloaded: false }
  // Named volumes are created root-owned; the image runs as uid 1001:0, so prepare the mount
  // before the downloader writes its .cache metadata there.
  const permissionPrep = spawnSync(
    'docker',
    ['exec', '-u', '0', id, 'sh', '-c', `mkdir -p '${modelDir}' /cache/huggingface && chown -R 1001:0 '${modelDir}' /cache/huggingface`],
    { encoding: 'utf8' },
  )
  console.error(`Downloading ${repo} into the Docling artifacts path inside the capped container ...`)
  const result = spawnSync(
    'docker',
    ['exec', id, 'docling-tools', 'models', 'download-hf-repo', repo, '-o', artifactsPath],
    {
      encoding: 'utf8',
      timeout: Number(process.env.SAIP_DOCLING_MODEL_DOWNLOAD_TIMEOUT_MS || 900_000),
      maxBuffer: 16 * 1024 * 1024,
    },
  )
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().slice(-8_000)
  const presentAfter = hasWeights()
  const record = {
    repo, modelDir, presentBefore: false, downloaded: true,
    permissionPrepStatus: permissionPrep.status,
    ...(permissionPrep.status !== 0 ? { permissionPrepError: (permissionPrep.stderr || permissionPrep.stdout || '').trim().slice(0, 1_000) } : {}),
    downloadStatus: result.status,
    timedOut: Boolean(result.error?.code === 'ETIMEDOUT'),
    output: output || undefined,
    presentAfter,
  }
  if (result.error?.code === 'ETIMEDOUT') {
    throw Object.assign(new Error(`model download for ${repo} timed out`), { code: 'model_download_timeout', modelBootstrap: record })
  }
  if (result.status !== 0 || !presentAfter) {
    throw Object.assign(
      new Error(`could not fetch model weights ${repo} into ${modelDir}: ${output.slice(-1_500) || `exit ${result.status}`}`),
      { code: 'model_weights_unavailable', modelBootstrap: record },
    )
  }
  return record
}

/**
 * Prepare the Granite model in its persistent artifacts-path volume before the Docling container
 * starts. With DOCLING_SERVE_DEFAULT_PIPELINE=vlm the server warms the preset at boot, so the
 * weights must already exist before startup; a one-off capped container performs only the download.
 */
function ensureModelWeightsBeforeStart(args, capMB) {
  const repo = MODEL_REPOS_BY_PRESET[args.preset]
  if (!repo) return { skipped: true, reason: `preset ${args.preset} has no known HF repo mapping` }
  const volume = DOCLING_MODEL_VOLUMES[repo]
  if (!volume) return { skipped: true, reason: `no persistent model volume mapped for ${repo}`, repo }
  const cap = Number.isFinite(capMB) && capMB > 0
    ? capMB
    : Number(process.env.SAIP_DOCLING_BOOTSTRAP_MEM_LIMIT_MB || 8192)
  const modelDir = `/opt/app-root/src/.cache/docling/models/${repo.replace('/', '--')}`
  const runArgs = [
    'run', '--rm', '--user', '0',
    '--memory', `${cap}m`, '--memory-swap', `${cap}m`, '--cpus', '1',
    '--entrypoint', 'sh',
    '-e', 'HF_HOME=/cache/huggingface',
    '-v', 'saip-docling-cache:/cache/huggingface',
    '-v', `${volume}:${modelDir}`,
    DOCLING_IMAGE,
  ]
  const started = Date.now()
  const checkScript = `test -f '${modelDir}/config.json' && test -f '${modelDir}/model.safetensors' && test -f '${modelDir}/tokenizer.json'`
  const check = spawnSync('docker', [...runArgs, '-c', checkScript], { encoding: 'utf8', timeout: 120_000 })
  if (check.status === 0) {
    return { repo, volume, modelDir, presentBefore: true, downloaded: false, elapsed_ms: Date.now() - started }
  }
  console.error(`Preparing ${repo} in volume ${volume} before Docling startup ...`)
  const script = [
    `mkdir -p '${modelDir}' /cache/huggingface`,
    `chown -R 1001:0 '${modelDir}' /cache/huggingface`,
    `/opt/app-root/bin/docling-tools models download-hf-repo '${repo}' -o '/opt/app-root/src/.cache/docling/models'`,
    'status=$?',
    `chown -R 1001:0 '${modelDir}' /cache/huggingface`,
    'exit $status',
  ].join('; ')
  const result = spawnSync('docker', [...runArgs, '-c', script], {
    encoding: 'utf8',
    timeout: Number(process.env.SAIP_DOCLING_MODEL_DOWNLOAD_TIMEOUT_MS || 900_000),
    maxBuffer: 16 * 1024 * 1024,
  })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().slice(-8_000)
  const timedOut = result.error?.code === 'ETIMEDOUT'
  const verify = spawnSync('docker', [...runArgs, '-c', checkScript], { encoding: 'utf8', timeout: 120_000 })
  const presentAfter = verify.status === 0
  const record = {
    repo, volume, modelDir, presentBefore: false, downloaded: true,
    downloadStatus: result.status,
    timedOut,
    output: output || undefined,
    presentAfter,
    elapsed_ms: Date.now() - started,
  }
  if (timedOut) {
    throw Object.assign(new Error(`model download for ${repo} timed out`), { code: 'model_download_timeout', modelBootstrap: record })
  }
  if (result.status !== 0 || !presentAfter) {
    throw Object.assign(
      new Error(`could not prepare model weights ${repo} in ${volume}: ${output.slice(-1_500) || `exit ${result.status}`}`),
      { code: 'model_weights_unavailable', modelBootstrap: record },
    )
  }
  return record
}

function summarizeDiagnostics(info, args, pdfjsMetric) {
  const capabilities = info?.capabilities ?? {}
  const stages = capabilities.stages ?? {}
  const vlmStage = stages.vlm
    ?? Object.values(stages).find((stage) => stage?.option?.includes('vlm'))
    ?? Object.values(stages).find((stage) => (stage?.presets ?? []).some((preset) => preset.id === args.preset))
  const vlmPresets = (vlmStage?.presets ?? []).map((preset) => preset.id)
  const pipelines = capabilities.pipelines ?? {}
  const limits = capabilities.limits ?? {}
  const maxPages = capabilityLimit(limits.max_num_pages)
  const maxFileSize = capabilityLimit(limits.max_file_size)
  const pdfPages = Number.isFinite(Number(pdfjsMetric?.pageHeadings)) ? Number(pdfjsMetric.pageHeadings) : null
  return {
    capabilities,
    version: info?.version ?? null,
    vlmPreset: args.preset,
    vlmDefault: vlmStage?.default ?? null,
    vlmPresets,
    presetSupported: vlmPresets.length ? vlmPresets.includes(args.preset) : null,
    pipelines,
    pipelineAllowed: Array.isArray(pipelines.allowed) ? pipelines.allowed.includes('vlm') : null,
    limits,
    maxPages,
    maxFileSize,
    pdfPages,
    capabilitiesChecked: Boolean(info?.capabilities),
  }
}

async function gatewayJson(args, path) {
  const token = process.env.SAIP_GATEWAY_TOKEN || process.env.SAIP_SUITE_TOKEN
  if (!token) throw new Error('SAIP_GATEWAY_TOKEN is required to read the live gateway index')
  const res = await fetch(`${args.gateway}${path}`, { headers: { authorization: `Bearer ${token}` } })
  if (!res.ok) throw new Error(`gateway ${path} returned ${res.status}`)
  return await res.json()
}

async function fetchAllDocuments(args) {
  const all = []
  for (let offset = 0; offset < 10_000; offset += 1000) {
    const page = await gatewayJson(args, `/v1/data/documents?limit=1000&offset=${offset}`)
    all.push(...(page.entries ?? []))
    if ((page.entries ?? []).length < 1000) break
  }
  return all
}

async function loadDocumentEntries(args) {
  try {
    return await fetchAllDocuments(args)
  } catch (gatewayError) {
    // The live gateway may be down/restarting while the R2 bucket is reachable. The bounded trial
    // only needs source metadata and bytes, so read the same knowledge index directly from R2.
    console.error(`gateway index unavailable (${gatewayError?.message ?? gatewayError}); reading knowledge/_index.json from R2`)
    const { R2StorageProvider } = await import('../../shared/dist/index.js')
    const storage = new R2StorageProvider({
      endpoint: process.env.SAIP_R2_ENDPOINT,
      bucket: process.env.SAIP_R2_BUCKET,
      accessKeyId: process.env.SAIP_R2_ACCESS_KEY_ID,
      secretAccessKey: process.env.SAIP_R2_SECRET_ACCESS_KEY,
    })
    const raw = await storage.get('knowledge/_index.json')
    if (!raw) throw new Error('knowledge/_index.json is missing from R2')
    const documents = JSON.parse(raw)?.documents
    if (!documents || typeof documents !== 'object') throw new Error('knowledge/_index.json has no documents map')
    return Object.values(documents)
  }
}

async function sourcePdf(rev, entries) {
  const entry = entries.find((candidate) => candidate.source_revision === rev)
  if (!entry) throw new Error(`arXiv revision ${rev} was not found in the live document index`)
  if (!entry.source_key) throw new Error(`document ${entry.id} has no source_key`)
  const { R2StorageProvider } = await import('../../shared/dist/index.js')
  const storage = new R2StorageProvider({
    endpoint: process.env.SAIP_R2_ENDPOINT,
    bucket: process.env.SAIP_R2_BUCKET,
    accessKeyId: process.env.SAIP_R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.SAIP_R2_SECRET_ACCESS_KEY,
  })
  const bytes = await storage.getBytes(entry.source_key)
  if (!bytes) throw new Error(`source PDF ${entry.source_key} is missing from R2`)
  return { entry, bytes: new Uint8Array(bytes) }
}

function metrics(processed, manifest, structure) {
  const headings = [...String(processed).matchAll(/^(#{1,6})\s+(.+)$/gm)].map((match) => ({
    depth: match[1].length, title: match[2].trim(),
  }))
  const isPageHeading = (title) => /^Page\s+\d+$/i.test(title)
  const structuralHeadings = (structure?.nodes ?? []).filter((node) => node.type === 'heading').map((node) => node.title)
  const tableSeparators = String(processed).match(/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/gm) ?? []
  const pipeRows = String(processed).match(/^\s*\|.*\|\s*$/gm) ?? []
  const formulaBlocks = String(processed).match(/^\$\$/gm) ?? []
  const latexCommands = String(processed).match(/\\[A-Za-z]+/g) ?? []
  const imageLinks = String(processed).match(/!\[[^\]]*\]\(assets\/[^)]+\)/g) ?? []
  const assets = manifest?.assets ?? []
  const fallback = manifest?.fallback
  return {
    processedBy: manifest?.processed_by,
    parser: manifest?.parser ?? null,
    formatter: manifest?.formatter ?? null,
    doclingProcessed: String(manifest?.processed_by ?? '').startsWith('pdf-docling-processor') && fallback?.used !== true,
    fallbackUsed: fallback?.used === true,
    fallbackReason: fallback?.reason ?? null,
    fallbackParser: fallback?.parser ?? null,
    fallbackFormatter: fallback?.formatter ?? null,
    doclingTaskId: fallback?.docling_task_id ?? null,
    doclingErrorCode: fallback?.docling_error?.code ?? null,
    processingErrors: manifest?.processing_errors ?? [],
    docId: manifest?.id,
    bytes: Buffer.byteLength(String(processed)),
    headings: headings.length,
    semanticHeadings: headings.filter((heading) => !isPageHeading(heading.title)).length,
    pageHeadings: headings.filter((heading) => isPageHeading(heading.title)).length,
    structureHeadings: structuralHeadings.length,
    semanticStructureHeadings: structuralHeadings.filter((title) => !isPageHeading(String(title ?? ''))).length,
    pageMarkers: (String(processed).match(/<!--\s*page:\s*\d+\s*-->/g) ?? []).length,
    tableBlocks: tableSeparators.length,
    tableRows: pipeRows.length,
    formulaBlocks: formulaBlocks.length,
    latexCommands: latexCommands.length,
    imageLinks: imageLinks.length,
    assets: assets.length,
    firstHeadings: headings.slice(0, 20),
  }
}

const safe = (value) => String(value).replace(/[^A-Za-z0-9._-]+/g, '_') || 'document'

async function runParser(mode, rev, bytes, args) {
  const { MemoryStorage } = await import('../../shared/dist/index.js')
  const { createApp } = await import('../dist/index.js')
  const storage = new MemoryStorage()
  const env = {
    ...process.env,
    SAIP_STORAGE: 'memory',
    SAIP_EXTENSIONS_DIR: extensionsDir,
    SAIP_PDF_PARSER: mode,
    SAIP_DOCLING_BASE_URL: args.baseUrl,
    SAIP_DOCLING_VLM_PRESET: args.preset,
    SAIP_DOCLING_TIMEOUT_MS: args.timeoutMs ? String(args.timeoutMs) : (process.env.SAIP_DOCLING_TIMEOUT_MS || '900000'),
    SAIP_DOCLING_POLL_MS: process.env.SAIP_DOCLING_POLL_MS || '1000',
  }
  const ctx = await createApp({ configPath, storage, env })
  const service = ctx.dataDocuments
  const started = Date.now()
  const result = await service.ingestDocument({
    source: `${safe(rev)}.pdf`, source_type: 'document', content: bytes,
    collection: 'engineer-knowledge', origin: 'upload', max_bytes: 100 * 1024 * 1024,
  })
  const elapsedMs = Date.now() - started
  if (!result.ok) throw new Error(`${mode} parser failed: ${result.error.code}: ${result.error.message}`)
  const id = result.entry.id
  const processedKey = `knowledge/${id}/processed.md`
  const processed = (await storage.get(processedKey)) ?? ''
  const manifest = JSON.parse((await storage.get(`knowledge/${id}/manifest.json`)) ?? '{}')
  const structure = JSON.parse((await storage.get(`knowledge/${id}/structure.json`)) ?? '{}')
  return { id, processedKey, processed, manifest, structure, storage, elapsedMs }
}

async function writeCaptured(dir, rev, mode, capture) {
  const root = join(dir, 'papers', safe(rev), mode)
  mkdirSync(join(root, 'assets'), { recursive: true })
  writeFileSync(join(root, 'processed.md'), capture.processed)
  writeFileSync(join(root, 'manifest.json'), JSON.stringify(capture.manifest, null, 2))
  writeFileSync(join(root, 'structure.json'), JSON.stringify(capture.structure, null, 2))
  const assetKeys = await capture.storage.list(`knowledge/${capture.id}/assets/`)
  for (const key of assetKeys) {
    const data = await capture.storage.getBytes(key)
    if (!data) continue
    writeFileSync(join(root, 'assets', key.split('/').pop()), data)
  }
  return { root, assetKeys: assetKeys.map((key) => key.split('/').pop()) }
}

function summaryRow(rev, mode, metric, elapsedMs, processedBy) {
  const fallback = metric.fallbackUsed
    ? `${metric.fallbackReason ?? 'fallback'} -> ${metric.fallbackParser ?? ''}${metric.fallbackFormatter ? `+${metric.fallbackFormatter}` : ''} (task ${metric.doclingTaskId ?? 'unknown'})`
    : 'no'
  return `| ${rev} | ${mode} | ${processedBy ?? ''} | ${metric.semanticHeadings} | ${metric.pageHeadings} | ${metric.pageMarkers} | ${metric.tableBlocks} | ${metric.tableRows} | ${metric.formulaBlocks} | ${metric.latexCommands} | ${metric.assets} | ${metric.imageLinks} | ${fallback} | ${elapsedMs} |`
}

function captureRecord(capture, metric, assetKeys) {
  return {
    metric, elapsedMs: capture.elapsedMs, processedBy: capture.manifest.processed_by, id: capture.id, assetKeys,
    fallbackUsed: metric.fallbackUsed,
    ...(metric.fallbackUsed ? {
      fallback: {
        used: true, reason: metric.fallbackReason, parser: metric.fallbackParser,
        formatter: metric.fallbackFormatter, taskId: metric.doclingTaskId, errorCode: metric.doclingErrorCode,
      },
    } : {}),
  }
}

function warmupPdfBytes() {
  const content = 'BT /F1 12 Tf 20 100 Td (SAIP Docling model warm-up.) Tj ET\n'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  const parts = ['%PDF-1.4\n']
  const offsets = []
  let offset = Buffer.byteLength(parts[0])
  for (let i = 0; i < objects.length; i++) {
    offsets.push(offset)
    const body = `${i + 1} 0 obj\n${objects[i]}\nendobj\n`
    parts.push(body)
    offset += Buffer.byteLength(body)
  }
  const xrefOffset = offset
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const value of offsets) xref += `${String(value).padStart(10, '0')} 00000 n \n`
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  parts.push(xref)
  return new TextEncoder().encode(parts.join(''))
}

/**
 * Wait for docling-serve readiness/capabilities, then force the configured VLM preset to initialize
 * with a tiny synthetic PDF before the real paper conversion. docling-serve v1.43.0 exposes
 * /ready and /v1/capabilities but no per-preset loaded-state endpoint; the synthetic warm-up task
 * and its logs/task id are the observable model-load signal. Peak memory/OOM and logs are retained.
 */
async function warmupDocling(args, capMB, timeoutMs, abortCheck) {
  const started = Date.now()
  const deadline = started + timeoutMs
  let ready = false
  let readyStatus = null
  let info = null
  let lastError = null
  let aborted = null
  let warmupTask = null
  let warmupFailure = null
  while (Date.now() < deadline) {
    if (abortCheck) {
      const reason = abortCheck()
      if (reason) { aborted = reason; break }
    }
    try {
      if (!info) {
        try { info = await serviceDiagnosticInfo(args) } catch (error) { lastError = error?.message ?? String(error) }
      }
      const response = await fetch(`${args.baseUrl}/ready`, { signal: AbortSignal.timeout(5_000) })
      readyStatus = response.status
      if (response.ok) { ready = true; break }
      if (response.status !== 503) lastError = `/ready returned ${response.status}`
    } catch (error) {
      lastError = error?.message ?? String(error)
    }
    await sleep(5_000)
  }
  if (!aborted && ready) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      warmupFailure = { code: 'docling_warmup_timeout', message: `model warm-up did not finish within ${timeoutMs} ms` }
    } else {
      try {
        const { convertPdfWithDocling } = await import('../../knowledge-parsers/lib/docling-client.js')
        const env = {
          ...process.env,
          SAIP_PDF_PARSER: 'docling',
          SAIP_DOCLING_BASE_URL: args.baseUrl,
          SAIP_DOCLING_VLM_PRESET: args.preset,
          SAIP_DOCLING_TIMEOUT_MS: String(Math.max(1_000, remaining)),
          SAIP_DOCLING_POLL_MS: process.env.SAIP_DOCLING_POLL_MS || '1000',
        }
        const response = await convertPdfWithDocling(warmupPdfBytes(), {
          sourceType: 'document', source: 'saip-docling-warmup.pdf', ext: '.pdf',
        }, env)
        const taskId = response?.__saipTaskId ?? response?.task_id ?? null
        warmupTask = { task_id: taskId, model_loaded: Boolean(response?.document), bytes: response?.document?.md_content?.length ?? 0 }
      } catch (error) {
        const taskId = typeof error?.taskId === 'string'
          ? error.taskId
          : (typeof error?.task_id === 'string' ? error.task_id : null)
        warmupTask = {
          task_id: taskId,
          model_loaded: false,
          error: {
            code: error?.code ?? 'docling_warmup_failed',
            message: error?.message ?? String(error),
            ...(taskId ? { task_id: taskId } : {}),
            ...(error?.serverMessage ? { server_message: error.serverMessage } : {}),
            ...(error?.phase ? { phase: error.phase } : {}),
          },
        }
        warmupFailure = warmupTask.error
      }
    }
  }
  const durationMs = Date.now() - started
  const container = inspectContainerResource(capMB)
  const logs = containerLogTail(container.id ?? composeContainerId())
  let failure = aborted
    ? { code: 'docling_warmup_aborted', message: aborted }
    : (ready ? null : {
        code: 'docling_warmup_timeout',
        message: `model warm-up did not report ready within ${timeoutMs} ms at ${args.baseUrl}/ready${lastError ? ` (${lastError})` : ''}`,
      })
  if (!failure && warmupFailure) failure = warmupFailure
  if (container.found && !container.verification.ok) {
    const failures = container.verification.failures
    const resource = failures.find((item) => /oom|exceeded|cap/.test(item.code))
    if (!failure || resource) {
      failure = {
        code: resource?.code ?? failures[0]?.code ?? 'docling_warmup_cap_verification_failed',
        message: failures.map((item) => `${item.code}: ${item.message}`).join('; '),
      }
    }
  }
  return {
    ok: !failure,
    timeout_ms: timeoutMs,
    duration_ms: durationMs,
    ready,
    ready_status: readyStatus,
    last_error: lastError ?? undefined,
    info,
    capabilities: info?.capabilities,
    version: info?.version ?? null,
    warmup_task: warmupTask,
    peak_mb: container.found ? container.verification.peakMB ?? container.cgroup.memoryPeakBytes / (1024 * 1024) : null,
    oom_killed: container.found ? container.verification.oomKilled : null,
    oom_kill_events: container.found ? container.cgroup.oomKillEvents : null,
    container,
    logs,
    failure: failure ?? undefined,
  }
}

async function runBoundedTrial(args, report) {
  const rev = args.ids[0]
  const outDir = resolve(repoRoot, args.out)
  mkdirSync(outDir, { recursive: true })
  let port = '5001'
  try { port = new URL(args.baseUrl).port || port } catch { /* use default */ }
  const boundedEnv = {
    SAIP_DOCLING_PORT: process.env.SAIP_DOCLING_PORT || port,
    SAIP_DOCLING_MEM_LIMIT: `${report.capMB}m`,
    SAIP_DOCLING_MEMSWAP_LIMIT: `${report.capMB}m`,
    SAIP_DOCLING_CPUS: String(args.boundedCpus),
    SAIP_DOCLING_RESTART: 'no',
    SAIP_DOCLING_UVICORN_WORKERS: '1',
    SAIP_DOCLING_LOCAL_WORKERS: '1',
    SAIP_DOCLING_SHARE_MODELS: 'true',
    SAIP_DOCLING_NUM_THREADS: String(args.boundedThreads),
    SAIP_DOCLING_PAGE_BATCH_SIZE: '1',
    SAIP_DOCLING_ELEMENT_BATCH_SIZE: '1',
    SAIP_DOCLING_DEBUG_ERROR_DETAILS: 'true',
    SAIP_DOCLING_LOG_LEVEL: 'debug',
  }
  const rows = ['| Paper | Parser | processedBy | semantic headings | page headings | page markers | table blocks | pipe rows | formula blocks | LaTeX commands | assets | image links | fallback | ms |', '|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|']
  let entryInfo = null
  let bytes = null
  let pdfSha256 = null
  let pdfjs = null
  let docling = null
  let before = null
  let after = null
  let cleanup = null
  let logs = null
  let diagnostics = null
  let capabilitiesError = null
  let modelBootstrap = null
  let warmup = null
  let failure = null
  let containerAttempted = false
  const timeout = (error) => /timeout|timed out|aborted|aborterror/i.test(String(error?.message ?? error))
  try {
    const entries = await loadDocumentEntries(args)
    const source = await sourcePdf(rev, entries)
    entryInfo = source.entry
    bytes = source.bytes
    pdfSha256 = createHash('sha256').update(bytes).digest('hex')

    // PDF.js is local and cheap; capture it before the capped service starts.
    try {
      const capture = await runParser('pdfjs', rev, bytes, args)
      const { assetKeys } = await writeCaptured(outDir, rev, 'pdfjs', capture)
      const metric = metrics(capture.processed, capture.manifest, capture.structure)
      pdfjs = captureRecord(capture, metric, assetKeys)
      rows.push(summaryRow(rev, 'pdfjs', metric, capture.elapsedMs, capture.manifest.processed_by))
    } catch (error) {
      failure = { code: 'pdfjs_baseline_failed', message: String(error?.message ?? error) }
    }

    modelBootstrap = ensureModelWeightsBeforeStart(args, report.capMB)
    containerAttempted = true
    const started = await startService(args, boundedEnv, { forceRecreate: true, waitReady: false })
    if (!started) throw Object.assign(new Error('bounded Docling container did not start'), { code: 'bounded_service_not_ready' })
    warmup = await warmupDocling(args, report.capMB, args.warmupTimeoutMs, containerAbortCheck)
    if (!warmup.ok) {
      const warmupFailure = warmup.failure ?? { code: 'docling_warmup_failed', message: 'model warm-up failed' }
      throw Object.assign(new Error(warmupFailure.message), { code: warmupFailure.code })
    }
    before = warmup.container ?? inspectContainerResource(report.capMB)
    if (!before.verification.ok) {
      throw Object.assign(
        new Error(`bounded cap verification failed before conversion: ${before.verification.failures.map((item) => `${item.code}: ${item.message}`).join('; ')}`),
        { code: before.verification.failures[0]?.code ?? 'bounded_cap_verification_failed' },
      )
    }
    try {
      const info = warmup.info ?? await serviceDiagnosticInfo(args)
      const modelCache = containerModelCache(before.id)
      diagnostics = { ...summarizeDiagnostics(info, args, pdfjs?.metric), modelCache, modelBootstrap }
      if (diagnostics.presetSupported === false) {
        throw Object.assign(
          new Error(`VLM preset ${args.preset} is not advertised by the service; supported: ${diagnostics.vlmPresets.join(', ') || 'none'}`),
          { code: 'vlm_preset_not_supported' },
        )
      }
      if (diagnostics.pipelineAllowed === false) {
        throw Object.assign(
          new Error(`VLM pipeline is not allowed by the service; allowed: ${(diagnostics.pipelines.allowed ?? []).join(', ') || 'none'}`),
          { code: 'vlm_pipeline_not_allowed' },
        )
      }
      if (diagnostics.maxPages !== null && diagnostics.pdfPages !== null && diagnostics.pdfPages > diagnostics.maxPages) {
        throw Object.assign(
          new Error(`PDF has ${diagnostics.pdfPages} pages, exceeding the service limit ${diagnostics.maxPages}`),
          { code: 'document_page_limit_exceeded' },
        )
      }
      if (diagnostics.maxFileSize !== null && bytes.byteLength > diagnostics.maxFileSize) {
        throw Object.assign(
          new Error(`PDF is ${bytes.byteLength} bytes, exceeding the service limit ${diagnostics.maxFileSize}`),
          { code: 'document_size_limit_exceeded' },
        )
      }
    } catch (error) {
      if (error?.modelBootstrap) modelBootstrap = error.modelBootstrap
      if (error?.code) throw error
      capabilitiesError = String(error?.message ?? error)
    }
    const capture = await runParser('docling', rev, bytes, args)
    const { assetKeys } = await writeCaptured(outDir, rev, 'docling', capture)
    const metric = metrics(capture.processed, capture.manifest, capture.structure)
    docling = captureRecord(capture, metric, assetKeys)
    rows.push(summaryRow(rev, 'docling', metric, capture.elapsedMs, capture.manifest.processed_by))
  } catch (error) {
    if (error?.modelBootstrap) modelBootstrap = error.modelBootstrap
    const code = error?.code && error.code !== 'bounded_container_aborted'
      ? String(error.code)
      : (timeout(error) ? 'bounded_timeout' : 'bounded_conversion_failed')
    if (!failure) failure = { code, message: String(error?.message ?? error) }
    else failure = { ...failure, code: failure.code === 'pdfjs_baseline_failed' ? code : failure.code, message: `${failure.message}; ${String(error?.message ?? error)}` }
  } finally {
    if (containerAttempted && composeContainerId()) {
      after = inspectContainerResource(report.capMB)
      logs = containerLogTail(after.id)
      cleanup = stopBoundedContainer()
    }
  }

  const warmupFailed = Boolean(failure) && (
    (warmup && !warmup.ok) || /^(model_|docling_warmup)/.test(String(failure.code))
  )
  if (failure) failure = { ...failure, stage: warmupFailed ? 'warmup' : 'conversion' }
  let outcome = failure ? (warmupFailed ? 'warmup_failure' : 'conversion_failure') : 'success'
  if (after && !after.verification.ok) {
    outcome = 'resource_failure'
    const failures = after.verification.failures
    const resourceCode = failures.find((item) => /oom|exceeded|cap/.test(item.code))?.code ?? failures[0]?.code ?? 'bounded_resource_failure'
    failure = {
      ...(failure ?? {}),
      code: resourceCode,
      message: failures.map((item) => `${item.code}: ${item.message}`).join('; '),
      conversionFailure: failure ?? undefined,
    }
  }
  const stamp = new Date().toISOString()
  const paper = {
    sourceRevision: rev,
    ...(entryInfo ? { docId: entryInfo.id, sourceKey: entryInfo.source_key } : {}),
    ...(bytes ? { pdfBytes: bytes.byteLength } : {}),
    ...(pdfSha256 ? { pdfSha256 } : {}),
    preset: args.preset, doclingBaseUrl: args.baseUrl, bounded: true,
    captures: { ...(pdfjs ? { pdfjs } : {}), ...(docling ? { docling } : {}) },
  }
  const evidence = {
    generatedAt: stamp,
    mode: 'bounded',
    bounded: true,
    fullComparison: false,
    acceptsComparison: false,
    preflight: report,
    capMB: report.capMB,
    timeoutMs: args.timeoutMs,
    containerEnv: boundedEnv,
    diagnostics,
    diagnosticsError: capabilitiesError ?? undefined,
    modelBootstrap,
    warmup,
    container: { before, after, cleanup, logs },
    outcome,
    failure: failure ?? undefined,
    paper,
  }
  writeFileSync(join(outDir, 'bounded-trial.json'), JSON.stringify(evidence, null, 2))
  if (diagnostics?.capabilities) writeFileSync(join(outDir, 'capabilities.json'), JSON.stringify({
    capabilities: diagnostics.capabilities, version: diagnostics.version,
  }, null, 2))
  if (logs) writeFileSync(join(outDir, 'container.log'), logs)
  if (warmup?.logs) writeFileSync(join(outDir, 'warmup.log'), warmup.logs)
  writeFileSync(join(outDir, 'comparison.json'), JSON.stringify({
    generatedAt: stamp, preset: args.preset, bounded: true, fullComparison: false, papers: [paper],
  }, null, 2))
  const summary = [
    '# Bounded Docling trial (single paper, constrained host)', '',
    `Generated ${stamp}; preset \`${args.preset}\`; service \`${args.baseUrl}\`; cap **${report.capMB} MiB**; timeout **${args.timeoutMs} ms**.`, '',
    `Preflight: MemAvailable ${report.availableMB} MiB + SwapFree ${report.swapFreeMB} MiB; budget ${report.budgetMB} MiB; mode **bounded**; timeout **${args.timeoutMs} ms**; CPUs **${args.boundedCpus}**; intra-op threads **${args.boundedThreads}** (one worker); outcome **${outcome}**.`, '',
    `Diagnostics: VLM presets [${(diagnostics?.vlmPresets ?? []).join(', ')}]; requested \`${args.preset}\` supported=${String(diagnostics?.presetSupported)}; pipeline vlm allowed=${String(diagnostics?.pipelineAllowed)}; model-cache matches ${JSON.stringify(diagnostics?.modelCache?.matches ?? diagnostics?.modelCache?.error ?? [])}; capabilitiesError=${capabilitiesError ?? 'none'}.`, '',
    `Model bootstrap: repo=${modelBootstrap?.repo ?? 'n/a'} downloaded=${String(modelBootstrap?.downloaded ?? false)} status=${String(modelBootstrap?.downloadStatus ?? 'n/a')} presentAfter=${String(modelBootstrap?.presentAfter ?? modelBootstrap?.presentBefore ?? false)} outputTail=${JSON.stringify((modelBootstrap?.output ?? '').slice(-300))}`, '',
    `Warm-up: timeout=${warmup?.timeout_ms ?? 'n/a'} ms duration=${warmup?.duration_ms ?? 'n/a'} ms ready=${String(warmup?.ready ?? false)} status=${String(warmup?.ready_status ?? 'n/a')} model_loaded=${String(warmup?.warmup_task?.model_loaded ?? false)} task_id=${warmup?.warmup_task?.task_id ?? 'n/a'} peak=${warmup?.peak_mb ?? 'n/a'} MiB OOMKilled=${String(warmup?.oom_killed ?? 'n/a')} oom_kill_events=${String(warmup?.oom_kill_events ?? 'n/a')} failure=${warmup?.failure?.code ?? 'none'}`, '',
    ...rows, '',
    failure ? `Failure: \`${failure.code}\` — ${failure.message}` : 'No conversion or resource failure was recorded.',
    '',
    ...(warmup?.logs ? ['Warm-up log excerpt:', '', '```', ...warmup.logs.split('\n').slice(-60), '```', ''] : []),
    ...(logs ? ['Container log excerpt:', '', '```', ...logs.split('\n').slice(-60), '```', ''] : []),
    'This single-paper, hard-capped, single-worker trial is diagnostic evidence only. It does **not** satisfy the default two-paper full-headroom comparison gate and must not be passed to the collection re-processing apply.',
    '',
  ].join('\n')
  writeFileSync(join(outDir, 'SUMMARY.md'), summary)
  console.log(summary)
  console.log(`Bounded trial evidence written to ${outDir}`)
  return outcome === 'success' ? 0 : 3
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const report = preflight(args)
  printPreflight(report)
  if (args.check) { process.exit(report.ok ? 0 : 2) }
  if (!report.ok) process.exit(2)
  if (args.bounded) process.exit(await runBoundedTrial(args, report))
  if (args.start) {
    const bootstrap = ensureModelWeightsBeforeStart(args, undefined)
    if (bootstrap.downloaded) console.error(`Prepared ${bootstrap.repo} in ${bootstrap.volume} before Docling startup.`)
    const ready = await startService(args)
    if (!ready) throw new Error(`Docling service did not become ready at ${args.baseUrl}/ready`)
  }
  if (!(await serviceReady(args.baseUrl))) {
    throw new Error(`Docling service is not ready at ${args.baseUrl}/ready; start the docling profile or pass --start`)
  }
  const fullContainerId = composeContainerId()
  if (fullContainerId) {
    const bootstrap = ensureModelWeights(fullContainerId, args)
    if (bootstrap.downloaded) console.error(`Downloaded ${bootstrap.repo} into the Docling artifacts path.`)
  }

  const outDir = resolve(repoRoot, args.out)
  mkdirSync(outDir, { recursive: true })
  const entries = await loadDocumentEntries(args)
  const rows = ['| Paper | Parser | processedBy | semantic headings | page headings | page markers | table blocks | pipe rows | formula blocks | LaTeX commands | assets | image links | fallback | ms |', '|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|']
  const evidence = []
  for (const rev of args.ids) {
    const { entry, bytes } = await sourcePdf(rev, entries)
    const pdfSha256 = createHash('sha256').update(bytes).digest('hex')
    const captures = {}
    for (const mode of ['pdfjs', 'docling']) {
      const capture = await runParser(mode, rev, bytes, args)
      const { assetKeys } = await writeCaptured(outDir, rev, mode, capture)
      const metric = metrics(capture.processed, capture.manifest, capture.structure)
      captures[mode] = captureRecord(capture, metric, assetKeys)
      rows.push(summaryRow(rev, mode, metric, capture.elapsedMs, capture.manifest.processed_by))
    }
    const paper = {
      sourceRevision: rev, docId: entry.id, sourceKey: entry.source_key, pdfBytes: bytes.byteLength,
      pdfSha256, preset: args.preset, doclingBaseUrl: args.baseUrl, captures,
    }
    evidence.push(paper)
    writeFileSync(join(outDir, `comparison-${safe(rev)}.json`), JSON.stringify(paper, null, 2))
  }
  const stamp = new Date().toISOString()
  writeFileSync(join(outDir, 'comparison.json'), JSON.stringify({ generatedAt: stamp, preset: args.preset, papers: evidence }, null, 2))
  const summary = [
    '# Docling V2 vs PDF.js comparison', '',
    `Generated ${stamp}; preset \`${args.preset}\`; service \`${args.baseUrl}\`.`, '',
    ...rows, '',
    'Full processed Markdown, structure JSON, manifests and extracted assets are under `papers/<revision>/<parser>/`.',
    '',
  ].join('\n')
  writeFileSync(join(outDir, 'SUMMARY.md'), summary)
  console.log(summary)
  console.log(`Evidence written to ${outDir}`)
}

main().catch((error) => {
  console.error(error?.stack || String(error))
  process.exit(1)
})
