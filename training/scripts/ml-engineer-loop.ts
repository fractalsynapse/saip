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
import { parseAskOutput, mergeOptunaParams, tellArgs } from './lib/optuna-params.js'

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
// Gated promotion ( #385) stages, then benchmarks candidate AND incumbent back-to-back:
// ~2 min upload/verify + ~6-8 min of 15-completion probes × 2 versions + engine loads.
// 6 min (the ungated-era value) timed out before the decision existed — cycle 1 of round 2
// recorded no_promotion while the gateway was mid-gate, and the real verdict (deferred) landed
// minutes later, unread.
const PROMOTE_TIMEOUT_MS = 25 * 60_000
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

// ── Optuna ask-and-tell (#406 phase 4b) ──────────────────────────────────────
// SAIP_OPTUNA=1 swaps tuneFor's FIXED base params for draws from a persisted study; the
// heuristic conclusions (round 1) become the search-space BOUNDS inside saip-optuna.py.
// The advisor is ignorable by construction: an ask that fails keeps the heuristic params, a
// tell that fails is logged and dropped. Observation never blocks training.
const OPTUNA = process.env.SAIP_OPTUNA === '1'
const OPTUNA_CONTAINER = process.env.SAIP_EVALS_CONTAINER ?? 'saip-evals'
const OPTUNA_STUDY = process.env.SAIP_OPTUNA_STUDY ?? 'saip-ml-engineer'
const OPTUNA_STORAGE = process.env.SAIP_OPTUNA_STORAGE ?? 'sqlite:////data/optuna-saip.db'

