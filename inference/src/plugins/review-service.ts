/**
 * review-service — runs configured success and reaction reviews for imported sessions (#422).
 *
 * A successful review is written as a model-review feedback record. A reviewer output that fails
 * parsing/schema is kept as a named failed-review artifact under reviews/failed/; a model or
 * adapter-resolution failure leaves a session marker under reviews/pending/ and is retried at boot
 * and on a timer. A malformed output never becomes a fabricated success, strength or rating.
 */

import { Service } from 'cordis'
import { Hono } from 'hono'
import type { MiddlewareHandler } from 'hono'
import { createHash } from 'node:crypto'
import { markCollectionDirty, updateCollectionInputSnapshot, type AdapterDefinition, type CollectionDefinition, type ReviewerProvenance, type ReviewDefinition, type ReviewKind } from '@saip/shared'
import type { ReviewTaskContribution } from '@saip/extensions'
import type { StorageProvider, VllmBackend } from '../lib/backends.js'
import { serveVersionFor } from '../lib/serve-resolver.js'
import { reviewFeedbackId } from '../lib/review-feedback.js'
import {
  REVIEW_VERSIONS,
  ReviewOutputError,
  parseReactionReview,
  parseSuccessReview,
  reactionReviewMessages,
  reactionReviewSchema,
  reactionReviewSchemaName,
  reactionTargets,
  readSessionMessages,
  reviewVersionFor,
  successReviewMessages,
  successReviewSchema,
  successReviewSchemaName,
  successTargets,
  type ReviewTarget,
} from '../lib/review-tasks.js'
import type { DataFeedbackService, ModelReviewInput } from './data-feedback.js'

export interface ReviewServiceConfig {
  storage: StorageProvider
  vllm?: VllmBackend
  adapters: AdapterDefinition[]
  latestVersion: (name: string) => number | undefined
  reviews: ReviewDefinition[]
  dataFeedback: DataFeedbackService
  /** Retry cadence for pending model reviews; defaults to 60 seconds. */
  retryIntervalMs?: number
  /** Data API guard for the manual retry route. */
  authMiddleware?: MiddlewareHandler<any>
  /** Declared collections, used to route completed review batches to feedback collections (#483). */
  collections?: CollectionDefinition[]
  /** Extension-provided prompt/schema/parser implementations keyed by review task name. */
  taskImplementations?: Record<string, ReviewTaskContribution>
  /** Optional workflow observation hub; absent in unit callers and during early boot. */
  workflowMetrics?: { observe(observation: any): void | Promise<void> }
  /** Observe-only metrics sink for completed/failed/pending reviews. */
  metrics?: {
    counter(name: string, tags?: Record<string, string>, value?: number): void
    gauge(name: string, tags?: Record<string, string>, value?: number): void
  }
}

interface SessionManifest {
  id: string
  adapter_id: string
  terminal?: { kind: string; message?: string; code?: string; turn?: number }
}

interface PendingWork {
  task: string
  error: string
}

interface CompletedReview {
  id: string
  task: string
  kind: ReviewKind
  feedback_collection?: string
}

interface TargetOutcome {
  pendingWork?: PendingWork
  completed?: CompletedReview
}

declare module 'cordis' {
  interface Context { reviewService?: ReviewService }
}

function validateReviews(reviews: ReviewDefinition[]): void {
  for (const review of reviews) {
    if (review.kind !== 'success' && review.kind !== 'reaction') {
      throw new Error(`review "${review.name}": unknown kind ${String(review.kind)}`)
    }
    if (review.kind === 'reaction' && (!review.model || review.model.trim().length === 0)) {
      throw new Error(`review "${review.name}": a reaction review requires a decision model`)
    }
    for (const field of ['prompt_version', 'schema_version'] as const) {
      const value = review[field]
      if (value !== undefined && !(REVIEW_VERSIONS as readonly string[]).includes(value)) {
        throw new Error(`review "${review.name}": unsupported ${field} ${JSON.stringify(value)}; supported: ${REVIEW_VERSIONS.join(', ')}`)
      }
    }
    if (review.prompt_version !== undefined && review.schema_version !== undefined && review.prompt_version !== review.schema_version) {
      throw new Error(`review "${review.name}": prompt_version and schema_version must match`)
    }
  }
}

export class ReviewService extends Service {
  static readonly provide = 'reviewService'
  readonly app = new Hono()
  private readonly pending = new Set<Promise<unknown>>()
  private readonly inFlightSessions = new Set<string>()
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private retrying = false

