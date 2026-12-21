import { createHash } from 'node:crypto'
import type { ReviewerProvenance, ReviewKind } from '@saip/shared'

/** Identity of one model review. Result fields are deliberately absent: retrying the same
 * session/message/task/reviewer version must address the same review record, not create another. */
export interface ReviewIdentity {
  session_id: string
  message_id?: string
  message_index?: number
  review_kind: ReviewKind
  reviewer: Pick<ReviewerProvenance, 'model' | 'resolved_model' | 'task' | 'prompt_version' | 'schema_version'>
}

/**
 * Deterministic review id (#422). SHA-256 of the review identity, truncated to 128 bits; the
 * `rev-` prefix keeps review records distinguishable from counter-based `fb-` records.
 */
export function reviewFeedbackId(identity: ReviewIdentity): string {
  const canonical = {
    session_id: identity.session_id,
    message_id: identity.message_id ?? null,
    message_index: identity.message_index ?? null,
    review_kind: identity.review_kind,
    task: identity.reviewer.task,
    model: identity.reviewer.model,
    resolved_model: identity.reviewer.resolved_model ?? null,
    prompt_version: identity.reviewer.prompt_version ?? null,
    schema_version: identity.reviewer.schema_version ?? null,
  }
  const digest = createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
  return `rev-${digest.slice(0, 32)}`
}
