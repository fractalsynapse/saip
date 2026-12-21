/**
 * Feedback/source selection shared by the review-consuming strategies (#422).
 *
 * Human arrows, legacy model self-ratings and structured model reviews are different facts. The
 * strategies share one reading of what each record means and which wins when several target the same
 * turn, so SFT and KTO cannot disagree about whose judgement counts.
 */
import type { FeedbackRecord } from '@saip/shared'
import type { StrategyReview } from './strategy.js'

export type StrategyMode = 'sft' | 'kto'

export function isHumanVerdict(feedback: FeedbackRecord): boolean {
  return (feedback.source ?? 'human') === 'human' && typeof feedback.reward === 'number'
}

export function isLegacySelfRating(feedback: FeedbackRecord): boolean {
  return feedback.source === 'systemone'
    && (typeof feedback.reward === 'number' || typeof feedback.approval === 'number')
}

export function isSuccessReview(feedback: FeedbackRecord): boolean {
  return feedback.source === 'model-review' && feedback.review_kind === 'success'
    && typeof feedback.success === 'boolean'
}

export function isReactionReview(feedback: FeedbackRecord): boolean {
  return feedback.source === 'model-review' && feedback.review_kind === 'reaction'
    && typeof feedback.rating === 'number' && Number.isFinite(feedback.rating)
}

export function isUsableVerdict(feedback: FeedbackRecord, mode: StrategyMode): boolean {
  return isHumanVerdict(feedback) || isLegacySelfRating(feedback)
    || (mode === 'sft' ? isSuccessReview(feedback) : isReactionReview(feedback))
}

/** Does a feedback record target this message? Legacy SFT verdicts without a `message_id` apply to
 * every message in the session, preserving the original join; review records can also join by
 * `message_index`, which is how sessions without exported message ids are matched. */
export function matchesMessage(
  feedback: FeedbackRecord,
  sessionId: string,
  messageId: string | undefined,
  messageIndex: number,
  includeUnscoped: boolean,
): boolean {
  if (feedback.session_id !== sessionId) return false
  if (feedback.message_id === undefined) return includeUnscoped
  if (messageId !== undefined && feedback.message_id === messageId) return true
  return feedback.message_index !== undefined && feedback.message_index === messageIndex
}

/** Latest valid review of a kind for a target; ties use the record id so the result is deterministic. */
export function latestReview(records: FeedbackRecord[], mode: StrategyMode): FeedbackRecord | undefined {
  const matches = records.filter((record) => mode === 'sft' ? isSuccessReview(record) : isReactionReview(record))
  return [...matches].sort((a, b) =>
    String(b.created_at ?? '').localeCompare(String(a.created_at ?? ''))
    || String(a.id).localeCompare(String(b.id)))[0]
}

/**
 * One verdict per message. Human arrows win over structured model reviews, which win over legacy
 * self-ratings. Human/legacy ties keep the historical oldest-first order; model reviews take the
 * newest version so a re-review supersedes stale guidance.
 */
export function pickVerdict(records: FeedbackRecord[], mode: StrategyMode): FeedbackRecord | undefined {
  const usable = records.filter((record) => isUsableVerdict(record, mode))
  if (usable.length === 0) return undefined
  const rank = (record: FeedbackRecord): number => {
    if (isHumanVerdict(record)) return 0
    if (mode === 'sft' ? isSuccessReview(record) : isReactionReview(record)) return 1
    if (isLegacySelfRating(record)) return 2
    return 3
  }
  return [...usable].sort((a, b) => {
    const rankDiff = rank(a) - rank(b)
    if (rankDiff !== 0) return rankDiff
    if (rank(a) === 1) {
      return String(b.created_at ?? '').localeCompare(String(a.created_at ?? ''))
        || String(a.id).localeCompare(String(b.id))
    }
    return String(a.created_at ?? '').localeCompare(String(b.created_at ?? ''))
      || String(a.id).localeCompare(String(b.id))
  })[0]
}

export function reviewMetadata(record: FeedbackRecord, contentSource: 'original' | 'improved'): StrategyReview {
  if (record.review_kind !== 'success' && record.review_kind !== 'reaction') {
    throw new Error(`feedback ${record.id} is not a model review`)
  }
  return {
    id: record.id,
    kind: record.review_kind,
    ...(record.success !== undefined ? { success: record.success } : {}),
    ...(record.rating !== undefined ? { rating: record.rating } : {}),
    ...(record.strengths !== undefined ? { strengths: record.strengths } : {}),
    ...(record.guidance !== undefined ? { guidance: record.guidance } : {}),
    ...(record.improved_response !== undefined ? { improved_response: record.improved_response } : {}),
    ...(record.reviewer?.task !== undefined ? { task: record.reviewer.task } : {}),
    ...(record.reviewer?.model !== undefined ? { model: record.reviewer.model } : {}),
    ...(record.reviewer?.resolved_model !== undefined ? { resolved_model: record.reviewer.resolved_model } : {}),
    ...(record.reviewer?.prompt_version !== undefined ? { prompt_version: record.reviewer.prompt_version } : {}),
    ...(record.reviewer?.schema_version !== undefined ? { schema_version: record.reviewer.schema_version } : {}),
    content_source: contentSource,
  }
}
