/**
 * Hermetic loop e2e (#196/#197/#198 joint, design record §R7, epic #64 B4).
 *
 * Every other test in this repo drives one gateway inside one process. The loop is not one process:
 * inference writes the corpus, training reads it, the worker produces an artifact, promotion writes an
 * index, and a *restarted* inference gateway must serve what training produced. That sequence has
 * never been executed end to end, and the failure modes live precisely in the seams between the
 * processes — key names, index shape, write ordering, the durability claim in the goal file.
 *
 * So this script starts both built artifacts as real programs over real HTTP against one in-process
 * S3-shaped endpoint, with no GPU, no cloud credentials and no network sidecar:
 *
 *   seed sessions + feedback (inference Data API)
 *     → queue a corrective_sft job (training API)
 *     → export dataset + materialize config + execute the worker (fake `docker` on PATH)
 *     → validate artifacts → promote to adapters/engineer-behavior/v000001/ → index last
 *     → RESTART the inference gateway → `engineer-behavior@latest` resolves to the promoted version
 *
 * The worker is faked by putting a `docker` shim earlier on the spawned process's PATH. That is
 * deliberate: the runner's contract with the worker is a command line and an output directory, so a
 * shim exercises the same boundary the real container will, and it fails if the runner's arguments or
 * the volume layout are wrong. `training/tests/axolotl-runner.test.ts` covers the lifecycle states
 * with an injected executor; this covers the processes.
 *
 * Usage: pnpm -r build && pnpm --filter @saip/training loop-e2e
 *
 * It runs through `tsx`, not from `dist/`: this package's tsconfig compiles the `src` tree only, so
 * `scripts/` is never emitted and a `dist/scripts/...` path would not exist. The gate that matters is
 * that the two built gateway artifacts are what get spawned — the script is a driver, not a module.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { R2StorageProvider } from '@saip/shared'
import { startFakeS3, FAKE_ACCESS_KEY, FAKE_SECRET_KEY } from '@saip/shared/testing'

const repoRoot = join(import.meta.dirname, '..', '..')
const log = (line: string): void => { process.stderr.write(`[loop] ${line}\n`) }
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

interface Step { name: string; done: () => Promise<boolean> }

/** Same wait, but reports the observed record when it gives up: a silent timeout hides which stage stalled. */
async function waitForWithJobReport(label: string, fn: () => Promise<boolean>, report: () => Promise<string>, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await fn().catch(() => false)) return
    await sleep(400)
  }
  throw new Error(`${label}\nlast observed record: ${await report().catch((e) => String(e))}`)
}

async function waitFor(label: string, fn: () => Promise<boolean>, ms = 45_000): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await fn().catch(() => false)) return
    await sleep(300)
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function http(url: string, init?: RequestInit): Promise<{ status: number; body: any; text: string }> {
  const res = await fetch(url, init)
  const text = await res.text()
  let body: any = undefined
  try { body = JSON.parse(text) } catch { /* non-JSON responses are still reported */ }
  return { status: res.status, body, text }
}

/** Start a built gateway program with an explicit environment. */
function startProgram(entry: string, env: Record<string, string>, tag: string): ChildProcess {
  const child = spawn(process.execPath, [entry], {
    cwd: repoRoot,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
  })
  let out = ''
  child.stdout?.on('data', (c) => { out += c.toString() })
  child.stderr?.on('data', (c) => { out += c.toString() })
  ;(child as any).__out = () => out
  child.on('exit', (code) => { if (code !== 0 && code !== null) log(`${tag} exited early with ${code}\n${out}`) })
  return child
}

/**
 * Write a `docker` executable that satisfies the runner's contract by producing the expected artifact.
 *
 * The runner's whole interface to the worker is a command line and an output directory, so the shim
 * resolves the container path against the host volume exactly as the bind mount would: `/app/data/...`
 * becomes `<dataDir>/...`. If the runner ever passes a path the worker could not read, the shim fails
 * and the job lands in `training_failed` rather than the test quietly passing.
 */
