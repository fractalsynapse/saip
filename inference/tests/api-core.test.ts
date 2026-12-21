import { describe, it, expect } from 'vitest'
import { fileURLToPath } from 'node:url'
import { createApp } from '../src/index.js'
import { MemoryStorage } from '../src/lib/backends.js'

const repoConfig = fileURLToPath(new URL('../../saip.yaml', import.meta.url))

async function boot() {
  const ctx = (await createApp({ configPath: repoConfig, storage: new MemoryStorage() })) as any
  return ctx.apiCore.app
}

describe('ApiCoreService routes', () => {
  it('GET /health → 200 status ok + model', async () => {
    const app = await boot()
    const res = await app.request('/health')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.status).toBe('ok')
    expect(body.model).toBe('QuantTrio/Qwen3.5-4B-AWQ')
  })

  it('GET /v1/models advertises only the engineer profile, not its leg adapters', async () => {
    const app = await boot()
    const res = await app.request('/v1/models')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.object).toBe('list')
    expect(body.data.map((m: any) => m.id)).toEqual(['engineer'])
    expect(body.data[0]).toMatchObject({ id: 'engineer', composite: true })
    for (const leg of ['engineer-knowledge', 'engineer-behavior', 'engineer-preference']) {
      expect(body.data.map((m: any) => m.id)).not.toContain(leg)
    }
  })
})
