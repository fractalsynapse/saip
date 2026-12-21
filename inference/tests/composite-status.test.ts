/**
 * The composite trigger's observable surface (#244).
 *
 * §A's Serve line says composites recompile. Before this, nothing even *reported* that a composite was
 * out of date: the compiler had no caller, so a promotion left `default-agent` silently stranded. Detection
 * that nobody can see is indistinguishable from detection that does not exist — which is why #233's loader,
 * #238's usage, and #239's tools each needed a boundary assertion rather than a passing internal function.
 *
 * These cases go through the served app, not the service object, because the defect being guarded is a
 * wiring gap in both directions: a plugin that works when called directly and is never consulted by a
 * route is precisely what shipped.
 */
import { describe, it, expect } from 'vitest'
import { fileURLToPath } from 'node:url'
import { createApp } from '../src/index.js'
import { MemoryStorage } from '../src/lib/backends.js'

const repoConfig = fileURLToPath(new URL('../../saip.yaml', import.meta.url))
const base = (await import('../src/lib/config.js')).loadConfig(repoConfig)

async function seed(storage: MemoryStorage, versions: Record<string, number>) {
  for (const [name, v] of Object.entries(versions)) {
    const prefix = `adapters/${name}/v${String(v).padStart(6, '0')}/`
    await storage.put(`${prefix}manifest.json`, JSON.stringify({ adapter: name, version: v, files: [] }))
  }
  await storage.put('adapters/_index.json', JSON.stringify({
    adapters: Object.fromEntries(Object.entries(versions).map(([name, v]) => [name, { latest: v, versions: { [String(v)]: {} } }])),
  }))
}

async function boot(versions: Record<string, number>) {
  const storage = new MemoryStorage()
  await seed(storage, versions)
  const ctx = (await createApp({
    storage,
    config: { ...base, security: { dev_mode: true, api_tokens: [] } }, configPath: repoConfig,
  })) as any
  return { app: ctx.apiCore.app, storage, ctx }
}