function writeDockerShim(bin: string, dataDir: string, outputDir: string): string {
  const shim = join(bin, 'docker')
  writeFileSync(shim, `#!/bin/sh
# Fake worker for the hermetic loop test (#196/#197/#198 joint).
set -e
[ "$1" = "exec" ] || { echo "shim: expected 'exec', got: $*" >&2; exit 64; }
shift
# Find the training invocation. The runner calls python -m axolotl.cli.train (the image ships no
# axolotl console script) and wraps it in a bash -c script so outputs are created
# readable, so the entry point appears inside the script text rather than as its own token: matching
# the joined command line is what keeps this shim honest about the argv it actually receives.
case "$*" in
  *axolotl.cli.train*) ;;
  *) echo "shim: no axolotl entry point in argv" >&2; exit 65 ;;
esac

CONTAINER_PATH=$(printf '%s\n' "$*" | grep -oE '/app/data/[^ ]+axolotl\.yaml' || true)
[ -n "$CONTAINER_PATH" ] || { echo "shim: no /app/data config path in: $*" >&2; exit 67; }
CONFIG="${dataDir}\${CONTAINER_PATH#/app/data}"
[ -f "$CONFIG" ] || { echo "shim: config not found on the host: $CONFIG" >&2; exit 68; }
JOB=$(basename "$(dirname "$CONFIG")")
mkdir -p "${outputDir}/$JOB"
printf '{"r":16,"lora_alpha":32,"base_model_name_or_path":"Qwen/Qwen3.5-4B"}' > "${outputDir}/$JOB/adapter_config.json"
# Not the ASCII string the shim used to write: a real .safetensors is length-prefixed binary, and the
# text fixture is precisely why a promotion path that decoded UTF-8 passed here while failing against
# an actual adapter. printf with escapes keeps NUL and 0xFF in the bytes.
printf '\\001\\000\\000\\000\\000\\000\\000\\000\\074\\377\\376\\200binary-lora' > "${outputDir}/$JOB/adapter_model.safetensors"
echo "shim: trained $JOB"
exit 0
`
  )
  chmodSync(shim, 0o755)
  return shim
}

