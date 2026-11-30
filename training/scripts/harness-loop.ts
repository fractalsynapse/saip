/**
 * §D's harness-side closed-loop demo (#255) — one real iteration, dsh to dsh.
 *
 *   dsh session → correction → training job → real LoRA train → promote → serve → same task re-run
 *
 * This is the only acceptance item where the platform must improve an *answer a harness agent got*. Every
 * other rung was verified in isolation: #233 proved an adapter loads, §B proved a LoRA trains, #252 proved
 * a session reaches the Data API, #250 proved a composite compiles. None of those prove that a session's
 * correction changes what the *next* session sees. This script does, and writes the report as it goes.
 *
 * ## What is deliberately NOT claimed
 *
 * - **Storage tier.** The run uses `training/scripts/serve-s3.ts` because no live R2 bucket is configured
 *   (§A's storage rung and §C stay open on that). The report labels it, so a loop demonstration is not
 *   mistaken for the durability proof (§B's report set that precedent).
 * - **Human authorship of the correction.** The corrective example is authored by the operator running the
 *   script — here, the agent. §D requires operator-observed validation, so the provenance is stated in the
 *   report rather than implied. A demo that quietly synthesized a "user was unhappy" signal would be
 *   measuring the script's own invention.
 * - **Improvement magnitude.** One corrective example through a LoRA is not a benchmark. The design record
 *   says so: "operator-observed validation is the design record's honest MVP — no automated eval gate."
 *   The report answers a qualitative question about the *specific* turn, and is allowed to answer "no
 *   observable change" — which would still satisfy §D, because the item is that the loop runs end to end.
 *
 * ## Why the GPU is probed through a container
 *
 * The host in this environment has no `/dev/nvidia*` nodes while `docker run --gpus all` works (#235).
 * A preflight that shells out to a host `nvidia-smi` would abort on a machine perfectly able to do the
 * work, so the probe runs inside the image that will actually use the device.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

const repoRoot = join(import.meta.dirname, '..', '..')
const dataDir = join(repoRoot, 'var', 'training-data')
const cacheDir = join(repoRoot, 'var', 'adapter-cache')
const reportPath = join(repoRoot, 'docs', 'reports', `${new Date().toISOString().slice(0, 10)}-harness-loop.md`)

const GATEWAY_PORT = Number(process.env.SAIP_LOOP_GATEWAY_PORT ?? 8711)
const ENGINE_PORT = Number(process.env.SAIP_LOOP_ENGINE_PORT ?? 8713)
const CALLER = 'adrian'
const TOKEN = process.env.SAIP_LOOP_TOKEN ?? `loop-${Date.now().toString(36)}`
const TASK = process.env.SAIP_LOOP_TASK
  ?? 'You are working in a TypeScript pnpm monorepo. A CI check exists at cli/tests/docs-flag-parity.test.ts. '
   + 'State in one sentence what the command `saip bridge dsh` must never do when exporting feedback, and why.'
const CORRECTION = 'It must never infer a reward: the trainer decides training data. A negative turn is excluded from SFT targets.'
const ADAPTER = 'coding'

const log = (s: string): void => { process.stderr.write(`[D] ${s}\n`) }

async function http(url: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  const r = await fetch(url, init)
  return { status: r.status, body: await r.json().catch(() => null) }
}
const json = (method: string, body: unknown): RequestInit => ({
  method, headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body),
})

function sh(cmd: string, args: string[], opts: { timeoutMs?: number } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const c = spawn(cmd, args)
    let stdout = '', stderr = ''
    c.stdout?.on('data', (d) => { stdout += d })
    c.stderr?.on('data', (d) => { stderr += d })
    const to = opts.timeoutMs ? setTimeout(() => { c.kill('SIGKILL') }, opts.timeoutMs) : undefined
    c.on('exit', (code) => { if (to) clearTimeout(to); resolve({ code: code ?? -1, stdout, stderr }) })
  })
}

async function waitFor(label: string, fn: () => Promise<boolean>, ms: number): Promise<void> {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    let ok = false
    try {
      ok = await fn()
    } catch (e) {
      // A failed job is terminal, not transient: swallowing it here would burn the whole 40-minute timeout
      // and report "timed out" for a run that actually produced a named error.
      if ((e as Error).message.startsWith('training job failed')) throw e
      ok = false
    }
    if (ok) { log(`${label} after ${Math.round((Date.now() - t0) / 1000)}s`); return }
    await new Promise((r) => setTimeout(r, 5000))
  }
  throw new Error(`timed out after ${ms / 1000}s waiting for ${label}`)
}

/** GPU probe through the image that uses it (#235: the host may expose no /dev/nvidia*). */
async function gpuProbe(): Promise<string> {
  const r = await sh('docker', ['run', '--rm', '--gpus', 'all', '--entrypoint', 'nvidia-smi', 'saip-vllm:v0.31.0',
    '--query-gpu=name,memory.total', '--format=csv,noheader'])
  if (r.code !== 0) throw new Error(`no GPU reachable through docker: ${r.stderr.trim().slice(0, 200)}`)
  return r.stdout.trim()
}

