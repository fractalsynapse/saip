import { describe, it, expect } from 'vitest'
import { fileURLToPath } from 'node:url'
import { createApp } from '../src/index.js'
import { MemoryStorage } from '../src/lib/backends.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tokenConfigPath, TEST_TOKEN_VALUE } from './helpers/authed.js'
import type { SaipRuntimeConfig } from '../src/lib/config.js'

const repoConfig = fileURLToPath(new URL('../../saip.yaml', import.meta.url))
const repoExtensions = fileURLToPath(new URL('../../.saip/extensions', import.meta.url))

describe('createApp wiring', () => {
  it('boots with injected config + storage and exposes gateway state', async () => {
    const storage = new MemoryStorage()
    const ctx = (await createApp({ storage, configPath: repoConfig })) as any
    expect(ctx.adapterRegistry).toBeDefined()
    expect(typeof ctx.gatewayState?.storage?.put).toBe('function')
    // Asserted as the SET, not a count: a numeric assert breaks on every legitimate new profile and
    // tells an reader nothing about which adapters the gateway actually loaded (#331 added `preference`).
    expect(ctx.gatewayState.config.adapters.map((a: { name: string }) => a.name).sort())
      .toEqual(['engineer', 'engineer-behavior', 'engineer-knowledge', 'engineer-preference'])
    // same storage instance is shared across plugins
    await ctx.gatewayState.storage.put('x', 'y')
    expect(await storage.get('x')).toBe('y')
  })

  it('reads config through loadConfig() when nothing is injected, and refuses storage silently (#198)', async () => {
    const prev = process.env.SAIP_CONFIG
    process.env.SAIP_CONFIG = repoConfig
    try {
      // The committed `saip.yaml` interpolates `${SAIP_R2_BUCKET:-}`, so this checkout has an
      // empty bucket and env-isolation guarantees no shell value leaks in. That is precisely the
      // configuration that used to boot a gateway onto a Map. It must now refuse, naming the
      // variable, instead of reporting success for writes that die at restart.
      await expect(createApp()).rejects.toThrow(/SAIP_R2_BUCKET/)
    } finally {
      if (prev === undefined) delete process.env.SAIP_CONFIG
      else process.env.SAIP_CONFIG = prev
    }
  })

  it('boots with config read from disk once memory is opted into by name (#198)', async () => {
    const saved = { ...process.env }
    process.env.SAIP_CONFIG = repoConfig
    process.env.SAIP_STORAGE = 'memory'
    const lines: string[] = []
    const realWrite = process.stderr.write.bind(process.stderr)
    ;(process as any).stderr.write = (c: any) => { lines.push(String(c)); return true }
    try {
      const ctx = (await createApp()) as any
      expect(ctx.gatewayState.config.model.base).toBe('QuantTrio/Qwen3.5-4B-AWQ')
      expect(typeof ctx.gatewayState.storage.list).toBe('function')
      // Opt-in is only honest if it is loud: the line must actually have been printed.
      expect(lines.join('')).toContain('EXPLICIT MEMORY')
      expect(lines.join('')).toContain('dies at restart')
    } finally {
      ;(process as any).stderr.write = realWrite
      for (const k of ['SAIP_CONFIG', 'SAIP_STORAGE']) {
        if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]!
      }
    }
  })

  it('throws on an invalid composition at boot', async () => {
    const bad: SaipRuntimeConfig = {
      model: { base: '' },
      users: [],
      adapters: [
        { name: 'a', scope: 'user', trainable: false, composite: { gain: 1, merge: 'weighted_linear', components: [{ adapter: 'a', weight: 1 }, { adapter: 'b', weight: 1 }] } } as any,
        { name: 'b', scope: 'global', trainable: true, training: { strategy: 's', data_scopes: ['documents'] } } as any,
      ],
      inference: { port: 8000, maxLoras: 4, systemone: { enabled: false } },
    }
    await expect(createApp({ config: bad, storage: new MemoryStorage() })).rejects.toThrow(/composition/i)
  })
})

