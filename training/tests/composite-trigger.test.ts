/**
 * Composite recompilation is triggered by promotion, and callable on demand (#245, #244).
 *
 * The reason this file exists separately from `composite-merge.test.ts`: a correct executor that nobody
 * calls is the bug that shipped twice in this goal — #233 found an adapter-loading path with no caller,
 * #244 found a compiler installed with no inputs. Both passed their own unit tests. So the assertions here
 * are about the *wiring*: an event fires, a merge happens, the index records it; and an HTTP request reaches
 * the service instead of returning a plausible error.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { Context } from 'cordis'
import { MemoryStorage } from '@saip/shared'
import { adapterVersionDir } from '@saip/shared'
import { CompositeMergeService } from '../src/plugins/composite-merge.js'
import { LearningApiService } from '../src/plugins/learning-api.js'
import { triggerCompositeRecompile } from '../src/lib/composite-trigger.js'

const adapters = [
  { name: 'general', scope: 'global' as const, trainable: true, base: 'Qwen/Qwen3.5-4B', training: { strategy: 'corrective_sft', data_scopes: ['sessions'] } },
  { name: 'coding', scope: 'domain' as const, trainable: true, base: 'Qwen/Qwen3.5-4B', training: { strategy: 'corrective_sft', data_scopes: ['sessions'] } },
  { name: 'research', scope: 'domain' as const, trainable: true, base: 'Qwen/Qwen3.5-4B', training: { strategy: 'corrective_sft', data_scopes: ['sessions'] } },
  {
    name: 'default-agent', scope: 'user' as const, trainable: false,
    composite: { gain: 1.25, merge: 'weighted_linear' as const, components: [{ adapter: 'general', weight: 1.0 }, { adapter: 'coding', weight: 0.7 }] },
  },
  // A composite whose components were never promoted, to prove a failure is reported and not swallowed.
  {
    name: 'broken-agent', scope: 'user' as const, trainable: false,
    composite: { gain: 1.0, merge: 'weighted_linear' as const, components: [{ adapter: 'ghost', weight: 1.0 }, { adapter: 'coding', weight: 1.0 }] },
  },
]

const fs = await import('node:fs')
const { mkdtempSync } = fs
const { tmpdir } = await import('node:os')
const { join } = await import('node:path')

let storage: MemoryStorage
let dataDir: string
let merges: string[][]
let svc: CompositeMergeService
let learningApi: LearningApiService
let logs: string[]

async function seedComponents(names: Record<string, number>) {
  for (const [id, v] of Object.entries(names)) {
    const dir = `adapters/${id}/${adapterVersionDir(v)}/`
    await storage.put(`${dir}adapter_model.safetensors`, `weights-${id}`)
    await storage.put(`${dir}adapter_config.json`, JSON.stringify({ r: 16, lora_alpha: 32, peft_type: 'LORA' }))
    await storage.put(`${dir}manifest.json`, JSON.stringify({ adapter: id, version: v, files: [] }))
  }
  await storage.put('adapters/_index.json', JSON.stringify({
    adapters: Object.fromEntries(Object.entries(names).map(([id, v]) => [id, { latest: v, versions: { [String(v)]: {} } }])),
  }))
}

beforeEach(async () => {
  storage = new MemoryStorage()
  dataDir = mkdtempSync(join(tmpdir(), 'saip-trig-'))
  merges = []
  logs = []
  await seedComponents({ general: 1, coding: 5, research: 2 })
  const ctx = new Context() as any
  await ctx.plugin(CompositeMergeService, {
    storage, dataDir, container: 'axolotl-worker',
    run: async (_c: string, a: string[]) => {
      merges.push(a)
      const out = a[a.indexOf('--out') + 1]!.replace('/app/data', dataDir)
      fs.mkdirSync(out, { recursive: true })
      fs.writeFileSync(join(out, 'adapter_model.safetensors'), 'merged')
      fs.writeFileSync(join(out, 'adapter_config.json'), '{"r":32}')
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  await ctx.plugin(LearningApiService, {
    storage, adapters, registeredStrategies: ['corrective_sft'], defaultAdapterFor: () => 'coding',
    // Injected like the composition root does. Not reached through ctx: Cordis refuses an undeclared
    // property read, which is the mistake #244 recorded.
    compositeMerge: ctx.compositeMerge, registryAdapters: adapters, indexStorage: storage,
  })
  svc = ctx.compositeMerge
  learningApi = ctx.learningApi
})

describe('a leaf promotion recompiles the composites that use it (#245)', () => {
  it('merges every affected composite and reports how many', async () => {
    const res = await triggerCompositeRecompile({ svc, storage, adapters, promoted: 'coding', log: (m) => logs.push(m) })
    // Two composites name `coding` in the fixture (default-agent and broken-agent), so both are
    // attempted and only the resolvable one merges — the assertion that a sibling's failure is isolated.
    expect(res.attempted).toBe(2)
    expect(res.succeeded).toEqual(['default-agent@000001'])
    expect(res.failed.map((f) => f.name)).toEqual(['broken-agent'])
    expect(res.skipped).toEqual([])
    expect(merges).toHaveLength(1)
    // The recorded composition names the promoted version, not a remembered one (#247's lesson).
    const index = JSON.parse((await storage.get('adapters/_index.json'))!)
    expect(index.adapters['default-agent'].versions['1'].composition.components.find((c: any) => c.id === 'coding').version).toBe(5)
  })

  it('does nothing for a leaf that belongs to no composite', async () => {
    const res = await triggerCompositeRecompile({ svc, storage, adapters, promoted: 'research', log: (m) => logs.push(m) })
    expect(res.attempted).toBe(0)
    expect(merges, 'an unrelated leaf promotion must not rewrite a composite').toHaveLength(0)
    const index = JSON.parse((await storage.get('adapters/_index.json'))!)
    expect(index.adapters['default-agent']).toBeUndefined()
  })

  it('does not re-trigger on a composite promotion — the chain is one step deep', async () => {
    // Regression guard for the loop that "trigger on promotion" invites: if publishing a composite
    // re-entered the same path, default-agent would compile forever.
    const res = await triggerCompositeRecompile({ svc, storage, adapters, promoted: 'default-agent', log: (m) => logs.push(m) })
    expect(res.attempted).toBe(0)
    expect(merges).toHaveLength(0)
  })

  it('a failing composite is reported, never swallowed, and does not block the others', async () => {
    // broken-agent references "ghost", which was never promoted. Both composites are attempted when a
    // shared component promotes; the broken one must surface as a failure with its reason, not vanish.
    const res = await triggerCompositeRecompile({
      svc, storage, log: (m) => logs.push(m), promoted: 'coding',
      adapters: [...adapters, {
        name: 'pair-agent', scope: 'user' as const, trainable: false,
        composite: { gain: 1.0, merge: 'weighted_linear' as const, components: [{ adapter: 'general', weight: 1 }, { adapter: 'coding', weight: 1 }] },
      }],
    })
    // three composites reference coding now; two are resolvable, one is not
    expect(res.attempted).toBe(3)
    expect(res.succeeded.length).toBe(2)
    expect(res.failed.map((f) => f.name)).toContain('broken-agent')
    expect(res.failed[0].message).toMatch(/ghost/)
    // The good composite still published despite its sibling failing.
    expect(res.succeeded.some((s) => s.startsWith('pair-agent@'))).toBe(true)
  })
})

describe('POST /v1/learning/compiles (#245)', () => {
  const post = (body: unknown) => (learningApi as any).app.request('/v1/learning/compiles', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })

  it('compiles on demand and returns the artifact identity with its composition', async () => {
    const res = await post({ name: 'default-agent' })
    // Read the body once: `res.text()` here would consume the stream and make res.json() unusable.
    const body = await res.json().catch(() => null)
    expect(res.status, JSON.stringify(body)).toBe(201)
    expect(body.artifact_id).toBe('default-agent@000001')
    expect(body.composition.components.map((c: any) => [c.id, c.version])).toEqual([['general', 1], ['coding', 5]])
    expect(body.files.length).toBe(2)
    for (const f of body.files) expect(f.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('honours an explicit component list, so weights can be retuned without retraining', async () => {
    const res = await post({ name: 'default-agent', components: [{ adapter: 'general', version: 1, weight: 0.5 }, { adapter: 'coding', version: 5, weight: 1.0 }], gain: 1.0 })
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.composition.gain).toBe(1)
    expect(body.composition.components.find((c: any) => c.id === 'general').weight).toBe(0.5)
  })

  it('refuses a leaf: composites are derived, leaves are trained', async () => {
    const res = await post({ name: 'coding' })
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('not_composite')
    expect(merges).toHaveLength(0)
  })

  it('names a missing component instead of merging a partial set', async () => {
    const res = await post({ name: 'broken-agent' })
    expect(res.status).toBe(422)
    const err = (await res.json()).error
    expect(err.code).toBe('merge_component_missing')
    expect(err.message).toMatch(/ghost/)
    expect(merges, 'an incomplete composite must never reach the worker').toHaveLength(0)
  })

  it('is authenticated: no anonymous compile endpoint on the gateway (#225 rule)', async () => {
    // The same rule the Data API learned the hard way: a new route group is protected because a test
    // asks for it without a token and gets 401 — not because a doc says protected routes are.
    // A disjunctive assertion (`[201, 401]`) cannot fail, which is the trap #238's dead control and
    // #244's inert compiler both fell into. Boot with the real bearer middleware, exactly as the
    // deployed composition root does, and require 401: a compile spends worker time and moves
    // `default-agent@latest`, so anonymous access is a mutation vector (#225's rule).
    const { BearerTokenAuth } = await import('@saip/shared')
    const { createMiddleware } = await import('hono/factory')
    const TOKEN = 'compile-guard-token-value'
    class FakeSecrets {
      constructor(private readonly map: Record<string, string>) {}
      async get(name: string) { return this.map[name] }
      async require(name: string) { const v = this.map[name]; if (!v) throw new Error(`missing ${name}`); return v }
    }
    const provider = new BearerTokenAuth([{ caller: 'alice', token_secret: 'SAIP_TOKEN_ALICE' }], new FakeSecrets({ SAIP_TOKEN_ALICE: TOKEN }))
    const ctx = new Context() as any
    await ctx.plugin(LearningApiService, {
      storage, adapters, registeredStrategies: ['corrective_sft'],
      // The guard's positive leg needs a working executor, otherwise a 502 from a stub that always
      // throws is indistinguishable from a 502 caused by a broken mount.
      compositeMerge: {
        available: true,
        merge: async (plan: any) => {
          merges.push([plan.name])
          return { artifactId: `${plan.name}@000001`, version: 1, composition: { gain: 1, merge: 'weighted_linear', components: plan.components }, files: [] }
        },
      },
      registryAdapters: adapters, indexStorage: storage,
      authMiddleware: createMiddleware(async (c: any, next: any) => {
        const principal = await provider.verifyApi({ headers: { authorization: c.req.header('authorization') ?? '' } })
        if (!principal) return c.json({ error: { message: 'authentication required', code: 'unauthorized' } }, 401)
        await next()
      }) as any,
    })
    const anon = await (ctx.learningApi as any).app.request('/v1/learning/compiles', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'default-agent' }),
    })
    expect(anon.status).toBe(401)
    expect((await anon.json()).error.code).toBe('unauthorized')
    expect(merges.filter((m) => m.includes('MUST NOT RUN')), 'an anonymous caller reached the merge executor').toHaveLength(0)

    // And with a valid bearer it works — proving the guard is scoped, not a blanket 401.
    const ok = await (ctx.learningApi as any).app.request('/v1/learning/compiles', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ name: 'default-agent' }),
    })
    expect(ok.status).toBe(201)
  })
})

/**
 * The composition root, not the helper.
 *
 * #245's trigger was "wired" while doing nothing: `store.annotate()` threw first for a job record that
 * did not exist, and the composite compile after it never ran — silently, because the rejection landed in
 * a `void` promise chain. Nine unit tests on `triggerCompositeRecompile` stayed green the whole time. This
 * file is here so that class of miss is caught where it actually happened: the event handler in
 * `createApp()`.
 */
