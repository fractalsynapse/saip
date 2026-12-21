/**
 * Serving a promoted adapter, at the request boundary (#233).
 *
 * §B's last rung is "→ served". #231 proved an adapter can be trained and promoted; #232 made the
 * profile authoritative for what a training does. Neither made the artifact **usable**: the gateway
 * computed a `engineer-behavior@1` serve id, handed it to vLLM, and the engine — which only answers for what it has
 * loaded — either 404'd or let the base checkpoint answer. `hardware-profiles.md:275` already establishes
 * that bf16-trained LoRA served on the AWQ base is the *proven* direction, and the inference stack has long
 * set `VLLM_ALLOW_RUNTIME_LORA_UPDATING`, so what was missing was never an architecture decision.
 *
 * These cases boot through `createApp()` — the assembly a deployment serves — rather than calling the
 * loader directly, because the defect being guarded is a wiring gap: a plugin that works in isolation and
 * is never installed is exactly what shipped here.
 *
 * The load-bearing assertion in every failure case is the same one: `backend.loaded.length === 0`
 * **together with** a non-2xx response. A 200 from the base model after a failed adapter load is the worst
 * outcome available, because the transcript is indistinguishable from success — the same shape as #225's
 * unauthenticated routes answering 200 and #230's `enabled: false` that nothing enforced.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { MemoryStorage } from '@saip/shared'
import { createApp } from '../src/index.js'
import type { VllmBackend, VllmChatRequest, VllmChatResponse } from '../src/lib/backends.js'
import { VllmBackendError } from '../src/lib/vllm-http.js'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
// The committed profile, the same way api-chat-backend-errors.test.ts reads it: this file asserts
// behaviour of the assembly a deployment serves, so its config must not be a parallel invention.
const repoConfig = fileURLToPath(new URL('../../saip.yaml', import.meta.url))
const base = (await import('../src/lib/config.js')).loadConfig(repoConfig)

// Adapter loading is about promoted leaves, not the engineer profile package. Use a small legacy
// registry so the fixture does not depend on which profile the shipped config advertises.
const adapters = [
  { name: 'engineer-behavior', scope: 'domain', trainable: true, base: 'Qwen/Qwen3.5-4B', training: { strategy: 'corrective_sft', data_scopes: ['sessions', 'feedback'] } },
  { name: 'engineer-knowledge', scope: 'global', trainable: true, base: 'Qwen/Qwen3.5-4B', training: { strategy: 'knowledge_embedding', data_scopes: ['documents'] } },
]

class StubBackend implements VllmBackend {
  loaded: Array<{ name: string; path: string }> = []
  /** Set to a message to make the engine refuse the load, as it does for DoRA or embed/lm_head modules. */
  loadRefusal: string | null = null
  /** Registered model names. `base` exists from boot; adapters appear only after a successful load. */
  models = new Set<string>(['engineer-knowledge', 'base'])

  async chat(req: VllmChatRequest): Promise<VllmChatResponse> {
    if (!this.models.has(req.model)) {
      // Mirrors the real engine: an unregistered LoRA name is a 404, not a base-model answer.
      throw new VllmBackendError(`404 model not found: ${req.model}`, { kind: 'backend_error', status: 404 })
    }
    return {
      choices: [{ index: 0, message: { role: 'assistant', content: `answered by ${req.model}` }, finish_reason: 'stop' }],
      model: req.model,
      usage: { prompt_tokens: 4, completion_tokens: 6 },
    } as unknown as VllmChatResponse
  }

  async loadLora(name: string, path: string): Promise<void> {
    if (this.loadRefusal) throw new VllmBackendError(this.loadRefusal, { kind: 'backend_error', status: 400 })
    this.loaded.push({ name, path })
    this.models.add(name)
  }
}

