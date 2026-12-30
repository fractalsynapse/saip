/**
 * Phase 5 training controls (#581): deterministic validation split, checkpoint selection/early
 * stopping, retention/forgetting probes, and behavior/preference corpus eligibility.
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'

export interface ValidationSplitPlan { rule: 'deterministic-holdout-v1'; validation_fraction: number; seed: string; train_count: number; validation_count: number; validation_indexes: number[] }
export interface CheckpointSelection { rule: 'min-eval-loss-v1' | 'latest-checkpoint'; best_step: number | null; best_metric: number | null; stopped_early: boolean; patience: number; evaluated_steps: number; evaluated?: Array<{ step: number; eval_loss: number }> }
export interface RetentionProbeEvidence { probes: number; baseline_mean: number; candidate_mean: number; retention_ratio: number; forgetting_delta: number; passed: boolean }

/** Minimum validation rows required to evaluate checkpoints and early-stop. */
export const MIN_VALIDATION_ROWS = 10
export interface ValidationEvaluationDecision { enabled: boolean; reason?: 'validation_rows_below_minimum'; minimum_validation_rows: number; validation_rows: number }

/** A tiny focus-chunk slice must not evaluate on a self-selected single chunk (or early-stop on it). */
export function validationEvaluationDecision(plan: ValidationSplitPlan, minimum = MIN_VALIDATION_ROWS): ValidationEvaluationDecision {
  if (plan.validation_count < minimum) {
    return { enabled: false, reason: 'validation_rows_below_minimum', minimum_validation_rows: minimum, validation_rows: plan.validation_count }
  }
  return { enabled: true, minimum_validation_rows: minimum, validation_rows: plan.validation_count }
}

/** Deterministic validation split drawn from trainable rows (never held-out eval collections). */
export function planValidationSplit(rowCount: number, fraction = 0.1, seed = 'saip'): ValidationSplitPlan {
  const count = Math.max(0, Math.floor(rowCount))
  const valCount = count >= 10 ? Math.max(1, Math.min(count - 1, Math.floor(count * Math.max(0.01, Math.min(0.5, fraction))))) : 0
  const indexes: number[] = []
  if (valCount > 0) {
    // hash each index with the seed; sort by hash for a deterministic, order-independent holdout
    const hash = (n: number): string => Buffer.from(`${seed}|${n}`).toString('base64')
    const chosen = Array.from({ length: count }, (_, i) => i).sort((a, b) => hash(a).localeCompare(hash(b))).slice(0, valCount).sort((a, b) => a - b)
    indexes.push(...chosen)
  }
  return { rule: 'deterministic-holdout-v1', validation_fraction: fraction, seed, train_count: count - indexes.length, validation_count: indexes.length, validation_indexes: indexes }
}

/** Select the best checkpoint from trainer history, with early-stopping patience. */
export function selectBestCheckpoint(history: Array<{ step: number; eval_loss?: number; fidelity?: number }>, options: { patience?: number } = {}): CheckpointSelection {
  const patience = Math.max(1, Math.floor(options.patience ?? 3))
  const evaluated = history.filter((point) => typeof point.eval_loss === 'number' && Number.isFinite(point.eval_loss) || typeof point.fidelity === 'number' && Number.isFinite(point.fidelity))
  if (!evaluated.length) return { rule: 'latest-checkpoint', best_step: history.at(-1)?.step ?? null, best_metric: null, stopped_early: false, patience, evaluated_steps: 0 }
  const better = (a: { eval_loss?: number; fidelity?: number }, b: { eval_loss?: number; fidelity?: number }): boolean => {
    if (typeof a.eval_loss === 'number' && typeof b.eval_loss === 'number') return a.eval_loss < b.eval_loss
    if (typeof a.fidelity === 'number' && typeof b.fidelity === 'number') return a.fidelity > b.fidelity
    return false
  }
  let best = evaluated[0]
  let stale = 0
  let stoppedEarly = false
  for (const point of evaluated.slice(1)) {
    if (better(point, best)) { best = point; stale = 0 }
    else { stale += 1; if (stale >= patience) { stoppedEarly = true; break } }
  }
  return {
    rule: 'min-eval-loss-v1', best_step: best.step,
    best_metric: typeof best.eval_loss === 'number' ? best.eval_loss : (best.fidelity ?? null),
    stopped_early: stoppedEarly, patience, evaluated_steps: evaluated.length,
    ...(evaluated.some((point) => typeof point.eval_loss === 'number') ? { evaluated: evaluated.filter((point) => typeof point.eval_loss === 'number').map((point) => ({ step: point.step, eval_loss: point.eval_loss as number })) } : {}),
  }
}

/** Retention/forgetting probe comparing baseline probes to the candidate. */
export function evaluateRetentionProbes(baseline: number[], candidate: number[], minRatio = 0.9): RetentionProbeEvidence {
  const n = Math.min(baseline.length, candidate.length)
  const b = baseline.slice(0, n).filter((v) => Number.isFinite(v))
  const c = candidate.slice(0, n).filter((v) => Number.isFinite(v))
  const m = Math.min(b.length, c.length)
  const baselineMean = m ? b.slice(0, m).reduce((a, x) => a + x, 0) / m : 0
  const candidateMean = m ? c.slice(0, m).reduce((a, x) => a + x, 0) / m : 0
  const ratio = baselineMean > 0 ? candidateMean / baselineMean : (candidateMean >= baselineMean ? 1 : 0)
  return { probes: m, baseline_mean: baselineMean, candidate_mean: candidateMean, retention_ratio: ratio, forgetting_delta: candidateMean - baselineMean, passed: m > 0 && ratio >= minRatio }
}

