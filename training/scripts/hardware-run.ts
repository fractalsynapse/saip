/**
 * Acceptance B driver (goal file §B): the real loop on the 3080, with measured VRAM.
 *
 * Everything else in this repo proves the loop with a stub worker. This script runs it against the
 * actual container: a real `axolotl train` on an RTX 3080 Laptop, from a dataset exported through the
 * Data API, promoted to the bucket, and then served — recording peak VRAM as it goes, because the
 * goal file insists the numbers are "written down, not recalled".
 *
 * The corpus is genuine experience, not filler: each session is a real exchange from the close-the-loop
 * work where the assistant (this agent) asserted something the repository disproved — that storage falls
 * back to memory, that a strategy name could be spelled with hyphens, that the Learning API was
 * reachable on 8001, that `@latest` lives in an `aliases` map. The negative rewards are the
 * corrections; the positive ones
 * are the answers that survived checking. Unrated turns are included on purpose: they exercise the
 * context-only rule on real data rather than on a fixture built to pass.
 *
 * Prerequisites (see training/README.md "Hardware acceptance tier"):
 *   - `pnpm -r build`
 *   - `pnpm --filter @saip/training serve-s3`  → prints "<endpoint> <bucket>"
 *   - `docker compose -f training/docker-compose.hardware.yml up -d axolotl-worker`
 *   - base weights present in `var/model-cache`
 *
 * Usage:
 *   SAIP_R2_ENDPOINT=http://127.0.0.1:PORT SAIP_R2_BUCKET=saip-local \
 *   SAIP_R2_ACCESS_KEY_ID=… SAIP_R2_SECRET_ACCESS_KEY=… \
 *   pnpm --filter @saip/training hardware-run
 */
import { withApiToken } from '@saip/shared'
import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const repoRoot = join(import.meta.dirname, '..', '..')
const dataDir = join(repoRoot, 'var', 'training-data')

/**
 * Acceptance B runs under production-shaped auth, not dev mode.
 *
 * `saip.yaml` ships `api_tokens: []` with `dev_mode: false`, which means every protected route answers
 * 401 — correct, and exactly the property #225 established for the Data API after this driver was first
 * written. A run that set `dev_mode: true` to get around that would have proven the pipeline while
 * skipping the intake controls the loop depends on, so the driver configures a real caller instead and
 * carries the bearer on every request.
 */
const TOKEN_CALLER = 'adrian'
const TOKEN_VALUE = `hw-${Date.now().toString(36)}-acceptance-b`
const RUN_CONFIG = (() => {
  const src = withApiToken(readFileSync(join(repoRoot, 'saip.yaml'), 'utf8'), { caller: TOKEN_CALLER, token_secret: 'SAIP_HW_TOKEN' }) // #372
  const dir = mkdtempSync(join(tmpdir(), 'saip-hw-'))
  const p = join(dir, 'saip.yaml')
  writeFileSync(p, src)
  return p
})()
const outputDir = join(repoRoot, 'var', 'adapter-output')
const reportPath = join(repoRoot, 'docs', 'reports', '2026-11-28-acceptance-b.md')

const R2_ENDPOINT = process.env.SAIP_R2_ENDPOINT ?? ''
const R2_BUCKET = process.env.SAIP_R2_BUCKET ?? ''
const R2_ACCESS = process.env.SAIP_R2_ACCESS_KEY_ID ?? ''
const R2_SECRET = process.env.SAIP_R2_SECRET_ACCESS_KEY ?? ''

const missing = [['SAIP_R2_ENDPOINT', R2_ENDPOINT], ['SAIP_R2_BUCKET', R2_BUCKET], ['SAIP_R2_ACCESS_KEY_ID', R2_ACCESS], ['SAIP_R2_SECRET_ACCESS_KEY', R2_SECRET]]
  .filter(([, v]) => !v).map(([k]) => k)
if (missing.length) {
  process.stderr.write(`hardware-run: refusing to start — missing ${missing.join(', ')}.\n`
    + 'Point SAIP_R2_ENDPOINT at `pnpm --filter @saip/training serve-s3` (acceptance B) or a real bucket (C).\n')
  process.exit(2)
}