/** Seed a promoted adapter exactly as #231's r2-sync writes it: files first, manifest naming hashes. */
async function promote(storage: MemoryStorage, adapter: string, version: number, files: Record<string, string>) {
  const prefix = `adapters/${adapter}/v${String(version).padStart(6, '0')}/`
  const manifest = {
    adapter,
    version,
    files: Object.entries(files).map(([name, body]) => ({
      name, sha256: createHash('sha256').update(body, 'utf8').digest('hex'), size: body.length,
    })),
  }
  for (const [name, body] of Object.entries(files)) await storage.put(`${prefix}${name}`, body)
  await storage.put(`${prefix}manifest.json`, JSON.stringify(manifest))
  await storage.put('adapters/_index.json', JSON.stringify({ adapters: { [adapter]: { latest: version, versions: { [version]: 'promoted' } } } }))
  return manifest
}

const LORA_FILES = {
  'adapter_config.json': JSON.stringify({ r: 16, lora_alpha: 32, base_model_name_or_path: 'Qwen/Qwen3.5-4B', peft_type: 'LORA' }),
  // Binary on purpose: this is a .safetensors file, and #231 had to add getBytes before any of this
  // could round-trip. A text-only fixture is what let that bug live in CI.
  'adapter_model.safetensors': String.fromCharCode(0x7b, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xfe, 0x80) + 'weights',
}

let backend: StubBackend
let storage: MemoryStorage
let cacheDirs: string[]

async function boot() {
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  // The gateway path must sit under /app/adapters for the engine mapping to work, so the test points the
  // loader at a real directory tree and overrides the roots the same way a bind mount would.
  const dir = mkdtempSync(join(tmpdir(), 'saip-ad-cache-'))
  cacheDirs.push(dir)
  const ctx = (await createApp({
    storage,
    config: { ...base, extensions: [], security: { dev_mode: true, api_tokens: [] }, adapters, users: [{ id: 'default', adapters: { inference: 'engineer-behavior@latest' } }] },
    adapters,
    vllm: backend,
    // No `latestVersion` injected: the composition root reads `adapters/_index.json` (#198b), which is
    // exactly what this test promotes into. Passing a stub here would replace the behaviour under test —
    // the same mistake #227's `dataDir: '/app/data'` made on the training side, where the fixture erased
    // the distinction it was supposed to be checking.
    adapterCache: { dir, engineDir: dir },
  })) as any
  return ctx.apiChat.app
}

beforeEach(async () => {
  backend = new StubBackend()
  storage = new MemoryStorage()
  cacheDirs = []
})

describe('a promoted adapter is loaded before it is served (#233)', () => {
  it('names `engineer-behavior@1` to the engine, from the bucket, on the request that asks for it', async () => {
    await promote(storage, 'engineer-behavior', 1, LORA_FILES)
    const app = await boot()
    const res = await app.request('/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'engineer-behavior@1', messages: [{ role: 'user', content: 'undo a rebase?' }] }),
    })
    const body = await res.json()
    expect(res.status, JSON.stringify(body)).toBe(200)
    expect(backend.loaded).toHaveLength(1)
    // The padded form is what the resolver sends to the engine, and vLLM registers that exact
// string; an adapter known as `engineer-behavior@1` would 404 every request. Naming lives in @saip/shared
// (#233) so the bucket path, the cache dir and the model name cannot drift apart again.
expect(backend.loaded[0].name).toBe('engineer-behavior@000001')
    // The engine must be given the path IT can stat — a gateway-side /app/adapters path would 404 inside
    // the vllm container, which is the #197b two-views-of-one-volume bug in a new costume.
    expect(backend.loaded[0].path).toContain('engineer-behavior/v000001')
    expect(body.choices[0].message.content).toContain('engineer-behavior@000001') // the base model answered an adapter request
  })

  it('loads once per version, however many requests follow', async () => {
    await promote(storage, 'engineer-behavior', 1, LORA_FILES)
    const app = await boot()
    for (let i = 0; i < 3; i++) {
      await app.request('/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'engineer-behavior@1', messages: [{ role: 'user', content: 'x' }] }),
      })
    }
    // max_loras is 4 on the 12 GB tier: re-posting every request wastes slots and can evict a live adapter.
    expect(backend.loaded).toHaveLength(1)
  })

  it('two versions of one adapter are two registrations', async () => {
    await promote(storage, 'engineer-behavior', 1, LORA_FILES)
    await promote(storage, 'engineer-behavior', 2, { ...LORA_FILES, 'adapter_model.safetensors': 'other-bytes' })
    const app = await boot()
    for (const m of ['engineer-behavior@1', 'engineer-behavior@2']) {
      await app.request('/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: m, messages: [{ role: 'user', content: 'x' }] }),
      })
    }
    expect(backend.loaded.map((l) => l.name).sort()).toEqual(['engineer-behavior@000001', 'engineer-behavior@000002'])
  })

  it('resolves a bare `engineer-behavior` to the index latest and serves that', async () => {
    await promote(storage, 'engineer-behavior', 3, LORA_FILES)
    const app = await boot()
    const res = await app.request('/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'engineer-behavior', messages: [{ role: 'user', content: 'x' }] }),
    })
    expect(res.status).toBe(200)
    expect(backend.loaded.map((l) => l.name)).toEqual(['engineer-behavior@000003'])
  })
})