export interface CorpusEligibility { eligible: boolean; reasons: string[]; rows: number; sessions: number; feedback_records: number; reviewed_records: number; review_coverage: number; rating_distribution: Record<string, number>; min_rows: number; min_reviews: number }

/** Behavior/preference leg eligibility + review coverage/rating distribution (#581 Phase 5). */
export function evaluateCorpusEligibility(input: { kind: 'behavior' | 'preference'; rows: number; sessions: number; feedbackRecords: number; reviewedRecords: number; ratings?: number[]; minRows?: number; minReviews?: number }): CorpusEligibility {
  const minRows = Math.max(0, Math.floor(input.minRows ?? 0))
  const minReviews = Math.max(0, Math.floor(input.minReviews ?? 0))
  const ratings = input.ratings ?? []
  const buckets: Record<string, number> = { negative: 0, zero: 0, positive: 0, unknown: 0 }
  for (const rating of ratings) {
    if (!Number.isFinite(rating)) buckets.unknown += 1
    else if (rating < 0) buckets.negative += 1
    else if (rating > 0) buckets.positive += 1
    else buckets.zero += 1
  }
  const reasons: string[] = []
  if (input.rows < minRows) reasons.push(`leg_insufficient_rows: ${input.rows} rows < ${minRows}`)
  if (input.reviewedRecords < minReviews) reasons.push(`leg_insufficient_reviews: ${input.reviewedRecords} reviewed records < ${minReviews}`)
  if (minRows > 0 || minReviews > 0) {
    if (input.sessions === 0) reasons.push(`leg_empty_corpus: no ${input.kind} sessions resolved`)
  }
  return {
    eligible: reasons.length === 0, reasons, rows: input.rows, sessions: input.sessions,
    feedback_records: input.feedbackRecords, reviewed_records: input.reviewedRecords,
    review_coverage: input.sessions > 0 ? Math.min(1, input.reviewedRecords / input.sessions) : 0,
    rating_distribution: buckets, min_rows: minRows, min_reviews: minReviews,
  }
}

/** Read trainer_state/eval history if present and write compact evidence; fallback latest checkpoint. */
export function collectTrainingEvidence(outDir: string, options: { patience?: number; probes?: { baseline: number[]; candidate: number[] } } = {}): { checkpoint: CheckpointSelection; retention: RetentionProbeEvidence | null; source: string; checkpoint_eval?: Record<string, number | null> } {
  const history: Array<{ step: number; eval_loss?: number }> = []
  let source = 'latest-checkpoint'
  const checkpointEval: Record<string, number | null> = {}
  const paths: Array<{ name: string; path: string; checkpoint?: string }> = [{ name: 'trainer_state.json', path: join(outDir, 'trainer_state.json') }]
  try {
    for (const name of readdirSync(outDir).filter((entry) => /^checkpoint-\d+$/.test(entry)).sort((a, b) => Number(a.slice('checkpoint-'.length)) - Number(b.slice('checkpoint-'.length)))) {
      const path = join(outDir, name, 'trainer_state.json')
      if (existsSync(path)) paths.push({ name: 'trainer_state.json', path, checkpoint: name })
    }
  } catch { /* best effort */ }
  for (const entry of paths) {
    if (!existsSync(entry.path)) continue
    try {
      const parsed = JSON.parse(readFileSync(entry.path, 'utf8')) as { log_history?: Array<{ step?: number; eval_loss?: number; loss?: number }>; global_step?: number }
      if (!Array.isArray(parsed.log_history)) continue
      let lastEval: number | null = null
      for (const point of parsed.log_history) {
        if (typeof point.step !== 'number') continue
        if (typeof point.eval_loss === 'number' && Number.isFinite(point.eval_loss)) {
          history.push({ step: Number(point.step), eval_loss: point.eval_loss })
          lastEval = point.eval_loss
        }
      }
      if (lastEval !== null) checkpointEval[entry.checkpoint ?? 'root'] = lastEval
      source = entry.name
    } catch { /* fall through */ }
  }
  if (!history.length) {
    try {
      const checkpoints = readdirSync(outDir).filter((name) => /^checkpoint-\d+$/.test(name)).map((name) => Number(name.slice('checkpoint-'.length))).filter((n) => Number.isFinite(n)).sort((a, b) => a - b)
      if (checkpoints.length) history.push({ step: checkpoints.at(-1)! })
    } catch { /* best effort */ }
  }
  // Keep the strictest checkpoint step order and de-duplicate when both root and checkpoint states repeat a step.
  const dedup = new Map<number, { step: number; eval_loss?: number }>()
  for (const point of history) dedup.set(point.step, point)
  const merged = [...dedup.values()].sort((a, b) => a.step - b.step)
  const checkpoint = selectBestCheckpoint(merged, options)
  const retention = options.probes ? evaluateRetentionProbes(options.probes.baseline, options.probes.candidate) : null
  return { checkpoint, retention, source, ...(Object.keys(checkpointEval).length ? { checkpoint_eval: checkpointEval } : {}) }
}
