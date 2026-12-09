/**
 * data-sessions — Data API session-history ingestion. Stores uploaded agent
 * conversations under sessions/<id>/ (conversation.jsonl + manifest) so the
 * training gateway can read them for corrective SFT / KTO. Distinct from the
 * session-collector, which records inference-gateway-generated chats.
 */

import { Service } from 'cordis'
import { Hono } from 'hono'
import type { MiddlewareHandler } from 'hono'
import type { StorageProvider } from '../lib/backends.js'
import type { Message } from '../lib/config.js'

/**
 * Session ingestion config.
 *
 * `authMiddleware` gates the whole `/v1/data/sessions` subtree. It is optional only so unit tests can
 * exercise the handler logic directly; `createApp()` always supplies one, because these records are the
 * training corpus and an open write path is an open poisoning path.
 */
export interface DataSessionsConfig {
  storage: StorageProvider
  authMiddleware?: MiddlewareHandler<any>
}
interface SessionEntry {
  id: string
  caller: string
  adapter_id: string
  started_at: string
  message_count: number
  artifact_count: number
  /**
   * Terminal state of the harness run that produced this transcript (#329). `kind: 'error'` means the
   * archive is PARTIAL — the model's last turn never settled — so a verdict attached to it describes work
   * that did not finish. Optional because records written before this field exist, and because an archive
   * with no `turn/end` event carries no state to record.
   */
  terminal?: { kind: string; message?: string; code?: string; turn?: number }
}

declare module 'cordis' {
  interface Context { dataSessions?: DataSessionsService }
}

export class DataSessionsService extends Service {
  static readonly provide = 'dataSessions'
  readonly app = new Hono()
  private counter = 0

  constructor(ctx: any, private cfg: DataSessionsConfig) {
    super(ctx, 'dataSessions')
    // Guard the subtree, not the exact path (same lesson as #197a: Hono's exact-path `use()`
    // leaves deeper routes open). These records are what a training job reads.
    if (this.cfg.authMiddleware) (this.app as any).use('/v1/data/sessions/*', this.cfg.authMiddleware)
    this.app.post('/v1/data/sessions', (c) => this.create(c))
    this.app.get('/v1/data/sessions', (c) => this.list(c))
    this.app.get('/v1/data/sessions/:id', (c) => this.getOne(c))
  }

  private async readIndex(): Promise<{ sessions: Record<string, SessionEntry> }> {
    try { const raw = await this.cfg.storage.get('sessions/_index.json'); if (raw) return JSON.parse(raw) } catch {}
    return { sessions: {} }
  }
  private async writeIndex(idx: { sessions: Record<string, SessionEntry> }) { await this.cfg.storage.put('sessions/_index.json', JSON.stringify(idx, null, 2)) }

  private async create(c: any) {
    let body: any
    try { body = await c.req.json() } catch { return c.json({ error: { message: 'invalid JSON', code: 'invalid_request' } }, 400) }
    const { caller, adapter_id, messages, session_id, terminal } = body ?? {}
    if (!caller || !adapter_id || !Array.isArray(messages)) {
      return c.json({ error: { message: 'caller, adapter_id, messages required', code: 'invalid_request' } }, 400)
    }
    // #303: a verdict clicked inside an open dsh chat is written *before* the bridge exports the session,
    // so the caller must be able to name it — otherwise the feedback row belongs to an id nothing creates
    // and corrective_sft resolves an empty scope. A key here becomes an object path in storage, so path
    // characters and length are refused outright rather than sanitised: silently rewriting an id would
    // break the join just as reliably as rejecting it, and less visibly.
    let id: string
    // An explicit empty string is a caller bug, not an omission: treating it as absent would hand back a
    // generated id the caller believes it supplied, and its verdicts would be orphaned by a different id.
    if (session_id === undefined || session_id === null) {
      id = `sess-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${String(++this.counter).padStart(3, '0')}`
    } else {
      if (typeof session_id !== 'string' || session_id.length > 128 || !/^[A-Za-z0-9_.:-]+$/.test(session_id)) {
        return c.json({ error: { message: 'session_id must be a non-empty string of [A-Za-z0-9_.:-] up to 128 chars, without path separators', code: 'invalid_request' } }, 400)
      }
      const idx = await this.readIndex()
      if (idx.sessions[session_id]) {
        // Overwriting a session would orphan the feedback and transcripts already stored under it.
        return c.json({ error: { message: `session ${session_id} already exists`, code: 'session_exists' } }, 409)
      }
      id = session_id
    }
    // #329: a session whose harness run ended in ERROR produced a PARTIAL transcript. Storing the terminal
    // state on the record — rather than letting `terminal` be accepted and dropped, which is #230's exact
    // defect — keeps the bucket honest and lets a later job or a human exclude it. Absent means an older
    // record or a session the bridge saw complete; the reader must not invent a third meaning.
    const entry: SessionEntry = {
      id, caller, adapter_id, started_at: new Date().toISOString(),
      message_count: messages.length, artifact_count: 0,
      ...(terminal && typeof terminal === 'object'
        ? { terminal: terminal as SessionEntry['terminal'] }
        : {}),
    }
    const conversation = (messages as Message[]).map((m) => JSON.stringify(m)).join('\n') + '\n'
    await this.cfg.storage.put(`sessions/${id}/conversation.jsonl`, conversation)
    await this.cfg.storage.put(`sessions/${id}/manifest.json`, JSON.stringify(entry, null, 2))
    const idx = await this.readIndex(); idx.sessions[id] = entry; await this.writeIndex(idx)
    this.ctx.emit('data/stored', { kind: 'session', id })
    return c.json(entry, 201)
  }

  private async list(c: any) {
    const limit = Number(c.req.query('limit') ?? 50), offset = Number(c.req.query('offset') ?? 0)
    const idx = await this.readIndex(); const entries = Object.values(idx.sessions)
    return c.json({ entries: entries.slice(offset, offset + limit), total: entries.length, limit, offset })
  }

  private async getOne(c: any) {
    const id = c.req.param('id'); const idx = await this.readIndex()
    if (!idx.sessions[id]) return c.json({ error: { message: 'not found', code: 'not_found' } }, 404)
    return c.json(idx.sessions[id])
  }
}