describe('an adapter that cannot be served is an error, never a base-model answer (#233)', () => {
  it('a hash mismatch against the promotion manifest fails the request', async () => {
    const manifest = await promote(storage, 'engineer-behavior', 1, LORA_FILES)
    // Simulate replication that wrote a different object than the manifest describes.
    await storage.put('adapters/engineer-behavior/v000001/adapter_model.safetensors', 'tampered-bytes')
    const app = await boot()
    const res = await app.request('/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'engineer-behavior@1', messages: [{ role: 'user', content: 'x' }] }),
    })
    expect(res.status).toBeGreaterThanOrEqual(500)
    const err = (await res.json()).error
    expect(err.code).toMatch(/adapter/)
    expect(err.message).toContain('manifest')
    expect(manifest.files).toHaveLength(2)
    expect(backend.loaded, 'a mismatched adapter must not reach the engine').toHaveLength(0)
  })

  it('a stale pin names the prefix rather than inventing a version', async () => {
    // v1 is promoted, the request pins v7. The engine *could* answer for a name it already knows, so
    // this is the case where pass-through would be indistinguishable from success: the caller asked for
    // an adapter version that does not exist, and a base-model 200 would read as if it did.
    await promote(storage, 'engineer-behavior', 1, LORA_FILES)
    const app = await boot()
    const res = await app.request('/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'engineer-behavior@7', messages: [{ role: 'user', content: 'x' }] }),
    })
    expect(res.status).toBe(503)

    const err = (await res.json()).error
    expect(err.code).toBe('adapter_unavailable')
    expect(err.message).toMatch(/adapters\/engineer-behavior\/v000007/)
    expect(backend.loaded).toHaveLength(0)
  })

  it("the engine's own refusal is surfaced verbatim (DoRA, embed/lm_head)", async () => {
    await promote(storage, 'engineer-behavior', 1, LORA_FILES)
    backend.loadRefusal = 'lora_magnitude_vector is unsupported LoRA weight'
    const app = await boot()
    const res = await app.request('/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'engineer-behavior@1', messages: [{ role: 'user', content: 'x' }] }),
    })
    expect(res.status).toBeGreaterThanOrEqual(500)
    const err = (await res.json()).error
    expect(err.code).toMatch(/adapter/)
    // The operator must be able to tell "engine rejected this adapter shape" from "engine is down":
    // one points at the compiler, the other at the container.
    expect(err.message).toContain('lora_magnitude_vector')
  })

  it('a manifest without per-file hashes is refused, never verified less strictly', async () => {
    // Promotions written before #233 stored `files` as a bare string array. Treating a missing digest
    // as "skip the check" would be the silent-degradation failure this loader exists to prevent, so it
    // refuses and names what is missing instead.
    await promote(storage, 'engineer-behavior', 1, LORA_FILES)
    const legacy = JSON.parse((await storage.get('adapters/engineer-behavior/v000001/manifest.json'))!)
    legacy.files = legacy.files.map((f: any) => f.name)
    await storage.put('adapters/engineer-behavior/v000001/manifest.json', JSON.stringify(legacy))
    const app = await boot()
    const res = await app.request('/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'engineer-behavior@1', messages: [{ role: 'user', content: 'x' }] }),
    })
    expect(res.status).toBe(502)
    const err = (await res.json()).error
    expect(err.code).toBe('adapter_manifest_invalid')
    expect(err.message).toMatch(/predates per-file hashes/)
    expect(backend.loaded).toHaveLength(0)
  })

  it('an unpromoted adapter name is refused, and nothing is loaded', async () => {
    // `engineer-knowledge` is a trainable adapter with no promotion in this bucket. The resolver refuses it rather
    // than quietly serving the base checkpoint under an adapter's name, and the loader never reaches the
    // engine — so a caller cannot mistake base-model output for adapter behaviour.
    const app = await boot()
    const res = await app.request('/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'engineer-knowledge', messages: [{ role: 'user', content: 'x' }] }),
    })
    expect([400, 404, 503]).toContain(res.status)
    const body = await res.json()
    expect(body.error.message).toMatch(/engineer-knowledge/)
    expect(backend.loaded, 'nothing was promoted, so nothing should be registered').toHaveLength(0)
  })
})

