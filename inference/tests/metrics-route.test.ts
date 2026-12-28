/**
 * GET /metrics on the inference gateway (#403, monitoring phase 1).
 *
 * Same contract as the training side: bearer-guarded (the scrape job carries the token), noop
 * default answers an empty exposition with 200, and with the prometheus provider the gateway's
 * own emissions (chat requests and friends, wired through the metrics bridge) appear in the
 * exposition. The engine's native /metrics is a separate, unauthenticated-by-upstream surface —
 * this route is SAIP's.
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStorage, withApiToken } from '@saip/shared'
import { createApp } from '../src/index.js'

const repoConfig = new URL('../../saip.yaml', import.meta.url).pathname
const repoExtensions = new URL('../../.saip/extensions', import.meta.url).pathname
const TOKEN = 'inference-metrics-token'

function securedConfig(): string {
  const src = withApiToken(readFileSync(repoConfig, 'utf8'), { caller: 'adrian', token_secret: 'SAIP_TEST_TOKEN' })
  const p = join(mkdtempSync(join(tmpdir(), 'saip-metricsauth-')), 'saip.yaml')
  writeFileSync(p, src)
  return p
}

async function app(env: Record<string, string>) {
  const ctx = (await createApp({
    configPath: securedConfig(),
    storage: new MemoryStorage(),
    env: { SAIP_STORAGE: 'memory', SAIP_TEST_TOKEN: TOKEN, SAIP_EXTENSIONS_DIR: repoExtensions, ...env },
    vllm: { async chat() { return { role: 'assistant', content: 'x' } }, async stream() { return [] } } as any,
  })) as any
  return ctx
}
const call = (ctx: any, path: string, init?: RequestInit) => ctx.server.app.request(path, init)

describe('GET /metrics — inference gateway', () => {
  it('rejects an unauthenticated scrape (fail-closed)', async () => {
    const ctx = await app({ SAIP_MONITORING_PROVIDER: 'prometheus' })
    expect((await call(ctx, '/metrics')).status).toBe(401)
    expect((await call(ctx, '/metrics', { headers: { authorization: 'Bearer wrong' } })).status).toBe(401)
  })

  it('serves the exposition to a bearer holder, including bridge emissions', async () => {
    const ctx = await app({ SAIP_MONITORING_PROVIDER: 'prometheus' })
    ctx.metrics.counter('saip_inference_test_emission', { where: 'inference' })
    const res = await call(ctx, '/metrics', { headers: { authorization: `Bearer ${TOKEN}` } })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/plain')
    const body = await res.text()
    expect(body).toContain('saip_inference_test_emission{where="inference"} 1')
    expect(body).toContain('saip_metrics_plugins_registered 2')
    expect(body).toContain('saip_metrics_descriptors_registered')
  })

  it('noop default: 200 with an empty exposition', async () => {
    const ctx = await app({})
    ctx.metrics.counter('never_recorded')
    const res = await call(ctx, '/metrics', { headers: { authorization: `Bearer ${TOKEN}` } })
    expect(res.status).toBe(200)
    expect((await res.text()).trim()).toBe('')
  })
})
