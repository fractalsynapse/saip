/**
 * data-feedback — Data API feedback/reward ingestion for weighted KTO. Validates
 * reward against the configured training.weighted_kto.reward_range, stores each
 * record under feedback/<id>.json, and maintains feedback/_index.json.
 */

import { Service } from 'cordis'
import type { FeedbackRecord, ReviewerProvenance, ReviewKind } from '@saip/shared'
import { Hono } from 'hono'
import type { MiddlewareHandler } from 'hono'
import type { StorageProvider } from '../lib/backends.js'
import { reviewFeedbackId } from '../lib/review-feedback.js'

/**
 * Feedback ingestion config.
 *
 * `authMiddleware` gates `/v1/data/feedback`: a reward record is a supervised signal, so an anonymous
 * write is a way to steer any future adapter. Optional for the same reason as the sibling plugins —
 * direct-instantiation tests — never omitted in production construction.
 */
export interface DataFeedbackConfig {
  storage: StorageProvider
  rewardRange?: [number, number]
  /** Validation bounds for a model self-rating (#299). Defaults to the operator's -5..5 scale. */
  approvalRange?: [number, number]
  authMiddleware?: MiddlewareHandler<any>
}
// #299: this used to be a local re-declaration of the record shape, which meant a field added to
// `FeedbackRecord` in @saip/shared (source, approval, pair_message_id) was invisible here until a runtime
// value silently dropped. Aliasing the shared type makes the drift impossible by construction (#247).
type FeedbackEntry = FeedbackRecord

const REVIEW_ONLY_FIELDS = [
  'review_kind', 'rating', 'success', 'strengths', 'guidance', 'improved_response',
  'evidence_message_ids', 'reviewer',
] as const

function isRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export interface ModelReviewInput {
  session_id: string
  message_id?: string
  message_index?: number
  reward?: unknown
  approval?: unknown
  confidence?: number
  dimensions?: Record<string, number>
  feedback_text?: string
  pair_message_id?: string
  review_kind?: unknown
  rating?: unknown
  success?: unknown
  strengths?: unknown
  guidance?: unknown
  improved_response?: unknown
  evidence_message_ids?: unknown
  reviewer?: unknown
}

/** Raised by the internal review writer so both the HTTP handler and the review service map the
 * same validation failures without duplicating the rules. */
export class FeedbackValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FeedbackValidationError'
  }
}

declare module 'cordis' {
  interface Context { dataFeedback?: DataFeedbackService }
}

export class DataFeedbackService extends Service {
  static readonly provide = 'dataFeedback'
  readonly app = new Hono()
  private counter = 0

  constructor(ctx: any, private cfg: DataFeedbackConfig) {
    super(ctx, 'dataFeedback')
    // Guard the subtree, not the exact path (same lesson as #197a: Hono's exact-path `use()`
    // leaves deeper routes open). These records are what a training job reads.
    if (this.cfg.authMiddleware) (this.app as any).use('/v1/data/feedback/*', this.cfg.authMiddleware)
    this.app.post('/v1/data/feedback', (c) => this.create(c))
    this.app.get('/v1/data/feedback', (c) => this.list(c))
  }

  private async readIndex(): Promise<{ records: Record<string, FeedbackEntry> }> {
    try { const raw = await this.cfg.storage.get('feedback/_index.json'); if (raw) return JSON.parse(raw) } catch {}
    return { records: {} }
  }
  private async writeIndex(idx: { records: Record<string, FeedbackEntry> }) { await this.cfg.storage.put('feedback/_index.json', JSON.stringify(idx, null, 2)) }