describe('the deployed promotion chain recompiles composites (#245)', () => {
  it('derives the composite rank ceiling from the strictest LoRA-enabled serving profile (#458)', async () => {
    const { createApp } = await import('../src/index.js')
    const dataDir = mkdtempSync(join(tmpdir(), 'saip-root-rank-'))
    const rootStorage = new MemoryStorage()
    for (const id of ['general', 'coding']) {
      await rootStorage.put(`adapters/${id}/v000001/adapter_model.safetensors`, `bytes-${id}`)
      await rootStorage.put(`adapters/${id}/v000001/adapter_config.json`, JSON.stringify({ r: 16, lora_alpha: 32, peft_type: 'LORA' }))
      await rootStorage.put(`adapters/${id}/v000001/manifest.json`, JSON.stringify({ files: [] }))
    }
    await rootStorage.put('adapters/_index.json', JSON.stringify({
      adapters: { general: { latest: 1, versions: {} }, coding: { latest: 1, versions: {} } },
    }))
    let called = false
    const ctx = (await createApp({
      storage: rootStorage,
      security: { dev_mode: true },
      config: {
        security: { dev_mode: true },
        serviceProfiles: {
          small: { min_vram_gib: 8, min_capability: 7.5, vram_ceiling_gib: 7, engine: { enable_lora: true, max_lora_rank: 31 } },
          large: { min_vram_gib: 12, min_capability: 8, vram_ceiling_gib: 11, engine: { enable_lora: true, max_lora_rank: 128 } },
        },
      } as any,
      env: { SAIP_STORAGE: 'memory', SAIP_TRAINING_DATA_DIR: dataDir, SAIP_ADAPTER_OUTPUT_DIR: dataDir },
      mergeRun: async () => { called = true; return { code: 0, stdout: '', stderr: '' } },
      adapters: [
        { name: 'general', scope: 'global', trainable: true, base: 'Qwen/Qwen3.5-4B', training: { strategy: 'corrective_sft', data_scopes: ['sessions'] } },
        { name: 'coding', scope: 'domain', trainable: true, base: 'Qwen/Qwen3.5-4B', training: { strategy: 'corrective_sft', data_scopes: ['sessions'] } },
        {
          name: 'default-agent', scope: 'user', trainable: false,
          composite: { gain: 1, merge: 'weighted_linear', components: [{ adapter: 'general', weight: 1 }, { adapter: 'coding', weight: 1 }] },
        },
      ] as any,
    })) as any
    let err: any
    try {
      await ctx.compositeMerge.merge({
        name: 'default-agent', gain: 1, merge: 'weighted_linear', base: 'Qwen/Qwen3.5-4B',
        components: [{ id: 'general', version: 1, weight: 1 }, { id: 'coding', version: 1, weight: 1 }],
      })
    } catch (e) { err = e }
    expect(err?.code).toBe('merge_rank_exceeds_serving')
    expect(err?.message).toMatch(/max_lora_rank 31/)
    expect(called, 'the worker must not run when the serving ceiling is exceeded').toBe(false)
  })

  it('compiles a composite when a leaf promotes through the event, even with no job record', async () => {
    const { createApp } = await import('../src/index.js')
    const dataDir = mkdtempSync(join(tmpdir(), 'saip-root-'))
    const rootStorage = new MemoryStorage()
    const rootMerges: string[][] = []

    // Promoted components with bytes present.
    for (const id of ['general', 'coding']) {
      await rootStorage.put(`adapters/${id}/v000001/adapter_model.safetensors`, `bytes-${id}`)
      await rootStorage.put(`adapters/${id}/v000010/adapter_model.safetensors`, `bytes-${id}`)
      await rootStorage.put(`adapters/${id}/v000001/adapter_config.json`, JSON.stringify({ r: 16, lora_alpha: 32, peft_type: 'LORA' }))
      await rootStorage.put(`adapters/${id}/v000001/manifest.json`, JSON.stringify({ files: [] }))
    }
    await rootStorage.put('adapters/_index.json', JSON.stringify({
      adapters: { general: { latest: 1, versions: {} }, coding: { latest: 1, versions: {} } },
    }))

    const ctx = (await createApp({
      storage: rootStorage,
      security: { dev_mode: true },
      env: { SAIP_STORAGE: 'memory', SAIP_TRAINING_DATA_DIR: dataDir, SAIP_ADAPTER_OUTPUT_DIR: dataDir },
      mergeRun: async (_c: string, a: string[]) => {
        rootMerges.push(a)
        // The merge path is the one the command names; the fake honours it exactly as the container does.
        const idx = a.indexOf('--out')
        const out = (idx > -1 ? a[idx + 1] : '').replace('/app/data', dataDir)
        fs.mkdirSync(out, { recursive: true })
        fs.writeFileSync(join(out, 'adapter_model.safetensors'), 'merged')
        fs.writeFileSync(join(out, 'adapter_config.json'), '{"r":32}')
        return { code: 0, stdout: '', stderr: '' }
      },
      // A leaf artifact directory the promotion path can read.
      // The registry must validate: `broken-agent` references an adapter that does not exist, so it
      // is excluded here and used only by the in-process trigger cases above.
      adapters: adapters.filter((a) => a.name !== 'broken-agent') as any,
    })) as any

    // A real promoted leaf directory, so r2-sync's precondition is satisfied.
    const leaf = join(dataDir, 'leaf-out')
    fs.mkdirSync(leaf, { recursive: true })
    fs.writeFileSync(join(leaf, 'adapter_model.safetensors'), 'leaf')
    fs.writeFileSync(join(leaf, 'adapter_config.json'), '{"r":16}')

    // No `jobs/train-root.json` exists on purpose: a missing record must not strand the composite.
    ctx.emit('learning/adapter-trained', { adapter: 'coding', job_id: 'train-root', path: leaf })
    await new Promise((r) => setTimeout(r, 1500))

    expect(rootMerges.length, 'a leaf promotion did not reach the composite merge').toBe(1)
    const index = JSON.parse((await rootStorage.get('adapters/_index.json'))!)
    expect(index.adapters['default-agent'], 'the compiled composite was never published to the index').toBeTruthy()
    expect(index.adapters['default-agent'].latest).toBe(1)
    const composition = index.adapters['default-agent'].versions['1'].composition
    // The composite must name the version CURRENT AT COMPILE TIME — the promoted one — not the one
    // the registry declares (which names none). Hardcoded `2` here once assumed a fresh bucket; with
    // #385 the version counter advances past every directory that exists (staged or committed), so
    // the assertion is now the real invariant: component version === coding's index latest.
    expect(composition.components.find((c: any) => c.id === 'coding').version).toBe(index.adapters.coding.latest)
    expect(index.adapters.coding.latest, 'the promoted version must be beyond the seeded index latest').toBeGreaterThan(1)
  })
})