/**
 * #324 item 2: the reset hook must have a caller, and a mutating route must be authenticated.
 *
 * `adapterLoader.reset()` shipped with no caller, so the only invalidation was reactive (evict-on-404 +
 * retry). The §D loop restarts the engine deliberately between training and serving — the precise moment
 * the gateway's registry goes stale — so it needs an explicit way to say "forget what you registered".
 *
 * The route cannot ride api-core's existing unauthenticated reads: forcing LoRA reloads is a latency/DoS
 * lever on a single-GPU deploy, and `api-inference.mdx` already states that anything able to steer or
 * disturb training is protected (#196's reasoning for `/v1/data/feedback`).
 *
 * The loader only exists when a vLLM backend is attached (`index.ts:219`), so the boot mirrors
 * `adapter-loading.test.ts`'s shape: a stub backend plus a real temp cache dir.
 */
describe('POST /v1/adapters/reset (#324)', () => {
  const stubBackend = () => {
    const models = new Set<string>(['base'])
    return {
      models,
      async chat(req: any) {
        if (!models.has(req.model)) throw new Error(`404 model not found: ${req.model}`)
        return { id: 'x', created: 1, model: req.model, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }
      },
      async loadLora(name: string) { models.add(name) },
    }
  }

  // Composed the way production is: the real config path (so the guard exists and is strict), the
  // injected token resolved from the environment, and a stub vLLM so AdapterLoaderService installs at
  // all — `index.ts:219` only registers it when a backend is attached.
  const bootWithLoader = async (vllm?: unknown) => {
    const dir = mkdtempSync(join(tmpdir(), 'saip-reset-test-'))
    return await createApp({
      configPath: tokenConfigPath(),
      storage: new MemoryStorage(),
      env: { SAIP_STORAGE: 'memory', SAIP_SUITE_TOKEN: TEST_TOKEN_VALUE, SAIP_EXTENSIONS_DIR: repoExtensions },
      ...(vllm ? { vllm, adapterCache: { dir, engineDir: '/adapters' } } : {}),
    } as never) as any
  }

  it('requires a credential before it will forget registrations', async () => {
    const ctx = await bootWithLoader(stubBackend())
    const res = await ctx.server.app.request('/v1/adapters/reset', { method: 'POST' })
    expect(res.status, 'a mutating route answered without a credential').toBe(401)
  })

  it('reports how many registrations it evicted, and clearing is idempotent', async () => {
    const backend = stubBackend()
    const ctx = await bootWithLoader(backend)
    expect(ctx.adapterLoader, 'the loader was not installed with a vllm backend').toBeTruthy()
    ctx.adapterLoader.loaded.set('engineer-behavior@000001', { name: 'engineer-behavior@000001', adapter: 'engineer-behavior', version: 1, enginePath: '/adapters/engineer-behavior/v000001', files: [] })
    const headers = { authorization: `Bearer ${TEST_TOKEN_VALUE}` }
    const first = await ctx.server.app.request('/v1/adapters/reset', { method: 'POST', headers })
    const firstBody = await first.json()
    expect(first.status, JSON.stringify(firstBody)).toBe(200)
    expect(firstBody.evicted).toBe(1)
    const second = await ctx.server.app.request('/v1/adapters/reset', { method: 'POST', headers })
    const secondBody = await second.json()
    expect(secondBody.evicted, `second reset returned ${JSON.stringify(secondBody)}`).toBe(0)
    expect(ctx.adapterLoader.list()).toHaveLength(0)
  })

  it('answers 503 rather than 404 when no engine is attached', async () => {
    // No vLLM means no loader. A 404 would send an operator wiring a restart to hunt for a routing
    // bug; 503 names the real cause (#320's lesson).
    const ctx = await bootWithLoader()
    const target = ctx.server?.app ?? ctx.apiCore.app
    const res = await target.request('/v1/adapters/reset', {
      method: 'POST', headers: { authorization: `Bearer ${TEST_TOKEN_VALUE}` },
    })
    const body = await res.json()
    expect(res.status, JSON.stringify(body)).toBe(503)
    expect(body.error.code).toBe('backend_unavailable')
  })
})