  private async create(c: any) {
    let body: any
    try { body = await c.req.json() } catch { return c.json({ error: { message: 'invalid JSON', code: 'invalid_request' } }, 400) }
    const invalid = (message: string) => c.json({ error: { message, code: 'invalid_request' } }, 400)
    if (!isRecord(body)) return invalid('request body must be a JSON object')
    const {
      session_id, message_id, message_index, reward, confidence, dimensions, feedback_text,
      source, approval, pair_message_id, review_kind, rating, success, strengths, guidance,
      improved_response, evidence_message_ids, reviewer,
    } = body ?? {}
    if (!isNonEmptyString(session_id)) return invalid('session_id required')
    if (message_id !== undefined && !isNonEmptyString(message_id)) return invalid('message_id must be a non-empty string')
    if (message_index !== undefined
      && (typeof message_index !== 'number' || !Number.isInteger(message_index) || message_index < 0)) {
      return invalid('message_index must be a non-negative integer')
    }
    // Provenance validation (#299/#422). An unrecognised `source` is refused rather than defaulted:
    // silently coercing it to 'human' would launder model output into user approval.
    if (source !== undefined && source !== 'human' && source !== 'systemone' && source !== 'model-review') {
      return invalid(`source must be 'human', 'systemone' or 'model-review', got ${JSON.stringify(source)}`)
    }
    const resolvedSource = source ?? 'human'

    if (resolvedSource === 'model-review') {
      return this.createReview(c, {
        session_id, message_id, message_index, reward, approval, confidence, dimensions, feedback_text,
        pair_message_id, review_kind, rating, success, strengths, guidance, improved_response,
        evidence_message_ids, reviewer,
      })
    }

    // Review fields describe structured model output and must not be silently stored under human or
    // legacy self-rating provenance.
    const reviewField = REVIEW_ONLY_FIELDS.find((field) => body[field] !== undefined)
    if (reviewField) return invalid(`${reviewField} is only valid with source: "model-review"`)

    if (typeof reward !== 'number') return invalid('numeric reward required')
    const [min, max] = this.cfg.rewardRange ?? [-3, 3]
    if (reward < min || reward > max) {
      return c.json({ error: { message: `reward must be within [${min}, ${max}]`, code: 'reward_out_of_range' } }, 422)
    }
    if (approval !== undefined) {
      const [amin, amax] = this.cfg.approvalRange ?? [-5, 5]
      if (typeof approval !== 'number' || !Number.isFinite(approval) || approval < amin || approval > amax) {
        return c.json({ error: { message: `approval must be a finite number within [${amin}, ${amax}]`, code: 'invalid_request' } }, 400)
      }
      // A model rating stored as a human verdict would be indistinguishable downstream.
      if (resolvedSource !== 'systemone') {
        return c.json({ error: { message: 'approval requires source: "systemone"; a human verdict uses reward', code: 'invalid_request' } }, 400)
      }
    }
    if (resolvedSource === 'systemone' && approval === undefined) {
      return c.json({ error: { message: 'source "systemone" requires an approval on the -5..5 scale', code: 'invalid_request' } }, 400)
    }
    const id = `fb-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${String(++this.counter).padStart(3, '0')}`
    const entry: FeedbackEntry = {
      id, session_id, reward, confidence, dimensions, feedback_text,
      ...(message_id !== undefined ? { message_id } : {}),
      ...(message_index !== undefined ? { message_index } : {}),
      source: resolvedSource, ...(approval !== undefined ? { approval } : {}),
      ...(pair_message_id ? { pair_message_id } : {}), created_at: new Date().toISOString(),
    }
    await this.cfg.storage.put(`feedback/${id}.json`, JSON.stringify(entry, null, 2))
    const idx = await this.readIndex(); idx.records[id] = entry; await this.writeIndex(idx)
    this.ctx.emit('data/stored', { kind: 'feedback', id })
    return c.json(entry, 201)
  }

  private async createReview(c: any, input: ModelReviewInput) {
    try {
      const { entry, duplicate } = await this.storeModelReview(input)
      return c.json(duplicate ? { ...entry, duplicate: true } : entry, duplicate ? 200 : 201)
    } catch (error) {
      if (error instanceof FeedbackValidationError) {
        return c.json({ error: { message: error.message, code: 'invalid_request' } }, 400)
      }
      throw error
    }
  }

