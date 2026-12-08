/**
 * ml-engineer continuous-improvement loop (#376)
 *
 * The concrete instantiation of the benchmark-driven training cycle:
 *
 *   TRAIN → PROMOTE → BENCHMARK → ANALYZE WEAK SPOTS → TUNE → RETRAIN …
 *
 * Each cycle is one knowledge_embedding training job against the ml-engineer
 * adapter, followed by a recall benchmark through the BenchmarkService on the
 * training gateway. Between cycles the tuning schedule changes:
 *
 *   cycle 1      baseline: 1 epoch, lr 2e-5, code_weight 2 (weighted sampling)
 *   cycle 2-5    + boost_docs: weak-spot documents get weight 2+streak (cap 4)
 *   cycle 6-8    + epochs 2, lr decays to 1.6e-5
 *   cycle 9-10   + lr decays to 1.3e-5
 *
 * Single-card contention: the loop stops vLLM before training and restarts it
 * for the benchmark (saip awake/sleep pattern, #356). Promotion is asynchronous
 * — the loop waits for the adapter index to advance rather than assuming it.
 *
 * Resumable: every phase transition is recorded in var/ml-engineer-loop/state.json.
 * A crash resumes from the recorded phase; a recorded jobId is re-polled, never
 * re-queued (re-queueing mid-run would double-train the adapter).
 *
 * Usage: npx tsx training/scripts/ml-engineer-loop.ts [--cycles N]
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const repo = join(import.meta.dirname, '..', '..')
const outDir = join(repo, 'var', 'ml-engineer-loop')
mkdirSync(outDir, { recursive: true })
const statePath = join(outDir, 'state.json')
const metricsPath = join(outDir, 'metrics.jsonl')
const weakPath = join(outDir, 'weak-spots.json')

// ── config ────────────────────────────────────────────────────────────────────
const TOTAL_CYCLES = (() => {
  const i = process.argv.indexOf('--cycles')
  return i >= 0 ? Math.max(1, Number(process.argv[i + 1]) || 10) : 10
})()
const ADAPTER = 'ml-engineer'
const TRAIN_URL = 'http://localhost:8001'
const INFER_URL = 'http://localhost:8711'
const VLLM_URL = 'http://localhost:8733'
const SAMPLE_SIZE = 15

const env = readFileSync(join(repo, '.env'), 'utf8')
const envGet = (n: string): string => env.match(new RegExp(`^${n}=(.+)$`, 'm'))?.[1]?.trim() ?? ''
const TOKEN = envGet('SAIP_GATEWAY_TOKEN')
const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }

const TRAIN_TIMEOUT_MS = 4 * 3600_000
const PROMOTE_TIMEOUT_MS = 6 * 60_000
const log = (m: string): void => { process.stdout.write(`[loop] ${m}\n`) }
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function http(url: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  try {
    const res = await fetch(url, { ...init, headers: { ...headers, ...(init.headers as object ?? {}) } })
    const text = await res.text()
    let body: any = null
    try { body = text ? JSON.parse(text) : null } catch { body = { raw: text.slice(0, 300) } }
    return { status: res.status, body }
  } catch (e: any) {
    return { status: 0, body: { error: { message: e.message } } }
  }
}

function docker(args: string[]): boolean {
  const r = spawnSync('docker', args, { stdio: 'pipe', timeout: 240_000 })
  return r.status === 0
}

// ── state ─────────────────────────────────────────────────────────────────────
interface LoopState {
  cycle: number
  phase: 'train' | 'promote' | 'benchmark' | 'done'
  benchmarkAttempts?: number
  jobId?: string
  baselineVersion: number
  weakDocs: Record<string, number> // docId → consecutive weak cycles
  cycles: Array<{
    cycle: number
    jobId?: string
    promoted?: number
    fidelity?: number
    coverage?: number
    hallucination?: number
    structural?: number
    params: Record<string, unknown>
    status: string
    error?: string
  }>
}

function loadState(): LoopState {
  if (existsSync(statePath)) {
    try { return JSON.parse(readFileSync(statePath, 'utf8')) as LoopState } catch { /* corrupt → fresh */ }
  }
  return { cycle: 1, phase: 'train', baselineVersion: 0, weakDocs: {}, cycles: [] }
}
function saveState(s: LoopState): void { writeFileSync(statePath, JSON.stringify(s, null, 2)) }

