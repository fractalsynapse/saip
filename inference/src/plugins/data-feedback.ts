/**
 * data-feedback — Data API feedback/reward ingestion for weighted KTO. Validates
 * reward against the configured training.weighted_kto.reward_range, stores each
 * record under feedback/<id>.json, and maintains feedback/_index.json.
 */

import { Service } from 'cordis'
import type { FeedbackRecord } from '@saip/shared'
import { Hono } from 'hono'
import type { MiddlewareHandler } from 'hono'
import type { StorageProvider } from '../lib/backends.js'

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
    const { session_id, message_id, reward, confidence, dimensions, feedback_text,
      source, approval, pair_message_id } = body ?? {}
    if (!session_id || typeof reward !== 'number') {
      return c.json({ error: { message: 'session_id and numeric reward required', code: 'invalid_request' } }, 400)
    }
    const [min, max] = this.cfg.rewardRange ?? [-3, 3]
    if (reward < min || reward > max) {
      return c.json({ error: { message: `reward must be within [${min}, ${max}]`, code: 'reward_out_of_range' } }, 422)
    }
    // Provenance and approval validation (#299). An unrecognised `source` is refused rather than defaulted:
    // silently coercing it to 'human' would launder model self-ratings into user approvals, which is the
    // exact conflation this field exists to prevent.
    if (source !== undefined && source !== 'human' && source !== 'systemone') {
      return c.json({ error: { message: `source must be 'human' or 'systemone', got ${JSON.stringify(source)}`, code: 'invalid_request' } }, 400)
    }
    const resolvedSource = source ?? 'human'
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
    const entry: FeedbackEntry = { id, session_id, message_id, reward, confidence, dimensions, feedback_text,
      source: resolvedSource, ...(approval !== undefined ? { approval } : {}),
      ...(pair_message_id ? { pair_message_id } : {}), created_at: new Date().toISOString() }
    await this.cfg.storage.put(`feedback/${id}.json`, JSON.stringify(entry, null, 2))
    const idx = await this.readIndex(); idx.records[id] = entry; await this.writeIndex(idx)
    this.ctx.emit('data/stored', { kind: 'feedback', id })
    return c.json(entry, 201)
  }

  private async list(c: any) {
    const sessionId = c.req.query('session_id')
    const minR = c.req.query('min_reward'), maxR = c.req.query('max_reward')
    const limit = Number(c.req.query('limit') ?? 50), offset = Number(c.req.query('offset') ?? 0)
    const idx = await this.readIndex()
    let entries = Object.values(idx.records)
    if (sessionId) entries = entries.filter((e) => e.session_id === sessionId)
    if (minR != null) entries = entries.filter((e) => e.reward >= Number(minR))
    if (maxR != null) entries = entries.filter((e) => e.reward <= Number(maxR))
    // #299: a caller must be able to ask for one provenance. Pre-existing records carry no `source`, so
    // the filter treats absent as 'human' — the same reading the write path applies, not a second rule.
    const srcFilter = c.req.query('source')
    if (srcFilter) entries = entries.filter((e) => (e.source ?? 'human') === srcFilter)
    return c.json({ entries: entries.slice(offset, offset + limit), total: entries.length, limit, offset })
  }
}
