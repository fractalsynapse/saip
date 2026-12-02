/**
 * §C kill/resume rehearsal — durable storage survives, gateways do not (#198, goal §C).
 *
 * ## Why this is a faithful rehearsal and what it deliberately is not
 *
 * §C's box asks for `docker compose down` against **real R2**: job truth survives, datasets and adapter
 * versions read back intact, no dangling index entries. The credential run is still blocked (every
 * operation returns `403 AccessDenied` for every bucket name, including one that provably cannot exist),
 * so this script cannot close that box.
 *
 * What it CAN do is exercise the same code path the cloud step exercises, because the thing being
 * survived is *storage outliving compute* — not any R2-specific behaviour. So the durable tier here is the
 * standalone S3-shaped endpoint from `serve-s3.ts` running as **its own process**, and the rehearsal stops
 * and restarts the gateway around it. Per `serve-s3.ts`'s own header, pretending a memory store proves
 * R2 durability would be exactly the overclaim this repo keeps having to correct, and this script says so
 * in its output rather than implying it: it prints which tier it used and what that does and does not
 * prove.
 *
 * ## The contract under test
 *
 * `training/src/index.ts` refuses to boot until `learningApi.ready` resolves, and that readiness includes
 * `JobStore.sweepInterrupted()`: a record left `running` by a dead process must come back
 * `failed { code: 'interrupted' }`, because a gateway that reported live work on a card nothing is driving
 * is telling every reader a lie (#197a). That sweep is the whole resume story, and it is only observable
 * across a restart.
 *
 * Usage:
 *   pnpm --filter @saip/training durability-rehearsal
 *
 *   # against the real bucket, once credentials work:
 *   SAIP_R2_ENDPOINT=… SAIP_R2_BUCKET=… SAIP_R2_ACCESS_KEY_ID=… SAIP_R2_SECRET_ACCESS_KEY=… \
 *     pnpm --filter @saip/training durability-rehearsal --live
 *
 * Exits non-zero with a named code on any broken expectation.
 */
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { R2StorageProvider } from '@saip/shared'
import { FAKE_ACCESS_KEY, FAKE_SECRET_KEY } from '@saip/shared/testing'
import { JobStore, newJobId } from '../src/lib/job-store.js'

const LIVE = process.argv.includes('--live')
const repo = join(import.meta.dirname, '..', '..')
/**
 * Synchronous teardown, run from every exit route.
 *
 * The first version relied on `main().finally(...)`, and the canary proved that is **dead code on the
 * failure path**: `process.exit()` does not await pending work nor run `finally` —
 * `node -e "(async()=>{try{process.exit(1)}finally{console.log('finally ran')}})()"` prints nothing.
 * So every named failure exited with the stand-in still listening. It looked clean under a test harness
 * that kills the process group; in a terminal it would leak a server on an ephemeral port and, worse,
 * leave its in-memory objects behind for the next run to mistake for its own.
 */
let torn = false
function teardown(): void {
  if (torn) return
  torn = true
  let stopped = 0
  for (const c of children) { try { c.proc.kill('SIGKILL'); stopped += 1 } catch { /* already gone */ } }
  try { rmSync(storageDir, { recursive: true, force: true }) } catch { /* scratch */ }
  process.stdout.write(`[durability] cleanup: ${stopped} process(es) stopped\n`)
}
// Backstop for exits this file does not control (an unhandled throw at top level, a signal).
process.on('exit', teardown)
process.on('SIGINT', () => { teardown(); process.exit(130) })
process.on('SIGTERM', () => { teardown(); process.exit(143) })

const code = (c: string, m: string, hint = ''): never => {
  process.stderr.write(`[durability] FAILED ${c}: ${m}${hint ? `\n[durability] hint: ${hint}` : ''}\n`)
  teardown()
  process.exit(1)
}
const log = (m: string): void => { process.stdout.write(`[durability] ${m}\n`) }

interface Handle { proc: ReturnType<typeof spawn>; port: number }
const children: Handle[] = []
const storageDir = mkdtempSync(join(tmpdir(), 'saip-durability-'))