async function main(): Promise<number> {
  const fake = await startFakeS3()
  const bucket = 'loop-e2e'
  const work = mkdtempSync(join(tmpdir(), 'saip-loop-'))
  const bin = join(work, 'bin'); mkdirSync(bin, { recursive: true })
  const dataDir = join(work, 'data'); mkdirSync(join(dataDir, 'jobs'), { recursive: true })
  const outputDir = join(work, 'output'); mkdirSync(outputDir, { recursive: true })

  // The config both gateways load. Literal values: no shell, no .env, no interpolation surprises.
  const configPath = join(work, 'saip.yaml')
  writeFileSync(configPath, readFileSync(join(repoRoot, 'saip.yaml'), 'utf8')
    .replace('dev_mode: false', 'dev_mode: true')
    .replace(/r2:\n\s+bucket: "[^"]*"\n\s+endpoint: "[^"]*"/, `r2:\n    bucket: "${bucket}"\n    endpoint: "${fake.baseUrl}"`))

  const shim = writeDockerShim(bin, dataDir, outputDir)

  if (!readFileSync(shim, 'utf8').includes(dataDir)) throw new Error('docker shim did not receive the volume mapping')

  const sharedEnv: Record<string, string> = {
    SAIP_CONFIG: configPath,
    SAIP_ENV_FILE: join(work, 'none.env'),
    SAIP_SECRETS_FILE: join(work, 'secrets.enc.json'),
    SAIP_R2_BUCKET: bucket,
    SAIP_R2_ENDPOINT: fake.baseUrl,
    SAIP_R2_ACCESS_KEY_ID: FAKE_ACCESS_KEY,
    SAIP_R2_SECRET_ACCESS_KEY: FAKE_SECRET_KEY,
    // The adapter cache volume (#233). Production sets these as two different paths through one mounted
    // volume (/app/adapters in the gateway, /adapters in the engine); here the fake engine is an
    // in-process server in this same filesystem, so both are the same directory. Left at the container
    // default the gateway cannot write it and every adapter request correctly fails with
    // adapter_cache_unwritable — which is the loader refusing to serve base weights under an adapter
    // name, exactly as designed.
    SAIP_ADAPTER_CACHE_DIR: join(work, 'adapters'),
    SAIP_ADAPTER_ENGINE_DIR: join(work, 'adapters'),
    SAIP_EXTENSIONS_DIR: join(repoRoot, '.saip', 'extensions'),
  }

  // Ports come from the OS rather than being fixed. They were 8701/8702/8703, and running the loop twice
  // back to back produced a 33-second "restarted gateway serves the promoted adapter" failure that was
  // really the previous run's sockets still in TIME_WAIT — a harness collision reporting itself as a
  // product defect, which is the exact confusion #227 removed from the test suites and #219 is still
  // open about. `listen(0)` asks the kernel for a free port; binding then closing leaves only a brief
  // window, which the readiness loop below tolerates by reporting EADDRINUSE explicitly if it hits.
  const takePort = async (label: string): Promise<number> => {
    const srv = createServer()
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
    const port = (srv.address() as AddressInfo).port
    await new Promise<void>((r) => srv.close(() => r()))
    if (!port) throw new Error(`could not allocate a port for ${label}`)
    return port
  }
  const inferencePort = await takePort('inference gateway')
  const trainingPort = await takePort('training gateway')
  // Distinct from the others by construction now, which is what the old comment was working around:
  // `inferencePort + 1` collided with the training port and the restarted gateway died on EADDRINUSE
  // looking like a serving bug.
  const restartedPort = await takePort('restarted gateway')
  const gateway = startProgram(join(repoRoot, 'inference', 'dist', 'index.js'), {
    ...sharedEnv, SAIP_INFERENCE_PORT: String(inferencePort), SAIP_VLLM_BASE_URL: 'http://127.0.0.1:1/v1',
  }, 'inference')
  const trainer = startProgram(join(repoRoot, 'training', 'dist', 'index.js'), {
    ...sharedEnv,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    SAIP_TRAINING_PORT: String(trainingPort),
    SAIP_TRAINING_RUN: '1',
    SAIP_TRAINING_POLL_SECONDS: '1',
    SAIP_TRAINING_DATA_DIR: dataDir,
    SAIP_ADAPTER_OUTPUT_DIR: outputDir,
  }, 'training')
  const trainers: ChildProcess[] = [trainer]

  const steps: Step[] = []
  const record = async (name: string, done: () => Promise<boolean>): Promise<void> => {
    steps.push({ name, done })
    await waitFor(name, done)
    log(`ok: ${name}`)
  }

  /**
   * Same accounting as `record`, with the richer timeout report from `waitForWithJobReport`.
   *
   * Both must push to `steps`: the closing line claims "N stages executed", and bypassing the counter to
   * get better diagnostics would quietly understate what the gate actually proves.
   */
  const recordWithReport = async (
    name: string,
    done: () => Promise<boolean>,
    report: () => Promise<string>,
  ): Promise<void> => {
    steps.push({ name, done })
    await waitForWithJobReport(name, done, report)
    log(`ok: ${name}`)
  }

  try {
    await record('both gateways bound their ports', async () =>
      (await http(`http://127.0.0.1:${inferencePort}/health`)).status === 200
      && (await http(`http://127.0.0.1:${trainingPort}/health`)).status === 200)

    // The training gateway must see the real registry, not an empty one.
    await record('training serves the declared strategies', async () => {
      const r = await http(`http://127.0.0.1:${trainingPort}/v1/learning/strategies`)
      return r.status === 200 && Array.isArray(r.body?.strategies) && r.body.strategies.includes('corrective_sft')
    })

    // 1. Experience enters the platform as a session plus a correction.
    const session = await http(`http://127.0.0.1:${inferencePort}/v1/data/sessions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        caller: 'adrian', adapter_id: 'engineer-behavior',
        messages: [
          { id: 'm1', role: 'user', content: 'how do I undo a rebase?', created_at: '2026-11-27T01:00:00Z' },
          { id: 'm2', role: 'assistant', content: 'git push --force', created_at: '2026-11-27T01:00:01Z' },
          { id: 'm3', role: 'user', content: 'and the safe way?', created_at: '2026-11-27T01:00:06Z' },
          { id: 'm4', role: 'assistant', content: 'git rebase --abort', created_at: '2026-11-27T01:00:08Z' },
        ],
      }),
    })
    if (session.status !== 201) throw new Error(`session seed failed: ${session.status} ${session.text}`)
    const sid = session.body.id
    log(`ok: session ${sid} stored in the bucket`)

    const feedback = await http(`http://127.0.0.1:${inferencePort}/v1/data/feedback`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: sid, message_id: 'm2', reward: -3, confidence: 1, feedback_text: 'wrong: never force-push' }),
    })
    if (feedback.status !== 201) throw new Error(`feedback seed failed: ${feedback.status} ${feedback.text}`)

    // The praised turn is the one that becomes a target. A corpus of only complaints is real experience
    // too, and #196's export now refuses it rather than fine-tuning on the mistake — which is exactly
    // what this script did before that fix: it "passed" by training on `git push --force`.
    const praise = await http(`http://127.0.0.1:${inferencePort}/v1/data/feedback`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: sid, message_id: 'm4', reward: 3, confidence: 1, feedback_text: 'correct: abort is the safe undo' }),
    })
    if (praise.status !== 201) throw new Error(`praise seed failed: ${praise.status} ${praise.text}`)
    log('ok: feedback stored (one condemned turn, one praised)')

    // Corpus must be visible to training before the job can be queued.
    await record('training resolves the seeded corpus', async () => {
      const r = await http(`http://127.0.0.1:${trainingPort}/v1/learning/jobs`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ adapter: 'engineer-behavior' }),
      })
      if (r.status === 202) { (globalThis as any).__jobId = r.body.id as string; return true }
      // The corpus is eventually visible (inference writes on request), so a refusal is retried.
      return false
    })
    const jobId = String((globalThis as any).__jobId)

    // 2–6. The gateway claims it, exports, materializes, "trains", validates, and promotes.
    await waitForWithJobReport('job reached succeeded with a promoted version', async () => {
      const r = await http(`http://127.0.0.1:${trainingPort}/v1/learning/jobs/${jobId}`)
      return r.status === 200 && r.body?.status === 'succeeded' && typeof r.body?.version === 'number'
    }, () => http(`http://127.0.0.1:${trainingPort}/v1/learning/jobs/${jobId}`).then((r) => JSON.stringify({ status: r.body?.status, error: r.body?.error, tail: r.body?.history?.at(-1) })))
    const final = await http(`http://127.0.0.1:${trainingPort}/v1/learning/jobs/${jobId}`)
    const rec = final.body
    log(`ok: job ${jobId} status=${rec.status} version=${rec.version} dataset=${rec.dataset?.records} records`)

    // The dataset must be a real, deterministic artifact rather than a claim.
    const storage = new R2StorageProvider({ endpoint: fake.baseUrl, bucket, accessKeyId: FAKE_ACCESS_KEY, secretAccessKey: FAKE_SECRET_KEY })
    const manifestRaw = await storage.get(rec.dataset.key)
    if (!manifestRaw) throw new Error('dataset manifest missing from the bucket')
    const manifest = JSON.parse(manifestRaw)
    const trainedKeys = manifest.files.filter((f: any) => f.role === 'target').map((f: any) => f.key)
    const rejectedKeys = manifest.files.filter((f: any) => f.role === 'rejected').map((f: any) => f.key)
    if (!trainedKeys.length) throw new Error('export produced no trained dataset files')
    if (!rejectedKeys.length) throw new Error('the condemned turn was not preserved as rejected.jsonl')

    // Checked on `output`, not on the raw file text: a condemned turn legitimately survives inside a
    // later row's `instruction` as masked context (that is what learning-loop.mdx means by masking),
    // but it must never be the completion the model is trained to produce. Testing the whole line
    // would fail on correct behaviour — which is exactly what happened on the first run of this check.
    const trainedRows: any[] = []
    for (const k of trainedKeys) {
      for (const line of (await storage.get(k))!.trim().split('\n')) trainedRows.push(JSON.parse(line))
    }
    const outputs = trainedRows.map((r) => r.output)
    if (!outputs.includes('git rebase --abort')) throw new Error('the praised answer is not a training target')
    if (outputs.includes('git push --force')) {
      throw new Error('the condemned answer is a training target — the sign inversion this format exists to prevent')
    }
    if (!trainedRows.every((r) => r.label === 'correct')) throw new Error('a non-positive row became a target')
    // #350 inverted this assertion, deliberately and with measurement behind it. It used to REQUIRE the
    // condemned answer inside the praised row's instruction ("context was dropped" guarded against empty
    // instructions). But the fixture is exactly a correction sequence — question → wrong ↓ → follow-up →
    // right ↑ — and #347 measured that instructions carrying the correction teach copy-from-context and
    // install nothing (16/16 byte-identical replies), while question-only instructions installed 8/12
    // probed facts. The intent survives: the instruction must still show WHAT WAS ASKED — the question —
    // while the condemned answer now belongs only in rejected.jsonl (checked below), never in a target.
    if (!trainedRows.some((r) => r.instruction.includes('how do I undo a rebase?'))) {
      throw new Error('context was dropped: the praised row no longer shows what was asked before it')
    }
    if (trainedRows.some((r) => r.instruction.includes('git push --force'))) {
      throw new Error('recall extraction regressed: the condemned answer leaked back into a target instruction (#350)')
    }
    const rejectedBody = (await Promise.all(rejectedKeys.map((k: string) => storage.get(k)))).join('')
    if (!rejectedBody.includes('git push --force')) throw new Error('rejected.jsonl does not retain the condemned answer')

    // The recorded hash covers exactly the trained buckets, in the order the config lists them.
    const digest = createHash('sha256')
    for (const k of trainedKeys) digest.update((await storage.get(k))!, 'utf8')
    if (digest.digest('hex') !== rec.dataset.sha256) {
      throw new Error(`dataset sha256 does not describe the trained bytes: record ${rec.dataset.sha256}`)
    }
    if (manifest.records !== rec.dataset.records) throw new Error('manifest and record disagree on row count')
    log(`ok: ${trainedKeys.length} trained bucket(s) + rejected sidecar; hash verified over the wire`)

    const cfg = await storage.get(rec.config.key)
    if (!cfg || !cfg.includes('Qwen/Qwen3.5-4B')) throw new Error('materialized config missing or wrong base')
    if (!cfg.includes('datasets:')) throw new Error('config has no datasets list; axolotl rejects it')
    if (cfg.includes('rejected.jsonl')) throw new Error('config lists the rejected sidecar as trainable data')
    if (cfg.includes(FAKE_SECRET_KEY)) throw new Error('secret value leaked into the stored config')
    log('ok: axolotl config materialized with the declared base, no secret values')

    // 7. Promotion committed by moving the index.
    const index = JSON.parse((await storage.get('adapters/_index.json'))!)
    if (index.adapters?.['engineer-behavior']?.latest !== rec.version) throw new Error(`index latest=${index.adapters?.['engineer-behavior']?.latest}, job version=${rec.version}`)
    if (index.aliases) throw new Error('index still carries the retired aliases map')
    // Byte-exact round trip through the bucket. The worker's artifact is deliberately not ASCII (see
    // the shim): a promotion path that decodes UTF-8 to compare would pass with a text fixture and
    // fail against a real .safetensors, which is exactly what #197b discovered on hardware.
    const promoted = await storage.getBytes(`adapters/engineer-behavior/v${String(rec.version).padStart(6, '0')}/adapter_model.safetensors`)
    if (!promoted || promoted.length < 12 || promoted[0] !== 1 || promoted[8] !== 0x3c) {
      throw new Error(`promoted adapter is not the bytes the worker wrote: ${Array.from(promoted ?? []).slice(0, 10)}`)
    }
    log(`ok: adapters/engineer-behavior/v00000${rec.version}/ uploaded, verified, index committed last`)

    // 8. Durability: a NEW inference process must serve the promoted adapter with nothing in memory.
    gateway.kill('SIGTERM')
    await sleep(600)
    const engineSeen: string[] = []
    // #233: the gateway must register the promoted adapter with the engine before it can answer for it.
    // Recording the path as well as the name lets the assertion below check the bytes actually landed.
    const engineLoads: Array<{ name: string; path: string }> = []
    const engine: Server = createServer((req, res) => {
      let raw = ''
      req.on('data', (c) => { raw += c.toString() })
      req.on('end', () => {
        if ((req.url ?? '').endsWith('/load_lora_adapter')) {
          try {
            const body = JSON.parse(raw)
            // `lora_path` is the field vLLM 0.31.0 actually requires (verified against its own 400 on a
            // real run, #233). Accepting either name here would hide a rename — the point of capturing it
            // is to notice, so an absent path fails loudly in the assertion below.
            engineLoads.push({ name: body.lora_name, path: body.lora_path })
          } catch { /* malformed registration is the loader's problem to surface */ }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ object: 'list', data: [] }))
          return
        }
        try { engineSeen.push(JSON.parse(raw).model) } catch { /* ignore */ }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'e2e', object: 'chat.completion', created: 1, model: 'stub',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }))
      })
    })
    await new Promise<void>((r) => engine.listen(0, '127.0.0.1', () => r()))
    const enginePort = (engine.address() as any).port

    const restarted = startProgram(join(repoRoot, 'inference', 'dist', 'index.js'), {
      ...sharedEnv, SAIP_INFERENCE_PORT: String(restartedPort), SAIP_VLLM_BASE_URL: `http://127.0.0.1:${enginePort}/v1`,
    }, 'inference-restarted')

    let lastServeError = ''
    // A bind failure must not be mistaken for a slow serve: state which one happened.
    const bindFault = (): string => (/EADDRINUSE/.test(String((restarted as any).__out?.() ?? '')) ? 'EADDRINUSE on the chosen port (harness collision, not a serving bug)' : (String((restarted as any).__out?.() ?? '').slice(-200) || 'no output yet'))
    // waitForWithJobReport rather than record(): a bare timeout here reads as "the gateway is slow", when
    // the usual truth since #233 is a typed adapter_* refusal the loader produced. The response body is the
    // diagnosis, so it must reach the failure message.
    await recordWithReport('restarted gateway serves the promoted adapter through @latest', async () => {
      const r = await http(`http://127.0.0.1:${restartedPort}/v1/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'engineer-behavior', messages: [{ role: 'user', content: 'undo a rebase?' }], max_tokens: 4 }),
      })
      if (r.status !== 200) lastServeError = `${r.status} ${r.text.slice(0, 200)}`
      return r.status === 200 && engineSeen.length > 0
    }, async () => `last gateway response: ${lastServeError || '(no response captured)'}; registrations: ${JSON.stringify(engineLoads)}; process: ${bindFault()}`)
    if (!engineSeen.length) throw new Error(`no chat reached the fake engine; last gateway response: ${lastServeError || '(none)'}`)
    const served = engineSeen[engineSeen.length - 1]
    if (served !== `engineer-behavior@00000${rec.version}`) throw new Error(`engine was asked for "${served}", expected engineer-behavior@00000${rec.version}`)

    // #233: resolving the name is not serving the adapter. The fresh process had to pull the bytes from
    // the bucket, verify them, and register them with the engine before the chat call — otherwise the
    // engine's answer would be base weights wearing an adapter's name.
    if (engineLoads.length !== 1) throw new Error(`expected one adapter registration, saw ${engineLoads.length}: ${JSON.stringify(engineLoads)}`)
    const reg = engineLoads[0]
    if (reg.name !== served) throw new Error(`registered "${reg.name}" but served "${served}" — two names for one adapter`)
    const { existsSync: exists, readFileSync: rd } = await import('node:fs')
    if (!exists(reg.path)) throw new Error(`engine was given a path that does not exist: ${reg.path}`)
    if (!exists(`${reg.path}/adapter_model.safetensors`)) throw new Error('adapter weights were not materialized from the bucket')
    // Byte equality against the bucket, not "a file exists": the manifest verified on the way in, and the
    // engine reads what landed on disk. Both must be the same artifact.
    const onDisk = rd(`${reg.path}/adapter_model.safetensors`)
    const inBucket = await storage.getBytes(`adapters/engineer-behavior/v${String(rec.version).padStart(6, '0')}/adapter_model.safetensors`)
    if (!onDisk.equals(Buffer.from(inBucket!))) throw new Error('materialized adapter differs from the bucket copy')
    // Exactly one registration for repeated requests (max_loras slots are finite).
    const extra = await http(`http://127.0.0.1:${restartedPort}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'engineer-behavior', messages: [{ role: 'user', content: 'again' }], max_tokens: 4 }),
    })
    if (extra.status !== 200) throw new Error(`second request through the cached registration failed: ${extra.status}`)
    if (engineLoads.length !== 1) throw new Error(`adapter re-registered on every request (${engineLoads.length}); max_loras is 4`)

    log(`ok: fresh process resolved @latest → ${served} from the bucket alone and registered it once at ${reg.path}`)

    // The experience the improvement should be measurable against: same corpus, one more rating.
    const second = await http(`http://127.0.0.1:${trainingPort}/v1/learning/jobs`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ adapter: 'engineer-behavior' }),
    })
    if (second.status !== 202) throw new Error(`loop re-entry refused: ${second.status} ${second.text}`)
    await record('loop re-entry: a second job claims and promotes', async () => {
      const r = await http(`http://127.0.0.1:${trainingPort}/v1/learning/jobs/${second.body.id}`)
      return r.status === 200 && r.body?.status === 'succeeded' && r.body?.version === 2
    })
    const index2 = JSON.parse((await storage.get('adapters/_index.json'))!)
    if (index2.adapters['engineer-behavior'].latest !== 2) throw new Error('second promotion did not move latest')
    log('ok: v2 promoted; latest=2; v1 bytes retained for rollback')

    // #355: the cancel path, race-free. The claiming trainer is stopped first — with 1 s ticks, a
    // queue-then-cancel against a live claimer is a coin flip, and a flaky e2e teaches nothing. The
    // fresh gateway spawned here has claiming OFF, so the cancelled record is only ever read, never
    // claimed — and because it is a NEW process reading the bucket, this simultaneously covers the
    // acceptance's "survives a gateway restart" leg (job-cancel.test.ts pins the stale-index path).
    trainer.kill('SIGTERM')
    const quietPort = await takePort('quiet training gateway')
    const quiet = startProgram(join(repoRoot, 'training', 'dist', 'index.js'), {
      ...sharedEnv,
      SAIP_TRAINING_PORT: String(quietPort),
      // SAIP_TRAINING_RUN deliberately unset: an API-only gateway that never claims.
      SAIP_TRAINING_DATA_DIR: dataDir,
      SAIP_ADAPTER_OUTPUT_DIR: outputDir,
    }, 'training-quiet')
    trainers.push(quiet)
    await record('quiet training gateway answers health', async () =>
      (await http(`http://127.0.0.1:${quietPort}/health`)).status === 200)
    const third = await http(`http://127.0.0.1:${quietPort}/v1/learning/jobs`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ adapter: 'engineer-behavior' }),
    })
    if (third.status !== 202) throw new Error(`cancel-stage queue refused: ${third.status} ${third.text}`)
    const thirdId = third.body.id as string
    const cancel = await http(`http://127.0.0.1:${quietPort}/v1/learning/jobs/${thirdId}/cancel`, { method: 'POST' })
    if (cancel.status !== 200 || cancel.body?.status !== 'cancelled') {
      throw new Error(`cancel refused: ${cancel.status} ${cancel.text}`)
    }
    const twice = await http(`http://127.0.0.1:${quietPort}/v1/learning/jobs/${thirdId}/cancel`, { method: 'POST' })
    if (twice.status !== 409) throw new Error(`cancel-twice was not a named no-op: ${twice.status} ${twice.text}`)
    await new Promise((r) => setTimeout(r, 1500))
    await record('cancelled job stays cancelled in the bucket and nothing promoted', async () => {
      const r = await http(`http://127.0.0.1:${quietPort}/v1/learning/jobs/${thirdId}`)
      const stored = JSON.parse((await storage.get(`jobs/${thirdId}.json`))!)
      const idx = JSON.parse((await storage.get('adapters/_index.json'))!)
      return r.body?.status === 'cancelled' && stored.status === 'cancelled'
        && idx.adapters['engineer-behavior'].latest === 2
    })
    log(`ok: ${thirdId} cancelled via API; a fresh gateway reads it as cancelled; index still latest=2`)

    // The final state, read from the bucket rather than from any process's memory: this is the claim
    // the goal file makes about durability, so it is asserted where a killed instance cannot help it.
    const finalIndex = JSON.parse((await storage.get('adapters/_index.json'))!)
    if (finalIndex.adapters['engineer-behavior'].latest !== 2) throw new Error('index lost its state between processes')
    for (const v of ['1', '2']) {
      if (await storage.get(`adapters/engineer-behavior/v00000${v}/adapter_model.safetensors`) === undefined) {
        throw new Error(`version ${v} bytes missing`)
      }
    }

    // Re-running each predicate is not possible: the first gateway was intentionally killed to prove
    // restart durability, so a re-check would fail on a subject that no longer exists.
    log(`PASS — ${steps.length} stages executed across 3 processes (inference, training, restarted inference)`)
    log(`     bucket state: adapters/engineer-behavior v1+v2, latest=2, ${finalIndex.adapters['engineer-behavior'].versions['2'].job_id}`)
    return 0
  } catch (e) {
    log(`FAIL — ${(e as Error).message}`)
    for (const [tag, proc] of [['inference', gateway], ['training', trainer]] as const) {
      const out = (proc as any).__out?.() ?? ''
      if (out) log(`${tag} output:\n${out.split('\n').slice(-12).join('\n')}`)
    }
    return 1
  } finally {
    gateway.kill('SIGKILL'); trainer.kill('SIGKILL')
    for (const tr of trainers) tr.kill('SIGKILL')
    await (steps.length ? sleep(200) : Promise.resolve())
    await fake.close().catch(() => undefined)
    process.exitCode = process.exitCode ?? 0
  }
}

main().then((code) => {
  process.exit(code)
}).catch((e) => {
  log(`harness error: ${(e as Error).stack ?? e}`)
  process.exit(1)
})
