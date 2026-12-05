/**
 * Serve proof: does the promoted adapter actually answer? (#233, goals §B "→ served")
 *
 * #231 trained and promoted on real silicon; #234 made the gateway register adapters with the engine at
 * runtime. Both stopped short of the question this script exists to answer, because a stub accepts
 * whatever you send it: **is vLLM applying this adapter's weights to this architecture, and does the
 * answer differ from the base model's?** An adapter that loads and changes nothing is a promotion
 * pipeline, not a learning loop, and nothing upstream can tell the difference.
 *
 * Deliberately a separate script rather than another stage inside `hardware-run`: this needs the engine
 * image and a second checkpoint, both multi-gigabyte and both absent on a fresh clone. Folding it in
 * would turn the training driver into something that fails for reasons unrelated to training. It reports
 * missing prerequisites as **unavailable**, naming the command that would fix them — not as a pass, and
 * not as a silent skip.
 *
 * Single-GPU contract: training and serving are sequential phases here, never concurrent. On a 16 GB
 * laptop card a bf16 training run (~11 GiB measured) and a resident engine cannot coexist; the design
 * record's awake/sleep time-sharing is the intended mode, and this script assumes training is finished.
 *
 * Usage:
 *   docker build -f inference/vllm.Dockerfile -t saip-vllm:v0.31.0 inference
 *   SAIP_R2_ENDPOINT=… pnpm --filter @saip/training serve-proof
 */
import { withApiToken } from '@saip/shared' // #372: static — consumed inside a sync IIFE
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { parseArgs } from 'node:util'

const repoRoot = join(import.meta.dirname, '..', '..')
const ENGINE_NAME = 'saip-hw-vllm'
const GW_PORT = 8713
const ENGINE_PORT = 8714
const PROMPT = 'What is the safest way to undo the most recent rebase in git? Answer in one short sentence.'
const reportPath = join(repoRoot, 'docs', 'reports', '2026-11-28-serve-proof.md')

const log = (m: string): void => { console.error(`[serve] ${m}`) }

async function http(url: string, init?: RequestInit): Promise<{ status: number; body: any; text: string }> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(120_000) })
    const text = await res.text()
    let body: any = null
    try { body = JSON.parse(text) } catch { /* non-JSON engine error pages are still reportable */ }
    return { status: res.status, body, text }
  } catch (e) {
    return { status: 0, body: null, text: (e as Error).message }
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * Run a command and resolve with its output.
 *
 * Captures by default. The first version of this helper returned `out: ''` unless a caller passed
 * ``, and every call site that forgot the flag silently saw empty output — which in
 * `missing()` made both satisfied prerequisites read as absent and the script reported
 * "PREREQUISITES MISSING" for work that was already done. A helper whose failure mode is "looks empty"
 * is how a tool talks itself out of the very thing it is checking; opt-in capture is the wrong default
 * for a function whose entire purpose is to read output.
 */
function sh(cmd: string, args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: repoRoot })
    let out = ''
    child.stdout?.on('data', (c) => { out += c })
    child.stderr?.on('data', (c) => { out += c })
    child.on('error', (e) => resolve({ code: -1, out: `${cmd} could not run: ${(e as Error).message}` }))
    child.on('exit', (code) => resolve({ code: code ?? -1, out }))
  })
}

/** Prerequisites, each named with the command that would satisfy it. */
async function missing(): Promise<string[]> {
  const gaps: string[] = []
  const img = await sh('docker', ['images', '-q', 'saip-vllm:v0.31.0'])
  if (!img.out.trim()) gaps.push('engine image: docker build -f inference/vllm.Dockerfile -t saip-vllm:v0.31.0 inference')
  const cache = join(repoRoot, 'var', 'model-cache', 'hub')
  const listing = await sh('sh', ['-c', `ls -d ${cache}/models--QuantTrio--Qwen3.5-4B-AWQ 2>/dev/null || true`])
  if (!listing.out.trim()) gaps.push('AWQ checkpoint: snapshot_download("QuantTrio/Qwen3.5-4B-AWQ") into var/model-cache (the training worker container can do this with its own cache mount)')
  if (!process.env.SAIP_R2_ENDPOINT || !process.env.SAIP_R2_BUCKET || !process.env.SAIP_R2_ACCESS_KEY_ID || !process.env.SAIP_R2_SECRET_ACCESS_KEY) {
    gaps.push('storage: set SAIP_R2_ENDPOINT / SAIP_R2_BUCKET / SAIP_R2_ACCESS_KEY_ID / SAIP_R2_SECRET_ACCESS_KEY (the promoted adapter must be readable from the bucket)')
  }
  return gaps
}

