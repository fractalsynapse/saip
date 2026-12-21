/**
 * The training-strategy plugin contract (#196b, training/README.md).
 *
 * The README has described a plugin registry since the gateway existed, and nothing implemented it:
 * `registeredStrategies` was a list of names passed into `POST /v1/learning/jobs`, so a strategy
 * could be accepted at the API with no code behind it, and the job would fail later — after the
 * dataset, after the config, possibly after a GPU was rented for it.
 *
 * A plugin therefore declares three things, all of which are used: the canonical name the registry
 * matches, the scopes it reads (so a caller can see whether a job's `data_scopes` can satisfy it),
 * and the dataset format it emits (recorded in the job manifest, because "which file did I just
 * train on" has to survive the process).
 */
import type { LearningJobRecord, ScopeKind, StorageProvider } from '@saip/shared'

/** Model-review provenance and guidance retained on a training row (#422). */
export interface StrategyReview {
  id: string
  kind: 'success' | 'reaction'
  success?: boolean
  rating?: number
  strengths?: string
  guidance?: string
  improved_response?: string
  task?: string
  model?: string
  resolved_model?: string
  prompt_version?: string
  schema_version?: string
  /** Whether the row content is the original assistant response or the reviewer's improvement. */
  content_source?: 'original' | 'improved'
}

/** One row of an Axolotl-ready dataset. Absent `weight` means context, not signal. */
export interface StrategyRow {
  role: string
  content: string
  /** |reward| / 3 for a rated message; undefined for context-only turns, which are never targets. */
  weight?: number
  /** `correct` for a positive reward, `corrected` for a negative one. Never present on context. */
  /**
   * SFT rows use the string form ('correct' = keep and reinforce, 'corrected' = exclude from targets).
   * Preference rows use a **boolean** — axolotl's KTO `field_label` is desirable/undesirable, verified in
   * `utils/schemas/datasets.py:314-330` — and `dataset-export.ts` branches on `plugin.format`, so the two
   * never meet. Widened rather than cast, because a cast is where the meaning gets lost (#307).
   */
  label?: 'correct' | 'corrected' | boolean
  /** Where the row came from, so a bad dataset can be traced to a session instead of guessed at. */
  provenance?: { session_id: string; message_id?: string }
  /** Sort key. Emitted, because a dataset whose order cannot be re-derived is not reproducible. */
  created_at: string
  /**
   * Explicit context replacing the accumulated conversation for THIS target's instruction (#350).
   *
   * Set by recall extraction: when a positive verdict completes a correction sequence (question → wrong ↓
   * → correction → right ↑), the accumulated context would contain the correction that SPELLS OUT the
   * answer — measured in #347: rows satisfiable by copying installed nothing (16/16 gate replies
   * byte-identical), while question-only rows installed the fact. The strategy supplies the turns; the
   * `role: content` line format and the `question:` suffix stay owned by shape() (#255's single-owner rule).
   */
  instruction_context?: Array<{ role: string; content: string }>
  /** KTO prompt context: the question this completion answers, plus the user's reaction (#307). */
  prompt?: string
  /** Magnitude bucket name; the only route a reward magnitude takes to the trainer. */
  bucket?: string
  /** Per-row audit dimensions (e.g. systemone_approval). Never a trainer weight — see the strategy header. */
  dimensions?: Record<string, number>
  /** Model-review verdict, guidance and provenance carried into the dataset contract (#422). */
  review?: StrategyReview
}

/**
 * Detects the correction sequence a downvote/upvote pair implies, structurally (#350).
 *
 * Deliberately NOT a content heuristic: no token-leak regexes, no stopword lists, nothing with blind spots
 * to enumerate. The pattern is the verdict structure itself — a positive assistant turn that follows a
 * negative one, with at most one user turn (the correction) between them. Returns the question turn's
 * content (nearest user turn before the negative streak) when the transform applies, so callers can rebuild
 * a question→answer instruction.
 *
 * Rules, each pinned by a test in recall-extract.test.ts:
 * - anchor = last user turn before the FIRST downvote of the streak (multi-wrong streaks keep the anchor);
 * - 0 or 1 user turns between the last downvote and the upvote → transform (regeneration or correction);
 * - ≥2 user turns → ambiguous (possible topic change): consume the streak WITHOUT transforming, falling
 *   back to accumulated context rather than guessing the wrong question;
 * - an upvote with no open streak, or a streak with no preceding question → no transform;
 * - a consumed streak never leaks into a later positive.
 */