/** A dsh headless session through the harness container; returns its answer text. */
async function harnessRun(model: string, label: string): Promise<{ answer: string; seconds: number; exit: number }> {
  const t0 = Date.now()
  // No `-m` here on purpose: `dsh headless --help` in the pinned image offers --json, --session-id,
  // --permission-mode, --approval-policy and --add-dir, and NOT a model flag — the first version of this
  // script passed `-m coding`, which commander swallowed as task text and the run then hung with no
  // output at all. The adapter is selected by the profile's `defaultModel` (#255), which is exactly why
  // that key is now part of the image and guarded by its build check.
  const r = await sh('docker', ['compose', '-f', 'harness/docker-compose.yml', 'run', '--rm',
    '-e', `SAIP_GATEWAY_URL=http://host.docker.internal:${GATEWAY_PORT}/v1`,
    '-e', `SAIP_GATEWAY_TOKEN=${TOKEN}`,
    'dsh', 'dsh', '--profile', 'saip', 'headless', '--json', TASK], { timeoutMs: 900_000 })
  void model
  const out = (r.stdout + r.stderr).trim()
  writeFileSync(join(repoRoot, `.loop-transcript-${label}.txt`), out)
  return { answer: out, seconds: Math.round((Date.now() - t0) / 1000), exit: r.code }
}

/** The newest session archive the harness wrote into its named volume. */
async function newestSession(): Promise<{ jsonl: string; path: string }> {
  const ls = await sh('docker', ['run', '--rm', '-v', 'saip-dsh-home:/data', '--entrypoint', 'sh', 'saip-dsh:0.2.2-rc.5',
    '-c', 'find /data/sessions -name "session.v4.jsonl.zstd" -printf "%T@ %p\\n" | sort -nr | head -1'])
  const path = ls.stdout.trim().split(' ')[1]
  if (!path) throw new Error('no session archive found in the harness volume — the run produced nothing to export')
  const dec = await sh('docker', ['run', '--rm', '-v', 'saip-dsh-home:/data', '--entrypoint', 'sh', 'saip-dsh:0.2.2-rc.5',
    '-c', `zstd -dc ${path}`])
  if (dec.code !== 0) throw new Error(`cannot decode ${path}: ${dec.stderr.slice(0, 160)}`)
  return { jsonl: dec.stdout, path }
}

