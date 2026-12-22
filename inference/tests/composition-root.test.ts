/**
 * Composition-root acceptance tier (#76).
 *
 * Every other HttpVllmBackend test constructs the class by hand. Those tests would all have
 * passed — and did pass — while `createApp()` had no working way to build it, because the
 * default construction path (`backendFromEnv()`, driven by `SAIP_VLLM_BASE_URL`) had no test
 * at all. This file tests the wiring, not the parts: nothing is injected, and the collaborator
 * under test is the one production would choose.
 *
 * A real in-process HTTP server stands in for vLLM rather than a mocked `fetch`, so the
 * assertion is "the assembled gateway made an HTTP request to the configured engine and
 * surfaced its reply", which is the promise made to users.
 */
import { describe, it, expect, afterAll, beforeEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from '../src/index.js'
import { seedPromotion } from './helpers/promotion.js'
import { MemoryStorage } from '../src/lib/backends.js'

const repoConfig = fileURLToPath(new URL('../../saip.yaml', import.meta.url))
const repoExtensions = fileURLToPath(new URL('../../.saip/extensions', import.meta.url))

// Dev-mode comes from a config copy, not from injecting an auth bypass: config is data the
// composition root legitimately reads, and bypassing it by injection would hide wiring bugs.
function devModeConfig(): string {
  const src = readText(repoConfig)
  const p = join(mkdtempSync(join(tmpdir(), 'saip-comp-')), 'saip.yaml')
  writeFileSync(p, src.replace('security:\n  dev_mode: false', 'security:\n  dev_mode: true'))
  return p
}
function readText(p: string): string { return readFileSync(p, 'utf8') }

let server: Server | undefined
let stubUrl = ''
const seen: Array<{ path: string; body: any; headers: Record<string, unknown> }> = []

function startStub(): Promise<string> {
  return new Promise((resolve) => {
    server = createServer((req, res) => {
      let raw = ''
      req.on('data', (c) => { raw += c })
      req.on('end', () => {
        seen.push({ path: req.url ?? '', body: raw ? JSON.parse(raw) : undefined, headers: req.headers })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'chatcmpl-stub', object: 'chat.completion', created: 1700000000,
          model: req.url?.includes('completions') ? undefined : 'unknown',
          choices: [{ index: 0, message: { role: 'assistant', content: 'hello from the engine' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 },
        }))
      })
    })
    server!.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server!.address() as AddressInfo).port}/v1`))
  })
}

beforeEach(async () => {
  seen.length = 0
  if (!stubUrl) stubUrl = await startStub()
})

afterAll(async () => { await new Promise<void>((r) => server?.close(() => r())) })

describe('createApp() composition root: env-selected engine backend', () => {
  it('reaches the engine named by SAIP_VLLM_BASE_URL with nothing injected', async () => {
    const saved = process.env.SAIP_VLLM_BASE_URL
    process.env.SAIP_VLLM_BASE_URL = stubUrl
    // Point the adapter cache at a writable directory instead of the container default `/app/adapters`.
    // This is the same production knob the compose stack sets, not an injected fake — the seam under test
    // remains the env-selected engine backend.
    process.env.SAIP_ADAPTER_CACHE_DIR = mkdtempSync(join(tmpdir(), 'saip-adcache-'))
    try {
      // Storage is passed only to seed the adapter index BEFORE boot, because the index is read
      // at construction. It is the same MemoryStorage the app would have built itself, so the
      // seam actually under test here — the engine backend, deliberately NOT injected — stays
      // production-wired. That distinction is the whole point of this file.
      const storage = new MemoryStorage()
      // A complete promotion (files, manifest, index last), not an index alone: since #233 the gateway
      // materializes and verifies adapter bytes before serving them, so an index with no manifest is an
      // interrupted promotion and the loader refuses it rather than answering with base weights.
      await seedPromotion(storage, 'engineer', 42)
      const ctx = (await createApp({ configPath: devModeConfig(), storage, env: { ...process.env, SAIP_EXTENSIONS_DIR: repoExtensions } })) as any

      const res = await ctx.apiChat.app.request('/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'engineer', messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 }),
      })

      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.choices[0].message.content).toBe('hello from the engine')
      // The composition root resolved an HTTP backend from the environment and used it.
      // `seen` now also carries the runtime LoRA registration (#233), so the assertion is about the
      // chat call specifically rather than the first request the stub received.
      const chats = seen.filter((r) => r.path.endsWith('/chat/completions'))
      expect(chats).toHaveLength(1)
      expect(chats[0].path).toBe('/v1/chat/completions')
      // Include what the stub received when this fails: a bare `undefined` here would otherwise mean
      // opening CI logs and adding a print, which is exactly how long debugging took with #233.
      expect(chats[0].body, `stub saw: ${JSON.stringify(seen.map((r) => [r.path, Object.keys(r.body ?? {})]))}`).toBeDefined()
      expect(seen.some((r) => r.path.endsWith('/load_lora_adapter')), 'the promoted adapter was never registered with the engine').toBe(true)
      // Adapters are addressed by name through `model`, per the documented design, and the id
      // is the canonical zero-padded form of the adapter convention (#233). `chats`, not `seen[0]`:
      // the load registration now precedes the chat call, so positional indexing here would assert
      // against whichever request happened to arrive first.
      expect(chats[0].body.model).toBe('engineer@000042')
      // The registration carries the padded name too — engine, cache dir and bucket prefix agree.
      const reg = seen.find((r) => r.path.endsWith('/load_lora_adapter'))!
      expect(reg.body.lora_name).toBe('engineer@000042')
    } finally {
      if (saved === undefined) delete process.env.SAIP_VLLM_BASE_URL
      else process.env.SAIP_VLLM_BASE_URL = saved
    }
  })

  it('answers 503, not a silent hang, when no engine is configured', async () => {
    const saved = process.env.SAIP_VLLM_BASE_URL
    delete process.env.SAIP_VLLM_BASE_URL
    try {
      // Storage is opted into by name — the composition root reads it as data, exactly as it
      // reads configPath. What stays un-injected is the collaborator this file is about: the
      // engine backend, resolved from SAIP_VLLM_BASE_URL by production code.
      const ctx = (await createApp({ configPath: devModeConfig(), env: { ...process.env, SAIP_STORAGE: 'memory', SAIP_EXTENSIONS_DIR: repoExtensions } })) as any
      const res = await ctx.apiChat.app.request('/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
      })
      expect(res.status).toBe(503)
      expect((await res.json()).error.code).toBe('backend_unavailable')
    } finally {
      if (saved !== undefined) process.env.SAIP_VLLM_BASE_URL = saved
    }
  })

  it('surfaces an unreachable configured engine as 503 backend_unavailable', async () => {
    const saved = process.env.SAIP_VLLM_BASE_URL
    // Port 1 never accepts; must be a typed failure, not an unhandled rejection.
    process.env.SAIP_VLLM_BASE_URL = 'http://127.0.0.1:1/v1'
    try {
      const storage = new MemoryStorage()
      // A complete promotion (files, manifest, index last), not an index alone: since #233 the gateway
      // materializes and verifies adapter bytes before serving them, so an index with no manifest is an
      // interrupted promotion and the loader refuses it rather than answering with base weights.
      await seedPromotion(storage, 'engineer', 42)
      const ctx = (await createApp({ configPath: devModeConfig(), storage, env: { ...process.env, SAIP_EXTENSIONS_DIR: repoExtensions } })) as any
      const res = await ctx.apiChat.app.request('/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'engineer', messages: [{ role: 'user', content: 'hi' }], max_tokens: 4 }),
      })
      expect(res.status).toBe(503)
      expect((await res.json()).error.code).toBe('backend_unavailable')
    } finally {
      if (saved === undefined) delete process.env.SAIP_VLLM_BASE_URL
      else process.env.SAIP_VLLM_BASE_URL = saved
    }
  })
})

describe('secret resolution reaches the encrypted store (#93)', () => {
  const built = true

  it('reads a value from the store through the wired composition, with nothing injected', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs')
    const d = mkdtempSync(join(tmpdir(), 'saip-wire-'))
    const path = join(d, 'secrets.enc.json')
    const pass = 'composition-root-passphrase'
    // Seed a real store using the production defaults (env passphrase, no injected provider).
    const { SecretStore, defaultKeySources } = await import('@saip/shared')
    const env = { SAIP_SECRETS_PASSPHRASE: pass, SAIP_SECRETS_FILE: path }
    const store = new SecretStore({ path, keySources: defaultKeySources(env, { storePath: path }) })
    await store.set('SAIP_R2_BUCKET', 'from-the-encrypted-store')

    // The store location arrives through the app's own environment instead of `process.env`.
    // Mutating the process made this file order-dependent, and it is the same #138 class the
    // env-isolation setup exists to end: a gateway that reads a different environment than the
    // one it was handed is not testable, only accidentally passing.
    const ctx = (await createApp({
      configPath: devModeConfig(),
      env: { ...env, SAIP_STORAGE: 'memory', SAIP_R2_BUCKET: '', SAIP_EXTENSIONS_DIR: repoExtensions },
    })) as any
    // The gateway's own secrets service — the wired default, not an injected provider.
    const value = await ctx.secrets.get('SAIP_R2_BUCKET')
    expect(value).toBe('from-the-encrypted-store')
  })

  it('exposes the secret-access gateway as a Cordis service', async () => {
    const ctx = (await createApp({ configPath: devModeConfig(), env: { ...process.env, SAIP_STORAGE: 'memory', SAIP_EXTENSIONS_DIR: repoExtensions } })) as any
    const gw = ctx.secretAccess
    expect(gw).toBeTruthy()
    expect(typeof gw.explain).toBe('function')
    expect(typeof gw.unlock).toBe('function')
  })
})