const log = (l: string): void => { process.stderr.write(`[B] ${l}\n`) }
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function http(url: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  const res = await fetch(url, init)
  const text = await res.text()
  let body: any
  try { body = JSON.parse(text) } catch { body = text }
  return { status: res.status, body }
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN_VALUE}` },
  body: JSON.stringify(body),
})

interface SeedMessage { id: string; role: 'user' | 'assistant'; content: string; created_at: string }
interface SeedSession { caller: string; adapter_id: string; messages: SeedMessage[]; feedback: Array<{ message_id: string; reward: number; confidence?: number; note: string }> }

/** Real corrections from the close-the-loop work (see header for provenance). */
const CORPUS: SeedSession[] = [
  {
    caller: 'adrian', adapter_id: 'coding',
    messages: [
      { id: 'm1', role: 'user', content: 'If SAIP_R2_BUCKET is empty, what does the inference gateway do at startup?', created_at: '2026-11-28T09:00:00Z' },
      { id: 'm2', role: 'assistant', content: 'It logs a warning and falls back to the in-memory store so the gateway still boots.', created_at: '2026-11-28T09:00:04Z' },
      { id: 'm3', role: 'user', content: 'Is that the documented behaviour?', created_at: '2026-11-28T09:00:10Z' },
      { id: 'm4', role: 'assistant', content: 'It refuses to start and names SAIP_R2_BUCKET. `storageProviderFor()` is fail-closed: the only way to get the in-memory store is SAIP_STORAGE=memory, and that prints "EXPLICIT MEMORY — data dies at restart" at boot. A silent fallback would make every write report success and lose the corpus at restart.', created_at: '2026-11-28T09:00:18Z' },
    ],
    feedback: [
      { message_id: 'm2', reward: -3, confidence: 1, note: 'Describes a default that #198 removed; a silent fallback is the data-loss bug, not a degradation.' },
      { message_id: 'm4', reward: 3, confidence: 1, note: 'Matches storageProviderFor() and the configuration reference.' },
    ],
  },
  {
    caller: 'adrian', adapter_id: 'coding',
    messages: [
      { id: 'm5', role: 'user', content: 'How do I name the corrective SFT strategy in saip.yaml?', created_at: '2026-11-28T09:05:00Z' },
      { id: 'm6', role: 'assistant', content: 'Use the hyphenated spelling of the corrective strategy name — the registry accepts either form.', created_at: '2026-11-28T09:05:03Z' },
      { id: 'm7', role: 'user', content: 'Does it really accept either?', created_at: '2026-11-28T09:05:09Z' },
      { id: 'm8', role: 'assistant', content: 'No. Snake_case is canonical: corrective_sft. `validateRegistry` now rejects the hyphenated built-in with `strategy_not_canonical` and names the correct form, because the name is a lookup key from saip.yaml through the API to the plugin id.', created_at: '2026-11-28T09:05:15Z' },
    ],
    feedback: [
      { message_id: 'm6', reward: -2, confidence: 1, note: 'The drift #196 removed; it resolves to no plugin.' },
      { message_id: 'm8', reward: 2, confidence: 1, note: 'Matches CANONICAL_STRATEGIES and the validator.' },
    ],
  },
  {
    caller: 'adrian', adapter_id: 'coding',
    messages: [
      { id: 'm9', role: 'user', content: 'Can I curl the training gateway to queue a job?', created_at: '2026-11-28T09:10:00Z' },
      { id: 'm10', role: 'assistant', content: 'Yes — POST http://localhost:8001/v1/learning/jobs.', created_at: '2026-11-28T09:10:05Z' },
      { id: 'm11', role: 'user', content: 'I tried and got connection refused.', created_at: '2026-11-28T09:10:40Z' },
      { id: 'm12', role: 'assistant', content: 'That was the shipped bug: `node training/dist/index.js` logged "Gateway starting..." and exited 0 without binding a socket, while compose mapped 8001. #218 added TrainingServerService, so it listens on SAIP_TRAINING_PORT / training.port, and the entry point also loads security and the adapter registry from saip.yaml — without those it answered 401 and 404 to everything.', created_at: '2026-11-28T09:10:52Z' },
    ],
    feedback: [
      { message_id: 'm10', reward: -3, confidence: 1, note: 'Documented but unreachable — the defect #218 fixed.' },
      { message_id: 'm12', reward: 3, confidence: 1, note: 'Verified against the built artifact and tests/serve-program.test.ts.' },
    ],
  },
  {
    caller: 'adrian', adapter_id: 'coding',
    messages: [
      { id: 'm13', role: 'user', content: 'Where does @latest live in adapters/_index.json?', created_at: '2026-11-28T09:15:00Z' },
      { id: 'm14', role: 'assistant', content: 'In the top-level `aliases` map, as "coding@latest": "coding@000042".', created_at: '2026-11-28T09:15:04Z' },
      { id: 'm15', role: 'assistant', content: 'It was, and that was the problem: two objects held one fact, so a crash between writing them left @latest pointing at bytes that were never uploaded. #198b replaced it with a lineage — adapters.coding.latest — so the index write is the single commit point and @latest is derived.', created_at: '2026-11-28T09:15:12Z' },
    ],
    feedback: [
      { message_id: 'm14', reward: -3, confidence: 1, note: 'Pre-#198b shape; the serving reader no longer looks for aliases.' },
      { message_id: 'm15', reward: 3, confidence: 1, note: 'Matches AdapterIndex and the promotion ordering tests.' },
    ],
  },
]

async function waitFor(label: string, fn: () => Promise<boolean> | boolean, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await fn()) return
    await sleep(500)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function start(entry: string, args: string[], env: Record<string, string>, tag: string, capture?: string): ChildProcess {
  const child = spawn(process.execPath, [entry, ...args], {
    cwd: repoRoot,
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '',
      SAIP_CONFIG: RUN_CONFIG, SAIP_HW_TOKEN: TOKEN_VALUE,
      SAIP_ENV_FILE: join(tmpdir(), 'saip-hw-none.env'),
      SAIP_SECRETS_FILE: join(tmpdir(), 'saip-hw-absent.json'),
      ...env,
    },
  })
  let out = ''
  const onData = (c: Buffer): void => {
    out += c.toString()
    if (capture) appendFileSync(capture, c)
  }
  child.stdout?.on('data', onData)
  child.stderr?.on('data', onData)
  child.on('exit', (code) => log(`${tag} exited ${code}`))
  ;(child as any).out = () => out
  return child
}

/** Peak-VRAM sampler: the host has no working nvidia-smi, the container does. */
async function sampleVram(stop: () => boolean): Promise<{ peakMiB: number; samples: number[] }> {
  const samples: number[] = []
  let peak = 0
  while (!stop()) {
    const r = await new Promise<string>((resolve) => {
      const p = spawn('docker', ['exec', 'axolotl-worker', 'nvidia-smi', '--query-gpu=memory.used', '--format=csv,noheader,nounits'])
      let buf = ''
      p.stdout.on('data', (c) => { buf += c.toString() })
      p.on('exit', () => resolve(buf.trim()))
    })
    const used = Number(r.split('\n').pop() ?? '')
    if (Number.isFinite(used)) { samples.push(used); peak = Math.max(peak, used) }
    await sleep(2000)
  }
  return { peakMiB: peak, samples }
}

async function main(): Promise<number> {
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(outputDir, { recursive: true })
  mkdirSync(join(repoRoot, 'docs', 'reports'), { recursive: true })

  const runLog = join(mkdtempSync(join(tmpdir(), 'saip-B-')), 'run.log')

  // 1. Inference gateway (writes the corpus).
  const inference = start(join(repoRoot, 'inference', 'dist', 'index.js'), [], {
    SAIP_INFERENCE_PORT: '8711',
    SAIP_R2_ENDPOINT: R2_ENDPOINT, SAIP_R2_BUCKET: R2_BUCKET,
    SAIP_R2_ACCESS_KEY_ID: R2_ACCESS, SAIP_R2_SECRET_ACCESS_KEY: R2_SECRET,
  }, 'inference')

  const up = async (port: number): Promise<boolean> => {
    for (let i = 0; i < 60; i++) {
      const r = await http(`http://127.0.0.1:${port}/health`).catch(() => ({ status: 0, body: null }))
      if (r.status === 200) return true
      await sleep(500)
    }
    return false
  }
  if (!await up(8711)) throw new Error(`inference did not come up:\n${(inference as any).out()}`)
  log('inference up on :8711')
  // /health is the one intentionally public route; if it ever requires a credential, liveness probes
  // break silently. Asserted only after readiness — before it, nothing is listening and the failure
  // reads as "fetch failed" (which is what the first version of this line did).
  const healthOpen = await http('http://127.0.0.1:8711/health')
  if (healthOpen.status !== 200) throw new Error(`/health should be public, got ${healthOpen.status}`)
  log('/health public as documented')

  // 2. Seed the real corpus.
  const sessions: string[] = []
  for (const s of CORPUS) {
    const res = await http(`http://127.0.0.1:8711/v1/data/sessions`, json('POST', s))
    if (res.status !== 201) throw new Error(`session seed failed ${res.status}: ${JSON.stringify(res.body)}`)
    sessions.push(res.body.id)
    for (const f of s.feedback) {
      const fr = await http(`http://127.0.0.1:8711/v1/data/feedback`, json('POST', {
        session_id: res.body.id, message_id: f.message_id, reward: f.reward, confidence: f.confidence, feedback_text: f.note,
      }))
      if (fr.status !== 201) throw new Error(`feedback seed failed ${fr.status}: ${JSON.stringify(fr.body)}`)
    }
  }
  log(`seeded ${sessions.length} sessions, ${CORPUS.reduce((n, s) => n + s.feedback.length, 0)} ratings`)

  // 3. Training gateway, claiming jobs, real worker.
  const training = start(join(repoRoot, 'training', 'dist', 'index.js'), [], {
    SAIP_TRAINING_PORT: '8712',
    SAIP_R2_ENDPOINT: R2_ENDPOINT, SAIP_R2_BUCKET: R2_BUCKET,
    SAIP_R2_ACCESS_KEY_ID: R2_ACCESS, SAIP_R2_SECRET_ACCESS_KEY: R2_SECRET,
    SAIP_TRAINING_RUN: '1', SAIP_TRAINING_POLL_SECONDS: '3',
    SAIP_TRAINING_DATA_DIR: dataDir, SAIP_ADAPTER_OUTPUT_DIR: outputDir,
  }, 'training', runLog)
  if (!await up(8712)) throw new Error(`training did not come up:\n${(training as any).out()}`)
  log('training up on :8712 (claiming every 3s)')

  // 4. Queue the job.
  const queued = await http('http://127.0.0.1:8712/v1/learning/jobs', json('POST', { adapter: 'coding' }))
  if (queued.status !== 202) throw new Error(`queue refused ${queued.status}: ${JSON.stringify(queued.body)}`)
  const jobId = queued.body.id
  log(`queued ${jobId}; strategy=${queued.body.strategy} scopes=${queued.body.data_scopes.join(',')}`)

  // The config the worker actually opens must speak the container's paths. Asserted here, before any
  // waiting, because a host path inside it fails minutes later as a generic training error — exactly
  // how #197b's real run discovered the generator was writing `/srv/...` into a file read at
  // `/app/data/...`.
  const cfgPath = join(dataDir, 'jobs', jobId, 'axolotl.yaml')
  await waitFor('the materialized config to appear in the volume', async () => existsSync(cfgPath), 120_000)
  const cfgText = readFileSync(cfgPath, 'utf8')
  if (!cfgText.includes(`/app/data/jobs/${jobId}/`)) {
    throw new Error(`config does not speak the container namespace:\n${cfgText}`)
  }
  if (cfgText.includes(repoRoot)) throw new Error('config embeds a host path the worker cannot read')
  log('config is container-scoped and readable at the path the runner passes')

  // #230's point: a VRAM number without the configuration that produced it is not a measurement.
  const cfgSequenceLen = /sequence_len:\s*(\d+)/.exec(cfgText)?.[1] ?? '(unset: Axolotl default)'
  log(`config sequence_len=${cfgSequenceLen}`)

  // 5. Watch it, sampling VRAM the whole time.
  let done = false
  let final: any = null
  const sampler = sampleVram(() => done)
  const started = Date.now()
  while (!done) {
    const r = await http(`http://127.0.0.1:8712/v1/learning/jobs/${jobId}`, { headers: { authorization: `Bearer ${TOKEN_VALUE}` } })
    // A 401 here is not "not finished yet": the first version polled without a credential, treated
    // the error body as an incomplete record, and spun until the 45-minute timeout while the job had
    // already failed minutes earlier.
    if (r.status === 401) throw new Error(`poll unauthenticated: ${JSON.stringify(r.body)}`)
    const rec = r.body
    if (rec && ['succeeded', 'failed'].includes(rec.status)) { final = rec; done = true; break }
    if (Date.now() - started > 45 * 60_000) { done = true; throw new Error(`timed out; last status ${rec?.status}`) }
    await sleep(10_000)
  }
  const { peakMiB, samples } = await sampler
  const seconds = Math.round((Date.now() - started) / 1000)
  log(`job ${jobId} → ${final.status} in ${seconds}s; peak VRAM ${peakMiB} MiB over ${samples.length} samples`)

  inference.kill('SIGTERM'); training.kill('SIGTERM')

  // 6. Write the record.
  const report = [
    '# Acceptance B — real corrective_sft run on the RTX 3080',
    '',
    `Run: ${new Date().toISOString()} · driver: \`training/scripts/hardware-run.ts\``,
    '',
    '| Field | Value |',
    '|---|---|',
    `| Job | \`${final.id}\` |`,
    `| Outcome | ${final.status} |`,
    `| Wall clock | ${seconds}s |`,
    `| **Peak VRAM** | **${peakMiB} MiB** (sampled every 2s from inside the worker, n=${samples.length}) |`,
    `| Dataset | ${final.dataset?.records ?? '?'} rows, sha256 \`${String(final.dataset?.sha256).slice(0, 16)}…\` |`,
    `| Sequence length | \`${cfgSequenceLen}\` — read from \`training.methods.<strategy>\` (#230); a peak without its configuration is not a measurement |`,
    `| Config | \`${final.config?.key}\` |`,
    `| Artifact | \`${final.artifact?.prefix}\` base \`${final.artifact?.base_model}\` |`,
    `| Promoted version | ${final.version ?? 'none'} |`,
    `| Error | ${final.error ? `${final.error.code}: ${final.error.message}` : 'none'} |`,
    '',
    '## History',
    '',
    '```',
    // Full detail, not a 90-character prefix: the line that explains the failure is the last one,
    // and truncating here would reproduce the exact mistake the runner's log tail already makes —
    // keeping the head of a stack trace and throwing away the reason.
    ...(final.history ?? []).flatMap((h: any) => [
      `${h.at}  ${h.status}`,
      ...(h.detail ? String(h.detail).split('\n').map((l: string) => `        ${l}`) : []),
    ]),
    '```',
    '',
    `## Run log (tail)`,
    '',
    '```',
    existsSync(runLog) ? readFileSync(runLog, 'utf8').split('\n').slice(-40).join('\n') : '(empty)',
    '```',
    '',
  ].join('\n')
  // Preserve anything under the analysis marker. A report's measured rows are regenerated by the next
  // run; its written findings are not, and a driver that overwrote a colleague's analysis the first
  // time someone re-ran acceptance would teach people not to write findings down.
  const MARK = '<!-- analysis: preserved across runs -->'
  const existing = existsSync(reportPath) ? readFileSync(reportPath, 'utf8') : ''
  const keep = existing.includes(MARK) ? `\n${MARK}\n${existing.split(MARK)[1].trimStart()}` : `\n${MARK}\n`
  writeFileSync(reportPath, report + keep)
  log(`report written: ${reportPath}`)

  if (final.status !== 'succeeded') {
    log(`ACCEPTANCE B NOT MET — ${final.error?.code}`)
    return 1
  }
  log('ACCEPTANCE B: real training executed, artifact promoted to the bucket')
  return 0
}

main().then((code) => process.exit(code)).catch((e) => {
  log(`FAILED: ${(e as Error).message}`)
  process.exit(1)
})