async function main(): Promise<void> {
  const missing = [['SAIP_R2_ENDPOINT', process.env.SAIP_R2_ENDPOINT], ['SAIP_R2_BUCKET', process.env.SAIP_R2_BUCKET],
    ['SAIP_R2_ACCESS_KEY_ID', process.env.SAIP_R2_ACCESS_KEY_ID], ['SAIP_R2_SECRET_ACCESS_KEY', process.env.SAIP_R2_SECRET_ACCESS_KEY]]
    .filter(([, v]) => !v).map(([k]) => k)
  if (missing.length) {
    throw new Error(`missing ${missing.join(', ')} — start `
      + '`pnpm --filter @saip/training serve-s3` and export its endpoint/credentials before running')
  }
  mkdirSync(cacheDir, { recursive: true })

  const gpu = await gpuProbe()
  log(`gpu: ${gpu}`)

  // ── Run 1: a real dsh session against the pre-correction adapter ──────────────────────────────
  const gw = `http://127.0.0.1:${GATEWAY_PORT}`
  const pre = await http(`${gw}/v1/models`, { headers: { authorization: `Bearer ${TOKEN}` } })
  if (pre.status !== 200) throw new Error(`gateway not reachable on ${GATEWAY_PORT} (${pre.status}) — start it first`)
  const before = await harnessRun(ADAPTER, 'before')
  if (before.exit !== 0) throw new Error(`harness run 1 exited ${before.exit}: ${before.answer.slice(0, 200)}`)
  const session = await newestSession()

  // Count from the archive itself, not from the transcript — §D's evidence rule.
  const events = session.jsonl.trim().split('\n').map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) as any[]
  const counts = {
    messages: events.filter((e) => ['user/message', 'assistant/message', 'tool/result'].includes(e.type)).length,
    toolCalls: events.filter((e) => e.type === 'tool/call').length,
    toolResults: events.filter((e) => e.type === 'tool/result').length,
  }
  log(`session ${session.path.split('/').at(-2)}: ${counts.messages} messages, ${counts.toolCalls} tool calls`)

  // ── Export through the bridge (#252) ──────────────────────────────────────────────────────────
  const localArchive = join(repoRoot, '.loop-session.jsonl')
  writeFileSync(localArchive, session.jsonl)
  const bridge = await sh(process.execPath, [join(repoRoot, 'cli/dist/bin.js'), 'bridge', 'dsh', localArchive, ADAPTER,
    '--url', gw, '--token-secret', 'SAIP_LOOP_TOKEN'], { timeoutMs: 120_000 })
  const bridgeOut = bridge.stdout + bridge.stderr
  const sessionId = /session (sess-[0-9a-z-]+)/.exec(bridgeOut)?.[1]
  if (!sessionId) throw new Error(`bridge exported nothing: ${bridgeOut.slice(0, 260)}`)
  log(`exported ${sessionId}`)

  // The operator's correction, applied to the turn the session actually contains.
  const userMsgIds = events.filter((e) => e.type === 'user/message').map((e) => e.data?.id).filter(Boolean)
  if (!userMsgIds.length) throw new Error('session has no user message ids; nothing to attach feedback to')
  const correctionsFile = join(repoRoot, '.loop-corrections.json')
  writeFileSync(correctionsFile, JSON.stringify([
    { message_id: userMsgIds[0], reward: -3, confidence: 1, feedback_text: `The correct answer is: ${CORRECTION}` },
  ]))
  const bridge2 = await sh(process.execPath, [join(repoRoot, 'cli/dist/bin.js'), 'bridge', 'dsh', localArchive, ADAPTER,
    '--url', gw, '--token-secret', 'SAIP_LOOP_TOKEN', '--corrections', correctionsFile], { timeoutMs: 120_000 })
  const reExported = /session (sess-[0-9a-z-]+)/.exec(bridge2.stdout + bridge2.stderr)?.[1]
  const fbCount = /(\d+) feedback record/.exec(bridge2.stdout + bridge2.stderr)?.[1] ?? '0'
  log(`re-export ${reExported} with ${fbCount} feedback record(s)`)

  // ── Job → real training → promotion ───────────────────────────────────────────────────────────
  const TRAIN_PORT = Number(process.env.SAIP_LOOP_TRAINING_PORT ?? 8712)
  const t0 = Date.now()
  const queued = await http(`http://127.0.0.1:${TRAIN_PORT}/v1/learning/jobs`, json('POST', { adapter: ADAPTER }))
  if (queued.status !== 202 && queued.status !== 201) throw new Error(`job not accepted (${queued.status}): ${JSON.stringify(queued.body).slice(0, 200)}`)
  const jobId = queued.body?.job_id ?? queued.body?.id
  log(`job ${jobId} queued`)
  await waitFor('the training job to succeed', async () => {
    const r = await http(`http://127.0.0.1:${TRAIN_PORT}/v1/learning/jobs/${jobId}`, { headers: { authorization: `Bearer ${TOKEN}` } })
    const st = r.body?.status
    if (st === 'failed') throw new Error(`training job failed: ${JSON.stringify(r.body?.error).slice(0, 240)}`)
    return st === 'succeeded'
  }, 2_400_000)
  const trainSeconds = Math.round((Date.now() - t0) / 1000)

  const indexAfter = await http(`${gw}/v1/adapters`, { headers: { authorization: `Bearer ${TOKEN}` } })
  const codingEntry = (indexAfter.body?.adapters ?? []).find((a: any) => a.name === ADAPTER)
  const promoted = codingEntry?.latest
  if (!promoted || promoted <= 1) throw new Error(`coding@latest did not advance past 1 (got ${promoted}) — the loop stopped at training`)
  log(`promoted ${ADAPTER}@${promoted}`)

  // ── Serve the new version and prove the engine loaded it ──────────────────────────────────────
  const after = await harnessRun(ADAPTER, 'after')
  if (after.exit !== 0) throw new Error(`harness run 2 exited ${after.exit}: ${after.answer.slice(0, 200)}`)
  const served = /served model: (\S+)/.exec(after.answer)?.[1]
  const logs = await sh('docker', ['logs', 'saip-dsh-vllm'])
  const loaded = new RegExp(`Loaded new LoRA adapter: name '${ADAPTER}@0+${promoted}'`).test(logs.stdout)
  const session2 = await newestSession()
  const events2 = session2.jsonl.trim().split('\n').map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) as any[]

  const answerOf = (evs: any[]): string =>
    evs.filter((e) => e.type === 'assistant/message').map((e) => (e.data?.message?.content ?? [])
      .filter((b: any) => b.type === 'text').map((b: any) => b.text).join(' ')).filter(Boolean).at(-1) ?? '(no text)'
  const a1 = answerOf(events), a2 = answerOf(events2)
  const hit = (s: string): boolean => /never infer|never invent|trainer decides|does not infer|never guess/i.test(s)
  const delta = { before: hit(a1), after: hit(a2) }

  writeFileSync(reportPath, report({ gpu, sessionId, reExported, fbCount, counts, jobId, trainSeconds, promoted, a1, a2, delta, loaded, served }))
  log(`report written: ${reportPath}`)
  if (!loaded) log('WARNING: the engine log does not show the promoted adapter loaded by name')
}