function optuna(...args: string[]): { code: number; stdout: string; stderr: string } {
  const r = spawnSync('docker', ['exec', OPTUNA_CONTAINER, 'python', '/usr/local/bin/saip-optuna.py', ...args], {
    encoding: 'utf8', timeout: 120_000, stdio: 'pipe',
  })
  return { code: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

function askOptuna(): { trial: number; params: Record<string, unknown> } | null {
  const r = optuna('ask', '--study', OPTUNA_STUDY, '--storage', OPTUNA_STORAGE)
  if (r.code !== 0) { log(`optuna ask exited ${r.code}: ${r.stderr.slice(-160).trim()} — heuristic params stand`); return null }
  const parsed = parseAskOutput(r.stdout)
  if (!parsed) log('optuna ask produced no parsable contract — heuristic params stand')
  return parsed
}

/** Single cycle-completion choke point: ledger push + tell the study what the cycle measured. */
function pushCycle(state: LoopState, record: LoopState['cycles'][number]): void {
  pushCycle(state, record)
  if (!OPTUNA) return
  const args = tellArgs(record)
  if (!args) return
  const r = optuna(...args, '--study', OPTUNA_STUDY, '--storage', OPTUNA_STORAGE)
  if (r.code !== 0) log(`optuna tell failed (ignored): ${r.stderr.slice(-160).trim()}`)
}

// ── state ─────────────────────────────────────────────────────────────────────
/** The gate verdict the promotion path writes onto the job record (#385). */
interface GateDecision {
  decision: string
  version: number
  candidate?: { version: number; fidelity?: number; error?: string }
  incumbent?: { version: number; fidelity: number | null } | null
  margin?: number
  reason?: string
}

interface LoopState {
  cycle: number
  phase: 'train' | 'promote' | 'benchmark' | 'done'
  benchmarkAttempts?: number
  /** Highest composite-gate decision version already mirrored into metrics.jsonl, per composite (#388). */
  mirroredComposites?: Record<string, number>
  jobId?: string
  baselineVersion: number
  weakDocs: Record<string, number> // docId → consecutive weak cycles
  cycles: Array<{
    cycle: number
    jobId?: string
    promoted?: number
    gate?: string
    trial?: number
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
  // Round 2 (#376): the base config is the round-1 conclusion, not a ramp. Exposure was falsified
  // (1 ep vs 2 ep: 25.1/25.4/24.9); capacity was confirmed (lora_r 32: 28.4/28.0); and the lr
  // decay to 1.3e-5 gave the gains back (v10 24.9) — so 1.6e-5 is the FLOOR, applied from the
  // first cycle rather than reached by a schedule. No per-cycle epochs/lr variation: the only
  // variable is the boost set (now threshold-selected, see weak-doc logic).
  const params: Record<string, unknown> = {
    chunk_chars: 1600,
    num_epochs: 2,
    learning_rate: 0.000016,
    lora_r: 32,
    lora_alpha: 64,
    code_weight: 2,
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

/**
 * Poll BOTH promotion signals: the gate decision on the job record (#385 — the authoritative
 * verdict, which may legitimately say "deferred", meaning the index never moves) and the adapter
 * index (the ungated legacy path, where index movement is the only evidence). Whichever arrives
 * first wins; no silent timeout on a deferral that never touches the index.
 */
async function waitForOutcome(jobId: string, baseline: number): Promise<{ decision?: GateDecision; promoted?: number }> {
  const deadline = Date.now() + PROMOTE_TIMEOUT_MS
  while (Date.now() < deadline) {
    const job = await http(`${TRAIN_URL}/v1/learning/jobs/${jobId}`)
    const p = job.body?.promotion as GateDecision | undefined
    if (p?.decision) return { decision: p }
    const r = await http(`${INFER_URL}/v1/adapters`)
    const entry = (r.body?.adapters ?? []).find((a: any) => a.name === ADAPTER)
    const latest = Number(entry?.latest ?? 0)
    if (latest > baseline) return { promoted: latest }
    await sleep(5000)
  }
  return {}
}

/** Composites whose gate verdicts belong in the research ledger alongside the leaf cycles (#388). */
const TRACK_COMPOSITES = ['ml-engineer-hybrid']

/**
 * Mirror unseen composite-gate decisions into metrics.jsonl. The gateway's decision artifacts are
 * authoritative; the ledger is the researcher's single read. Failures are logged, never fatal —
 * a metrics mirror must not kill a training loop.
 */
async function mirrorCompositeDecisions(state: LoopState, metricsPath: string): Promise<void> {
  state.mirroredComposites ??= {}
  for (const name of TRACK_COMPOSITES) {
    try {
      const r = await http(`${TRAIN_URL}/v1/learning/adapters/${name}/decisions`)
      if (r.status !== 200) continue
      const seen = state.mirroredComposites[name] ?? 0
      for (const d of (r.body?.decisions ?? []).slice().reverse()) {
        if (Number(d.version) <= seen) continue
        appendFileSync(metricsPath, JSON.stringify({
          ts: d.at, cycle: state.cycle, status: 'composite_gate', composite: name,
          version: d.version, decision: d.decision,
          compositeFidelity: d.composite?.fidelity ?? null,
          components: (d.components ?? []).map((c: any) => ({ id: c.id, version: c.version, fidelity: c.fidelity })),
          blockedBy: (d.blockedBy ?? []).map((b: any) => b.id),
          reason: d.reason, margin: d.margin,
        }) + '\n')
        log(`composite ${name}@v${d.version}: gate ${d.decision}${d.decision === 'blocked' ? ` (below ${(d.blockedBy ?? []).map((b: any) => b.id).join(', ')})` : ''} — mirrored to ledger`)
        state.mirroredComposites[name] = Number(d.version)
      }
    } catch { /* mirror is best-effort */ }
  }
  saveState(state)
}

// ── main loop ─────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  let state = loadState()
  log(`resuming at cycle ${state.cycle}/${TOTAL_CYCLES}, phase=${state.phase}`)

  for (; state.cycle <= TOTAL_CYCLES; ) {
    const cycle = state.cycle
    // Once per cycle: pull any new composite-gate verdicts into the ledger (#388).
    await mirrorCompositeDecisions(state, metricsPath)
    let params = tuneFor(cycle, state.weakDocs)
    const record: LoopState['cycles'][number] = { cycle, params, status: 'running' }
    if (OPTUNA) {
      const asked = askOptuna()
      if (asked) {
        params = mergeOptunaParams(params, asked)
        record.params = params
        record.trial = asked.trial
        log(`optuna trial ${asked.trial}: lr=${params.learning_rate} epochs=${params.num_epochs} r=${params.lora_r} cw=${params.code_weight}`)
      }
    }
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
          pushCycle(state, record); state.phase = 'done'; saveState(state)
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
        pushCycle(state, record)
        state.cycle++; state.phase = 'train'; saveState(state)
        continue
      }
      const outcome = await pollJob(state.jobId)
      if (outcome.status !== 'succeeded') {
        record.status = outcome.status
        record.error = outcome.error
        pushCycle(state, record)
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
        pushCycle(state, record)
        log(`cycle ${cycle}: vllm did not come back — retrying cycle`)
        state.phase = 'promote'; state.jobId = undefined; saveState(state)
        continue
      }
      const outcome = await waitForOutcome(state.jobId!, state.baselineVersion)
      const decision = outcome.decision
      if (!decision && !outcome.promoted) {
        record.status = 'no_promotion'
        pushCycle(state, record)
        log(`cycle ${cycle}: neither a gate decision nor an index move within ${PROMOTE_TIMEOUT_MS / 60000}min — recorded, cycle advances`)
        appendFileSync(metricsPath, JSON.stringify({
          ts: new Date().toISOString(), cycle, jobId: record.jobId, status: 'no_promotion',
          fidelity: null, params: record.params,
        }) + '\n')
        state.cycle++; state.jobId = undefined; state.phase = 'train'; saveState(state)
        continue
      }
      let gateConsumed = false
      if (decision) {
        // ANY decision consumes the cycle. Falling through to the benchmark phase on an unmeasured
        // verdict re-ran an UNPINNED probe — which measures @latest, the INCUMBENT — and recorded
        // 26.7% as if it were this cycle's candidate (round-2 cycle 2). A version the gate could
        // not measure has no fidelity; saying so is the whole unmeasured-is-not-zero discipline.
        gateConsumed = true
        record.gate = decision.decision
        record.promoted = (decision.decision === 'committed' || decision.decision === 'first_version')
          ? decision.version : undefined
        log(`cycle ${cycle}: gate ${decision.decision} — ${ADAPTER}@v${decision.version} `
          + `(candidate ${decision.candidate?.fidelity !== undefined ? (decision.candidate.fidelity * 100).toFixed(1) + '%' : 'n/a'} vs incumbent ${decision.incumbent?.fidelity !== undefined && decision.incumbent?.fidelity !== null ? (decision.incumbent.fidelity * 100).toFixed(1) + '%' : 'n/a'})`)
        // The gate ALREADY measured this cycle's artifact (the candidate run persists last) — the
        // benchmark phase reads that evidence instead of re-running 15 generations.
        if (decision.candidate?.fidelity !== undefined) {
          record.fidelity = decision.candidate.fidelity
          record.status = decision.decision === 'deferred' ? 'succeeded_deferred' : 'succeeded'
          const latest = await http(`${TRAIN_URL}/v1/benchmark/latest?adapter=${ADAPTER}`)
          const full = latest.body?.result
          if (full?.results) {
            writeFileSync(join(outDir, `benchmark-cycle-${cycle}.json`), JSON.stringify(full, null, 2))
            record.coverage = full.meanCoverage
            record.hallucination = full.meanHallucinationRate
            record.structural = (full.results as any[]).reduce((s, r) => s + (r.structuralAccuracy ?? 0), 0) / Math.max(1, (full.results as any[]).length)
            // Weak docs: ABSOLUTE threshold (#376 round 2). The bottom-20% quantile always named
            // ~3 docs even when the whole sample had learned — a forced failure list. "fidelity
            // < 0.25 on the frozen sample" means not-yet-recalled and can shrink to zero.
            const weakNow = new Set<string>((full.results as any[])
              .filter((r) => Number(r.fidelityScore) < 0.25)
              .map((r) => String(r.testCaseId).replace(/-section-\d+$/, '')))
            const next: Record<string, number> = {}
            for (const [doc, streak] of Object.entries(state.weakDocs)) if (weakNow.has(doc)) next[doc] = Number(streak) + 1
            for (const doc of weakNow) if (!(doc in next)) next[doc] = 1
            state.weakDocs = next
            writeFileSync(weakPath, JSON.stringify(next, null, 2))
          }
        } else {
          record.status = decision.decision === 'unmeasured' ? 'unmeasured' : 'deferred'
          if (decision.decision === 'unmeasured') record.error = decision.reason ?? decision.candidate?.error
        }
      } else {
        record.promoted = outcome.promoted
        log(`cycle ${cycle}: promoted ${ADAPTER}@v${outcome.promoted} (ungated)`)
      }
      if (gateConsumed) {
        pushCycle(state, record)
        appendFileSync(metricsPath, JSON.stringify({
          ts: new Date().toISOString(), cycle, jobId: record.jobId, promoted: record.promoted,
          gate: record.gate, status: record.status, fidelity: record.fidelity, coverage: record.coverage,
          hallucination: record.hallucination, structural: record.structural, params: record.params,
          incumbentFidelity: decision?.incumbent?.fidelity ?? null, margin: decision?.margin,
        }) + '\n')
        log(`cycle ${cycle}: ${record.fidelity !== undefined ? `fidelity=${(record.fidelity * 100).toFixed(1)}%` : `UNMEASURED (${record.gate})`} — ${record.gate} weakDocs=${Object.keys(state.weakDocs).length}`)
        state.cycle++; state.jobId = undefined; state.phase = 'train'; state.benchmarkAttempts = 0
        saveState(state)
        continue
      }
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
        pushCycle(state, record)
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

      pushCycle(state, record)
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