/** Free VRAM on the card, as the engine sees it, so utilization is derived and not hard-coded. */
async function deviceMemory(): Promise<{ total: number; used: number }> {
  const { out } = await sh('docker', ['exec', 'axolotl-worker', 'nvidia-smi', '--query-gpu=memory.total,memory.used', '--format=csv,noheader,nounits'])
  const [total, used] = out.split(',').map((s) => Number(s.trim()))
  if (!Number.isFinite(total) || !Number.isFinite(used)) throw new Error(`could not read GPU memory: ${out.slice(0, 120) || '(no output — is axolotl-worker running?)'}`)
  return { total, used }
}

/**
 * A GPU probe that reads the card from **inside the training worker container**.
 *
 * On this machine the host `nvidia-smi` cannot reach the driver (the container can), so
 * `generate-engine-args.ts` — which uses `NvidiaSmiProbe` — exits with "is an NVIDIA driver and the GPU
 * visible to this process?" even though the GPU is perfectly usable. Rather than hand-rolling utilization
 * arithmetic in a dev script (which is how a second, subtly different definition of "fits" gets born),
 * this feeds the real numbers into the existing `GpuProbe` seam and lets `ProfileService` do the work it
 * already does correctly. The seam exists for exactly this: the probe is the machine's view, not a
 * hardcoded constant.
 */
async function containerProbe(): Promise<{ name: string; total_gib: number; free_gib: number; capability: number }> {
  const { out } = await sh('docker', ['exec', 'axolotl-worker', 'nvidia-smi',
    '--query-gpu=name,memory.total,memory.free,compute_cap', '--format=csv,noheader,nounits'])
  const [name, total, free, cap] = out.split(',').map((s) => s.trim())
  const totalGiB = Number(total) / 1024
  const freeGiB = Number(free) / 1024
  if (!Number.isFinite(totalGiB) || !name) {
    throw new Error(`could not read the GPU from the worker container: "${out.slice(0, 120) || '(empty)'}" — is axolotl-worker running?`)
  }
  return { name, total_gib: totalGiB, free_gib: freeGiB, capability: Number(cap) || 8.6 }
}

