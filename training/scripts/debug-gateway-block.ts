/**
 * #335 narrow reproduction with instrumentation (#335).
 *
 * Observed on this machine during a §D cycle: the training gateway answered `/health` in 0.0 s for ~130 s,
 * then refused EVERY route — including `/health`, which reads no job state — for 27+ minutes while
 * `docker exec axolotl-worker python3 -c 'print(1)'` returned instantly, the GPU sat idle, and no job
 * directory was ever created under `var/training-data/jobs`. That rules out the trainer, the container and
 * machine-wide IO (the sibling inference gateway answered in 0.0 s at the same instant).
 *
 * Bounded log capture (`appendBounded`) did NOT restore responsiveness, so the cause is still unknown. Two
 * candidate classes remain: (a) the event loop is blocked by synchronous work, or (b) an await never
 * resolves while something else (GC pressure, a handle storm) starves the loop.
 *
 * This script starts the real gateway in-process and reports the difference with data:
 *
 *   - `monitorEventLoopDelay()` — if the loop is BLOCKED, p99/max lag goes to tens of seconds while a
 *     healthy loop reports milliseconds. This distinguishes (a) from (b) directly.
 *   - RSS over time — GC/heap pressure shows as growth with lag.
 *   - `process.getActiveResourcesInfo()` — what the process is actually waiting on at the moment of the
 *     stall (ChildProcess? Socket? TLSWrap? Timeout?), which names the code path without a debugger.
 *
 * Run it with the loop's own environment so the composition is identical to a §D run.
 */
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { spawn } from 'node:child_process'

const PORT = Number(process.env.DBG_TRAIN_PORT ?? 8742)
const DATA_DIR = process.env.DBG_DATA_DIR ?? 'var/dbg-training-data'
const TOKEN = process.env.DBG_TOKEN ?? 'dbg-token'

const hist = monitorEventLoopDelay({ resolution: 20 })
hist.enable()

const diff = (prev: Record<string, number>, now: Record<string, number>) => {
  const out: Record<string, number> = {}
  for (const k of Object.keys(now)) { const v = now[k] - (prev[k] ?? 0); if (v > 0) out[k] = v }
  return out
}

const fmt = (ms: number) => `${ms.toFixed(0)}ms`
const stamp = () => new Date().toISOString().slice(11, 23)
const line = (m: string) => process.stdout.write(`${stamp()} ${m}\n`)