  constructor(ctx: any, private cfg: ReviewServiceConfig) {
    super(ctx, 'reviewService')
    validateReviews(cfg.reviews)
    for (const [name, implementation] of Object.entries(cfg.taskImplementations ?? {})) {
      const task = cfg.reviews.find((review) => review.name === name)
      if (!task) throw new Error(`review task implementation "${name}" has no matching reviews entry`)
      if (task.kind !== implementation.kind) throw new Error(`review task implementation "${name}" has kind ${implementation.kind}, but the reviews entry is ${task.kind}`)
    }
    if (this.cfg.authMiddleware) (this.app as any).use('/v1/data/reviews/*', this.cfg.authMiddleware)
    this.app.post('/v1/data/reviews/retry', (c) => this.manualRetry(c))
    this.app.get('/v1/data/reviews/status', (c) => this.reviewStatus(c))
    if (cfg.reviews.length === 0) return
    this.ctx.on('data/stored', (payload: { kind: string; id: string }) => {
      if (payload.kind === 'session') this.enqueue(payload.id)
    })
    this.track(this.retryPending())
    void this.emitReviewGauges().catch(() => undefined)
  }

  private async reviewStatus(c: any) {
    const pending = (await this.cfg.storage.list('reviews/pending/')).filter((key) => key.endsWith('.json'))
    const failed = (await this.cfg.storage.list('reviews/failed/')).filter((key) => key.endsWith('.json'))
    const batches = (await this.cfg.storage.list('reviews/batches/')).filter((key) => key.endsWith('.json')).sort()
    return c.json({
      pending: pending.length,
      failed: failed.length,
      batches: batches.length,
      latest_batch_id: batches.at(-1)?.slice('reviews/batches/'.length, -'.json'.length) ?? null,
      retrying: this.retrying,
      pending_sessions: pending.map((key) => key.slice('reviews/pending/'.length, -'.json'.length)).sort(),
      failed_reviews: failed.map((key) => key.slice('reviews/failed/'.length, -'.json'.length)).sort(),
    }, 200)
  }

  private async emitReviewGauges(): Promise<void> {
    if (!this.cfg.metrics) return
    const pending = (await this.cfg.storage.list('reviews/pending/')).filter((key) => key.endsWith('.json'))
    const failed = (await this.cfg.storage.list('reviews/failed/')).filter((key) => key.endsWith('.json'))
    this.cfg.metrics.gauge('saip_reviews_pending', {}, pending.length)
    this.cfg.metrics.gauge('saip_reviews_failed', {}, failed.length)
    void this.cfg.workflowMetrics?.observe({
      workflow: 'feedback-rating', stage: 'review.backlog', source: 'inference',
      dimensions: { kind: 'pending' }, measures: { backlog: pending.length },
    })
  }

  private warn(message: string): void {
    process.stderr.write(`[saip-inference] WARNING: review service: ${message}\n`)
  }

  private track(task: Promise<unknown>): void {
    const tracked = task.catch((error) => this.warn((error as Error).message)).finally(() => this.pending.delete(tracked))
    this.pending.add(tracked)
  }

  private enqueue(sessionId: string): void {
    this.track(this.reviewSession(sessionId))
  }

  private async pendingSessionIds(): Promise<string[]> {
    return (await this.cfg.storage.list('reviews/pending/'))
      .filter((key) => key.endsWith('.json'))
      .map((key) => key.split('/').pop()!.replace(/\.json$/, ''))
  }

  /** Operator-triggered retry for pending review markers. Returns before model calls finish. */
  private async manualRetry(c: any) {
    if (this.cfg.reviews.length === 0) {
      return c.json({ error: { code: 'reviews_disabled', message: 'no review tasks are configured' } }, 409)
    }
    const pending = await this.pendingSessionIds()
    if (pending.length === 0) return c.json({ pending: 0, triggered: false })
    if (this.retrying) return c.json({ pending: pending.length, triggered: false, retrying: true }, 202)
    this.track(this.retryPending())
    return c.json({ pending: pending.length, triggered: true }, 202)
  }

