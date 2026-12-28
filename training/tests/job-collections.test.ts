import { describe, it, expect, beforeEach } from 'vitest'
import { Context } from 'cordis'
import { MemoryStorage, type CollectionDefinition, type LearningJobRecord } from '@saip/shared'
import { LearningApiService } from '../src/plugins/learning-api.js'
import { createApp } from '../src/index.js'

const collections: CollectionDefinition[] = [
  { name: 'sessions-recent', kind: 'sessions', selector: { since: '2026-01-15T00:00:00Z' } },
  { name: 'human-feedback', kind: 'feedback', selector: { sources: ['human'] } },
  { name: 'model-reviews', kind: 'feedback', selector: { sources: ['model-review'] } },
  { name: 'eval-sessions', kind: 'sessions', evaluation: true, selector: { session_ids: ['held-out-session'] } },
]

const adapters = [
  {
    name: 'engineer-behavior', scope: 'global' as const, trainable: true,
    training: {
      strategy: 'corrective_sft',
      data_scopes: ['sessions', 'feedback'],
      collections: ['sessions-recent', 'human-feedback', 'model-reviews'],
    },
  },
  {
    name: 'missing-collection', scope: 'global' as const, trainable: true,
    training: { strategy: 'corrective_sft', data_scopes: ['sessions', 'feedback'], collections: ['not-declared'] },
  },
  {
    name: 'evaluation-collection', scope: 'global' as const, trainable: true,
    training: { strategy: 'corrective_sft', data_scopes: ['sessions', 'feedback'], collections: ['eval-sessions'] },
  },
]

let storage: MemoryStorage
let app: any
let queuedSnapshot: Promise<LearningJobRecord> | undefined

beforeEach(async () => {
  storage = new MemoryStorage()
  await storage.put('sessions/s1/manifest.json', JSON.stringify({ id: 's1', started_at: '2026-01-01T00:00:00Z' }))
  await storage.put('sessions/s1/conversation.jsonl', '{"role":"user","content":"old"}\n')
  await storage.put('sessions/s2/manifest.json', JSON.stringify({ id: 's2', started_at: '2026-02-01T00:00:00Z' }))
  await storage.put('sessions/s2/conversation.jsonl', '{"role":"user","content":"recent"}\n')
  await storage.put('feedback/a-human.json', JSON.stringify({ id: 'a-human', session_id: 's1', reward: 2, created_at: '2026-01-01T00:00:00Z' }))
  await storage.put('feedback/b-success.json', JSON.stringify({
    id: 'b-success', session_id: 's1', source: 'model-review', review_kind: 'success', success: true,
    strengths: 'good', guidance: 'more', evidence_message_ids: ['a-1'], reviewer: { model: 'producer', task: 'success' },
    created_at: '2026-01-20T00:00:00Z',
  }))
  await storage.put('feedback/c-reaction.json', JSON.stringify({
    id: 'c-reaction', session_id: 's2', source: 'model-review', review_kind: 'reaction', rating: -2,
    evidence_message_ids: ['a-1', 'u-2'], reviewer: { model: 'general', task: 'reaction' },
    created_at: '2026-02-02T00:00:00Z',
  }))
  const ctx = new Context()
  queuedSnapshot = undefined
  ctx.on('learning/job-queued', async ({ jobId }: { jobId: string }) => {
    queuedSnapshot = (async () => JSON.parse((await storage.get(`jobs/${jobId}.json`))!) as LearningJobRecord)()
  })
  await ctx.plugin(LearningApiService, {
    storage,
    adapters,
    registeredStrategies: ['corrective_sft'],
    collections,
  })
  app = (ctx as any).learningApi.app
  await (ctx as any).learningApi.ready
})

const post = (body: Record<string, unknown>) => app.request('/v1/learning/jobs', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
})

describe('learning jobs resolve named collections (#422)', () => {
  it('makes the job visible only after its resolved collection snapshot is already stored (#579 race)', async () => {
    const res = await post({ adapter: 'engineer-behavior' })
    expect(res.status).toBe(202)
    const observed = await queuedSnapshot
    expect(observed?.resolved_collections?.length).toBe(3)
    expect(observed?.resolved_collections?.[0].keys.length).toBeGreaterThan(0)
  })

  it('inherits attached collections and records a resolved snapshot on the job', async () => {
    const res = await post({ adapter: 'engineer-behavior' })
    expect(res.status).toBe(202)
    const job = await res.json() as LearningJobRecord
    expect(job.collections).toEqual(['sessions-recent', 'human-feedback', 'model-reviews'])
    expect(job.inherited.collections).toBe(true)
    expect(job.resolved_collections).toEqual([
      { name: 'sessions-recent', kind: 'sessions', keys: ['sessions/s2/conversation.jsonl'] },
      { name: 'human-feedback', kind: 'feedback', keys: ['feedback/a-human.json'] },
      { name: 'model-reviews', kind: 'feedback', keys: ['feedback/b-success.json', 'feedback/c-reaction.json'] },
    ])
    const stored = JSON.parse((await storage.get(`jobs/${job.id}.json`))!) as LearningJobRecord
    expect(stored.resolved_collections).toEqual(job.resolved_collections)
  })

  it('records only the selected subset when the request narrows collections', async () => {
    const res = await post({ adapter: 'engineer-behavior', collections: ['model-reviews'] })
    expect(res.status).toBe(202)
    const job = await res.json() as LearningJobRecord
    expect(job.collections).toEqual(['model-reviews'])
    expect(job.inherited.collections).toBe(false)
    expect(job.resolved_collections).toEqual([
      { name: 'model-reviews', kind: 'feedback', keys: ['feedback/b-success.json', 'feedback/c-reaction.json'] },
    ])
  })

  it('refuses unknown and evaluation collections with a structured failure', async () => {
    const missing = await post({ adapter: 'missing-collection' })
    expect(missing.status).toBe(422)
    expect((await missing.json()).error.code).toBe('collection_not_found')

    const evaluation = await post({ adapter: 'evaluation-collection' })
    expect(evaluation.status).toBe(422)
    const body = await evaluation.json()
    expect(body.error.code).toBe('evaluation_collection')
    expect(body.job).toMatchObject({ status: 'failed', error: { code: 'evaluation_collection' } })
  })

  it('refuses an empty selection and a collection not attached to the adapter', async () => {
    const empty = await post({ adapter: 'engineer-behavior', collections: [] })
    expect(empty.status).toBe(422)
    expect((await empty.json()).error.code).toBe('invalid_collections')

    const unattached = await post({ adapter: 'engineer-behavior', collections: ['eval-sessions'] })
    expect(unattached.status).toBe(422)
    expect((await unattached.json()).error.code).toBe('collection_not_attached')
  })

  it('wires collection definitions from config through the training composition root', async () => {
    const ctx = (await createApp({
      storage,
      config: {
        adapters,
        collections,
        security: { dev_mode: true, api_tokens: [] },
      },
    })) as any
    const res = await ctx.learningApi.app.request('/v1/learning/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ adapter: 'engineer-behavior', collections: ['human-feedback'] }),
    })
    expect(res.status).toBe(202)
    const job = await res.json() as LearningJobRecord
    expect(job.collections).toEqual(['human-feedback'])
    expect(job.resolved_collections).toEqual([
      { name: 'human-feedback', kind: 'feedback', keys: ['feedback/a-human.json'] },
    ])
  })
})
