/**
 * BenchmarkService integration tests (#376).
 *
 * Covers the Cordis seam rules:
 * - default production construction with no fake collaborators (AGENTS.md)
 * - benchmark routes are auth-guarded like the rest of the API
 * - results persist to storage under benchmarks/ and are retrievable
 * - knowledge_assembled is a registered strategy name
 */
import { describe, it, expect, vi } from 'vitest'
import { createApp } from '../src/index.js'
import { MemoryStorage } from '@saip/shared'
import { seededStore } from './helpers/corpus.js'

const adapters = [
  { name: 'general', scope: 'global', trainable: true, training: { strategy: 'knowledge_embedding', data_scopes: ['documents'] } },
  { name: 'ml-engineer', scope: 'domain', trainable: true, training: { strategy: 'knowledge_embedding', data_scopes: ['documents'] } },
] as any

describe('BenchmarkService — production construction (seam rule)', () => {
  it('createApp installs the service with no injected fakes beyond storage', async () => {
    const ctx = (await createApp({ storage: await seededStore(), security: { dev_mode: true }, adapters })) as any
    expect(ctx.benchmarkService, 'BenchmarkService must be installed by the composition root').toBeDefined()
  })

  it('knowledge_assembled is in the accepted strategy list', async () => {
    const ctx = (await createApp({ storage: await seededStore(), security: { dev_mode: true }, adapters })) as any
    const res = await ctx.learningApi.app.request('/v1/learning/strategies')
    const body = await res.json()
    expect(body.strategies, 'assembled strategy must be selectable, not only implemented').toContain('knowledge_assembled')
  })
})

describe('BenchmarkService — API routes', () => {
  it('benchmark routes require authentication (fail-closed)', async () => {
    const ctx = (await createApp({
      storage: await seededStore(),
      security: { dev_mode: false, api_tokens: [] },
      adapters,
    })) as any
    const res = await ctx.learningApi.app.request('/v1/benchmark/latest?adapter=general')
    expect(res.status, 'an unauthenticated benchmark read must be refused, never served').toBe(401)
  })

  it('latest returns 404 when no benchmark has run', async () => {
    const ctx = (await createApp({ storage: await seededStore(), security: { dev_mode: true }, adapters })) as any
    const res = await ctx.learningApi.app.request('/v1/benchmark/latest?adapter=general')
    expect(res.status).toBe(404)
  })

  it('history returns empty list for an unbenchmarked adapter', async () => {
    const ctx = (await createApp({ storage: await seededStore(), security: { dev_mode: true }, adapters })) as any
    const res = await ctx.learningApi.app.request('/v1/benchmark/history?adapter=general')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.runs).toEqual([])
  })

  it('getLatestResult reads a stored result from the benchmarks/ prefix', async () => {
    const storage = new MemoryStorage()
    await storage.put('benchmarks/general/bench-abc.json', JSON.stringify({
      id: 'bench-abc', adapterId: 'general', timestamp: '2026-01-01T00:00:00Z',
      totalTests: 1, results: [], scoresByCategory: {}, meanFidelity: 0.5,
      meanTokenOverlap: 0.4, meanCoverage: 0.3, meanHallucinationRate: 0.7, weakSpots: [],
    }))
    const ctx = (await createApp({ storage, security: { dev_mode: true }, adapters })) as any
    const res = await ctx.learningApi.app.request('/v1/benchmark/latest?adapter=general')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.result.meanFidelity).toBe(0.5)
  })

  it('compareResults reports per-category improvement deltas', async () => {
    const ctx = (await createApp({ storage: await seededStore(), security: { dev_mode: true }, adapters })) as any
    const svc = ctx.benchmarkService
    const mk = (f1: number, f2: number) => ({
      id: 'x', adapterId: 'general', timestamp: '', totalTests: 2, results: [],
      meanFidelity: (f1 + f2) / 2, meanTokenOverlap: 0, meanCoverage: 0, meanHallucinationRate: 0,
      scoresByCategory: { code: { fidelity: f1, coverage: 0, count: 1 }, prose: { fidelity: f2, coverage: 0, count: 1 } },
      weakSpots: [],
    }) as any
    const cmp = svc.compareResults(mk(0.2, 0.3), mk(0.4, 0.25))
    // before mean = (0.2+0.3)/2 = 0.25; after mean = (0.4+0.25)/2 = 0.325 → delta 0.075
    expect(cmp.overallDelta).toBeCloseTo(0.075, 5)
    expect(cmp.improved).toContain('code')
    expect(cmp.regressed).toContain('prose')
  })
})

describe('pinned pre-load (#385) — the gate must measure the pin, through the right instrument', () => {
  const env = {
    SAIP_STORAGE: 'memory',
    SAIP_INFERENCE_URL: 'http://gw.test',
    SAIP_VLLM_URL: 'http://engine.test/v1',
    SAIP_GATEWAY_TOKEN: 'test-token',
  }

  it('a version the gateway cannot resolve fails as pinned_version_unservable (permanent, not retryable)', async () => {
    const ctx = (await createApp({ storage: await seededStore(), security: { dev_mode: true }, adapters, env })) as any
    const seen: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      seen.push(String(url))
      return { ok: false, status: 404, text: async () => 'model not found' }
    }))
    await expect(ctx.benchmarkService.runRecallBenchmark('ml-engineer', { version: 77 }))
      .rejects.toThrow(/pinned_version_unservable/)
    expect(seen[0], 'the pinned warm-up must go through the gateway loader, first').toBe('http://gw.test/v1/chat/completions')
    vi.unstubAllGlobals()
  })

  it('an engine/gateway that is down fails as benchmark_unreachable (transient — the gate retries)', async () => {
    const ctx = (await createApp({ storage: await seededStore(), security: { dev_mode: true }, adapters, env })) as any
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('fetch failed: ECONNREFUSED') }))
    await expect(ctx.benchmarkService.runRecallBenchmark('ml-engineer', { version: 77 }))
      .rejects.toThrow(/benchmark_unreachable/)
    vi.unstubAllGlobals()
  })

  it('unpinned runs skip the warm-up entirely (nothing to pin, nothing to pre-load)', async () => {
    const ctx = (await createApp({ storage: await seededStore(), security: { dev_mode: true }, adapters, env })) as any
    const seen: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      seen.push(String(url))
      return { ok: true, status: 200, json: async () => ({ choices: [{ text: 'x', message: { content: 'x' } }] }) }
    }))
    await ctx.benchmarkService.runRecallBenchmark('ml-engineer', { sampleSize: 0 })
    expect(seen.some((u) => u.includes('gw.test') && seen.indexOf(u) === 0), 'no gateway warm-up for unpinned runs').toBe(false)
    vi.unstubAllGlobals()
  })
})