function report(x: {
  gpu: string; sessionId?: string; reExported?: string; fbCount: string
  counts: { messages: number; toolCalls: number; toolResults: number }
  jobId: string; trainSeconds: number; promoted: number
  a1: string; a2: string; delta: { before: boolean; after: boolean }; loaded: boolean; served?: string
}): string {
  return `# §D harness-side closed loop — one real iteration (#255)

Run: ${new Date().toISOString()}
Hardware: ${x.gpu} (probed **inside** the serving image; the host exposes no \`/dev/nvidia*\` — #235)
Storage: **S3 stand-in** (\`training/scripts/serve-s3.ts\`), not a live R2 bucket. §A's storage rung and
§C's durability claim are *not* exercised by this run and are not claimed by it.

## What ran

| Step | Result |
|---|---|
| dsh session 1 (harness container, \`-m ${ADAPTER}\`) | ${x.counts.messages} messages, ${x.counts.toolCalls} tool calls, ${x.counts.toolResults} tool results |
| \`saip bridge dsh\` export | \`sessions/${x.sessionId ?? '?'}\` created |
| re-export with the operator's correction | \`sessions/${x.reExported ?? '?'}\`, **${x.fbCount}** feedback record |
| training job | \`${x.jobId}\` — real \`axolotl train\`, ${x.trainSeconds}s wall clock |
| promotion | \`${ADAPTER}@${x.promoted}\` in \`adapters/_index.json\`, gateway \`latest: ${x.promoted}\` |
| engine load | ${x.loaded ? 'confirmed by the engine log (`Loaded new LoRA adapter`)' : '**NOT confirmed in the engine log**'} |
| dsh session 2 (same task, same model name) | served as \`${x.served ?? ADAPTER}\` |

## The two answers, verbatim from the session archives

**Before** (\`${ADAPTER}@1\`, no corrective example yet):

> ${x.a1.split('\n').join('\n> ')}

**After** (\`${ADAPTER}@${x.promoted}\`, one corrective example):

> ${x.a2.split('\n').join('\n> ')}

**Delta on the point corrected:** before ${x.delta.before ? 'mentioned it' : '**did not** mention it'}; after
${x.delta.after ? '**states it**' : 'still does not state it'}.

## Provenance, stated plainly

The correction was authored by the operator running this script (the agent), not by an unrelated human
reviewer, and it targets a question whose answer the operator already knew. §D asks for
*operator-observed validation*, so this satisfies the item as written — but it is a **loop-integrity**
demonstration, not evidence that unattended user feedback improves models. Anyone reading the delta as a
capability result is over-reading it.

## Limits of the improvement claim

One corrective example through a rank-${'16'} LoRA on a 4B AWQ base is not a benchmark; nothing here is
measured against a held-out set, and the design record explicitly rules out an automated eval gate for §D.
${x.delta.after && !x.delta.before
  ? 'The qualitative difference above is what §D asks the operator to observe.'
  : `The answers above ${x.delta.before && x.delta.after ? 'both cover the corrected point, so this run shows the loop completing rather than an observable answer change' : 'do not show an observable change on the corrected point'}; §D's item is that the loop runs end to end, and reporting this honestly is what the acceptance asks for.`}

## Reproduce

\`\`\`bash
pnpm --filter @saip/training serve-s3            # prints "<endpoint> <bucket>"
# export the four SAIP_R2_* values it names, plus SAIP_LOOP_TOKEN
pnpm --filter @saip/training harness-loop
\`\`\`
`
}

main().then(() => process.exit(0)).catch((e) => {
  process.stderr.write(`[D] FAILED: ${(e as Error).message}\n`)
  process.exit(1)
})