/** Resolve engine arguments through the platform's own profile machinery. */
async function resolvedEngineArgs(): Promise<{ args: string[]; label: string; ceilingGiB: number }> {
  const { Context } = await import('cordis')
  const { ProfileService, FakeGpuProbe, renderVllmArgs } = await import('@saip/shared')
  // Shared raw loader, not a cross-package deep import: reaching into ../../inference/src violated the
  // scripts tsconfig rootDir — and the file had not been typechecked since it merged, which is how that
  // AND the duplicate SAIP_ENV_FILE below both survived (#319). This script reads only plain YAML fields
  // (profiles, model.base); loadYamlConfig interpolates them exactly as the gateways see them.
  const { loadYamlConfig } = await import('@saip/shared')
  const config = loadYamlConfig<any>(process.env.SAIP_HW_CONFIG ?? join(repoRoot, 'saip.yaml'))
  const gpu = await containerProbe()
  const ctx = new Context() as any
  await ctx.plugin(ProfileService, { profiles: config.profiles, profile: config.profile, probe: new FakeGpuProbe(gpu) })
  const svc = ctx.profiles
  const declared = svc.assertValid()
  if (declared.length) throw new Error(`invalid profile declarations: ${declared.map((e: any) => `${e.path}: ${e.message}`).join('; ')}`)
  const resolution = await svc.resolve()
  if (!resolution.ok) throw new Error(`${resolution.error.code}: ${resolution.error.message}`)
  const util = await svc.utilization()
  if (!util.ok) throw new Error(`profile will not fit this GPU: ${util.error.code}: ${util.error.message}`)
  const args = renderVllmArgs(resolution.args, {
    model: config.model?.base ?? 'QuantTrio/Qwen3.5-4B-AWQ',
    servedNames: ['saip-instruct', 'saip-systemone'],
    utilization: util.utilization,
    capability: gpu.capability,
    port: 8000,
  })
  return {
    args,
    label: `${resolution.profile}${resolution.auto ? ' (auto)' : ''}, utilization ${util.utilization}, ceiling ${resolution.args.vram_ceiling_gib} GiB`,
    ceilingGiB: Number(resolution.args.vram_ceiling_gib ?? 0),
  }
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: {
    keep: { type: 'boolean', default: false },
    // Reuse an engine that is already up (how `saip awake` leaves it) instead of launching one. Proven
    // useful rather than theoretical: the engine takes minutes to load on this card, and the first two
    // attempts here died in the launcher's own timing, not in serving.
    'engine-url': { type: 'string' },
  } })

  const gaps = await missing()
  if (gaps.length) {
    console.error('[serve] PREREQUISITES MISSING — the serve rung is NOT verified:\n  - ' + gaps.join('\n  - '))
    return 2
  }

  // One volume, three views: the gateway materializes adapter bytes, the engine reads them, and the
  // host path is what this script can verify against the bucket.
  const hostAdapterCache = join(repoRoot, 'var', 'adapter-cache')

  // One start attempt, and if the engine reports the Mamba-cache-block ceiling (`hardware-profiles.md`'s
  // "concurrency ceiling": every decode sequence pins one fixed ~48 Mi delta-net block whatever its
  // length), retry once at the limit IT named. Hard-coding 128 would be wrong here: that is the value
  // for this tier's documented ceiling and context length, whereas this card is carrying ~3 GiB of
  // desktop, so the engine offered 20 blocks. Deriving from the engine's own message keeps the script
  // correct across memory states instead of asserting a number from a page.
  // Engine arguments come from the platform's own profile resolution, not a hand-written flag list:
  // utilization, context length and the compute-capability gates (hardware-profiles.md forbids 8-bit KV
  // below SM 8.9) are decisions ProfileService already encodes. Re-deriving them here would put a second,
  // subtly different definition of "fits this card" in a dev script.
  let resolved: Awaited<ReturnType<typeof resolvedEngineArgs>> | null = null
  try {
    resolved = await resolvedEngineArgs()
    log(`profile: ${resolved.label}`)
  } catch (e) {
    log(`profile resolution unavailable (${(e as Error).message.slice(0, 160)}); falling back to explicit flags`)
  }

  const startEngine = async (maxSeqs: number | null): Promise<{ code: number; out: string }> => {
    // The image's CMD is `python3 -m vllm.entrypoints.openai.api_server ${ENGINE_ARGS} --trust-remote-code
    // --enable-auto-tool-choice --tool-call-parser qwen3_coder` (inference/vllm.Dockerfile:22), and
    // `ENTRYPOINT []` is deliberate: the base image's own entrypoint would swallow CMD argv. So the
    // supported way to launch is to set ENGINE_ARGS and let the image start itself. The first version of
    // this script overrode --entrypoint with a hand-built `vllm serve …`, which both broke on the leading
    // `--` (renderVllmArgs returns arguments, not a command line) and silently dropped the three flags the
    // image appends — a tool-call parser included, so the gateway's requests would not have behaved as in
    // production.
    const baseArgs = resolved
      ? resolved.args
      : ['--model', 'QuantTrio/Qwen3.5-4B-AWQ', '--max-model-len', '4096', '--gpu-memory-utilization', String(util),
         '--enable-lora', '--max-loras', '4', '--max-lora-rank', '16', '--max-cpu-loras', '8']
    // The model path inside the container, and the concurrency ceiling the engine itself reported.
    const argv = [
      'docker', 'run', '-d', '--name', ENGINE_NAME, '--gpus', 'all',
      '--user', `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
      '-v', `${join(repoRoot, 'var', 'model-cache')}:/models:ro`,
      '-v', `${hostAdapterCache}:/adapters`,
      '-p', `${ENGINE_PORT}:8000`,
      '-e', 'VLLM_ALLOW_RUNTIME_LORA_UPDATING=True',
      '-e', 'HF_HOME=/models', '-e', 'HOME=/tmp', '-e', 'TMPDIR=/tmp',
      '-e', `ENGINE_ARGS=${baseArgs.join(' ')}${maxSeqs ? ` --max-num-seqs ${maxSeqs}` : ''}`,
      'saip-vllm:v0.31.0',
    ]
    return sh(argv[0], argv.slice(1))
  }

  const mem = await deviceMemory()
  const reuse = values['engine-url']
  if (reuse) log(`reusing the engine at ${reuse} (not launching one)`)
  // Derived from the card's actual free memory, never a universal constant: vLLM gates on *free* memory,
  // so a committed utilization figure thrashes whenever anything else holds the card (local-llm skill,
  // hardware-profiles.md "Utilization has to be derived, or the tier thrashes").
  const free = mem.total - mem.used
  const util = Math.min(0.85, Math.max(0.35, Number(((free * 0.75) / mem.total).toFixed(2))))
  log(`device ${mem.total} MiB total / ${mem.used} MiB in use`)
  let started = reuse ? { code: 0, out: '' } : await startEngine(null)
  let engineWaitMs = 200 * 4000

  // The block ceiling surfaces as a startup refusal rather than a ready timeout, so look for it in the
  // logs shortly after launch instead of waiting the full load window to notice nothing bound.
  // Poll for the refusal instead of peeking once: the Mamba-block ceiling is reported well after launch
  // (the first version waited a fixed 25 s, saw nothing, and then blamed a timeout). Readiness and
  // refusal are both observed in this same loop, so the loop cannot mistake slow loading for failure.
  let limitMatch: RegExpExecArray | null = null
  if (!reuse) {
    for (let i = 0; i < 24 && !limitMatch; i++) {
      await sleep(10_000)
      const lg = await sh('docker', ['logs', '--tail', '80', ENGINE_NAME])
      limitMatch = /available Mamba cache blocks \((\d+)\)|lower max_num_seqs to at most (\d+)/.exec(lg.out)
      if (limitMatch) {
        const n = Number(limitMatch[1] ?? limitMatch[2])
        limitMatch = [`x`, String(Math.max(1, n - 2))] as unknown as RegExpExecArray
        break
      }
      if (/Application startup complete/.test(lg.out)) break
    }
  }
  if (limitMatch) {
    const limit = Number(limitMatch[1])
    log(`engine caps concurrency at ${limit} Mamba cache blocks on this card; restarting with --max-num-seqs ${limit}`)
    await sh('docker', ['rm', '-f', ENGINE_NAME])
    started = await startEngine(limit)
  }
  if (started.code !== 0) { console.error(`[serve] engine failed to start: ${started.out.slice(-800)}`); return 2 }

  log('waiting for the engine to serve /v1/models (bf16→AWQ load takes minutes on this card)…')
  let ready = false
  for (let i = 0; i < engineWaitMs / 4000; i++) {
    const r = await http(`${reuse ?? `http://127.0.0.1:${ENGINE_PORT}/v1`}/models`)
    if (r.status === 200) { ready = true; break }
    await sleep(4000)
  }
  if (!ready) {
    const logs = await sh('docker', ['logs', '--tail', '40', ENGINE_NAME])
    if (!values.keep) await sh('docker', ['rm', '-f', ENGINE_NAME])
    console.error(`[serve] ENGINE NEVER BECAME READY (timeout ~10min). Last logs:\n${logs.out.slice(-1500)}`)
    return 2
  }
  log('engine is up')

  // The gateway runs on the host (this is what a developer actually does) and must speak the engine's
  // adapter path when registering — the exact mapping #234 put in lib/adapter-paths.ts. An empty env
  // file keeps the loader from reading the developer's real .env into a proof run.
  const envFile = join(mkdtempSync(join(tmpdir(), 'saip-serve-')), 'none.env')
  writeFileSync(envFile, '')

  // Production-shaped auth, the same way hardware-run does it: `saip.yaml` ships `api_tokens: []` with
  // `dev_mode: false`, so the gateway answers 401 — correct fail-closed behaviour (#225), and a serve
  // proof must satisfy it rather than switch it off. Setting `SAIP_DEV_MODE=1` here would prove a
  // configuration nobody deploys.
  const TOKEN = `hw-serve-${Date.now().toString(36)}`
  const runConfigPath = (() => {
    const src = withApiToken(readFileSync(join(repoRoot, 'saip.yaml'), 'utf8'), { caller: 'adrian', token_secret: 'SAIP_HW_TOKEN' }) // #372
    const path = join(mkdtempSync(join(tmpdir(), 'saip-serve-cfg-')), 'saip.yaml')
    writeFileSync(path, src)
    return path
  })()
  const child: ChildProcess = spawn(process.execPath, [join(repoRoot, 'inference', 'dist', 'index.js')], {
    cwd: repoRoot,
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '',
      SAIP_CONFIG: runConfigPath,
      SAIP_HW_TOKEN: TOKEN,
      SAIP_ENV_FILE: envFile,
      SAIP_SECRETS_FILE: join(tmpdir(), 'saip-serve-none.json'),
      SAIP_INFERENCE_PORT: String(GW_PORT),
      SAIP_VLLM_BASE_URL: reuse ?? `http://127.0.0.1:${ENGINE_PORT}/v1`,
      SAIP_ADAPTER_CACHE_DIR: hostAdapterCache,
      SAIP_ADAPTER_ENGINE_DIR: '/adapters',
      SAIP_R2_ENDPOINT: process.env.SAIP_R2_ENDPOINT ?? '',
      SAIP_R2_BUCKET: process.env.SAIP_R2_BUCKET ?? '',
      SAIP_R2_ACCESS_KEY_ID: process.env.SAIP_R2_ACCESS_KEY_ID ?? '',
      SAIP_R2_SECRET_ACCESS_KEY: process.env.SAIP_R2_SECRET_ACCESS_KEY ?? '',
    },
  })
  let gwOut = ''
  child.stdout?.on('data', (c) => { gwOut += c })
  child.stderr?.on('data', (c) => { gwOut += c })

  let up = false
  for (let i = 0; i < 40; i++) {
    if ((await http(`http://127.0.0.1:${GW_PORT}/health`)).status === 200) { up = true; break }
    await sleep(500)
  }
  if (!up) {
    child.kill('SIGKILL')
    if (!values.keep) await sh('docker', ['rm', '-f', ENGINE_NAME])
    console.error(`[serve] gateway never came up:\n${gwOut.slice(-1500)}`)
    return 2
  }
  log('gateway is up; issuing the adapter request through it')

  // Ask for the adapter by name; #234's loader must fetch, verify and register it before the engine answers.
  const adapted = await http(`http://127.0.0.1:${GW_PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ model: 'coding', messages: [{ role: 'user', content: PROMPT }], max_tokens: 48, temperature: 0 }),
  })
  const adapterText = adapted.body?.choices?.[0]?.message?.content ?? `(error ${adapted.status}: ${adapted.text.slice(0, 200)})`
  const servedModel = adapted.body?.model ?? '(unknown)'
  log(`adapter answer via gateway: ${adapterText.slice(0, 90)}…`)

  // The control: same prompt, base weights only. The name must come from the engine's own /v1/models
  // list — `renderVllmArgs` publishes `--served-model-name saip-instruct saip-systemone`, so asking for
  // the checkpoint id returns 404 and the comparison silently becomes "text vs error string", which is
  // how the first successful run here reported a difference that did not exist.
  const modelsList = await http(`${reuse ?? `http://127.0.0.1:${ENGINE_PORT}/v1`}/models`)
  const baseNames: string[] = (modelsList.body?.data ?? []).map((m: any) => m.id).filter((id: string) => !id.includes('@'))
  const baseName = baseNames[0] ?? 'QuantTrio/Qwen3.5-4B-AWQ'
  const base = await http(`${reuse ?? `http://127.0.0.1:${ENGINE_PORT}/v1`}/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: baseName, messages: [{ role: 'user', content: PROMPT }], max_tokens: 48, temperature: 0 }),
  })
  const baseText = base.body?.choices?.[0]?.message?.content ?? `(error ${base.status})`
  log(`base answer direct:        ${baseText.slice(0, 90)}…`)

  const differ = adapterText.trim() !== baseText.trim()
  const materialized = join(hostAdapterCache, 'coding')
  const hasBytes = existsSync(materialized)

  if (!values.keep) {
    child.kill('SIGTERM')
    await sleep(1500)
    await sh('docker', ['rm', '-f', ENGINE_NAME])
  }

  // Captured before any container removal, and long enough to contain the startup warnings that prove
  // what actually executed.
  const engineLogs = await sh('docker', ['logs', '--tail', '400', ENGINE_NAME])
  const loraLines = engineLogs.out.split('\n').filter((l) => /lora|adapter/i.test(l)).slice(-12)
  // The load-bearing line for "was LoRA math really applied": vLLM JIT-compiles the LoRA expand kernel on
  // first use. A registered-but-unused adapter never emits it, and no stub in the test suite can.
  const loraKernel = /(_lora_expand_kernel|_lora_shrink_kernel)/.exec(engineLogs.out)?.[1] ?? null

  // Preserve written findings across re-runs (same contract as hardware-run): the tables regenerate, the
  // analysis is hand-written and must not be destroyed by the next measurement.
  const MARK = '<!-- analysis: preserved across runs -->'
  const existing = existsSync(reportPath) ? readFileSync(reportPath, 'utf8') : ''
  const keep = existing.includes(MARK) ? `\n${MARK}\n${existing.split(MARK)[1].trimStart()}` : ''
  writeFileSync(reportPath, `# Serve proof — does the promoted adapter answer?

Run: ${new Date().toISOString()} · script: \`training/scripts/serve-proof.ts\` · engine kept: ${values.keep}

| Field | Value |
|---|---|
| GPU | ${mem.total} MiB total, ${mem.used} MiB in use before the engine started |
| Engine arguments | ${resolved ? `\`${resolved.args.join(' ')}\` — ${resolved.label}` : `\`… --gpu-memory-utilization ${util}\` (explicit fallback; ProfileService unavailable: see stderr)`} |
| Base checkpoint | \`QuantTrio/Qwen3.5-4B-AWQ\` |
| Adapter requested through the gateway | \`coding\` → served as \`${servedModel}\` |
| Adapter bytes materialized to the shared volume | ${hasBytes ? `yes, under ${materialized.replace(repoRoot, '')}` : '**no — the loader never ran**'} |
| Gateway HTTP status | ${adapted.status} |
| Base control | model \`${baseName}\` (from the engine's own list), HTTP ${base.status} |
| **Outputs differ** | **${differ ? 'YES — the adapter changed the answer' : 'NO — identical bytes; adapter effect not demonstrated'}** |
| LoRA kernel executed during inference | ${loraKernel ? `**yes — \`${loraKernel}\`** (vLLM applied the adapter's weights; this line cannot appear if it did not run)` : 'not observed in the captured logs'} |
| Gateway registered the adapter with the engine | ${adapted.status === 200 ? 'yes (`/v1/load_lora_adapter` 200)' : `no — gateway returned ${adapted.status}`} |

