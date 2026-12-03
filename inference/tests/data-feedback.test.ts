import { describe, it, expect } from 'vitest'
import { fileURLToPath } from 'node:url'
import { MemoryStorage } from '../src/lib/backends.js'
import { bootAuthed } from './helpers/authed.js'

const repoConfig = fileURLToPath(new URL('../../saip.yaml', import.meta.url))

async function boot() {
  const { ctx, storage, app } = await bootAuthed()
  void ctx
  return { app, storage }
}

describe('Data API feedback', () => {
  it('POST stores valid feedback within reward_range; GET lists + filters', async () => {
    const { app } = await boot()
    const res = await app.request('/v1/data/feedback', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'sess-1', reward: 2, confidence: 0.9, feedback_text: 'good' }),
    })
    expect(res.status).toBe(201)
    const created = await res.json()
    expect(created.reward).toBe(2)

    const list = await (await app.request('/v1/data/feedback?session_id=sess-1')).json()
    expect(list.entries.length).toBe(1)
    expect(list.entries[0].reward).toBe(2)
  })

  it('rejects a reward outside reward_range [-3,3] with 422 and stores nothing', async () => {
    const { app, storage } = await boot()
    const res = await app.request('/v1/data/feedback', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'sess-x', reward: 5 }),
    })
    expect(res.status).toBe(422)
    expect(await storage.list('feedback/')).toHaveLength(0)
  })
})

/**
 * #299: a human arrow and a model self-rating must not be the same kind of fact.
 *
 * The operator's design (see #294) runs **two model invocations** at each turn boundary ending in a human
 * consequence — one to score the assistant turn on −5..+5 through `/v1/systemone/completions`, one to turn
 * that score plus the following user message into guidance. Those records and the ↑/↓ verdicts a human
 * clicks in dsh both land in `feedback/`. If nothing distinguishes them, `weighted_kto` weights a model
 * grading its own answer exactly like a user who approved it — the same conflation this repo keeps
 * correcting (#233's silent base weights, #244's inert compiler): the data is there, the meaning isn't.
 */
describe('feedback provenance and approval (#299)', () => {
  const post = (app: any, body: unknown) => app.request('/v1/data/feedback', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })

  it('accepts a systemone record with an approval in range and returns its fields', async () => {
    const { app } = await boot()
    const res = await post(app, {
      session_id: 'sess-1', message_id: 'a-1', pair_message_id: 'u-2', reward: 0,
      source: 'systemone', approval: -4, feedback_text: 'The turn ignored the failing import.',
    })
    // A Response body is single-use: the first version of this case read it twice and failed with
    // "Body is unusable", which is my test's bug, not the route's.
    const status = res.status
    const rec = await res.json()
    expect(status, JSON.stringify(rec)).toBe(201)
    expect(rec.source).toBe('systemone')
    expect(rec.approval).toBe(-4)
    expect(rec.pair_message_id).toBe('u-2')
  })

  it('rejects an approval outside -5..5', async () => {
    const { app } = await boot()
    const res = await post(app, { session_id: 'sess-1', message_id: 'a-1', reward: 0, source: 'systemone', approval: 9 })
    expect(res.status).toBe(400)
    expect((await res.json()).error.message).toMatch(/-5.*5|approval/)
  })

  it('rejects an unknown source rather than defaulting it', async () => {
    // Defaulting an unrecognised source to 'human' would launder model ratings into user approvals.
    const { app } = await boot()
    const res = await post(app, { session_id: 'sess-1', message_id: 'a-1', reward: 1, source: 'anonymous-bot' })
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('invalid_request')
  })

  it('treats a record with no source as human, and says so in the response', async () => {
    /**
     * Back-compat, stated rather than assumed: the bridge and every existing test post without `source`,
     * and stored records predate the field. Absent ⇒ 'human' is the documented reading, and echoing it
     * makes the inference visible instead of leaving it to a reader who guesses.
     */
    const { app } = await boot()
    const res = await post(app, { session_id: 'sess-1', message_id: 'a-1', reward: 3 })
    expect(res.status).toBe(201)
    expect((await res.json()).source).toBe('human')
  })

  it('lists both kinds side by side and filters by source', async () => {
    const { app } = await boot()
    await post(app, { session_id: 'sess-9', message_id: 'a-1', reward: 3 })
    await post(app, { session_id: 'sess-9', message_id: 'a-1', reward: 0, source: 'systemone', approval: 5 })
    const all = await (await app.request('/v1/data/feedback?session_id=sess-9')).json()
    expect(all.entries.length).toBe(2)
    const model = await (await app.request('/v1/data/feedback?session_id=sess-9&source=systemone')).json()
    expect(model.entries.length).toBe(1)
    expect(model.entries[0].source).toBe('systemone')
  })
})
