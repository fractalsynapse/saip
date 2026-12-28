/**
 * GET /metrics on the training gateway (#403, monitoring phase 1).
 *
 * The bearer guard is the point: Prometheus scrapes unauthenticated by default, and an anonymous
 * /metrics would publish request rates, job counts and adapter names to anyone who can reach the
 * port — the same leak class the fail-closed auth rule exists for. So the route sits under the
 * gateway's token guard, and the scrape job carries the token instead.
 *
 * The noop default must answer 200 with an EMPTY exposition, not an error: a deployment that never
 * opted into metrics should show "no series" to a misconfigured scrape, never a red endpoint.
 */
import { describe, it, expect } from 'vitest'
import { MemoryStorage } from '@saip/shared'
import { createApp } from '../src/index.js'

const adapters = [
  { name: 'general', scope: 'global' as const, trainable: true, training: { strategy: 'knowledge_embedding', data_scopes: ['documents'] } },
] as any

async function app(env: Record<string, string>) {
  return (await createApp({
    storage: new MemoryStorage(),
    adapters,
    security: { dev_mode: false, api_tokens: [{ caller: 'alice', token_secret: 'SAIP_TOKEN_ALICE' }] },
    env: { SAIP_STORAGE: 'memory', SAIP_TOKEN_ALICE: 'metrics-test-token', ...env },
  })) as any
}

describe('GET /metrics — training gateway', () => {
  it('rejects an unauthenticated scrape (fail-closed)', async () => {
    const ctx = await app({ SAIP_MONITORING_PROVIDER: 'prometheus' })
    const anon = await ctx.learningApi.app.request('/metrics')
    expect(anon.status, 'an anonymous /metrics is an anonymous census of the platform').toBe(401)
    const wrong = await ctx.learningApi.app.request('/metrics', { headers: { authorization: 'Bearer nope' } })
    expect(wrong.status).toBe(401)
  })

  it('serves the exposition to a bearer holder, including live emissions', async () => {
    const ctx = await app({ SAIP_MONITORING_PROVIDER: 'prometheus' })
    ctx.metrics.counter('saip_test_emission', { where: 'training' })
    const res = await ctx.learningApi.app.request('/metrics', { headers: { authorization: 'Bearer metrics-test-token' } })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/plain')
    const body = await res.text()
    expect(body).toContain('saip_test_emission{where="training"} 1')
    expect(body).toContain('saip_metrics_plugins_registered 1')
    expect(body).toContain('saip_metrics_descriptors_registered')
  })

  it('noop default: 200 with an empty exposition, authenticated or the scrape dies quietly', async () => {
    const ctx = await app({})
    ctx.metrics.counter('never_recorded')
    const res = await ctx.learningApi.app.request('/metrics', { headers: { authorization: 'Bearer metrics-test-token' } })
    expect(res.status).toBe(200)
    expect((await res.text()).trim()).toBe('')
  })
})