describe('GET /v1/adapters reports composite state (#244)', () => {
  it('names each composite, its planned components with versions, and whether it is stale', async () => {
    const { app } = await boot({ 'engineer-knowledge': 7, 'engineer-behavior': 12, 'engineer-preference': 5 })
    const res = await app.request('/v1/adapters')
    expect(res.status).toBe(200)
    const body = await res.json()
    const agent = body.adapters.find((a: any) => a.name === 'engineer')
    expect(agent, 'the composite is absent from the status surface').toBeTruthy()
    expect(agent.composite).toBe(true)
    // The composite resolves against real promoted versions — impossible before the #244 wiring.
    expect(Object.fromEntries(agent.components.map((c: any) => [c.id, c.version])))
      .toEqual({ 'engineer-knowledge': 7, 'engineer-behavior': 12, 'engineer-preference': 5 })
    // No compiled artifact exists yet, so it is not "stale", it is "never compiled". The distinction
    // matters to an operator: one means "compile it", the other means "a component moved".
    expect(['never_compiled', 'stale']).toContain(agent.state)

    const leaf = body.adapters.find((a: any) => a.name === 'engineer-behavior')
    expect(leaf.composite).toBe(false)
    expect(leaf.latest).toBe(12)
  })

  it('flips to stale after a component promotes, and to current when recompiled', async () => {
    // A compiled composite is recorded in the index as a version entry carrying `composition`
    // (reference/adapter-manifest.md). Seeding one is what makes "stale" reachable at all — with no prior
    // compilation the honest answer is `never_compiled`, and a test that asserted `stale` there would be
    // asking the code to invent history it does not have.
    const compiledAt = (behaviorV: number) => ({
      adapters: {
        'engineer-knowledge': { latest: 7, versions: { '7': {} } },
        'engineer-behavior': { latest: behaviorV, versions: { [String(behaviorV)]: {} } },
        'engineer-preference': { latest: 5, versions: { '5': {} } },
        engineer: {
          latest: 1,
          versions: {
            '1': {
              job_id: 'compile-1', base_model: 'Qwen/Qwen3.5-4B', trained_at: 'x',
              composition: {
                gain: 1, merge: 'weighted_linear',
                components: [{ id: 'engineer-knowledge', version: 7, weight: 0.5 }, { id: 'engineer-behavior', version: behaviorV, weight: 0.3 }, { id: 'engineer-preference', version: 5, weight: 0.2 }],
              },
            },
          },
        },
      },
    })

    const storage = new MemoryStorage()
    for (const [name, v] of [['engineer-knowledge', 7], ['engineer-behavior', 12], ['engineer-preference', 5]] as const) {
      await storage.put(`adapters/${name}/v${String(v).padStart(6, '0')}/manifest.json`, JSON.stringify({ adapter: name, version: v, files: [] }))
    }
    await storage.put('adapters/_index.json', JSON.stringify(compiledAt(12)))
    const ctx = (await createApp({ storage, config: { ...base, security: { dev_mode: true, api_tokens: [] } }, configPath: repoConfig })) as any
    const app = ctx.apiCore.app

    const before = await (await app.request('/v1/adapters')).json()
    expect(before.adapters.find((a: any) => a.name === 'engineer').state).toBe('current')

    // A leg promotes; the profile's recorded composition still names it at version 12.
    await storage.put('adapters/engineer-behavior/v000013/manifest.json', JSON.stringify({ adapter: 'engineer-behavior', version: 13, files: [] }))
    await storage.put('adapters/_index.json', JSON.stringify({ adapters: {
      'engineer-knowledge': { latest: 7, versions: { '7': {} } },
      'engineer-behavior': { latest: 13, versions: { '13': {} } },
      'engineer-preference': { latest: 5, versions: { '5': {} } },
      engineer: compiledAt(12).adapters.engineer,
    } }))

    // The gateway must notice without a restart — the whole promise behind `@latest`.
    await ctx.adapterCompiler.refreshVersions()
    const after = await (await app.request('/v1/adapters')).json()
    const agent = after.adapters.find((a: any) => a.name === 'engineer')
    expect(agent.components.find((c: any) => c.id === 'engineer-behavior').version).toBe(13)
    expect(agent.state, 'a promoted component did not mark the composite stale').toBe('stale')
  })

  it('notices a promotion on its own, with no manual refresh and no restart (#244)', async () => {
    /**
     * The case the earlier staleness test cheated on: it called `refreshVersions()` explicitly, so it
     * proved the function existed rather than that the product notices. Verified live on a running gateway
     * against a real bucket — `GET /v1/adapters` reported `coding@2` after the index had moved to
     * `coding@3`, and would have stayed wrong until a restart, because the production version source
     * refreshes only when a name *misses* and a composite plan never misses.
     *
     * A status surface that reports last-known state as if it were current is the same lie as #239's
     * dropped tools: plausible output, wrong facts.
     */
    const { app, storage } = await boot({ 'engineer-knowledge': 7, 'engineer-behavior': 12, 'engineer-preference': 5 })
    const before = await (await app.request('/v1/adapters')).json()
    expect(before.adapters.find((a: any) => a.name === 'engineer-behavior').latest).toBe(12)

    // Promote, without touching the gateway process.
    await storage.put('adapters/engineer-behavior/v000013/manifest.json', JSON.stringify({ adapter: 'engineer-behavior', version: 13, files: [] }))
    const idx = JSON.parse((await storage.get('adapters/_index.json'))!)
    idx.adapters['engineer-behavior'].latest = 13
    idx.adapters['engineer-behavior'].versions['13'] = {}
    await storage.put('adapters/_index.json', JSON.stringify(idx))

    const after = await (await app.request('/v1/adapters')).json()
    expect(after.adapters.find((a: any) => a.name === 'engineer-behavior').latest,
      'the status surface served a cached version as if it were current').toBe(13)
    expect(after.adapters.find((a: any) => a.name === 'engineer').components.find((c: any) => c.id === 'engineer-behavior').version).toBe(13)
  })

  it('reports an unresolvable composite rather than omitting it', async () => {
    // Only one leg promoted: planCompile fails, and the operator still needs to see
    // which composite is broken and why instead of finding a short list.
    const { app } = await boot({ 'engineer-knowledge': 7 })
    const body = await (await app.request('/v1/adapters')).json()
    const agent = body.adapters.find((a: any) => a.name === 'engineer')
    expect(agent.composite).toBe(true)
    expect(agent.state).toBe('unresolvable')
    expect(agent.error.code).toBe('unresolved_version')  // adapter-compiler.ts:41
  })

  it('states plainly that no merge backend exists in this build (#244)', async () => {
    // The trigger's other half: a compile request must fail with a named code, never pretend success.
    const { app } = await boot({ 'engineer-knowledge': 7, 'engineer-behavior': 12, 'engineer-preference': 5 })
    const res = await app.request('/v1/adapters/engineer/compile', { method: 'POST' })
    expect([400, 409, 501, 502, 503]).toContain(res.status)
    const body = await res.json()
    expect(body.error.code).toBe('compile_backend_missing')
    expect(body.error.message).toMatch(/backend/)
  })
})
