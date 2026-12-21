/**
 * Accept-path latency regression pins (#409).
 *
 * The live defect: POST /v1/learning/jobs took 24 s and 434 R2 round-trips because scope
 * resolution ran serially — per-scope awaits and a per-document LIST loop (~428 docs). These tests
 * pin the fix from both sides:
 *  - the round-trip COUNT (one knowledge prefix list, not N) and the CONCURRENCY (independent
 *    scopes in flight together) — a regression to serial per-scope resolution fails the
 *    max-in-flight assertion even though the call count would look similar;
 *  - the capacity preflight runs BEFORE any scope resolution or record creation, so refusals stay
 *    cheap and fail closed.
 *
 * The storage wrapper delays every call so concurrency is observable, and counts in-flight calls.
 * Hermetic: no real R2, no developer disk.
 */
import { describe, it, expect } from 'vitest'
import { Context } from 'cordis'
import { MemoryStorage, type StorageProvider } from '@saip/shared'
import { LearningApiService } from '../src/plugins/learning-api.js'
import type { AdapterDefinition } from '@saip/shared'
import type { StatfsResult } from '../src/lib/capacity-preflight.js'

const DELAY_MS = 20

interface Counted {
  storage: StorageProvider
  calls: Array<{ method: string; key: string }>
  maxInFlight: () => number
}

function counted(inner: MemoryStorage, delayMs = DELAY_MS): Counted {
  const calls: Array<{ method: string; key: string }> = []
  let inFlight = 0
  let max = 0
  const wrap = async <T>(method: string, key: string, fn: () => Promise<T>): Promise<T> => {
    calls.push({ method, key })
    inFlight++
    max = Math.max(max, inFlight)
    try {
      await new Promise((r) => setTimeout(r, delayMs))
      return await fn()
    } finally {
      inFlight--
    }
  }
  return {
    calls,
    maxInFlight: () => max,
    storage: {
      put: (k, b) => wrap('put', k, () => inner.put(k, b)),
      get: (k) => wrap('get', k, () => inner.get(k)),
      getBytes: (k) => wrap('getBytes', k, () => inner.getBytes(k)),
      list: (p) => wrap('list', p, () => inner.list(p)),
      exists: (k) => wrap('exists', k, () => inner.exists(k)),
      delete: (k) => wrap('delete', k, () => inner.delete(k)),
    },
  }
}

async function seedCorpus(s: MemoryStorage, docs = 6) {
  await s.put('sessions/s1/conversation.jsonl', '{"role":"user","content":"q"}\n')
  await s.put('feedback/f1.json', '{"id":"f1"}')
  const documents: Record<string, unknown> = {}
  for (let i = 1; i <= docs; i++) {
    documents[`d${i}`] = {}
    await s.put(`knowledge/d${i}/content.md`, `doc ${i}`)
  }
  await s.put('knowledge/_index.json', JSON.stringify({ documents }))
}

// data_scopes come from the adapter linkage (job-linkage.ts), not the request body — the adapter
// must declare all three scopes for the accept path to resolve them.
const leaf: AdapterDefinition = {
  name: 'northstar-project', scope: 'global', trainable: true,
  training: { strategy: 'corrective_sft', data_scopes: ['sessions', 'feedback', 'documents'] },
}

const healthyProbe = (): StatfsResult => ({ bavail: 100 * 1024 ** 3 / 4096, bsize: 4096, ffree: 1_000_000, files: 2_000_000 })

async function boot(storage: StorageProvider, capacity?: any) {
  const ctx = new Context() as any
  await ctx.plugin(LearningApiService as any, {
    storage,
    adapters: [leaf],
    registeredStrategies: ['corrective_sft'],
    defaultAdapterFor: () => 'northstar-project',
    ...(capacity ? { capacity } : {}),
  })
  return ctx.learningApi
}

const post = (api: any) => api.app.request('/v1/learning/jobs', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ adapter: 'northstar-project' }),
})

