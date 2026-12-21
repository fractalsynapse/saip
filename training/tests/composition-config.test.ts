import { describe, it, expect } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStorage } from '@saip/shared'
import { createApp } from '../src/index.js'

const config = (over: Record<string, unknown> = {}) => ({
  security: { dev_mode: true },
  collections: [
    { name: 'comp-sessions', kind: 'sessions' },
    { name: 'comp-feedback', kind: 'feedback' },
    { name: 'comp-knowledge', kind: 'knowledge', sources: [{ type: 'uploads' }] },
  ],
  strategies: [
    {
      name: 'comp-knowledge',
      plugin: 'knowledge_embedding',
      base: 'Qwen/Qwen3.5-4B',
      collections: ['comp-knowledge'],
      benchmark: 'comp-knowledge-suite',
    },
    {
      name: 'comp-behavior',
      plugin: 'corrective_sft',
      base: 'Qwen/Qwen3.5-4B',
      collections: ['comp-sessions', 'comp-feedback'],
      benchmark: 'comp-behavior-suite',
    },
  ],
  profiles: [
    {
      name: 'comp-profile',
      base: 'Qwen/Qwen3.5-4B',
      strategies: [
        { strategy: 'comp-knowledge', weight: 0.5 },
        { strategy: 'comp-behavior', weight: 0.5 },
      ],
      promotion: { gate: 'profile-benchmark', margin: 0.02 },
    },
  ],
  suites: [{ id: 'comp-knowledge-suite', benchmarks: [{ provider: 'recall' }] }, { id: 'comp-behavior-suite', benchmarks: [{ provider: 'recall' }] }],
  ...over,
}) as any

const env = () => ({ SAIP_SECRETS_FILE: join(mkdtempSync(join(tmpdir(), 'saip-comp-secrets-')), 'secrets.enc.json') })

describe('training composition config wiring', () => {
  it('compiles strategies and model profiles and queues work for a compiled leg', async () => {
    const storage = new MemoryStorage()
    await storage.put('sessions/s1/manifest.json', JSON.stringify({ id: 's1', started_at: '2026-01-01T00:00:00Z' }))
    await storage.put('sessions/s1/conversation.jsonl', '{"role":"user","content":"go"}\n{"role":"assistant","content":"done"}\n')
    await storage.put('feedback/f1.json', JSON.stringify({ id: 'f1', session_id: 's1', reward: 2, created_at: '2026-01-01T00:00:00Z' }))
    const ctx = (await createApp({ config: config(), storage, env: env() })) as any
    const adapters = ctx.learningApi.registryAdapters as any[]
    expect(adapters.map((adapter) => adapter.name).sort())
      .toEqual(['comp-behavior', 'comp-knowledge', 'comp-profile'])
    const profile = adapters.find((adapter) => adapter.name === 'comp-profile')
    expect(profile).toMatchObject({
      trainable: false,
      composite: {
        components: [
          { adapter: 'comp-knowledge', weight: 0.5 },
          { adapter: 'comp-behavior', weight: 0.5 },
        ],
      },
      profile: {
        benchmarkWeights: { 'comp-knowledge': 0.5, 'comp-behavior': 0.5 },
        benchmarkSuites: {
          'comp-knowledge': 'comp-knowledge-suite',
          'comp-behavior': 'comp-behavior-suite',
        },
      },
      promotion: { gate: 'profile-benchmark', margin: 0.02 },
    })

    const res = await ctx.learningApi.app.request('/v1/learning/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ adapter: 'comp-behavior' }),
    })
    expect(res.status).toBe(202)
    const job = await res.json() as any
    expect(job).toMatchObject({
      adapter: 'comp-behavior',
      strategy: 'corrective_sft',
      collections: ['comp-sessions', 'comp-feedback'],
    })
  })

  it('refuses an invalid composition at boot', async () => {
    const invalid = config({
      profiles: [{
        name: 'comp-profile',
        base: 'Qwen/Qwen3.5-4B',
        strategies: [{ strategy: 'comp-knowledge', weight: 0.5 }],
      }],
    })
    await expect(createApp({ config: invalid, storage: new MemoryStorage(), env: env() }))
      .rejects.toThrow(/invalid composition config/i)
  })
})
