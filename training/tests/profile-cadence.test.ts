/**
 * Durable cadence (#483): snapshots + job-store hints avoid full history scans and duplicate leg jobs,
 * new collection snapshots/review batches trigger only the changed legs, and rate limiting defers dirty
 * inputs without dropping them.
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MemoryStorage, markCollectionDirty, updateCollectionInputSnapshot, readCollectionInputSnapshot,
  type StorageProvider,
} from '@saip/shared'
import { createApp } from '../src/index.js'
import { strategyInputFingerprint } from '../src/lib/profile-orchestration.js'

const BASE = 'Qwen/Qwen3.5-4B'

class CountingStorage implements StorageProvider {
  listCalls: string[] = []
  constructor(private readonly inner: MemoryStorage = new MemoryStorage()) {}
  put(key: string, body: string | Uint8Array) { return this.inner.put(key, body) }
  get(key: string) { return this.inner.get(key) }
  getBytes(key: string) { return this.inner.getBytes(key) }
  exists(key: string) { return this.inner.exists(key) }
  delete(key: string) { return this.inner.delete(key) }
  list(prefix: string) { this.listCalls.push(prefix); return this.inner.list(prefix) }
}

function config() {
  return {
    security: { dev_mode: true },
    collections: [
      { name: 'sessions', kind: 'sessions' as const },
      { name: 'feedback', kind: 'feedback' as const },
      { name: 'knowledge', kind: 'knowledge' as const, sources: [{ type: 'uploads' as const }] },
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

function job(id: string, adapter: string, strategy: string, fingerprint: string) {
  const at = '2026-01-01T00:00:00Z'
  return {
    id, adapter, strategy, caller: 'profile-orchestrator', data_scopes: [], params: {},
    inherited: { strategy: true, data_scopes: true }, status: 'succeeded' as const,
    input_fingerprint: fingerprint, history: [{ at, status: 'succeeded' }], created_at: at, updated_at: at,
  }
}

async function setup(opts: { minIntervalMs?: number } = {}) {
  const storage = new CountingStorage()
  const dataDir = mkdtempSync(join(tmpdir(), 'saip-cadence-'))
  const ctx = (await createApp({
    storage,
    config: config() as any,
    env: { SAIP_STORAGE: 'memory', SAIP_TRAINING_DATA_DIR: dataDir, SAIP_ADAPTER_OUTPUT_DIR: dataDir },
    ...(opts.minIntervalMs !== undefined ? { profileAutomationMinIntervalMs: opts.minIntervalMs } : {}),
  })) as any
  const collections = config().collections
  const adapters = ctx.learningApi.adapters as any[]
  const legA = adapters.find((a) => a.name === 'leg-a')
  const legB = adapters.find((a) => a.name === 'leg-b')

  // Minimal data so a changed leg can actually resolve its scopes and accept a job.
  await storage.put('sessions/s1/conversation.jsonl', '{"role":"user","content":"go"}\n{"role":"assistant","content":"done"}\n')
  await storage.put('feedback/f1.json', JSON.stringify({ id: 'f1', session_id: 's1', reward: 2, created_at: '2026-01-01T00:00:00Z' }))
  await storage.put('collections/knowledge/manifest.json', JSON.stringify({
    name: 'knowledge', kind: 'knowledge', evaluation: false, members: ['doc1'], count: 1, updated_at: '2026-01-01T00:00:00Z',
  }))
  await storage.put('knowledge/_index.json', JSON.stringify({ documents: { doc1: { id: 'doc1', hash: 'h1', processed_key: 'knowledge/doc1/processed.md' } } }))
  await storage.put('knowledge/doc1/processed.md', '# knowledge\n')

  await updateCollectionInputSnapshot(storage, { collection: 'sessions', kind: 'sessions', reason: 'seed', digest: 's1' })
  await updateCollectionInputSnapshot(storage, { collection: 'feedback', kind: 'feedback', reason: 'seed', digest: 'f1' })
  const knowledgeSnap = await updateCollectionInputSnapshot(storage, { collection: 'knowledge', kind: 'knowledge', reason: 'seed', digest: 'k1' })

  const fpA = await strategyInputFingerprint({ adapter: legA, storage, collections })
  const fpB = await strategyInputFingerprint({ adapter: legB, storage, collections })
  await ctx.learningApi.store.create(job('job-a', 'leg-a', 'corrective_sft', fpA.fingerprint))
  await ctx.learningApi.store.create(job('job-b', 'leg-b', 'knowledge_embedding', fpB.fingerprint))
  return { storage, ctx, legA, legB, collections, knowledgeSnap }
}

describe('profile cadence (#483)', () => {
  it('skips an unchanged profile from snapshots and job hints without scanning collection or job history', async () => {
    const a = await setup()
    await markCollectionDirty(a.storage, {
      collection: 'knowledge', kind: 'knowledge', reason: 'collection_sync', snapshot_id: a.knowledgeSnap.snapshot.id,
    })
    a.storage.listCalls = []
    const res = await a.ctx.learningApi.app.request('/v1/learning/profiles/run-dirty', { method: 'POST' })
    expect(res.status).toBe(200)
    const report = await res.json()
    expect(report.cleared).toBe(true)
    expect(report.runs[0].legs.map((leg: any) => leg.action)).toEqual(['skipped', 'skipped'])
    expect((await a.ctx.learningApi.store.list({ limit: 0 })).entries).toHaveLength(2)
    expect(a.storage.listCalls.filter((prefix) => ['sessions/', 'feedback/', 'knowledge/', 'jobs/'].some((bad) => prefix.startsWith(bad)))).toEqual([])
  })

  it('ignores historical fingerprint-less job summaries when the latest hint is current', async () => {
    const a = await setup()
    const at = '2025-01-01T00:00:00Z'
    await a.ctx.learningApi.store.create({
      id: 'job-legacy', adapter: 'leg-a', strategy: 'corrective_sft', caller: 'operator', data_scopes: [], params: {},
      inherited: { strategy: true, data_scopes: true }, status: 'succeeded', history: [{ at, status: 'succeeded' }],
      created_at: at, updated_at: at,
    })
    await markCollectionDirty(a.storage, { collection: 'knowledge', kind: 'knowledge', reason: 'collection_sync', snapshot_id: a.knowledgeSnap.snapshot.id })
    a.storage.listCalls = []
    const report = await (await a.ctx.learningApi.app.request('/v1/learning/profiles/run-dirty', { method: 'POST' })).json()
    expect(report.cleared).toBe(true)
    expect(report.runs[0].legs.map((leg: any) => leg.action)).toEqual(['skipped', 'skipped'])
    expect(a.storage.listCalls.filter((prefix) => prefix.startsWith('jobs/'))).toEqual([])
  })

  it('a new collection snapshot queues only the knowledge leg, without enqueuing the unchanged leg twice', async () => {
    const a = await setup()
    const before = (await a.ctx.learningApi.store.list({ limit: 0 })).entries.length
    const next = await updateCollectionInputSnapshot(a.storage, { collection: 'knowledge', kind: 'knowledge', reason: 'collection_sync', digest: 'k2' })
    expect(next.changed).toBe(true)
    await markCollectionDirty(a.storage, { collection: 'knowledge', kind: 'knowledge', reason: 'collection_sync', snapshot_id: next.snapshot.id })
    const report = await (await a.ctx.learningApi.app.request('/v1/learning/profiles/run-dirty', { method: 'POST' })).json()
    expect(report.runs[0].legs.find((leg: any) => leg.adapter === 'leg-a').action).toBe('skipped')
    expect(report.runs[0].legs.find((leg: any) => leg.adapter === 'leg-b').action).toBe('queued')
    const jobs = (await a.ctx.learningApi.store.list({ limit: 0 })).entries
    expect(jobs).toHaveLength(before + 1)
    expect(jobs.filter((j: any) => j.adapter === 'leg-a')).toHaveLength(1)
    expect(jobs.filter((j: any) => j.adapter === 'leg-b')).toHaveLength(2)
  })

  it('a completed review batch queues only the feedback-consuming leg and records a batch+snapshot signal', async () => {
    const a = await setup()
    const before = (await a.ctx.learningApi.store.list({ limit: 0 })).entries
    await a.storage.put('reviews/batches/rb-1.json', JSON.stringify({ id: 'rb-1', session_id: 's1', completed_at: '2026-01-01T00:00:00Z', reviews: [] }))
    const next = await updateCollectionInputSnapshot(a.storage, {
      collection: 'feedback', kind: 'feedback', reason: 'review_batch', event_id: 'rb-1', batch_id: 'rb-1',
    })
    await markCollectionDirty(a.storage, { collection: 'feedback', kind: 'feedback', reason: 'review_batch', snapshot_id: next.snapshot.id, batch_id: 'rb-1' })
    const report = await (await a.ctx.learningApi.app.request('/v1/learning/profiles/run-dirty', { method: 'POST' })).json()
    expect(report.runs[0].legs.find((leg: any) => leg.adapter === 'leg-a').action).toBe('queued')
    expect(report.runs[0].legs.find((leg: any) => leg.adapter === 'leg-b').action).toBe('skipped')
    const jobs = (await a.ctx.learningApi.store.list({ limit: 0 })).entries
    expect(jobs).toHaveLength(before.length + 1)
    expect(jobs.filter((j: any) => j.adapter === 'leg-a')).toHaveLength(2)
    expect(jobs.filter((j: any) => j.adapter === 'leg-b')).toHaveLength(1)
    expect(await readCollectionInputSnapshot(a.storage, 'feedback')).toMatchObject({ batch_id: 'rb-1', reason: 'review_batch' })
  })

  it('rate-limits automatic profile runs, leaving dirty markers pending then consuming them after the interval', async () => {
    const a = await setup({ minIntervalMs: 60_000 })
    await markCollectionDirty(a.storage, { collection: 'knowledge', kind: 'knowledge', reason: 'collection_sync', snapshot_id: a.knowledgeSnap.snapshot.id })
    const first = await (await a.ctx.learningApi.app.request('/v1/learning/profiles/run-dirty', { method: 'POST' })).json()
    expect(first).toMatchObject({ cleared: true, rate_limited: [] })
    const jobsAfterFirst = (await a.ctx.learningApi.store.list({ limit: 0 })).entries.length

    const next = await updateCollectionInputSnapshot(a.storage, { collection: 'knowledge', kind: 'knowledge', reason: 'collection_sync', digest: 'k2' })
    await markCollectionDirty(a.storage, { collection: 'knowledge', kind: 'knowledge', reason: 'collection_sync', snapshot_id: next.snapshot.id })
    const second = await (await a.ctx.learningApi.app.request('/v1/learning/profiles/run-dirty', { method: 'POST' })).json()
    expect(second.rate_limited).toEqual(['engineer'])
    expect(second.cleared).toBe(false)
    expect(await a.storage.get('dirty/collections/knowledge.json')).toBeTruthy()
    expect((await a.ctx.learningApi.store.list({ limit: 0 })).entries).toHaveLength(jobsAfterFirst)

    // Simulate the interval elapsing.
    await a.storage.put('profile-cadence/engineer.json', JSON.stringify({ profile: 'engineer', last_run_at: '2020-01-01T00:00:00Z' }))
    const third = await (await a.ctx.learningApi.app.request('/v1/learning/profiles/run-dirty', { method: 'POST' })).json()
    expect(third).toMatchObject({ cleared: true, rate_limited: [] })
    expect(third.runs[0].legs.find((leg: any) => leg.adapter === 'leg-b').action).toBe('queued')
    expect((await a.ctx.learningApi.store.list({ limit: 0 })).entries.length).toBe(jobsAfterFirst + 1)
  })
})