/**
 * #324: the loader's registry must not outlive the engine it describes.
 *
 * Observed on a live §D run: the loop stopped the engine for training, restarted it, served the promoted
 * adapter, and the second chat turn failed with vLLM's own words —
 *   502 {"message":"The model `engineer-behavior@000001` does not exist."}
 * while `engineer-behavior@000001` was correctly promoted in the bucket. `adapter-loader.ts` only ever *sets*
 * `this.loaded` (line 227; grep finds no `delete`/`clear`), so after a restart the gateway "knew" it had
 * registered an adapter that vLLM had forgotten entirely, returned the stale hit from `ensure()` without
 * loading, and sent a request the engine could not honour. AGENTS.md: output describes reality — the
 * gateway asserted a registration that was not true.
 */
describe('an engine restart invalidates the loader registry (#324)', () => {
  const chat = (app: any, model: string) => app.request('/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'undo a rebase' }] }),
  })

  it('re-registers an adapter after the engine forgot it', async () => {
    await promote(storage, 'engineer-behavior', 1, LORA_FILES)
    const app = await boot()

    const first = await chat(app, 'engineer-behavior@1')
    expect(first.status, JSON.stringify(await first.json())).toBe(200)
    expect(backend.loaded).toHaveLength(1)

    // Simulate the restart the §D loop performs between train and serve. vLLM drops every runtime-loaded
    // LoRA from BOTH views: the load log and the served-model registry. Nothing on the gateway side
    // changes — the bucket, the cache and the adapter index are all intact, which is precisely why the
    // gateway's own memo is the only thing left claiming the adapter is loaded.
    backend.loaded.length = 0
    backend.models.delete('engineer-behavior@000001')

    const second = await chat(app, 'engineer-behavior@1')
    const secondBody = await second.json()
    expect(second.status, JSON.stringify(secondBody)).toBe(200)
    // THE bug: today `ensure()` returns the memoized record and loadLora is never called again, so the
    // engine 404s. The registry must not survive the thing it describes.
    expect(backend.loaded.map((l) => l.name), 'the adapter was never re-registered after the restart')
      .toContain('engineer-behavior@000001')
  })

  it('reports a named SAIP error when re-registration is refused, not the engine raw message', async () => {
    await promote(storage, 'engineer-behavior', 2, LORA_FILES)
    backend.loadRefusal = 'no free LoRA slot'
    const app = await boot()
    const res = await chat(app, 'engineer-behavior@2')
    const body = await res.json()
    expect(res.status).toBeGreaterThanOrEqual(500)
    // A relayed vLLM "model does not exist" sends the operator to the wrong component; the gateway knows
    // it failed to load, and must say so (#320's lesson about naming the cause it actually observed).
    expect(JSON.stringify(body.error ?? body)).toMatch(/adapter_not_loaded|adapter_load_refused|engine refused/i)
  })
})