async function startGateway(port: number, env: Record<string, string>): Promise<Handle> {
  const proc = spawn(process.execPath, [join(repo, 'training/dist/index.js')], {
    env: { ...process.env, ...env, SAIP_TRAINING_DATA_DIR: join(storageDir, 'data'), SAIP_ADAPTER_OUTPUT_DIR: join(storageDir, 'out') },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const h: Handle = { proc, port }
  children.push(h)
  // Nothing is ever un-registered: cleanup walks this list, so an entry added after a failure is the only
  // guarantee a half-started run leaves no live process behind.
  let out = ''
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`gateway did not come up on :${port}: ${out.slice(-200)}`)), 60_000)
    proc.stdout.on('data', (b) => {
      out += b.toString()
      // The training gateway's own readiness line is "Learning API listening", not the inference
      // gateway's "Gateway listening" — matching the wrong one made a healthy boot time out. Asserted
      // against the program's real output rather than the line I expected (AGENTS.md: a documented
      // output shape is an interface claim, and this script is a consumer of one).
      if (/listening on :\d+/.test(out)) { clearTimeout(t); resolve() }
    })
    proc.stderr.on('data', (b) => { out += b.toString() })
    proc.on('exit', (c) => { clearTimeout(t); reject(new Error(`gateway exited ${c} during boot: ${out.slice(-260)}`)) })
  })
  return h
}

async function stop(h: Handle, how: 'term' | 'kill'): Promise<void> {
  // `kill -9` is the honest simulation of a host disappearing: no shutdown hook runs, so whatever the
  // store says about this process is exactly what the next boot must repair.
  if (how === 'term') h.proc.kill('SIGTERM')
  else h.proc.kill('SIGKILL')
  await new Promise((r) => h.proc.once('exit', () => r(undefined)))
  await new Promise((r) => setTimeout(r, 500))
}