  /** Internal entry point for model-review writers. Applies the same validation and deterministic
   * idempotency as `POST /v1/data/feedback` without requiring an HTTP round trip. */
  async storeModelReview(input: ModelReviewInput): Promise<{ entry: FeedbackRecord; duplicate: boolean }> {
    const invalid = (message: string): never => { throw new FeedbackValidationError(message) }
    if (input.reward !== undefined) return invalid('model-review records must not include reward; use rating for reaction reviews')
    if (input.approval !== undefined) return invalid('model-review records must not include approval; use rating for reaction reviews')
    const { review_kind, strengths, guidance, improved_response, evidence_message_ids, reviewer, rating, success } = input
    if (review_kind !== 'success' && review_kind !== 'reaction') {
      return invalid('review_kind must be \'success\' or \'reaction\' for model-review records')
    }
    const kind = review_kind as ReviewKind
    if (input.message_id === undefined && input.message_index === undefined) {
      return invalid('model-review records require message_id or message_index')
    }
    for (const [name, value] of [
      ['strengths', strengths],
      ['guidance', guidance],
      ['improved_response', improved_response],
    ] as const) {
      if (value !== undefined && typeof value !== 'string') return invalid(`${name} must be a string`)
    }
    const strengthsText = typeof strengths === 'string' ? strengths : undefined
    const guidanceText = typeof guidance === 'string' ? guidance : undefined
    const improvedText = typeof improved_response === 'string' ? improved_response : undefined
    if (kind === 'success') {
      if (typeof success !== 'boolean') return invalid('success reviews require a boolean success')
      if (rating !== undefined) return invalid('success reviews must not include rating')
      if (strengthsText === undefined || guidanceText === undefined) {
        return invalid('success reviews require strengths and guidance')
      }
    } else {
      if (typeof rating !== 'number' || !Number.isFinite(rating) || rating < -5 || rating > 5) {
        return invalid('reaction reviews require a finite rating within [-5, 5]')
      }
      if (success !== undefined) return invalid('reaction reviews must not include success')
    }
    if (!Array.isArray(evidence_message_ids) || evidence_message_ids.length === 0
      || evidence_message_ids.some((id) => !isNonEmptyString(id))) {
      return invalid('model-review records require a non-empty list of evidence_message_ids')
    }
    if (!isRecord(reviewer) || !isNonEmptyString(reviewer.model) || !isNonEmptyString(reviewer.task)) {
      return invalid('model-review records require reviewer.model and reviewer.task')
    }
    for (const key of ['resolved_model', 'prompt_version', 'schema_version', 'reviewed_at'] as const) {
      const value = reviewer[key]
      if (value !== undefined && !isNonEmptyString(value)) return invalid(`reviewer.${key} must be a non-empty string`)
      if (key === 'reviewed_at' && value !== undefined && Number.isNaN(Date.parse(value))) {
        return invalid('reviewer.reviewed_at must be an ISO 8601 time')
      }
    }
    const { confidence, dimensions, feedback_text, pair_message_id } = input
    if (confidence !== undefined && (typeof confidence !== 'number' || !Number.isFinite(confidence))) {
      return invalid('confidence must be a finite number')
    }
    if (dimensions !== undefined
      && (!isRecord(dimensions) || Object.values(dimensions).some((value) => typeof value !== 'number'))) {
      return invalid('dimensions must be a record of numbers')
    }
    if (feedback_text !== undefined && typeof feedback_text !== 'string') return invalid('feedback_text must be a string')
    if (pair_message_id !== undefined && !isNonEmptyString(pair_message_id)) {
      return invalid('pair_message_id must be a non-empty string')
    }
    const createdAt = new Date().toISOString()
    const provenance: ReviewerProvenance = {
      model: reviewer.model,
      task: reviewer.task,
      ...(reviewer.resolved_model ? { resolved_model: reviewer.resolved_model } : {}),
      ...(reviewer.prompt_version ? { prompt_version: reviewer.prompt_version } : {}),
      ...(reviewer.schema_version ? { schema_version: reviewer.schema_version } : {}),
      reviewed_at: reviewer.reviewed_at ?? createdAt,
    }
    const id = reviewFeedbackId({
      session_id: input.session_id,
      message_id: input.message_id,
      message_index: input.message_index,
      review_kind: kind,
      reviewer: provenance,
    })
    const idx = await this.readIndex()
    if (idx.records[id]) return { entry: idx.records[id], duplicate: true }
    const entry: FeedbackEntry = {
      id,
      session_id: input.session_id,
      ...(input.message_id !== undefined ? { message_id: input.message_id } : {}),
      ...(input.message_index !== undefined ? { message_index: input.message_index } : {}),
      ...(confidence !== undefined ? { confidence } : {}),
      ...(dimensions !== undefined ? { dimensions: dimensions as Record<string, number> } : {}),
      ...(feedback_text !== undefined ? { feedback_text } : {}),
      source: 'model-review',
      review_kind: kind,
      ...(kind === 'reaction' ? { rating: rating as number } : {}),
      ...(kind === 'success' ? { success: success as boolean } : {}),
      ...(strengthsText !== undefined ? { strengths: strengthsText } : {}),
      ...(guidanceText !== undefined ? { guidance: guidanceText } : {}),
      ...(improvedText !== undefined ? { improved_response: improvedText } : {}),
      ...(pair_message_id ? { pair_message_id } : {}),
      evidence_message_ids,
      reviewer: provenance,
      created_at: createdAt,
    }
    await this.cfg.storage.put(`feedback/${id}.json`, JSON.stringify(entry, null, 2))
    idx.records[id] = entry
    await this.writeIndex(idx)
    // #483: model reviews are marked dirty once per completed batch by ReviewService, not per record.
    this.ctx.emit('data/stored', { kind: 'feedback', id, review: true })
    return { entry, duplicate: false }
  }

  private async list(c: any) {
    const sessionId = c.req.query('session_id')
    const minR = c.req.query('min_reward'), maxR = c.req.query('max_reward')
    const limit = Number(c.req.query('limit') ?? 50), offset = Number(c.req.query('offset') ?? 0)
    const idx = await this.readIndex()
    let entries = Object.values(idx.records)
    if (sessionId) entries = entries.filter((e) => e.session_id === sessionId)
    if (minR != null) entries = entries.filter((e) => typeof e.reward === 'number' && e.reward >= Number(minR))
    if (maxR != null) entries = entries.filter((e) => typeof e.reward === 'number' && e.reward <= Number(maxR))
    // #299: a caller must be able to ask for one provenance. Pre-existing records carry no `source`, so
    // the filter treats absent as 'human' — the same reading the write path applies, not a second rule.
    const srcFilter = c.req.query('source')
    if (srcFilter) entries = entries.filter((e) => (e.source ?? 'human') === srcFilter)
    const kindFilter = c.req.query('review_kind')
    if (kindFilter) entries = entries.filter((e) => e.review_kind === kindFilter)
    return c.json({ entries: entries.slice(offset, offset + limit), total: entries.length, limit, offset })
  }
}