export interface CorrectionStreakTracker {
  observeUser(content: string): void
  /** Effective verdict score for an assistant turn (undefined/0 = no judgement). */
  observeAssistant(score: number | undefined): { question: string } | undefined
}

export function correctionStreakTracker(): CorrectionStreakTracker {
  let lastUser: string | undefined
  let inStreak = false
  let streakQuestion: string | undefined
  let usersSinceNegative = 0
  const close = () => { inStreak = false; streakQuestion = undefined; usersSinceNegative = 0 }
  return {
    observeUser(content: string): void {
      lastUser = content
      if (inStreak) usersSinceNegative += 1
    },
    observeAssistant(score: number | undefined): { question: string } | undefined {
      if (score === undefined || score === 0) return undefined // no judgement: not a streak event
      if (score < 0) {
        if (!inStreak) { inStreak = true; streakQuestion = lastUser; usersSinceNegative = 0 }
        else usersSinceNegative = 0 // continued streak: keep the original anchor
        return undefined
      }
      if (!inStreak) return undefined
      const question = streakQuestion
      const unambiguous = usersSinceNegative <= 1 && question !== undefined
      close()
      return unambiguous ? { question: question as string } : undefined
    },
  }
}

export interface StrategyInput {
  storage: StorageProvider
  job: LearningJobRecord
}

export interface TrainingStrategyPlugin {
  /** Canonical snake_case, matched against the adapter's `training.strategy`. */
  readonly name: string
  /**
   * Human-readable facts about what the build IGNORED, filled during `build()` (#327).
   *
   * Required because a silently skipped verdict is indistinguishable from a corpus that genuinely had no
   * negative signal. Measured on the durable bucket: three `feedback/` records rated `user` messages, so
   * every exported KTO dataset contained only a desirable class and nothing on the artifact said why.
   * Sorted by the exporter so the manifest digest stays deterministic (#196b).
   */
  notes?: string[]

  /** Which resolved scopes this strategy reads. A scope set that cannot satisfy it fails the job. */
  readonly consumes: readonly ScopeKind[]
  /** Dataset format recorded in the job manifest. */
  readonly format: string
  build(input: StrategyInput): Promise<StrategyRow[]>
}

/** Fixed field order: serialization that follows object insertion order is not reproducible. */
export function canonicalReview(review: StrategyReview): Record<string, unknown> {
  const out: Record<string, unknown> = { id: review.id, kind: review.kind }
  if (review.success !== undefined) out.success = review.success
  if (review.rating !== undefined) out.rating = review.rating
  if (review.strengths !== undefined) out.strengths = review.strengths
  if (review.guidance !== undefined) out.guidance = review.guidance
  if (review.improved_response !== undefined) out.improved_response = review.improved_response
  if (review.task !== undefined) out.task = review.task
  if (review.model !== undefined) out.model = review.model
  if (review.resolved_model !== undefined) out.resolved_model = review.resolved_model
  if (review.prompt_version !== undefined) out.prompt_version = review.prompt_version
  if (review.schema_version !== undefined) out.schema_version = review.schema_version
  if (review.content_source !== undefined) out.content_source = review.content_source
  return out
}

export function canonicalRow(row: StrategyRow): string {
  const out: Record<string, unknown> = { created_at: row.created_at }
  if (row.provenance) out.provenance = { session_id: row.provenance.session_id, ...(row.provenance.message_id ? { message_id: row.provenance.message_id } : {}) }
  out.role = row.role
  out.content = row.content
  if (row.weight !== undefined) out.weight = Number(row.weight.toFixed(6))
  if (row.label) out.label = row.label
  if (row.review) out.review = canonicalReview(row.review)
  return JSON.stringify(out)
}

