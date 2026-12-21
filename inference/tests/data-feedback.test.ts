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

describe('model-review feedback (#422)', () => {
  const post = (app: any, body: unknown) => app.request('/v1/data/feedback', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  const reviewer = {
    model: 'producer',
    resolved_model: 'coding@000001',
    task: 'success-review',
    prompt_version: 'v1',
    schema_version: 'v1',
  }
  const successReview = (overrides: Record<string, unknown> = {}) => ({
    session_id: 'sess-review-1',
    message_id: 'a-1',
    source: 'model-review',
    review_kind: 'success',
    success: true,
    strengths: 'Identified the failing import and fixed the cause.',
    guidance: 'State the verification step before claiming completion.',
    evidence_message_ids: ['u-1', 'a-1'],
    reviewer,
    ...overrides,
  })
  const reactionReview = (overrides: Record<string, unknown> = {}) => ({
    session_id: 'sess-review-2',
    message_id: 'a-1',
    source: 'model-review',
    review_kind: 'reaction',
    rating: -4,
    evidence_message_ids: ['a-1', 'u-2'],
    reviewer: {
      model: 'decision@latest',
      resolved_model: 'decision@000005',
      task: 'reaction-rating',
      prompt_version: 'v1',
      schema_version: 'v1',
    },
    ...overrides,
  })

  it('stores a success review with provenance and no reward, then returns the same record for a retry', async () => {
    const { app, storage } = await boot()
    const first = await post(app, successReview())
    expect(first.status).toBe(201)
    const created = await first.json()
    expect(created.id).toMatch(/^rev-[0-9a-f]{32}$/)
    expect(created).toMatchObject({
      source: 'model-review',
      review_kind: 'success',
      success: true,
      strengths: 'Identified the failing import and fixed the cause.',
      guidance: 'State the verification step before claiming completion.',
      evidence_message_ids: ['u-1', 'a-1'],
    })
    expect(created.reward).toBeUndefined()
    expect(created.approval).toBeUndefined()
    expect(created.reviewer).toMatchObject(reviewer)

    const retry = await post(app, successReview())
    expect(retry.status).toBe(200)
    const duplicate = await retry.json()
    expect(duplicate.id).toBe(created.id)
    expect(duplicate.duplicate).toBe(true)
    const stored = (await storage.list('feedback/')).filter((k) => k.endsWith('.json') && !k.endsWith('_index.json'))
    expect(stored).toHaveLength(1)
  })

  it('gives a new id when the reviewer version or prompt version changes', async () => {
    const { app } = await boot()
    const first = await (await post(app, successReview())).json()
    const changed = await post(app, successReview({ reviewer: { ...reviewer, resolved_model: 'coding@000002' } }))
    expect(changed.status).toBe(201)
    const newer = await changed.json()
    expect(newer.id).not.toBe(first.id)
    const prompt = await post(app, successReview({ reviewer: { ...reviewer, prompt_version: 'v2' } }))
    expect(prompt.status).toBe(201)
    expect((await prompt.json()).id).not.toBe(first.id)
  })

  it('stores a reaction rating and lists model-review records by source and kind', async () => {
    const { app } = await boot()
    await post(app, successReview())
    await post(app, reactionReview())
    const all = await (await app.request('/v1/data/feedback?session_id=sess-review-2&source=model-review')).json()
    expect(all.entries).toHaveLength(1)
    expect(all.entries[0]).toMatchObject({ review_kind: 'reaction', rating: -4, source: 'model-review' })
    expect(all.entries[0].reward).toBeUndefined()
    const byKind = await (await app.request('/v1/data/feedback?source=model-review&review_kind=reaction')).json()
    expect(byKind.entries).toHaveLength(1)
    const filteredOut = await (await app.request('/v1/data/feedback?min_reward=0')).json()
    expect(filteredOut.entries).toHaveLength(0)
  })

  it('allows message_index when a session message has no id', async () => {
    const { app } = await boot()
    const res = await post(app, reactionReview({ message_id: undefined, message_index: 3 }))
    expect(res.status).toBe(201)
    const rec = await res.json()
    expect(rec.message_index).toBe(3)
    expect(rec.message_id).toBeUndefined()
  })

  it('rejects reward, approval and review-kind mismatches on model-review records', async () => {
    const { app } = await boot()
    const withReward = await post(app, successReview({ reward: 1 }))
    expect(withReward.status).toBe(400)
    const withApproval = await post(app, reactionReview({ approval: 2 }))
    expect(withApproval.status).toBe(400)
    const badRating = await post(app, reactionReview({ rating: 6 }))
    expect(badRating.status).toBe(400)
    const missingRating = await post(app, reactionReview({ rating: undefined }))
    expect(missingRating.status).toBe(400)
    const successWithRating = await post(app, successReview({ rating: 3 }))
    expect(successWithRating.status).toBe(400)
    const reactionWithSuccess = await post(app, reactionReview({ success: true }))
    expect(reactionWithSuccess.status).toBe(400)
    const missingSuccess = await post(app, successReview({ success: undefined }))
    expect(missingSuccess.status).toBe(400)
  })

  it('requires review guidance, evidence, provenance and a target message', async () => {
    const { app } = await boot()
    expect((await post(app, successReview({ strengths: undefined }))).status).toBe(400)
    expect((await post(app, successReview({ guidance: undefined }))).status).toBe(400)
    expect((await post(app, successReview({ evidence_message_ids: [] }))).status).toBe(400)
    expect((await post(app, successReview({ reviewer: { ...reviewer, task: '' } }))).status).toBe(400)
    expect((await post(app, reactionReview({ message_id: undefined, message_index: undefined }))).status).toBe(400)
    expect((await post(app, successReview({ message_index: -1 }))).status).toBe(400)
  })

  it('rejects review-only fields on human and legacy self-rating records', async () => {
    const { app } = await boot()
    const human = await post(app, {
      session_id: 'sess-1', message_id: 'a-1', reward: 2, review_kind: 'success',
    })
    expect(human.status).toBe(400)
    const legacy = await post(app, {
      session_id: 'sess-1', message_id: 'a-1', reward: 0, source: 'systemone', approval: 2, rating: 2,
    })
    expect(legacy.status).toBe(400)
  })
})