// ── tuning schedule ───────────────────────────────────────────────────────────
function tuneFor(cycle: number, weakDocs: Record<string, number>): Record<string, unknown> {
  const params: Record<string, unknown> = {
    chunk_chars: 1600,
    num_epochs: cycle >= 6 ? 2 : 1,
    learning_rate: cycle >= 9 ? 0.000013 : cycle >= 6 ? 0.000016 : 0.00002,
    code_weight: 2,
  }
  // Capacity experiment (cycles 8+): cycles 4-7 proved exposure is NOT the ceiling —
  // 1 epoch vs 2 epochs held fidelity at ~25% (25.1/25.4/24.9), so more sampling of the
  // same weights cannot add verbatim recall. lora_r is emitted by the config generator as
  // the trainer's real field name; job params override profile defaults (axolotl-config.ts).
  // alpha scales with rank to keep the effective LoRA scale (alpha/r = 2) unchanged — a
  // silent scale change would confound capacity with learning rate.
  if (cycle >= 8) {
    params.lora_r = 32
    params.lora_alpha = 64
  }
  if (cycle >= 2 && Object.keys(weakDocs).length > 0) {
    const boost: Record<string, number> = {}
    for (const [docId, streak] of Object.entries(weakDocs)) {
      boost[docId] = Math.min(4, 1 + streak + 1) // weight 2..4, escalating while weak
    }
    params.boost_docs = boost
  }
  return params
}

// ── phases ────────────────────────────────────────────────────────────────────
async function waitForVllm(timeoutMs = 300_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const r = await http(`${VLLM_URL}/v1/models`)
    if (r.status === 200 && Array.isArray(r.body?.data)) return true
    await sleep(5000)
  }
  return false
}

async function pollJob(jobId: string): Promise<{ status: string; error?: string }> {
  const deadline = Date.now() + TRAIN_TIMEOUT_MS
  while (Date.now() < deadline) {
    const r = await http(`${TRAIN_URL}/v1/learning/jobs/${jobId}`)
    const status = r.body?.status
    if (status === 'succeeded') return { status }
    // 'interrupted' is terminal too: the boot sweep marks it when a gateway died mid-run. Without
    // this the poll would wait the full 4h timeout for a record that will never move again.
    if (status === 'failed' || status === 'cancelled' || status === 'interrupted') {
      return { status, error: r.body?.error?.message ?? status }
    }
    await sleep(20_000)
  }
  return { status: 'timeout', error: `job ${jobId} did not terminate within ${TRAIN_TIMEOUT_MS / 3600_000}h` }
}

async function waitForPromotion(baseline: number): Promise<number | undefined> {
  const deadline = Date.now() + PROMOTE_TIMEOUT_MS
  while (Date.now() < deadline) {
    const r = await http(`${INFER_URL}/v1/adapters`)
    const entry = (r.body?.adapters ?? []).find((a: any) => a.name === ADAPTER)
    const latest = Number(entry?.latest ?? 0)
    if (latest > baseline) return latest
    await sleep(4000)
  }
  return undefined
}