/** Sort by (created_at, session, message): stable across runs regardless of storage listing order. */
export function compareRows(a: StrategyRow, b: StrategyRow): number {
  const ka = `${a.created_at}|${a.provenance?.session_id ?? ''}|${a.provenance?.message_id ?? ''}`
  const kb = `${b.created_at}|${b.provenance?.session_id ?? ''}|${b.provenance?.message_id ?? ''}`
  return ka < kb ? -1 : ka > kb ? 1 : 0
}

/**
 * What the gateway actually has installed. The API validates against this, not against a config
 * list, so "the strategy resolved" and "a dataset can be produced" stop being different claims.
 */
export function findStrategy(registry: TrainingStrategyPlugin[], name: string): TrainingStrategyPlugin | undefined {
  return registry.find((s) => s.name === name)
}

// Shared by the strategy plugins (#307): moved out of strategy-corrective-sft so a second
// strategy does not re-implement session reading — the duplication that #247 keeps re-filing.
/** One message as stored in a session transcript. */
export interface SessionMessage { id?: string; message_id?: string; role: string; content: string; created_at?: string; [k: string]: unknown }

export function sessionId(conversationKey: string): string {
  return conversationKey.split('/')[1] ?? conversationKey
}

/**
 * Session keys that actually carry a verdict (#335).
 *
 * Both feedback-driven strategies used to iterate EVERY resolved session key and `readConversation` it, then
 * discover inside the loop that the session had no verdict and contribute nothing. Measured on the live
 * bucket with stack-grouped instrumentation: **78 `readConversation` calls in one export**, i.e. the whole
 * corpus is downloaded to find the handful of sessions the operator actually rated. On a bucket that has
 * accumulated transcripts across §D runs, that is the single largest cost of an export, and on a 16 GB card
 * sharing memory with a loaded vLLM engine (#331: 14,603 MiB peak for KTO) it is a plausible contributor to
 * the gateway stalling that #335 is still tracking.
 *
 * `feedback` records already carry `session_id`, so the set membership decision needs no transcript at all.
 * Filtering BEFORE reading keeps the semantics identical: an unrated session contributes no labelled row by
 * design in both strategies (#302, #307), so the transcripts were being fetched purely to be discarded.
 */
export function sessionsWithVerdicts(
  sessionKeys: string[],
  feedback: Array<{ session_id?: string }>,
  sessionId: (key: string) => string,
): string[] {
  const rated = new Set(feedback.map((f) => f.session_id).filter(Boolean) as string[])
  if (!rated.size) return []
  return sessionKeys.filter((k) => rated.has(sessionId(k)))
}

export async function readConversation(storage: StorageProvider, key: string): Promise<SessionMessage[]> {
  const raw = await storage.get(key)
  if (!raw) return []
  const out: SessionMessage[] = []
  for (const line of raw.split('\n')) {
    const t = line.trim()
    if (!t) continue
    try {
      const parsed = JSON.parse(t) as SessionMessage
      if (parsed && typeof parsed.content === 'string' && typeof parsed.role === 'string') out.push(parsed)
    } catch { /* a malformed line is skipped, not fatal: one bad turn is not a lost corpus */ }
  }
  return out
}

/**
 * Read and parse one JSON object from storage.
 *
 * `undefined` for absent **or** unparseable — the contract the strategy plugins already relied on before
 * this moved here (#307), kept identical rather than "improved" to `null`, because callers filter on
 * falsiness and a silent semantic swap is how a reader starts trusting the wrong thing.
 */
export async function readJson<T>(storage: StorageProvider, key: string): Promise<T | undefined> {
  const raw = await storage.get(key)
  if (!raw) return undefined
  try { return JSON.parse(raw) as T } catch { return undefined }
}