const snapshot = (tag: string) => {
  const p = (hist.percentile(50) ?? 0) / 1e6
  const p99 = (hist.percentile(99) ?? 0) / 1e6
  const max = hist.max / 1e6
  const mem = process.memoryUsage()
  const kinds: Record<string, number> = {}
  for (const r of process.getActiveResourcesInfo()) kinds[r] = (kinds[r] ?? 0) + 1
  const st = (globalThis as any).__seamStats?.() ?? { n: 0, bytes: 0 }
  const since = (globalThis as any).__seamReset ? (globalThis as any).__seamReset() : st
  line(`${tag} lag p50=${fmt(p)} p99=${fmt(p99)} max=${fmt(max)} | rss=${(mem.rss / 1e6).toFixed(0)}MB`
    + ` | storage.get/interval calls=${since.n} bytes=${(since.bytes / 1e6).toFixed(1)}MB top=${Object.entries((since.byPrefix ?? {}) as Record<string, number>).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${k}:${v}`).join(',')}`
    + `\n     callers: ${Object.entries((since.byCaller ?? {}) as Record<string, number>).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, v]) => `${v}× ${k}`).join('\n             ')}`
    + ` heap=${(mem.heapUsed / 1e6).toFixed(0)}/${(mem.heapTotal / 1e6).toFixed(0)}MB`
    + ` | handles=${Object.entries(kinds).map(([k, n]) => `${k}:${n}`).join(',') || 'none'}`)
  hist.reset()
}

const beat = setInterval(() => snapshot('beat'), 5000)

async function main() {
  process.env.SAIP_TRAINING_PORT = String(PORT)
  process.env.SAIP_TRAINING_DATA_DIR = DATA_DIR
  process.env.SAIP_TRAINING_RUN = '1'
  process.env.SAIP_TRAINING_POLL_SECONDS = process.env.SAIP_TRAINING_POLL_SECONDS ?? '3'
  process.env.SAIP_LOOP_TOKEN = TOKEN
  process.env.SAIP_ENV_FILE = '/nope/dbg.env'
  process.env.SAIP_SECRETS_FILE = '/nope/dbg.json'

  process.env.SAIP_LOOP_TOKEN=process.env.SAIP_LOOP_TOKEN ?? "attr-tok"
  const { createApp } = await import('../src/index.js')
  const ctx = (await createApp()) as any
  ctx.trainingServer.start(PORT)
  // The entry point's own guard does this (`index.ts`); importing createApp bypasses it, so a script that
  // forgets it never claims a job and appears healthy for the wrong reason. That is exactly what my first
  // two runs of this script did — "no reproduction" was my harness, not the platform.
  // Count what the claim tick actually costs: how many objects the storage seam is asked for and how many
  // bytes they carry. `JobStore.list()` reads EVERY record to filter, even though the index summary already
  // contains `status`, so a tick against a bucket with dozens of jobs (each record carrying a log tail in
  // `history[].detail`) is dozens of multi-KB-to-multi-MB downloads every few seconds. That is the shape of
  // the growth measured at 4 MB/s, and it is what a sleep-cycle poller does all night.
  const store = (ctx as any).jobStore ?? (ctx as any).learningApi?.store
  const seam = store?.storage ?? ctx.storage
  if (seam && typeof seam.get === 'function') {
    const orig = seam.get.bind(seam)
    let n = 0
    let bytes = 0
    // Group by key PREFIX so a report says "jobs/ ×60, sessions/ ×18" rather than a bare count — the
    // difference between guessing where read amplification lives and knowing it.
    const byPrefix: Record<string, number> = {}
    const byCaller: Record<string, number> = {}
    seam.get = async (k: string) => {
      const v = await orig(k)
      n += 1
      bytes += typeof v === 'string' ? v.length : (v?.byteLength ?? 0)
      const pre = k.split('/').slice(0, 2).join('/')
      byPrefix[pre] = (byPrefix[pre] ?? 0) + 1
      // Attribute the call to the first frame that belongs to our own code, skipping the store itself and
      // node internals: a prefix count says WHICH objects, this says WHO asked. (#335's remaining ~18
      // reads/tick were unattributed, which is why the first fix only removed one of two callers.)
      const frame = (new Error().stack ?? '')
        .split('\n').slice(2)
        .map((l) => l.trim())
        .find((l) => /training[/\\](src|dist)[/\\]/.test(l) && !/job-store\.(ts|js)/.test(l))
      const sig = frame ? frame.replace(/:\d+:\d+\)?$/, ')') : 'unknown'
      byCaller[sig] = (byCaller[sig] ?? 0) + 1
      return v
    }
    ;(globalThis as any).__seamStats = () => ({ n, bytes, byPrefix, byCaller })
    // Per-INTERVAL deltas: a cumulative counter made 3 ticks and 30 ticks look identical, and I read a
    // cumulative 64 as a per-tick cost. Grouping is useless if the rate is unreadable.
    let lastN = 0
    let lastB = 0
    const lastP: Record<string, number> = {}
    const lastC: Record<string, number> = {}
    ;(globalThis as any).__seamReset = () => {
      const d = { n: n - lastN, bytes: bytes - lastB, byPrefix: diff(lastP, byPrefix), byCaller: diff(lastC, byCaller) }
      lastN = n; lastB = bytes
      for (const k of Object.keys(byPrefix)) lastP[k] = byPrefix[k]
      for (const k of Object.keys(byCaller)) lastC[k] = byCaller[k]
      return d
    }
  }
  const stats = () => ((globalThis as any).__seamStats?.() ?? { n: 0, bytes: 0 })
  const seconds = Number(process.env.SAIP_TRAINING_POLL_SECONDS ?? '3')
  if (process.env.SAIP_TRAINING_RUN === '1' && ctx.axolotlRunner) {
    ctx.trainingServer.startClaiming(ctx.axolotlRunner, seconds)
    line(`claiming started via the real path (every ${seconds}s)`)
  }
  line(`gateway up on :${PORT} (claiming every ${process.env.SAIP_TRAINING_POLL_SECONDS}s)`)

  const base = `http://127.0.0.1:${PORT}`
  const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  const probe = async (path: string) => {
    const t0 = performance.now()
    try {
      const r = await fetch(base + path, { headers: auth, signal: AbortSignal.timeout(4000) })
      return { code: r.status, ms: performance.now() - t0 }
    } catch (e) {
      return { code: -1, ms: performance.now() - t0, err: (e as Error).name }
    }
  }

  // Baseline: is /health responsive BEFORE any job exists?
  line(`pre-job /health: ${JSON.stringify(await probe('/health'))}`)
  line(`pre-job strategies: ${JSON.stringify(await probe('/v1/learning/strategies'))}`)

  const t = await probe('/v1/learning/jobs', )
  void t
  const posted = await fetch(`${base}/v1/learning/jobs`, {
    method: 'POST', headers: auth, body: JSON.stringify({ adapter: 'coding' }),
  })
  const rec = await posted.json().catch(() => null)
  line(`POST job → ${posted.status} id=${rec?.id ?? 'none'} strategy=${rec?.strategy ?? '?'}`)

  // Sample while the claim loop works. A healthy gateway keeps answering; #335's symptom is the opposite.
  for (let i = 0; i < Number(process.env.DBG_ITERS ?? 120); i++) {
    await new Promise((r) => setTimeout(r, 6000))
    const h = await probe('/health')
    const s = await probe(`/v1/learning/jobs/${rec?.id}`)
    line(`t+${(i + 1) * 6}s /health=${h.code}@${h.ms.toFixed(0)}ms status=${s.code}@${s.ms.toFixed(0)}ms`
      + `${s.err ? ` (${s.err})` : ''}`)
    if (h.code === -1 && s.code === -1 && i > 3) {
      snapshot('STALL')
      line('both routes now time out — reproducing; dumping pending resources above')
      break
    }
  }

  clearInterval(beat)
  snapshot('final')
  process.exit(0)
}

main().catch((e) => { line(`FATAL ${(e as Error).stack?.slice(0, 500)}`); process.exit(1) })