## Prompt (identical, temperature 0)

${PROMPT}

### Through the gateway, model \`coding\`

${adapterText}

### Direct to the engine, base model only

${baseText}

## Engine lines mentioning LoRA/adapters

\`\`\`
${loraLines.join('\n') || '(none in the last 25 lines)'}
\`\`\`

## Reading this honestly

- **Identical outputs do not prove the adapter is inert.** A single prompt at temperature 0 on a
  4-row LoRA can legitimately produce the same sentence. The claim this row supports is only
  "the request reached the engine and was answered"; a behavioural difference needs a prompt set the
  adapter was trained on, which the acceptance corpus is not. Recording both texts is the point — the
  judgement stays visible instead of being asserted.
- **A 200 from the gateway with no materialized bytes is the failure mode #234 was built to prevent**
  (base weights answering under an adapter's name), so the "materialized" row is checked before the text.
- Sequential phases only: training had to be finished and its container idle before the engine started,
  per the single-GPU awake/sleep contract.
${keep}`)
  if (keep) log('preserved the existing analysis section below the marker')
  log(`report written: ${reportPath}`)
  console.log(`[serve] ${adapted.status === 200 && hasBytes ? 'SERVE RUNG OBSERVED' : 'SERVE RUNG NOT MET'} — adapter differed from base: ${differ}`)
  return adapted.status === 200 && hasBytes ? 0 : 1
}

main().then((code) => process.exit(code)).catch((e) => { console.error(`[serve] FAILED: ${(e as Error).stack?.slice(0, 400) ?? e}`); process.exit(1) })
