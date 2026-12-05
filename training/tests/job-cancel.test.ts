/**
 * #355 — the cancel path: queued jobs must be stoppable, and cancellation must be a terminal state the
 * claim loop respects.
 *
 * Filed from a live incident: two jobs deferred by a misconfigured VRAM gate sat `queued` for hours and
 * were then claimed and PROMOTED by the next gateway that happened to start — `preference@8` and
 * `general@5` exist because nothing could stop them. "Queued means queued" is correct mechanics and
 * unusable operations: an operator who queued a job, changed their mind, or deferred it by accident had
 * no way out, and no CLI to even see the queue.
 *
 * Boot pattern copied from job-routes-auth.test.ts deliberately: the assembled app, not the middleware,
 * because the auth mount pattern is itself part of what must not regress (a sub-route outside the mount
 * would be an anonymous mutation endpoint).
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { Context } from 'cordis'
import { MemoryStorage, BearerTokenAuth } from '@saip/shared'
import { seededStore } from './helpers/corpus.js'
import { LearningApiService } from '../src/plugins/learning-api.js'
import { createMiddleware } from 'hono/factory'

const adapters = [
  { name: 'coding', scope: 'global' as const, trainable: true, training: { strategy: 'corrective_sft', data_scopes: ['sessions', 'feedback'] } },
]

class FakeSecrets {
  constructor(private map: Record<string, string>) {}
  async get(n: string) { return this.map[n] }
  async require(n: string) { const v = this.map[n]; if (!v) throw new Error(`missing ${n}`); return v }
}

function authMiddleware(token: string) {
  const provider = new BearerTokenAuth([{ caller: 'alice', token_secret: 'SAIP_TOKEN_ALICE' }], new FakeSecrets({ SAIP_TOKEN_ALICE: token }) as never)
  return createMiddleware(async (c: any, next: any) => {
    const principal = await provider.verifyApi({ headers: { authorization: c.req.header('authorization') ?? '' } })
    if (!principal) return c.json({ error: { message: 'authentication required', code: 'unauthorized' } }, 401)
    c.set('principal', principal)
    await next()
  })
}

const TOKEN = 'cancel-test-token'
let app: any
let storage: MemoryStorage
let store: any

const authed = (path: string, init: Record<string, unknown> = {}) => app.request(path, {
  ...init, headers: { authorization: `Bearer ${TOKEN}`, ...(init.headers as object | undefined) },
})

const queue = async (over: Record<string, unknown> = {}) => {
  const res = await authed('/v1/learning/jobs', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ adapter: 'coding', caller: 'alice', ...over }),
  })
  const body = await res.json().catch(() => null)
  expect(res.status, JSON.stringify(body)).toBe(202)
  return body.id as string
}

beforeEach(async () => {
  storage = await seededStore()
  const ctx = new Context()
  await ctx.plugin(LearningApiService, {
    adapters, registeredStrategies: ['corrective_sft'], storage, authMiddleware: authMiddleware(TOKEN),
  })
  app = (ctx as any).learningApi.app
  store = (ctx as any).learningApi.store
})

describe('POST /v1/learning/jobs/:id/cancel (#355)', () => {
  it('cancels a queued job: terminal status, history entry, index updated', async () => {
    const id = await queue()
    const res = await authed(`/v1/learning/jobs/${id}/cancel`, { method: 'POST' })
    const body = await res.json().catch(() => null)
    expect(res.status, JSON.stringify(body)).toBe(200)
    expect(body.status).toBe('cancelled')
    const rec = await store.get(id)
    expect(rec.status).toBe('cancelled')
    const last = rec.history.at(-1)
    expect(last.status).toBe('cancelled')
    expect(String(last.detail ?? ''), 'the history entry must say why and by whom').toMatch(/cancel/i)
    // The index summary drives nextQueued's hint and the list endpoint — both must see the terminal state.
    const idx = JSON.parse((await storage.get('jobs/_index.json'))!)
    expect(idx.jobs[id].status).toBe('cancelled')
  })

  it('refuses a running job: killing the exec would leave the record lying (#335)', async () => {
    const id = await queue()
    await store.transition(id, 'running')
    const res = await authed(`/v1/learning/jobs/${id}/cancel`, { method: 'POST' })
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('cannot_cancel_running')
    expect((await store.get(id)).status, 'the running job was mutated by a refused cancel').toBe('running')
  })

  it('is a named no-op on terminal states, including cancel-twice', async () => {
    const id = await queue()
    await authed(`/v1/learning/jobs/${id}/cancel`, { method: 'POST' })
    const again = await authed(`/v1/learning/jobs/${id}/cancel`, { method: 'POST' })
    expect(again.status).toBe(409)
    expect((await again.json()).error.code).toBe('already_terminal')
    const rec = await store.get(id)
    expect(rec.history.filter((h: any) => h.status === 'cancelled').length, 'a second cancel appended history').toBe(1)
  })

  it('404s on an unknown id, and requires auth like every mutation on this API', async () => {
    const missing = await authed('/v1/learning/jobs/train-nope/cancel', { method: 'POST' })
    expect(missing.status).toBe(404)
    const anon = await app.request(`/v1/learning/jobs/x/cancel`, { method: 'POST' })
    expect(anon.status, 'an anonymous cancel got through — the auth mount does not cover the sub-path').toBe(401)
  })

  it('the claim loop never picks a cancelled job, even when the index is stale', async () => {
    const a = await queue()
    const b = await queue()
    await authed(`/v1/learning/jobs/${a}/cancel`, { method: 'POST' })
    const next = await store.nextQueued()
    expect(next?.id, 'the cancelled job was claimable').toBe(b)

    // Stale-index case: record cancelled, index still says queued (the crash window nextQueued's scan
    // exists for). Confirmation-read must reject it, not claim it.
    const idx = JSON.parse((await storage.get('jobs/_index.json'))!)
    idx.jobs[a].status = 'queued'
    await storage.put('jobs/_index.json', JSON.stringify(idx))
    await store.transition(b, 'succeeded')
    const none = await store.nextQueued({ forceScan: true })
    expect(none, 'a cancelled job was claimed through a stale index entry').toBeUndefined()
  })
})