  /** Wait for currently queued review work (used by tests and graceful shutdown). */
  async flush(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending])
  }

  /**
   * Retry sessions whose marker says at least one review could not reach its model. Retrying
   * recomputes targets and skips complete/failed identities, so no duplicate feedback is written.
   */
  async retryPending(): Promise<void> {
    if (this.cfg.reviews.length === 0 || this.retrying) return
    this.retrying = true
    try {
      const keys = (await this.cfg.storage.list('reviews/pending/')).filter((key) => key.endsWith('.json'))
      for (const key of keys) {
        let sessionId: string | undefined
        try {
          const raw = await this.cfg.storage.get(key)
          const parsed = raw ? JSON.parse(raw) : undefined
          if (typeof parsed?.session_id === 'string') sessionId = parsed.session_id
        } catch { /* a corrupt marker still names its session in the filename */ }
        if (!sessionId) sessionId = key.split('/').pop()?.replace(/\.json$/, '')
        if (sessionId) await this.reviewSession(sessionId)
      }
    } finally {
      this.retrying = false
    }
    await this.refreshRetryTimer()
  }

  /** Review one imported session immediately. Safe to call again: existing review identities are skipped. */
  async reviewSession(sessionId: string): Promise<void> {
    if (this.cfg.reviews.length === 0 || this.inFlightSessions.has(sessionId)) return
    this.inFlightSessions.add(sessionId)
    try {
      const manifestRaw = await this.cfg.storage.get(`sessions/${sessionId}/manifest.json`)
      if (!manifestRaw) {
        await this.removePending(sessionId)
        return
      }
      let manifest: SessionManifest
      try { manifest = JSON.parse(manifestRaw) as SessionManifest } catch {
        await this.removePending(sessionId)
        return
      }
      // A partial or errored transcript is not a complete turn boundary. Absent terminal state is
      // preserved as "older record / no signal" and still reviewed.
      if (manifest.terminal && manifest.terminal.kind !== 'completed') {
        await this.removePending(sessionId)
        return
      }
      const conversation = await this.cfg.storage.get(`sessions/${sessionId}/conversation.jsonl`)
      const messages = readSessionMessages(conversation ?? '', sessionId)
      const pendingWork: PendingWork[] = []
      const completed: CompletedReview[] = []
      for (const task of this.cfg.reviews) {
        const targets = task.kind === 'success' ? successTargets(messages) : reactionTargets(messages)
        for (const target of targets) {
          const outcome = await this.runTarget(sessionId, manifest, task, target)
          if (outcome?.pendingWork) pendingWork.push(outcome.pendingWork)
          if (outcome?.completed) completed.push(outcome.completed)
        }
      }
      if (completed.length > 0) await this.writeReviewBatch(sessionId, completed)
      if (pendingWork.length > 0) {
        await this.writePending(sessionId, pendingWork)
      } else {
        await this.removePending(sessionId)
      }
      await this.refreshRetryTimer()
    } finally {
      this.inFlightSessions.delete(sessionId)
    }
  }

  private async runTarget(
    sessionId: string,
    manifest: SessionManifest,
    task: ReviewDefinition,
    target: ReviewTarget,
  ): Promise<TargetOutcome | undefined> {
    const requested = task.kind === 'success'
      ? (task.model && task.model !== 'producer' ? task.model : manifest.adapter_id)
      : task.model
    const custom = this.cfg.taskImplementations?.[task.name]
    const builtinVersion = reviewVersionFor(task)
    const version = custom ? (custom.version ?? task.prompt_version ?? 'custom') : builtinVersion
    const promptVersion = version
    const schemaVersion = version
    if (!requested) return { pendingWork: { task: task.name, error: 'session has no producing model and review task names no model' } }
    const reviewerModel = task.kind === 'success' && (!task.model || task.model === 'producer')
      ? 'producer'
      : requested

    let serveId: string
    try {
      serveId = serveVersionFor(requested, this.cfg.adapters, this.cfg.latestVersion)
    } catch (error) {
      return { pendingWork: { task: task.name, error: (error as Error).message } }
    }
    const provenance: ReviewerProvenance = {
      model: reviewerModel,
      resolved_model: serveId,
      task: task.name,
      prompt_version: promptVersion,
      schema_version: schemaVersion,
    }
    const id = reviewFeedbackId({
      session_id: sessionId,
      message_id: target.target.id,
      message_index: target.target.index,
      review_kind: task.kind,
      reviewer: provenance,
    })
    if (await this.cfg.storage.exists(`feedback/${id}.json`)
      || await this.cfg.storage.exists(`reviews/failed/${id}.json`)) return undefined
    if (!this.cfg.vllm) return { pendingWork: { task: task.name, error: `no model backend available for ${serveId}` } }

    const messages = custom
      ? custom.prompt({
          task: { name: task.name, kind: task.kind as 'success' | 'reaction' },
          sessionId,
          target: { ...(target.target.id !== undefined ? { id: target.target.id } : {}), index: target.target.index, content: target.target.content ?? '' },
          transcript: target.transcript.map((message) => ({ role: message.role, content: message.content ?? '' })),
          ...(target.human ? { human: { role: target.human.role, content: target.human.content ?? '' } } : {}),
          evidenceIds: target.evidenceIds,
        })
      : task.kind === 'success'
        ? successReviewMessages(task, target)
        : reactionReviewMessages(task, target)
    const schema = custom
      ? custom.responseSchema.schema
      : task.kind === 'success' ? successReviewSchema(builtinVersion) : reactionReviewSchema(builtinVersion)
    const schemaName = custom
      ? custom.responseSchema.name
      : task.kind === 'success' ? successReviewSchemaName(builtinVersion) : reactionReviewSchemaName(builtinVersion)
    let raw: string
    try {
      const response = await this.cfg.vllm.chat({
        model: serveId,
        messages,
        temperature: 0,
        max_tokens: 1024,
        chat_template_kwargs: { enable_thinking: false },
        response_format: {
          type: 'json_schema',
          json_schema: { name: schemaName, strict: true, schema },
        },
      })
      const content = response.choices?.[0]?.message?.content
      if (typeof content !== 'string') {
        throw new ReviewOutputError('reviewer returned no text content')
      }
      raw = content
    } catch (error) {
      if (error instanceof ReviewOutputError) {
        await this.writeFailed(id, sessionId, task, target, provenance, error.message, error.raw)
        return undefined
      }
      return { pendingWork: { task: task.name, error: (error as Error).message } }
    }

    let reviewInput: ModelReviewInput
    try {
      if (custom) {
        const parsed = custom.parse(raw)
        if (task.kind === 'success') {
          if (typeof parsed.success !== 'boolean' || typeof parsed.strengths !== 'string' || typeof parsed.guidance !== 'string') {
            throw new ReviewOutputError('custom success review must return boolean success and string strengths/guidance', raw)
          }
          reviewInput = {
            session_id: sessionId,
            message_id: target.target.id,
            message_index: target.target.index,
            review_kind: 'success',
            success: parsed.success,
            strengths: parsed.strengths,
            guidance: parsed.guidance,
            ...(typeof parsed.improved_response === 'string' ? { improved_response: parsed.improved_response } : {}),
            evidence_message_ids: target.evidenceIds,
            reviewer: provenance,
          }
        } else {
          if (typeof parsed.rating !== 'number' || !Number.isFinite(parsed.rating) || parsed.rating < -5 || parsed.rating > 5) {
            throw new ReviewOutputError('custom reaction review must return a rating within [-5, 5]', raw)
          }
          reviewInput = {
            session_id: sessionId,
            message_id: target.target.id,
            message_index: target.target.index,
            review_kind: 'reaction',
            rating: parsed.rating,
            ...(typeof parsed.guidance === 'string' ? { guidance: parsed.guidance } : {}),
            ...(typeof parsed.improved_response === 'string' ? { improved_response: parsed.improved_response } : {}),
            evidence_message_ids: target.evidenceIds,
            reviewer: provenance,
          }
        }
      } else if (task.kind === 'success') {
        const parsed = parseSuccessReview(raw, builtinVersion)
        reviewInput = {
          session_id: sessionId,
          message_id: target.target.id,
          message_index: target.target.index,
          review_kind: 'success',
          success: parsed.success,
          strengths: parsed.strengths,
          guidance: parsed.guidance,
          ...(parsed.improved_response !== undefined ? { improved_response: parsed.improved_response } : {}),
          evidence_message_ids: target.evidenceIds,
          reviewer: provenance,
        }
      } else {
        const parsed = parseReactionReview(raw, builtinVersion)
        reviewInput = {
          session_id: sessionId,
          message_id: target.target.id,
          message_index: target.target.index,
          review_kind: 'reaction',
          rating: parsed.rating,
          ...(parsed.guidance !== undefined ? { guidance: parsed.guidance } : {}),
          ...(parsed.improved_response !== undefined ? { improved_response: parsed.improved_response } : {}),
          evidence_message_ids: target.evidenceIds,
          reviewer: provenance,
        }
      }
    } catch (error) {
      await this.writeFailed(id, sessionId, task, target, provenance, (error as Error).message, raw)
      return undefined
    }

    try {
      await this.cfg.dataFeedback.storeModelReview(reviewInput)
      this.cfg.metrics?.counter('saip_review_outcomes_total', { kind: task.kind, status: 'complete' })
      void this.cfg.workflowMetrics?.observe({
        workflow: 'feedback-rating', stage: 'review.completed', source: 'inference', outcome: 'succeeded',
        dimensions: { kind: task.kind, status: 'complete', source: 'model-review', rating_bucket: 'unknown' },
        measures: { attempts: 1, records: 1 },
      })
    } catch (error) {
      await this.writeFailed(id, sessionId, task, target, provenance, (error as Error).message, raw)
      return undefined
    }
    return {
      completed: {
        id, task: task.name, kind: task.kind,
        ...(task.feedback_collection ? { feedback_collection: task.feedback_collection } : {}),
      },
    }
  }

  /**
   * Persist one durable record per completed review batch and mark its feedback collections dirty
   * once (#483). Per-record model-review feedback no longer marks collections dirty; this batch
   * signal is what the profile orchestrator consumes.
   */
  private async writeReviewBatch(sessionId: string, reviews: CompletedReview[]): Promise<void> {
    const ids = reviews.map((review) => review.id).sort()
    const id = `rb-${Date.now().toString(36)}-${createHash('sha256').update(`${sessionId}:${ids.join(',')}`).digest('hex').slice(0, 12)}`
    const completedAt = new Date().toISOString()
    const record = { id, session_id: sessionId, completed_at: completedAt, reviews }
    await this.cfg.storage.put(`reviews/batches/${id}.json`, JSON.stringify(record, null, 2))
    const configured = (this.cfg.collections ?? []).filter((collection) => collection.kind === 'feedback' && !collection.evaluation)
    const targetedNames = new Set(reviews.map((review) => review.feedback_collection).filter((name): name is string => typeof name === 'string'))
    const targets = targetedNames.size > 0
      ? configured.filter((collection) => targetedNames.has(collection.name))
      : configured
    for (const collection of targets) {
      const updated = await updateCollectionInputSnapshot(this.cfg.storage, {
        collection: collection.name, kind: collection.kind, reason: 'review_batch', event_id: id, batch_id: id,
      })
      await markCollectionDirty(this.cfg.storage, {
        collection: collection.name, kind: collection.kind, reason: 'review_batch',
        snapshot_id: updated.snapshot.id, batch_id: id,
      })
    }
  }

  private async writeFailed(
    id: string,
    sessionId: string,
    task: ReviewDefinition,
    target: ReviewTarget,
    provenance: ReviewerProvenance,
    error: string,
    raw?: string,
  ): Promise<void> {
    const artifact = {
      id,
      session_id: sessionId,
      message_id: target.target.id,
      message_index: target.target.index,
      review_kind: task.kind,
      task: task.name,
      reviewer: provenance,
      evidence_message_ids: target.evidenceIds,
      error,
      ...(raw !== undefined ? { raw: raw.length > 2000 ? `${raw.slice(0, 2000)}\u2026` : raw } : {}),
      failed_at: new Date().toISOString(),
    }
    await this.cfg.storage.put(`reviews/failed/${id}.json`, JSON.stringify(artifact, null, 2))
    this.cfg.metrics?.counter('saip_review_outcomes_total', { kind: task.kind, status: 'failed' })
    void this.cfg.workflowMetrics?.observe({
      workflow: 'feedback-rating', stage: 'review.failed', source: 'inference', outcome: 'failed',
      dimensions: { kind: task.kind, status: 'failed' }, measures: { attempts: 1 },
    })
    void this.emitReviewGauges().catch(() => undefined)
  }

  private async writePending(sessionId: string, work: PendingWork[]): Promise<void> {
    const tasks = [...new Set(work.map((item) => item.task))]
    const lastError = work[work.length - 1]?.error ?? 'reviewer unavailable'
    await this.cfg.storage.put(
      `reviews/pending/${sessionId}.json`,
      JSON.stringify({
        session_id: sessionId,
        tasks,
        last_error: lastError,
        updated_at: new Date().toISOString(),
      }, null, 2),
    )
    this.scheduleRetry()
    void this.emitReviewGauges().catch(() => undefined)
  }

  private async removePending(sessionId: string): Promise<void> {
    await this.cfg.storage.delete(`reviews/pending/${sessionId}.json`)
    void this.emitReviewGauges().catch(() => undefined)
  }

  private scheduleRetry(): void {
    if (this.retryTimer) return
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      this.track(this.retryPending())
    }, this.cfg.retryIntervalMs ?? 60_000)
    this.retryTimer.unref?.()
  }

  private async refreshRetryTimer(): Promise<void> {
    const pending = (await this.cfg.storage.list('reviews/pending/')).filter((key) => key.endsWith('.json'))
    if (pending.length === 0) {
      if (this.retryTimer) clearTimeout(this.retryTimer)
      this.retryTimer = undefined
      return
    }
    this.scheduleRetry()
  }
}
