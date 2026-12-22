/**
 * Profile-loop status surface (delivery item 9, #481).
 *
 * One read-only response must expose every stage the harness report currently narrates: collection
 * freshness/sync failures, pending/failed reviews, per-leg job outcomes, and profile promotion
 * decisions with the aggregate score.
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStorage, markCollectionDirty } from '@saip/shared'
import { createApp } from '../src/index.js'

const BASE = 'Qwen/Qwen3.5-4B'

function config() {
  return {
    security: { dev_mode: true },
    collections: [
      { name: 'sessions', kind: 'sessions' as const },
      { name: 'feedback', kind: 'feedback' as const },
      { name: 'knowledge', kind: 'knowledge' as const, sources: [{ type: 'git' as const, url: 'https://github.com/x/y' }] },
    ],
    strategies: [
      { name: 'leg-a', plugin: 'corrective_sft', base: BASE, collections: ['sessions', 'feedback'], benchmark: 'suite-a' },
      { name: 'leg-b', plugin: 'knowledge_embedding', base: BASE, collections: ['knowledge'], benchmark: 'suite-b' },
    ],
    profiles: [{
      name: 'engineer', base: BASE,
      strategies: [{ strategy: 'leg-a', weight: 0.5 }, { strategy: 'leg-b', weight: 0.5 }],
      benchmarkWeights: { 'leg-a': 0.5, 'leg-b': 0.5 },
    }],
    suites: [
      { id: 'suite-a', repeats: 1, benchmarks: [{ provider: 'recall' }] },
      { id: 'suite-b', repeats: 1, benchmarks: [{ provider: 'recall' }] },
    ],
  }
}

function job(id: string, adapter: string, strategy: string, status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled', at: string) {
  return {
    id, adapter, strategy, caller: 'test', data_scopes: [], params: {}, inherited: { strategy: true, data_scopes: true },
    status, history: [{ at, status }], created_at: at, updated_at: at,
  }
}

describe('profile-loop status surface (#481)', () => {
  it('reports collection freshness/sync failures, review backlog, leg outcomes and promotion aggregate', async () => {
    const storage = new MemoryStorage()
    await storage.put('collections/knowledge/manifest.json', JSON.stringify({
      name: 'knowledge', kind: 'knowledge', evaluation: false, members: ['doc1'], count: 1, updated_at: '2026-01-01T00:30:00Z',
    }))
    await storage.put('collections/knowledge/sources/0-git.json', JSON.stringify({
      index: 0, type: 'git', last_synced_at: '2026-01-01T01:00:00Z', fetched: 2, ingested: 1, duplicates: 1, failed: 1, errors: [{ code: 'x', message: 'y' }],
    }))
    await markCollectionDirty(storage, { collection: 'knowledge', kind: 'knowledge', reason: 'collection_sync', at: '2026-01-01T01:05:00Z' })
    await storage.put('reviews/pending/sess-1.json', '{}')
    await storage.put('reviews/failed/rev-1.json', '{}')
    await storage.put('adapters/engineer/decisions/000001.json', JSON.stringify({
      decision: 'first_version', adapter: 'engineer', version: 1, at: '2026-01-01T00:00:00Z', margin: 0.01, rule: 'aggregate',
      candidate: { version: 1, aggregate: 0.7 }, incumbent: null,
    }))
    await storage.put('adapters/engineer/decisions/000002.json', JSON.stringify({
      decision: 'committed', adapter: 'engineer', version: 2, at: '2026-01-01T02:00:00Z', margin: 0.03, rule: 'aggregate',
      weights: { 'leg-a': 0.5, 'leg-b': 0.5 },
      candidate: { version: 2, aggregate: 0.82 }, incumbent: { version: 1, aggregate: 0.75 },
    }))

    const dataDir = mkdtempSync(join(tmpdir(), 'saip-loop-status-'))
    const ctx = (await createApp({
      storage,
      config: config() as any,
      env: { SAIP_STORAGE: 'memory', SAIP_TRAINING_DATA_DIR: dataDir, SAIP_ADAPTER_OUTPUT_DIR: dataDir },
    })) as any
    await ctx.ready
    await ctx.learningApi.store.create(job('job-a1', 'leg-a', 'corrective_sft', 'succeeded', '2026-01-01T01:00:00Z'))
    await ctx.learningApi.store.create(job('job-a2', 'leg-a', 'corrective_sft', 'failed', '2026-01-01T02:00:00Z'))
    await ctx.learningApi.store.create(job('job-b1', 'leg-b', 'knowledge_embedding', 'queued', '2026-01-01T03:00:00Z'))

    const res = await ctx.learningApi.app.request('/v1/learning/profiles/engineer/loop-status')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.profile).toBe('engineer')
    expect(body.dirty_collections).toEqual(['knowledge'])
    const knowledge = body.collections.find((c: any) => c.collection === 'knowledge')
    expect(knowledge).toMatchObject({ count: 1, last_sync_at: '2026-01-01T01:00:00Z', sync_failures: 2, errors: 2, dirty: true })
    expect(knowledge.freshness_at).toBe('2026-01-01T01:00:00Z')
    expect(body.reviews).toMatchObject({ pending: 1, failed: 1, pending_sessions: ['sess-1'], failed_reviews: ['rev-1'] })

    const legA = body.legs.find((l: any) => l.adapter === 'leg-a')
    expect(legA).toMatchObject({ strategy: 'corrective_sft', collections: ['sessions', 'feedback'] })
    expect(legA.outcomes).toMatchObject({ succeeded: 1, failed: 1, queued: 0 })
    expect(legA.latest_job).toMatchObject({ id: 'job-a2', status: 'failed' })
    const legB = body.legs.find((l: any) => l.adapter === 'leg-b')
    expect(legB.outcomes).toMatchObject({ queued: 1 })

    expect(body.promotion.last_promotion_at).toBe('2026-01-01T02:00:00Z')
    expect(body.promotion.aggregate_score).toEqual({
      candidate: 0.82, incumbent: 0.75, margin: 0.03, rule: 'aggregate', weights: { 'leg-a': 0.5, 'leg-b': 0.5 },
    })
    expect(body.promotion.decisions.map((d: any) => d.decision)).toEqual(['committed', 'first_version'])
    expect(body.promotion.decisions[0]).toMatchObject({ version: 2, candidate_aggregate: 0.82, incumbent_aggregate: 0.75 })

    const listed = await (await ctx.learningApi.app.request('/v1/learning/profiles/status')).json()
    expect(listed.entries.find((entry: any) => entry.profile === 'engineer').loop).toMatchObject({
      profile: 'engineer', dirty_collections: ['knowledge'],
    })
  })

  it('names an unknown profile', async () => {
    const storage = new MemoryStorage()
    const dataDir = mkdtempSync(join(tmpdir(), 'saip-loop-status-'))
    const ctx = (await createApp({
      storage, config: config() as any,
      env: { SAIP_STORAGE: 'memory', SAIP_TRAINING_DATA_DIR: dataDir, SAIP_ADAPTER_OUTPUT_DIR: dataDir },
    })) as any
    const res = await ctx.learningApi.app.request('/v1/learning/profiles/nope/loop-status')
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('profile_unknown')
  })
})