// ── main loop ─────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  let state = loadState()
  log(`resuming at cycle ${state.cycle}/${TOTAL_CYCLES}, phase=${state.phase}`)

  for (; state.cycle <= TOTAL_CYCLES; ) {
    const cycle = state.cycle
    const params = tuneFor(cycle, state.weakDocs)
    const record: LoopState['cycles'][number] = { cycle, params, status: 'running' }
    log(`── cycle ${cycle} ── params: epochs=${params.num_epochs} lr=${params.learning_rate} boost=${Object.keys((params.boost_docs as object) ?? {}).length}`)

    // ── train ──
    if (state.phase === 'train') {
      // Single-card contention: the engine must not hold VRAM while axolotl trains.
      if (!docker(['stop', 'inference-vllm-1'])) log('warning: vllm stop failed (already stopped?)')
      await sleep(5000)

      // Re-queue only when no job was recorded for this cycle (crash mid-poll resumes the poll).
      if (!state.jobId) {
        const q = await http(`${TRAIN_URL}/v1/learning/jobs`, {
          method: 'POST',
          body: JSON.stringify({ adapter: ADAPTER, strategy: 'knowledge_embedding', params }),
        })
        if (q.status !== 201 && q.status !== 202) {
          record.status = 'queue_failed'
          record.error = JSON.stringify(q.body).slice(0, 300)
          state.cycles.push(record); state.phase = 'done'; saveState(state)
          log(`cycle ${cycle}: queue refused (${q.status}): ${record.error}`)
          state.cycle++; state.jobId = undefined; state.phase = 'train'; saveState(state)
          continue
        }
        const baseline = await http(`${INFER_URL}/v1/adapters`)
        state.baselineVersion = Number((baseline.body?.adapters ?? []).find((a: any) => a.name === ADAPTER)?.latest ?? 0)
        state.jobId = q.body?.id ?? q.body?.job_id
        record.jobId = state.jobId
        saveState(state)
        log(`cycle ${cycle}: job ${state.jobId} queued (baseline v${state.baselineVersion})`)
      } else {
        log(`cycle ${cycle}: resuming poll of ${state.jobId}`)
      }

      if (!state.jobId) {
        record.status = 'no_job_id'
        record.error = 'the queue response carried no job id'
        state.cycles.push(record)
        state.cycle++; state.phase = 'train'; saveState(state)
        continue
      }
      const outcome = await pollJob(state.jobId)
      if (outcome.status !== 'succeeded') {
        record.status = outcome.status
        record.error = outcome.error
        state.cycles.push(record)
        log(`cycle ${cycle}: training ${outcome.status}: ${outcome.error ?? ''} — skipping to next cycle`)
        state.cycle++; state.jobId = undefined; state.phase = 'train'; saveState(state)
        continue
      }
      state.phase = 'promote'
      saveState(state)
    }

    // ── promote + engine restart ──
    if (state.phase === 'promote') {
      if (!docker(['start', 'inference-vllm-1'])) log('warning: vllm start failed')
      const ready = await waitForVllm()
      if (!ready) {
        record.status = 'engine_not_ready'
        state.cycles.push(record)
        log(`cycle ${cycle}: vllm did not come back — retrying cycle`)
        state.phase = 'promote'; state.jobId = undefined; saveState(state)
        continue
      }
      const promoted = await waitForPromotion(state.baselineVersion)
      if (!promoted) {
        record.status = 'no_promotion'
        state.cycles.push(record)
        log(`cycle ${cycle}: adapter index never advanced past v${state.baselineVersion}`)
        state.cycle++; state.jobId = undefined; state.phase = 'train'; saveState(state)
        continue
      }
      record.promoted = promoted
      log(`cycle ${cycle}: promoted ${ADAPTER}@v${promoted}`)
      state.phase = 'benchmark'
      saveState(state)
    }

    // ── benchmark ──
    if (state.phase === 'benchmark') {
      // Warm-up: the gateway loads adapters lazily and vLLM just restarted — the first chat to a
      // fresh adapter can legitimately fail. Probe until the engine actually answers, so the
      // benchmark measures recall, not adapter-load timing (the cycle-1 all-empty run proved the
      // alternative is a bogus fidelity=0).
      let warm = false
      for (let attempt = 0; attempt < 10 && !warm; attempt++) {
        const w = await http(`${INFER_URL}/v1/chat/completions`, {
          method: 'POST',
          body: JSON.stringify({
            model: ADAPTER,
            messages: [{ role: 'user', content: 'Reply with the single word: ready' }],
            max_tokens: 64, temperature: 0,
          }),
        })
        const content = w.body?.choices?.[0]?.message?.content ?? ''
        warm = w.status === 200 && content.trim().length > 0
        if (!warm) { log(`cycle ${cycle}: engine not answering ${ADAPTER} yet (attempt ${attempt + 1}/10) — waiting 15s`); await sleep(15_000) }
      }
      if (!warm) {
        state.benchmarkAttempts = (state.benchmarkAttempts ?? 0) + 1
        if (state.benchmarkAttempts < 3) {
          log(`cycle ${cycle}: engine unwarm (attempt ${state.benchmarkAttempts}/3) — retrying the whole benchmark phase`)
          state.phase = 'benchmark'; saveState(state)
          continue
        }
        record.status = 'engine_unwarm'
        state.cycles.push(record)
        log(`cycle ${cycle}: ${ADAPTER} never answered after 3 attempts — recorded UNMEASURED, cycle advances`)
        appendFileSync(metricsPath, JSON.stringify({ ts: new Date().toISOString(), cycle, status: 'engine_unwarm', fidelity: null, params: record.params }) + '\n')
        state.cycle++; state.jobId = undefined; state.phase = 'train'; state.benchmarkAttempts = 0
        saveState(state)
        continue
      }

      let b: { status: number; body: any } = { status: 0, body: null }
      for (let attempt = 0; attempt < 3; attempt++) {
        b = await http(`${TRAIN_URL}/v1/benchmark/run`, {
          method: 'POST',
          // version pin: measure THIS cycle's artifact, not whatever @latest drifts to
          body: JSON.stringify({ adapterId: ADAPTER, sampleSize: SAMPLE_SIZE, version: record.promoted }),
        })
        if (b.status === 200 || !String(b.body?.error?.message ?? '').includes('benchmark_unreachable')) break
        log(`cycle ${cycle}: benchmark unreachable (attempt ${attempt + 1}/3) — retrying in 30s`)
        await sleep(30_000)
      }
      if (b.status === 200 && b.body?.meanFidelity !== undefined) {
        record.fidelity = b.body.meanFidelity
        record.coverage = b.body.meanCoverage
        record.hallucination = b.body.meanHallucinationRate
        record.structural = (b.body.results ?? []).reduce((s: number, r: any) => s + (r.structuralAccuracy ?? 0), 0) / Math.max(1, (b.body.results ?? []).length)
        record.status = 'succeeded'

        // Full result kept beside the loop state for post-hoc analysis.
        writeFileSync(join(outDir, `benchmark-cycle-${cycle}.json`), JSON.stringify(b.body, null, 2))

        // Weak-spot escalation: docs weak this cycle get streak+1; recovered docs drop out.
        const weakNow = new Set<string>(((b.body as any).weakSpots ?? []).map((w: any) => String(w.documentId)))
        const next: Record<string, number> = {}
        for (const [doc, streak] of Object.entries(state.weakDocs)) {
          if (weakNow.has(doc)) next[doc] = streak + 1
        }
        for (const doc of weakNow) if (!(doc in next)) next[doc] = 1
        state.weakDocs = next
        writeFileSync(weakPath, JSON.stringify(next, null, 2))
      } else {
        record.status = 'benchmark_failed'
        record.error = JSON.stringify(b.body).slice(0, 200)
      }

      state.cycles.push(record)
      appendFileSync(metricsPath, JSON.stringify({
        ts: new Date().toISOString(), cycle, jobId: record.jobId, promoted: record.promoted,
        status: record.status, fidelity: record.fidelity, coverage: record.coverage,
        hallucination: record.hallucination, structural: record.structural, params: record.params,
      }) + '\n')

      // A failed benchmark must not print as fidelity=0.0% — that reads as a training result.
      if (record.status === 'succeeded') {
        const trend = state.cycles.filter((c) => c.status === 'succeeded' && c.fidelity !== undefined)
        const delta = trend.length >= 2 ? ((trend.at(-1)!.fidelity! - trend.at(-2)!.fidelity!) * 100).toFixed(1) : '—'
        log(`cycle ${cycle}: fidelity=${((record.fidelity ?? 0) * 100).toFixed(1)}% (Δ ${delta}) coverage=${((record.coverage ?? 0) * 100).toFixed(1)}% weakDocs=${Object.keys(state.weakDocs).length}`)
      } else {
        log(`cycle ${cycle}: ${record.status} — UNMEASURED, no fidelity number recorded`)
      }

      state.cycle++; state.jobId = undefined; state.phase = 'train'; state.benchmarkAttempts = 0
      saveState(state)
    } else {
      break
    }
  }

  // Final summary table
  log('═══ LOOP COMPLETE ═══')
  for (const c of state.cycles) {
    log(`cycle ${String(c.cycle).padStart(2)}  ${c.status.padEnd(12)}  fidelity=${c.fidelity !== undefined ? (c.fidelity * 100).toFixed(1) + '%' : 'n/a'}`)
  }
  log(`metrics: ${metricsPath}`)
  state.phase = 'done'
  saveState(state)
}

main().then(() => process.exit(0)).catch((e) => { log(`FATAL: ${e?.stack ?? e}`); process.exit(1) })