/** A stand-in is only a stand-in if the script says so. */
async function main(): Promise<void> {
  let endpoint: string
  let bucket: string
  let accessKeyId: string
  let secretAccessKey: string
  let tier: string
  let standIn: ReturnType<typeof spawn> | undefined

  if (LIVE) {
    const e = process.env
    if (!e.SAIP_R2_BUCKET || !e.SAIP_R2_ENDPOINT || !e.SAIP_R2_ACCESS_KEY_ID || !e.SAIP_R2_SECRET_ACCESS_KEY) {
      code('live_credentials_missing', '--live needs SAIP_R2_ENDPOINT, SAIP_R2_BUCKET, SAIP_R2_ACCESS_KEY_ID, SAIP_R2_SECRET_ACCESS_KEY')
    }
    endpoint = e.SAIP_R2_ENDPOINT!; bucket = e.SAIP_R2_BUCKET!
    accessKeyId = e.SAIP_R2_ACCESS_KEY_ID!; secretAccessKey = e.SAIP_R2_SECRET_ACCESS_KEY!
    tier = `LIVE R2 bucket ${bucket}`
  } else {
    // Own process, real HTTP, independent SigV4 verification — the same reason the loop's stand-in is
    // faithful for anything except durability of the store process itself.
    //  is a script, and scripts are excluded from tsconfig's output — there is no
    // dist/scripts/serve-s3.js to spawn. Launched through the same tsx the loop uses for its own script,
    // because referencing a non-existent dist path fails the way these always do: confusingly, at runtime.
    standIn = spawn(process.execPath, [join(repo, 'training/node_modules/tsx/dist/cli.mjs'), join(repo, 'training/scripts/serve-s3.ts')], { stdio: ['ignore', 'pipe', 'inherit'] })
    // Registered BEFORE anything can fail: the first version tracked only the gateways, so a rehearsal
    // that errored — which it did, four times, on the way here — left its stand-in listening. That is
    // #255's `port_conflict` story repeated: the next run either races it for a port or inherits its
    // objects and reports a durability result it did not earn.
    if (standIn.pid) children.push({ proc: standIn, port: 0 })
    const line = await new Promise<string>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('stand-in printed no endpoint within 20s')), 20_000)
      standIn!.stdout!.on('data', (b) => { const s = b.toString().trim(); if (s.includes(' ')) { clearTimeout(t); resolve(s) } })
      standIn!.on('exit', (c) => { clearTimeout(t); reject(new Error(`stand-in exited ${c}`)) })
    })
    const parts = line.split(/\s+/)
    endpoint = parts[0]; bucket = parts[1]
    // The fake verifies real SigV4, so invented credentials fail with 403 SignatureDoesNotMatch — which is
    // the stand-in doing its job. It is a signature check, not an authentication one: my first version
    // guessed `ak`/`sk` and the gateway correctly refused to boot. Import the constants the fake enforces
    // instead of guessing them. (`FAKE_ACCESS_KEY` is AKIA-shaped, which is precisely the reserved-example
    // class #278 measured as a false positive for shape-based scanning — value comparison is what works.)
    accessKeyId = FAKE_ACCESS_KEY; secretAccessKey = FAKE_SECRET_KEY
    tier = `S3 stand-in ${endpoint} (process outlives the gateways; NOT the §C durability tier)`
  }
  log(`storage tier: ${tier}`)

  const cfgPath = join(storageDir, 'cfg.yaml')
  const src = readFileSync(join(repo, 'saip.yaml'), 'utf8')
  writeFileSync(cfgPath, src.replace('api_tokens: []', 'api_tokens:\n    - caller: rehearsal\n      token_secret: SAIP_REHEARSAL_TOKEN'))
  const baseEnv: Record<string, string> = {
    SAIP_CONFIG: cfgPath, SAIP_ENV_FILE: join(storageDir, 'no-env'), SAIP_SECRETS_FILE: join(storageDir, 'no-store.json'),
    SAIP_REHEARSAL_TOKEN: 'rehearsal-token', SAIP_INFERENCE_URL: 'http://127.0.0.1:1',
    SAIP_R2_ENDPOINT: endpoint, SAIP_R2_BUCKET: bucket, SAIP_R2_ACCESS_KEY_ID: accessKeyId, SAIP_R2_SECRET_ACCESS_KEY: secretAccessKey,
    SAIP_STORAGE: '',
  }
  const port = 8771
  const auth = { authorization: 'Bearer rehearsal-token', 'content-type': 'application/json' }

  // ── boot #1: create records that must survive ─────────────────────────
  await startGateway(port, { ...baseEnv, SAIP_TRAINING_PORT: String(port) })
  log('gateway #1 up; writing a promoted adapter version and a running job')

  const store = new R2StorageProvider({ endpoint, bucket, accessKeyId, secretAccessKey })
  const jobs = new JobStore(store)
  const id = newJobId()
  // A complete record, not a `as never` guess: the cast hid a missing required `history` array and the
  // store threw `current.history is not iterable` deep inside a transition instead of at the seed. The
  // field list is `LearningJobRecord` in shared/src/types.ts, where every field has a named consumer.
  const now = new Date().toISOString()
  await jobs.create({
    id, adapter: 'coding', strategy: 'corrective_sft', data_scopes: ['feedback'],
    params: {}, inherited: { strategy: false, data_scopes: false },
    status: 'queued', history: [{ at: now, status: 'queued' }],
    created_at: now, updated_at: now,
  })
  await jobs.transition(id, 'running')
  // Datasets are keyed under jobs/<id>/ — write one so "reads back intact" is a real assertion.
  await store.put(`jobs/${id}/dataset/corrective_sft.strong.jsonl`, '{"instruction":"x","output":"y"}\n')
  await store.put('adapters/_index.json', JSON.stringify({ coding: 2 }))
  // A re-queue must have something to train on. `resolveScopes` (shared/src/scopes.ts) reads
  // `sessions/<id>/conversation.jsonl` and `feedback/<id>.json`, and refuses an empty scope with 422
  // `empty_scope` — that refusal is #230's rule and the first version of this script tripped it. Seeding
  // through the same storage keys the inference Data API would write keeps the check honest: the POST is
  // rejected for real reasons or accepted for real inputs.
  await store.put('sessions/sess-rehearsal-001/conversation.jsonl',
    JSON.stringify({ id: 'm-1', role: 'user', content: 'how many tests?' }) + '\n'
    + JSON.stringify({ id: 'a-1', role: 'assistant', content: '20 tests' }) + '\n')
  await store.put('feedback/fb-rehearsal-001.json',
    JSON.stringify({ id: 'fb-rehearsal-001', session_id: 'sess-rehearsal-001', message_id: 'a-1', reward: 3, kind: 'rating' }))

  const before = await (await fetch(`http://127.0.0.1:${port}/v1/learning/jobs/${id}`, { headers: auth })).json() as any
  if (before?.status !== 'running') code('record_not_running_before_stop', `gateway reported ${before?.status}`)

  // ── the "kill" in kill/resume ─────────────────────────────────────────
  await stop(children[children.length - 1]!, 'kill')
  log('gateway #1 SIGKILLed — no shutdown hook ran; the store still claims the job is running')
  const stale = await store.get(`jobs/${id}.json`)
  if (!stale || JSON.parse(stale).status !== 'running') code('store_not_still_running', 'the durable tier did not retain the running record; nothing was rehearsed')

  // ── boot #2: the sweep must repair it ─────────────────────────────────
  await startGateway(port, { ...baseEnv, SAIP_TRAINING_PORT: String(port) })
  log('gateway #2 up')
  const after = await (await fetch(`http://127.0.0.1:${port}/v1/learning/jobs/${id}`, { headers: auth })).json() as any
  if (after?.status !== 'failed') code('interruption_unrecorded', `job is ${after?.status}, not failed`)
  if (after?.error?.code !== 'interrupted') code('interruption_unlabelled', `error code is ${JSON.stringify(after?.error?.code)}, not "interrupted"`)
  log(`job truth survived: ${id} → failed { code: 'interrupted' }`)

  // Dataset and adapter version must read back untouched, and no dangling index entry may exist.
  const ds = await store.get(`jobs/${id}/dataset/corrective_sft.strong.jsonl`)
  if (ds !== '{"instruction":"x","output":"y"}\n') code('dataset_altered', 'the dataset object changed across the restart')
  const idx = JSON.parse((await store.get('adapters/_index.json'))!)
  if (idx.coding !== 2) code('index_altered', `adapters/_index.json lost coding@${idx.coding}`)
  const sess = await store.get('sessions/sess-rehearsal-001/conversation.jsonl')
  if (!sess || !sess.includes('20 tests')) code('session_altered', 'the session record did not read back intact')
  const listed = await (await fetch(`http://127.0.0.1:${port}/v1/learning/jobs?adapter=coding`, { headers: auth })).json() as any
  // The route paginates: `{ entries, total, limit, offset }` (learning-api.ts:261). Guessing a field name
  // here would have made the check vacuous — `undefined ?? listed` is an object, `Array.isArray` false,
  // and I would have "detected" a dangling index that did not exist.
  const rows = listed?.entries
  if (!Array.isArray(rows)) code('listing_shape', `GET /v1/learning/jobs returned no entries array: ${JSON.stringify(listed).slice(0, 160)}`)
  if (!rows.some((r: any) => r.id === id)) code('dangling_index_entry', `the surviving job ${id} is not listed; readers see an index that does not resolve`)
  if (typeof listed.total !== 'number') code('listing_shape', 'total is missing from the paginated listing')
  log('dataset bytes, adapter index and job listing all read back intact — no dangling entries')

  // ── re-run = new job ──────────────────────────────────────────────────
  const requeue = await fetch(`http://127.0.0.1:${port}/v1/learning/jobs`, {
    method: 'POST', headers: auth, body: JSON.stringify({ adapter: 'coding', strategy: 'corrective_sft', data_scopes: ['sessions', 'feedback'], params: {} }),
  })
  const requeueBody = await requeue.text()
  let again: any
  try { again = JSON.parse(requeueBody) } catch { again = undefined }
  // A bare "returned undefined" hid whether the API refused (single-flight, validation) or answered in a
  // shape I did not expect. Status and body are the diagnosis; the body is a job record, not a secret.
  if (!requeue.ok) code('rerun_refused', `POST /v1/learning/jobs → ${requeue.status}: ${requeueBody.slice(0, 220)}`)
  if (!again?.id) code('rerun_shape', `no id in ${requeueBody.slice(0, 220)}`)
  if (again.id === id) code('rerun_not_new_job', `re-queue resurrected ${id} instead of minting a new job`)
  log(`re-run produced a new job id (${again.id}) rather than resurrecting ${id}`)

  const verdict = LIVE
    ? 'LIVE R2 durability proven — this satisfies §C\'s kill/resume mechanics against real storage.'
    : 'Rehearsal only: the durable tier was a separate process, so this proves the gateway-side resume\n'
      + '             contract (sweep, survival, listing, re-run) but NOT R2 durability. §C stays open.'
  log(`RESULT ok · ${verdict}`)
}

main()
  .then(() => teardown())
  .catch((e) => code('rehearsal_error', String((e as Error)?.message ?? e)))