/** The boot sweep (store.sweepInterrupted) is one-time initialization, not acceptance work: warm it
 *  before counting so the pins measure the REQUEST, not the first-request boot tax. */
async function warm(api: any, c: Counted) {
  await (api as any).ready
  c.calls.length = 0
}

describe('accept path — round-trip count and concurrency pins', () => {
  it('one knowledge prefix list (not per-doc), independent scopes in flight together, bounded total calls', async () => {
    const inner = new MemoryStorage()
    await seedCorpus(inner, 6)
    const c = counted(inner)
    const api = await boot(c.storage, { outputDir: '/out', tmpDir: '/tmp', probe: healthyProbe })
    await warm(api, c)
    const res = await post(api)
    expect(res.status).toBe(202)
    const knowledgeLists = c.calls.filter((x) => x.method === 'list' && x.key.startsWith('knowledge/'))
    expect(knowledgeLists.map((x) => x.key)).toEqual(['knowledge/']) // ONE list, not six
    // create(put+get+put) + sessions list + feedback list + knowledge get + knowledge list = 7;
    // a regression to per-doc lists adds 6, serial scope awaits do not change the count — hence
    // the concurrency pin below is the other half of this test.
    expect(c.calls.length).toBeLessThanOrEqual(9)
    expect(c.maxInFlight()).toBeGreaterThanOrEqual(2)
  })

  it('a 60-document corpus still costs ONE knowledge list (the live defect was ~428)', async () => {
    const inner = new MemoryStorage()
    await seedCorpus(inner, 60)
    const c = counted(inner)
    const api = await boot(c.storage, { outputDir: '/out', tmpDir: '/tmp', probe: healthyProbe })
    await warm(api, c)
    const res = await post(api)
    expect(res.status).toBe(202)
    expect(c.calls.filter((x) => x.method === 'list' && x.key.startsWith('knowledge/')).length).toBe(1)
    expect(c.calls.length).toBeLessThanOrEqual(9)
  })
})

describe('capacity preflight ordering — refusals stay cheap', () => {
  it('a failing preflight touches NO storage: no record, no scope resolution', async () => {
    const inner = new MemoryStorage()
    await seedCorpus(inner)
    const c = counted(inner)
    const probe = () => ({ bavail: 1, bsize: 4096, ffree: 1_000_000, files: 2_000_000 }) // ~4 KiB free
    const api = await boot(c.storage, { outputDir: '/out', tmpDir: '/tmp', probe })
    await warm(api, c)
    const res = await post(api)
    expect(res.status).toBe(503)
    expect((await res.json()).error.code).toBe('capacity_preflight_failed')
    expect(c.calls.length).toBe(0)
  })

  it('a probe error fails closed before any storage call', async () => {
    const inner = new MemoryStorage()
    await seedCorpus(inner)
    const c = counted(inner)
    const probe = () => { throw new Error('ENOTDIR') }
    const api = await boot(c.storage, { outputDir: '/out', tmpDir: '/tmp', probe })
    await warm(api, c)
    const res = await post(api)
    expect(res.status).toBe(503)
    expect(c.calls.length).toBe(0)
  })

  it('on acceptance the probe runs BEFORE the first storage call', async () => {
    const inner = new MemoryStorage()
    await seedCorpus(inner)
    const c = counted(inner)
    const order: string[] = []
    const probe = () => { order.push('probe'); return healthyProbe() }
    const api = await boot(c.storage, { outputDir: '/out', tmpDir: '/tmp', probe })
    await warm(api, c)
    const origPush = c.calls.push.bind(c.calls)
    c.calls.push = (...items) => { if (order[order.length - 1] !== 'storage') order.push('storage'); return origPush(...items) }
    const res = await post(api)
    expect(res.status).toBe(202)
    expect(order[0]).toBe('probe')
    expect(order.indexOf('probe')).toBeLessThan(order.indexOf('storage'))
  })
})
