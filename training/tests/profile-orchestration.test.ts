/**
 * Profile orchestration (#422): a profile run queues only changed strategy legs, reuses an active
 * job with identical inputs, skips an already-succeeded identical leg, and exposes durable run
 * status joined with live job state. A failed leg does not prevent its siblings from queueing.
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { markCollectionDirty, MemoryStorage, type MonitoringProvider } from '@saip/shared'
import { createApp } from '../src/index.js'

const BASE = 'Qwen/Qwen3.5-4B'

class Sink implements MonitoringProvider {
  counters: Array<{ name: string; tags: Record<string, string> }> = []
  counter(name: string, tags: Record<string, string> = {}) { this.counters.push({ name, tags }) }
  gauge() {}
  histogram() {}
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
      name: 'engineer',
      base: BASE,
      strategies: [
        { strategy: 'leg-a', weight: 0.5 },
        { strategy: 'leg-b', weight: 0.5 },
      ],
      benchmarkWeights: { 'leg-a': 0.5, 'leg-b': 0.5 },
    }],
    suites: [
      { id: 'suite-a', repeats: 1, benchmarks: [{ provider: 'recall' }] },
      { id: 'suite-b', repeats: 1, benchmarks: [{ provider: 'recall' }] },
    ],
  }
}

async function seededStorage(withKnowledge = true): Promise<MemoryStorage> {
  const storage = new MemoryStorage()
  await storage.put('sessions/s1/manifest.json', JSON.stringify({ id: 's1', started_at: '2026-01-01T00:00:00Z' }))
  await storage.put('sessions/s1/conversation.jsonl', '{"role":"user","content":"go"}\n{"role":"assistant","content":"done"}\n')
  await storage.put('feedback/f1.json', JSON.stringify({ id: 'f1', session_id: 's1', reward: 2, created_at: '2026-01-01T00:00:00Z' }))
  if (withKnowledge) {
    await storage.put('knowledge/_index.json', JSON.stringify({ documents: { doc1: { id: 'doc1', processed_key: 'knowledge/doc1/processed.md' } } }))
    await storage.put('knowledge/doc1/processed.md', '# fixture knowledge\n\nSome trainable content for the knowledge leg.\n')
    await storage.put('collections/knowledge/manifest.json', JSON.stringify({
      name: 'knowledge', kind: 'knowledge', evaluation: false, members: ['doc1'], count: 1, updated_at: '2026-01-01T00:00:00Z',
    }))
  }
  return storage
}

async function app(withKnowledge = true, monitoring?: MonitoringProvider, extraEnv: NodeJS.ProcessEnv = {}, extra: Record<string, unknown> = {}) {
  const storage = await seededStorage(withKnowledge)
  const dataDir = mkdtempSync(join(tmpdir(), 'saip-po-data-'))
  const ctx = (await createApp({
    storage,
    config: config() as any,
    env: {
      SAIP_STORAGE: 'memory',
      SAIP_TRAINING_DATA_DIR: dataDir,
      SAIP_ADAPTER_OUTPUT_DIR: dataDir,
      ...extraEnv,
    },
    ...(monitoring ? { monitoring } : {}),
    ...extra,
  })) as any
  const post = (body: Record<string, unknown> = {}) => ctx.learningApi.app.request('/v1/learning/profiles/engineer/run', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  const status = (id: string) => ctx.learningApi.app.request(`/v1/learning/profile-runs/${id}`)
  const jobs = async () => (await ctx.learningApi.store.list({ limit: 0 })).entries
  return { ctx, storage, post, status, jobs }
}

describe('profile orchestration', () => {
  it('queues changed legs, reuses active jobs, records job metadata, and reports live status', async () => {
    const a = await app()
    const first = await a.post()
    expect(first.status).toBe(202)
    const run = await first.json()
    expect(run).toMatchObject({ profile: 'engineer', status: 'queued' })
    expect(run.legs.map((leg: any) => [leg.adapter, leg.action, leg.strategy])).toEqual([
      ['leg-a', 'queued', 'corrective_sft'],
      ['leg-b', 'queued', 'knowledge_embedding'],
    ])
    expect(run.legs.every((leg: any) => leg.job_id && /^[0-9a-f]{64}$/.test(leg.input_fingerprint))).toBe(true)

    const jobs = await a.jobs()
    expect(jobs).toHaveLength(2)
    for (const job of jobs) {
      expect(job).toMatchObject({ profile: 'engineer', profile_run_id: run.id, status: 'queued' })
      expect(job.input_fingerprint).toMatch(/^[0-9a-f]{64}$/)
    }

    const live = await (await a.status(run.id)).json()
    expect(live.status).toBe('queued')
    expect(live.legs.map((leg: any) => leg.job_status)).toEqual(['queued', 'queued'])

    const second = await (await a.post()).json()
    expect(second.legs.map((leg: any) => leg.action)).toEqual(['reused', 'reused'])
    expect(second.legs.map((leg: any) => leg.job_id)).toEqual(run.legs.map((leg: any) => leg.job_id))
    expect(await a.jobs()).toHaveLength(2)

    for (const leg of run.legs) {
      await a.ctx.learningApi.store.transition(leg.job_id, 'running')
      await a.ctx.learningApi.store.transition(leg.job_id, 'succeeded')
    }
    const completed = await (await a.status(run.id)).json()
    expect(completed.status).toBe('completed')
    expect(completed.legs.map((leg: any) => leg.job_status)).toEqual(['succeeded', 'succeeded'])

    const third = await (await a.post()).json()
    expect(third.legs.map((leg: any) => [leg.action, leg.reason])).toEqual([
      ['skipped', 'unchanged'],
      ['skipped', 'unchanged'],
    ])
    expect(await a.jobs()).toHaveLength(2)
  })

  it('queues only the leg whose collection inputs changed', async () => {
    const a = await app()
    const first = await (await a.post()).json()
    for (const leg of first.legs) {
      await a.ctx.learningApi.store.transition(leg.job_id, 'succeeded')
    }
    await a.storage.put('feedback/f2.json', JSON.stringify({ id: 'f2', session_id: 's1', reward: -1, created_at: '2026-01-02T00:00:00Z' }))
    const changed = await (await a.post()).json()
    expect(changed.legs.map((leg: any) => [leg.adapter, leg.action])).toEqual([
      ['leg-a', 'queued'],
      ['leg-b', 'skipped'],
    ])
    expect(await a.jobs()).toHaveLength(3)
  })

  it('force queues unchanged legs and concurrent triggers do not duplicate jobs', async () => {
    const a = await app()
    const [r1, r2] = await Promise.all([a.post(), a.post()])
    expect(r1.status).toBe(202)
    expect(r2.status).toBe(202)
    expect(await a.jobs()).toHaveLength(2)
    const [first, second] = await Promise.all([r1.json(), r2.json()])
    expect([first.status, second.status]).toEqual(['queued', 'queued'])
    const actions = [first, second].map((run) => run.legs.map((leg: any) => leg.action))
    expect(actions).toEqual(expect.arrayContaining([['queued', 'queued'], ['reused', 'reused']]))

    for (const job of await a.jobs()) await a.ctx.learningApi.store.transition(job.id, 'succeeded')
    const forced = await (await a.post({ force: true })).json()
    expect(forced.legs.map((leg: any) => leg.action)).toEqual(['queued', 'queued'])
    expect(await a.jobs()).toHaveLength(4)
  })

  it('keeps sibling legs queueable when one leg input fails, and reports partial after completion', async () => {
    const a = await app(false)
    const run = await (await a.post()).json()
    expect(run.legs.map((leg: any) => [leg.adapter, leg.action])).toEqual([
      ['leg-a', 'queued'],
      ['leg-b', 'failed'],
    ])
    expect(run.legs[1].error.code).toBe('collection_not_materialized')
    expect(await a.jobs()).toHaveLength(1)
    await a.ctx.learningApi.store.transition(run.legs[0].job_id, 'succeeded')
    expect((await (await a.status(run.id)).json()).status).toBe('partial')
  })

  it('returns 404 for an unknown profile and an unknown run, and lists recent runs', async () => {
    const a = await app()
    const unknown = await a.ctx.learningApi.app.request('/v1/learning/profiles/missing/run', { method: 'POST' })
    expect(unknown.status).toBe(404)
    expect((await a.status('prun-does-not-exist')).status).toBe(404)
    const run = await (await a.post()).json()
    const listed = await (await a.ctx.learningApi.app.request('/v1/learning/profiles/engineer/runs')).json()
    expect(listed.total).toBe(1)
    expect(listed.entries[0].id).toBe(run.id)
  })

  it('consumes durable dirty markers, reports automation status, and emits profile metrics', async () => {
    const sink = new Sink()
    const a = await app(true, sink)
    const first = await (await a.post()).json()
    expect(first.status).toBe('queued')
    for (const leg of first.legs) await a.ctx.learningApi.store.transition(leg.job_id, 'succeeded')

    const manifest = JSON.parse((await a.storage.get('collections/knowledge/manifest.json'))!)
    manifest.updated_at = '2026-02-01T00:00:00Z'
    await a.storage.put('collections/knowledge/manifest.json', JSON.stringify(manifest))
    await markCollectionDirty(a.storage, { collection: 'knowledge', kind: 'knowledge', reason: 'collection_sync' })
    const response = await a.ctx.learningApi.app.request('/v1/learning/profiles/run-dirty', { method: 'POST' })
    expect(response.status).toBe(200)
    const report = await response.json()
    expect(report).toMatchObject({ profiles: ['engineer'], cleared: true })
    expect(report.runs[0].legs.map((leg: any) => [leg.adapter, leg.action])).toEqual([
      ['leg-a', 'skipped'],
      ['leg-b', 'queued'],
    ])
    expect(await a.storage.get('dirty/collections/knowledge.json')).toBeUndefined()

    const status = await (await a.ctx.learningApi.app.request('/v1/learning/profiles/status')).json()
    expect(status.entries.find((entry: any) => entry.profile === 'engineer')).toMatchObject({ dirty_collections: [] })
    expect(status.entries.find((entry: any) => entry.profile === 'engineer').latest_run.profile).toBe('engineer')
    expect(sink.counters.some((entry) => entry.name === 'saip_profile_runs_total'
      && entry.tags.profile === 'engineer')).toBe(true)
    expect(sink.counters.some((entry) => entry.name === 'saip_profile_leg_outcomes_total'
      && entry.tags.profile === 'engineer' && entry.tags.leg === 'leg-a' && entry.tags.state === 'succeeded')).toBe(true)
  })

  it('runs dirty profiles on the configured automation interval', async () => {
    const a = await app(true, undefined, { SAIP_PROFILE_AUTOMATION_INTERVAL_MS: '10' })
    await markCollectionDirty(a.storage, { collection: 'knowledge', kind: 'knowledge', reason: 'collection_sync' })
    const deadline = Date.now() + 2000
    while (Date.now() < deadline && await a.storage.get('dirty/collections/knowledge.json')) {
      await new Promise((resolve) => setTimeout(resolve, 15))
    }
    expect(await a.storage.get('dirty/collections/knowledge.json')).toBeUndefined()
    expect(await a.jobs()).toHaveLength(2)
  })
})


describe('profile orchestration with Optuna (#577)', () => {
  it('asks the advisor before queueing the knowledge leg, records the trial, and queues a new trial even when inputs are unchanged', async () => {
    const asked: Array<{ space?: string }> = []
    const told: Array<{ trial: number; fidelity?: number | null }> = []
    const advisor = {
      study: 'engineer-study', storage: 'sqlite:///test.db',
      async ask(opts?: { space?: 'full' | 'warm-start' }) {
        asked.push(opts ?? {})
        return { trial: asked.length, params: { learning_rate: 2e-5, code_weight: 3 } }
      },
      async tell(record: { trial: number; fidelity?: number | null }) { told.push(record); return true },
    }
    const a = await app(true, undefined, {}, { optuna: advisor })
    const first = await (await a.post()).json()
    const knowledgeJob = (await a.jobs()).find((job: any) => job.adapter === 'leg-b')!
    expect(knowledgeJob.params).toMatchObject({ learning_rate: 2e-5, code_weight: 3 })
    expect(knowledgeJob.optuna_trial).toBe(1)
    expect(knowledgeJob.optuna_study).toBe('engineer-study')
    expect(asked).toEqual([{ space: 'full', attrs: expect.objectContaining({ 'saip.profile': expect.any(String), 'saip.leg': 'leg-b', 'saip.strategy': 'knowledge_embedding' }) }])
    // While the first trial is still active the leg is reused (no wasted draw). Once it has
    // succeeded, the next profile run asks again and queues a fresh knowledge trial even though the
    // input fingerprint is unchanged.
    const reused = await (await a.post()).json()
    expect(reused.legs.find((leg: any) => leg.adapter === 'leg-b').action).toBe('reused')
    for (const job of await a.jobs()) await a.ctx.learningApi.store.transition(job.id, 'succeeded')
    const second = await (await a.post()).json()
    expect(second.legs.find((leg: any) => leg.adapter === 'leg-b').action).toBe('queued')
    expect(second.legs.find((leg: any) => leg.adapter === 'leg-a').action).toBe('skipped')
    expect(await a.jobs()).toHaveLength(3)
    expect(told).toEqual([])
  })

  it('tells a failed trial as FAIL when its job fails before reaching a profile gate', async () => {
    const told: Array<{ trial: number; fidelity?: number | null }> = []
    const advisor = {
      study: 'engineer-study', storage: 'sqlite:///test.db',
      async ask() { return { trial: 7, params: { learning_rate: 2e-5, code_weight: 2 } } },
      async tell(record: { trial: number; fidelity?: number | null }) { told.push(record); return true },
    }
    const a = await app(true, undefined, {}, { optuna: advisor })
    await a.post()
    const knowledgeJob = (await a.jobs()).find((job: any) => job.adapter === 'leg-b')!
    await a.ctx.learningApi.store.transition(knowledgeJob.id, 'failed', { error: { code: 'no_dataset_rows', message: 'boom' } })
    await new Promise((resolve) => setImmediate(resolve))
    expect(told).toContainEqual(expect.objectContaining({ trial: 7, fidelity: null, state: 'fail', attrs: expect.objectContaining({ 'saip.job_id': knowledgeJob.id, 'saip.terminal_state': 'failed' }) }))
  })

  it('tells a cancelled-before-evaluation trial as FAIL with terminal-state attrs', async () => {
    const told: Array<any> = []
    const advisor = {
      study: 'engineer-study', storage: 'sqlite:///test.db',
      async ask() { return { trial: 8, params: { learning_rate: 2e-5, code_weight: 2 } } },
      async tell(record: any) { told.push(record); return true },
    }
    const a = await app(true, undefined, {}, { optuna: advisor })
    await a.post()
    const knowledgeJob = (await a.jobs()).find((job: any) => job.adapter === 'leg-b')!
    await a.ctx.learningApi.store.transition(knowledgeJob.id, 'cancelled')
    await new Promise((resolve) => setImmediate(resolve))
    expect(told).toContainEqual(expect.objectContaining({ trial: 8, state: 'fail', attrs: expect.objectContaining({ 'saip.terminal_state': 'cancelled' }) }))
  })
})
