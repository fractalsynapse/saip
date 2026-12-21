import { describe, it, expect } from 'vitest'
import type { AdapterDefinition, CompositionRecord } from '@saip/shared'
import { planCompile, planToRecord, isStale, type VersionSource } from '../src/lib/adapter-compiler.js'

const leaf = (name: string, base?: string): AdapterDefinition => ({
  name, scope: 'global', trainable: true, base,
  training: { strategy: 'knowledge_embedding', data_scopes: ['documents'] },
})

const composite = (name: string, components: any[], gain = 1.0): AdapterDefinition => ({
  name, scope: 'user', trainable: false,
  composite: { gain, merge: 'weighted_linear', components },
})

const versions = (map: Record<string, number>): VersionSource => ({
  latestVersion: (n) => map[n],
})

describe('planCompile', () => {
  const adapters = [leaf('coding'), leaf('research'), composite('agent', [
    { adapter: 'coding', weight: 0.7 },
    { adapter: 'research', weight: 1.0 },
  ], 1.25)]

  it('resolves @latest components to current promoted versions', () => {
    const r = planCompile('agent', adapters, versions({ coding: 18, research: 7 }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.plan.gain).toBe(1.25)
    expect(r.plan.merge).toBe('weighted_linear')
    expect(r.plan.components).toEqual([
      { id: 'coding', version: 18, weight: 0.7 },
      { id: 'research', version: 7, weight: 1.0 },
    ])
  })

  it('honors explicit version pins over @latest', () => {
    const pinned = [leaf('coding'), leaf('research'), composite('agent', [
      { adapter: 'coding@000012', weight: 0.7 },
      { adapter: 'research', weight: 1.0 },
    ])]
    const r = planCompile('agent', pinned, versions({ coding: 99, research: 7 }))
    expect(r.ok && r.plan.components[0]).toEqual({ id: 'coding', version: 12, weight: 0.7 })
  })

  it('errors when a @latest component has no promoted version', () => {
    const r = planCompile('agent', adapters, versions({ coding: 18 /* research missing */ }))
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect((r as any).error.code).toBe('unresolved_version')
  })

  it('errors on non-composite target', () => {
    const r = planCompile('coding', adapters, versions({}))
    expect(!r.ok && (r as any).error.code).toBe('not_composite')
  })

  it('errors on unknown adapter', () => {
    const r = planCompile('ghost', adapters, versions({}))
    expect(!r.ok && (r as any).error.code).toBe('unknown_adapter')
  })

  it('errors when components target different base models', () => {
    const mixed = [leaf('a', 'qwen-4b'), leaf('b', 'llama-8b'), composite('c', [
      { adapter: 'a', weight: 1 }, { adapter: 'b', weight: 1 },
    ])]
    const r = planCompile('c', mixed, versions({ a: 1, b: 1 }))
    expect(!r.ok && (r as any).error.code).toBe('base_mismatch')
  })
})

describe('planToRecord + isStale', () => {
  const adapters = [leaf('coding'), leaf('research'), composite('agent', [
    { adapter: 'coding', weight: 0.7 }, { adapter: 'research', weight: 1.0 },
  ], 1.25)]

  it('round-trips a plan into a provenance record', () => {
    const r = planCompile('agent', adapters, versions({ coding: 18, research: 7 }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const rec = planToRecord(r.plan)
    expect(rec).toEqual({
      gain: 1.25, merge: 'weighted_linear',
      components: [{ id: 'coding', version: 18, weight: 0.7 }, { id: 'research', version: 7, weight: 1.0 }],
    })
  })

  it('detects staleness when a component promotes', () => {
    const prev: CompositionRecord = { gain: 1.25, merge: 'weighted_linear', components: [
      { id: 'coding', version: 18, weight: 0.7 }, { id: 'research', version: 7, weight: 1.0 },
    ] }
    // research advances 7 → 8
    const r = planCompile('agent', adapters, versions({ coding: 18, research: 8 }))
    expect(r.ok && isStale(prev, r.plan)).toBe(true)
  })

  it('not stale when nothing changed', () => {
    const r = planCompile('agent', adapters, versions({ coding: 18, research: 7 }))
    if (!r.ok) throw new Error('unexpected')
    expect(isStale(planToRecord(r.plan), r.plan)).toBe(false)
  })

  it('stale when gain changes', () => {
    const prev: CompositionRecord = { gain: 1.0, merge: 'weighted_linear', components: [
      { id: 'coding', version: 18, weight: 0.7 }, { id: 'research', version: 7, weight: 1.0 },
    ] }
    const r = planCompile('agent', adapters, versions({ coding: 18, research: 7 }))
    expect(r.ok && isStale(prev, r.plan)).toBe(true) // gain 1.0 vs 1.25
  })
})

/**
 * The composition root, not the pure function.
 *
 * Everything above calls `planCompile(...)` directly with a hand-built `VersionSource`, which is why
 * #244 could sit in this repo unnoticed: the plugin installed by `createApp()` received **no** adapters
 * and **no** version source, so every real plan resolved to "no promoted version" while the suite stayed
 * green. A library that works when you hand it its inputs proves nothing about a deployment that never
 * hands them over — the same distinction #233 had to learn about the loader and #238 about the backend.
 */
describe('the compiler is wired into the gateway, not merely available (#244)', () => {
  it('resolves a composite against the promoted versions the bucket reports', async () => {
    const { createApp } = await import('../src/index.js')
    const { MemoryStorage } = await import('../src/lib/backends.js')
    const { fileURLToPath } = await import('node:url')
    const { loadConfig } = await import('../src/lib/config.js')
    const base = loadConfig(fileURLToPath(new URL('../../saip.yaml', import.meta.url)))

    const storage = new MemoryStorage()
    // Promote the three components the committed registry composes into `engineer`.
    for (const [name, v] of [['engineer-knowledge', 7], ['engineer-behavior', 12], ['engineer-preference', 5]] as const) {
      const prefix = `adapters/${name}/v${String(v).padStart(6, '0')}/`
      await storage.put(`${prefix}manifest.json`, JSON.stringify({ adapter: name, version: v, files: [] }))
    }
    await storage.put('adapters/_index.json', JSON.stringify({
      adapters: { 'engineer-knowledge': { latest: 7, versions: { '7': { job_id: 'j-g', base_model: 'b', trained_at: 'x' } } },
                  'engineer-behavior': { latest: 12, versions: { '12': { job_id: 'j-c', base_model: 'b', trained_at: 'x' } } },
                  'engineer-preference': { latest: 5, versions: { '5': { job_id: 'j-p', base_model: 'b', trained_at: 'x' } } } },
    }))

    const ctx = (await createApp({
      storage,
      config: { ...base, security: { dev_mode: true, api_tokens: [] } },
      configPath: fileURLToPath(new URL('../../saip.yaml', import.meta.url)),
    })) as any

    const result = ctx.adapterCompiler.plan('engineer')
    // The assertion that fails against an inert installation: no adapters → no plan at all.
    expect(result.ok, `plan failed: ${JSON.stringify(result.error)}`).toBe(true)
    // `id`/`version`/`weight` is what CompilePlan declares (lib/adapter-compiler.ts:24) — asserted
    // against the real shape, after #233 taught me what guessing a contract's field names costs.
    const byId = Object.fromEntries(result.plan.components.map((c: any) => [c.id, c.version]))
    expect(byId).toEqual({ 'engineer-knowledge': 7, 'engineer-behavior': 12, 'engineer-preference': 5 })
    expect(result.plan.components.map((c: any) => c.weight).sort()).toEqual([0.2, 0.3, 0.5])
    expect(result.plan.name).toBe('engineer')
    expect(result.plan.gain).toBe(1)
    expect(result.plan.merge).toBe('weighted_linear')
  })

  it('reports the composite stale as soon as a component promotes (#244)', async () => {
    const { createApp } = await import('../src/index.js')
    const { MemoryStorage } = await import('../src/lib/backends.js')
    const { fileURLToPath } = await import('node:url')
    const { loadConfig } = await import('../src/lib/config.js')
    const base = loadConfig(fileURLToPath(new URL('../../saip.yaml', import.meta.url)))
    const storage = new MemoryStorage()

    const seed = async (behaviorV: number) => {
      for (const [name, v] of [['engineer-knowledge', 7], ['engineer-behavior', behaviorV], ['engineer-preference', 5]] as const) {
        const prefix = `adapters/${name}/v${String(v).padStart(6, '0')}/`
        await storage.put(`${prefix}manifest.json`, JSON.stringify({ adapter: name, version: v, files: [] }))
      }
      await storage.put('adapters/_index.json', JSON.stringify({
        adapters: {
          'engineer-knowledge': { latest: 7, versions: { '7': {} } },
          'engineer-behavior': { latest: behaviorV, versions: { [String(behaviorV)]: {} } },
          'engineer-preference': { latest: 5, versions: { '5': {} } },
        },
      }))
    }
    await seed(12)

    const ctx = (await createApp({
      storage,
      config: { ...base, security: { dev_mode: true, api_tokens: [] } },
      configPath: fileURLToPath(new URL('../../saip.yaml', import.meta.url)),
    })) as any

    const planned = ctx.adapterCompiler.plan('engineer')
    expect(planned.ok).toBe(true)
    const record = ctx.adapterCompiler.recordFor(planned.plan)
    expect(ctx.adapterCompiler.stale(record, 'engineer')).toBe(false)

    // A promotion happens. The gateway already knew the old state; staleness must follow it.
    await seed(13)
    await ctx.adapterCompiler.refreshVersions?.()
    expect(ctx.adapterCompiler.stale(record, 'engineer'),
      'a promoted component did not mark the composite stale').toBe(true)
  })
})
