/**
 * Gateway HTTP metrics (#417).
 *
 * vLLM's native metrics answer "how fast did the engine serve?", but they cannot tell an operator
 * which gateway route was hit, whether an auth failure or a bad request happened before the engine
 * was reached, or how many requests the gateway is handling. These tests pin the middleware at the
 * real server composition: a labelled latency histogram over matched route patterns (not raw paths
 * — request IDs would explode cardinality) and an error counter for every >= 400 response.
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from '../src/index.js'
import { MemoryStorage } from '../src/lib/backends.js'
import { withApiToken, type MonitoringProvider } from '@saip/shared'
import type { VllmBackend, VllmChatRequest, VllmChatResponse } from '../src/lib/backends.js'

const repoConfig = fileURLToPath(new URL('../../saip.yaml', import.meta.url))
const repoExtensions = fileURLToPath(new URL('../../.saip/extensions', import.meta.url))

interface Sample { name: string; tags?: Record<string, string>; value: number; buckets?: readonly number[] }

class Recorder implements MonitoringProvider {
  counters: Sample[] = []
  gauges: Sample[] = []
  histograms: Sample[] = []
  counter(name: string, tags?: Record<string, string>, value = 1) { this.counters.push({ name, tags, value }) }
  gauge(name: string, tags?: Record<string, string>, value = 0) { this.gauges.push({ name, tags, value }) }
  histogram(name: string, tags?: Record<string, string>, value = 0, buckets?: readonly number[]) { this.histograms.push({ name, tags, value, buckets }) }
  collect() { return '' }
}

const fakeVllm = (): VllmBackend => ({
  async chat(req: VllmChatRequest): Promise<VllmChatResponse> {
    return { id: 'x', created: 1, model: req.model, choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }
  },
})

const devCfg = async () => ({ ...(await import('../src/lib/config.js')).loadConfig(repoConfig), security: { dev_mode: true as const, api_tokens: [] } })

function securedConfig(): string {
  const src = withApiToken(readFileSync(repoConfig, 'utf8'), { caller: 'adrian', token_secret: 'SAIP_TEST_TOKEN' })
  const p = join(mkdtempSync(join(tmpdir(), 'saip-httpmetrics-')), 'saip.yaml')
  writeFileSync(p, src)
  return p
}

const chatBody = JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] })

describe('gateway HTTP metrics (#417)', () => {
  it('records a labelled latency histogram for a chat request at the matched route', async () => {
    const sink = new Recorder()
    const ctx = (await createApp({ storage: new MemoryStorage(), config: await devCfg(), configPath: repoConfig, vllm: fakeVllm(), monitoring: sink, latestVersion: () => 42 })) as any
    const res = await ctx.server.app.request('/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: chatBody,
    })
    expect(res.status).toBe(200)
    const sample = sink.histograms.find((h) =>
      h.name === 'saip_http_request_duration_seconds'
      && h.tags?.method === 'POST' && h.tags?.route === '/v1/chat/completions' && h.tags?.status === '200')
    expect(sample, 'the route label must be the matched pattern, not the raw path or *').toBeDefined()
    expect(sample!.value).toBeGreaterThanOrEqual(0)
    expect(sample!.buckets).toContain(300) // long non-streaming completions must not all land in +Inf
    // A successful request must not be an error.
    expect(sink.counters.some((c) => c.name === 'saip_http_errors_total')).toBe(false)
  })

  it('counts a 401 as an HTTP error with the matched route and status', async () => {
    const sink = new Recorder()
    const ctx = (await createApp({
      configPath: securedConfig(),
      storage: new MemoryStorage(),
      env: { SAIP_STORAGE: 'memory', SAIP_TEST_TOKEN: 'http-metrics-token', SAIP_EXTENSIONS_DIR: repoExtensions },
      vllm: fakeVllm(),
      monitoring: sink,
    })) as any
    const res = await ctx.server.app.request('/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: chatBody,
    })
    expect(res.status).toBe(401)
    const err = sink.counters.find((c) => c.name === 'saip_http_errors_total'
      && c.tags?.method === 'POST' && c.tags?.route === '/v1/chat/completions' && c.tags?.status === '401')
    expect(err, 'an auth failure before the engine is still a gateway error').toBeDefined()
  })

  it('labels unmatched paths with one bounded route instead of the raw path', async () => {
    const sink = new Recorder()
    const ctx = (await createApp({ storage: new MemoryStorage(), config: await devCfg(), configPath: repoConfig, vllm: fakeVllm(), monitoring: sink, latestVersion: () => 42 })) as any
    for (const p of ['/definitely-not-a-route', '/also-not-a-route']) {
      const res = await ctx.server.app.request(p)
      expect(res.status).toBe(404)
    }
    const routes = new Set(sink.histograms.filter((h) => h.name === 'saip_http_request_duration_seconds').map((h) => h.tags?.route))
    expect(routes.has('unmatched')).toBe(true)
    // Two different unknown paths must share ONE label — raw paths would make cardinality unbounded.
    expect([...routes].filter((r) => r !== 'unmatched' && r !== '/v1/chat/completions')).toEqual([])
  })

  it('does not instrument /metrics or /health (scrape/health noise would swamp the request panels)', async () => {
    const sink = new Recorder()
    const ctx = (await createApp({ storage: new MemoryStorage(), config: await devCfg(), configPath: repoConfig, vllm: fakeVllm(), monitoring: sink, latestVersion: () => 42 })) as any
    await ctx.server.app.request('/health')
    await ctx.server.app.request('/metrics')
    const routes = sink.histograms.filter((h) => h.name === 'saip_http_request_duration_seconds').map((h) => h.tags?.route)
    expect(routes).not.toContain('/metrics')
    expect(routes).not.toContain('/health')
  })
})
