/**
 * Composite gate cycle (#388): a merged adapter publishes only if it scores at or above
 * every component.
 *
 * The prime deliverable is the composite — and before this gate, recompiles published straight
 * to `@latest` with no evaluation at all. Linear delta merging can destructively interfere
 * (a preference delta eroding stored knowledge); the gate turns "did the merge help?" into a
 * measurement instead of a hope. The comparison is component-relative: a merge that scores
 * below ANY artifact it was built from destroyed value on net, whatever its absolute number.
 *
 * These run the real composition-root path (createApp → leaf-trained event → leaf promote →
 * composite recompile → gate), with only the merge executor and benchmark scores faked — the
 * two seams that would otherwise need a GPU and a corpus.
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStorage } from '@saip/shared'
import { createApp } from '../src/index.js'

const BASE = 'Qwen/Qwen3.5-4B'

function registry(gate?: { gate: string; margin?: number }) {
  return [
    { name: 'general', scope: 'global' as const, trainable: true, base: BASE, training: { strategy: 'corrective_sft', data_scopes: ['sessions'] } },
    { name: 'coding', scope: 'domain' as const, trainable: true, base: BASE, training: { strategy: 'corrective_sft', data_scopes: ['sessions'] } },
    {
      name: 'team', scope: 'user' as const, trainable: false, base: BASE,
      composite: { gain: 1.0, merge: 'weighted_linear' as const, components: [{ adapter: 'general', weight: 1.0 }, { adapter: 'coding', weight: 0.7 }] },
      ...(gate ? { promotion: gate } : {}),
    },
  ] as any[]
}

function leafArtifact() {
  const dir = mkdtempSync(join(tmpdir(), 'saip-cg-'))
  writeFileSync(join(dir, 'adapter_config.json'), JSON.stringify({ r: 16, base_model_name_or_path: BASE }))
  writeFileSync(join(dir, 'adapter_model.safetensors'), 'leaf-bytes')
  return dir
}

/** App with seeded promoted components (general@1, coding@1), a fake merge executor, and a keyed scorer. */
async function app(scores: Record<string, number | 'fail'>, gate?: { gate: string; margin?: number }) {
  const storage = new MemoryStorage()
  for (const id of ['general', 'coding']) {
    await storage.put(`adapters/${id}/v000001/adapter_model.safetensors`, `bytes-${id}`)
    await storage.put(`adapters/${id}/v000001/adapter_config.json`, JSON.stringify({ r: 16, lora_alpha: 32, peft_type: 'LORA' }))
    await storage.put(`adapters/${id}/v000001/manifest.json`, JSON.stringify({ files: [] }))
  }
  await storage.put('adapters/_index.json', JSON.stringify({
    adapters: { general: { latest: 1, versions: {} }, coding: { latest: 1, versions: {} } },
  }))
  const dataDir = mkdtempSync(join(tmpdir(), 'saip-cgd-'))
  const merges: string[][] = []
  const ctx = (await createApp({
    storage,
    adapters: registry(gate),
    security: { dev_mode: true },
    env: { SAIP_STORAGE: 'memory', SAIP_TRAINING_DATA_DIR: dataDir, SAIP_ADAPTER_OUTPUT_DIR: dataDir, SAIP_GATE_RETRY_DELAY_MS: '5' },
    mergeRun: async (_c: string, a: string[]) => {
      merges.push(a)
      const idx = a.indexOf('--out')
      const out = (idx > -1 ? a[idx + 1] : '').replace('/app/data', dataDir)
      const { mkdirSync, writeFileSync: wf } = await import('node:fs')
      mkdirSync(out, { recursive: true })
      wf(join(out, 'adapter_model.safetensors'), 'merged-bytes')
      wf(join(out, 'adapter_config.json'), '{"r":16}')
      return { code: 0, stdout: '', stderr: '' }
    },
  })) as any
  // The only faked collaborator: pinned benchmark scores keyed by `name@version`.
  const scored: string[] = []
  ctx.benchmarkService.runRecallBenchmark = async (name: string, opts: { version?: number }) => {
    const key = `${name}@${opts.version}`
    scored.push(key)
    const s = scores[key]
    if (s === undefined) throw new Error(`no fake score for ${key}`)
    if (s === 'fail') throw new Error('benchmark_unreachable: fake engine outage')
    return { id: `run-${key}`, meanFidelity: s, meanCoverage: 0, meanHallucinationRate: 0, totalTests: 1, results: [] }
  }
  const teamLatest = async (): Promise<number> => {
    const raw = await storage.get('adapters/_index.json')
    return raw ? JSON.parse(raw).adapters?.team?.latest ?? 0 : 0
  }
  const decisionOf = async (v: number) => {
    const raw = await storage.get(`adapters/team/decisions/${String(v).padStart(6, '0')}.json`)
    return raw ? JSON.parse(raw) : undefined
  }
  /**
   * Train the 'coding' leaf through the real event path; the composite recompile rides along.
   * The promotion inside the handler assigns the leaf version (v1 is seeded, so the first emit
   * produces coding@2) — the test does NOT pre-seed versions, or it would be pinning the very
   * assignment the flow owns.
   */
  const trainCodingLeaf = async () => {
    const created = await ctx.learningApi.app.request('/v1/learning/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ adapter: 'coding' }),
    })
    const { id } = await created.json()
    await ctx.learningApi.store.transition(id, 'running')
    await ctx.learningApi.store.transition(id, 'succeeded')
    ctx.emit('learning/adapter-trained', { adapter: 'coding', job_id: id, path: leafArtifact() })
  }
  const settle = async (fn: () => Promise<boolean>, ms = 4000) => {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) { if (await fn().catch(() => false)) return true; await new Promise((r) => setTimeout(r, 40)) }
    return false
  }
  return { ctx, storage, merges, scored, teamLatest, decisionOf, trainCodingLeaf, settle }
}

describe('composite gate — the merge must answer for itself (#388)', () => {
  it('commits when the composite scores at or above every component', async () => {
    const a = await app({
      'general@1': 0.22, 'coding@2': 0.25, // coding leaf promotes to v2 during the event
      'team@1': 0.30,
    }, { gate: 'recall-benchmark' })
    await a.trainCodingLeaf()
    expect(await a.settle(async () => (await a.teamLatest()) === 1), 'composite should commit').toBe(true)
    const d = await a.decisionOf(1)
    expect(d?.decision).toBe('committed')
    expect(d?.composite.fidelity).toBeCloseTo(0.30)
    expect(d?.components.map((c: any) => `${c.id}@${c.version}:${c.fidelity}`))
      .toEqual(expect.arrayContaining(['general@1:0.22', 'coding@2:0.25']))
    // components measured before the composite: the persisted `latest` run is the artifact of interest
    expect(a.scored.indexOf('team@1')).toBe(a.scored.length - 1)
  })

  it('BLOCKS when the composite scores below any component — previous composite keeps serving', async () => {
    const a = await app({ 'general@1': 0.22, 'coding@2': 0.25, 'team@1': 0.24 }, { gate: 'recall-benchmark' })
    await a.trainCodingLeaf()
    expect(await a.settle(async () => (await a.decisionOf(1)) !== undefined), 'decision should be recorded').toBe(true)
    const d = await a.decisionOf(1)
    expect(d?.decision).toBe('blocked')
    expect(d?.blockedBy.map((b: any) => b.id)).toEqual(['coding'])
    expect(await a.teamLatest(), 'a blocked merge must not move @latest').toBe(0)
    // staged, not deleted: pinnable for diagnosis
    expect(await a.storage.get('adapters/team/v000001/manifest.json'), 'blocked version stays staged').toBeTruthy()
    const bytes = await a.storage.getBytes('adapters/team/v000001/adapter_model.safetensors')
    expect(Buffer.from(bytes!).toString()).toBe('merged-bytes')
  })

  it('a tie publishes: the rule blocks strictly-below, per spec', async () => {
    const a = await app({ 'general@1': 0.25, 'coding@2': 0.25, 'team@1': 0.25 }, { gate: 'recall-benchmark' })
    await a.trainCodingLeaf()
    expect(await a.settle(async () => (await a.teamLatest()) === 1)).toBe(true)
    expect((await a.decisionOf(1))?.decision).toBe('committed')
  })

  it('honors a configured margin: composite must clear component + margin', async () => {
    const a = await app({ 'general@1': 0.20, 'coding@2': 0.25, 'team@1': 0.28 }, { gate: 'recall-benchmark', margin: 0.05 })
    await a.trainCodingLeaf()
    expect(await a.settle(async () => (await a.decisionOf(1)) !== undefined)).toBe(true)
    const d = await a.decisionOf(1)
    expect(d?.decision, '0.28 < 0.25 + 0.05').toBe('blocked')
    expect(d?.margin).toBeCloseTo(0.05)
    expect(await a.teamLatest()).toBe(0)
  })

  it('unmeasured on a persistent engine outage — blocks nothing, publishes nothing', async () => {
    const a = await app({ 'general@1': 0.22, 'coding@2': 0.25, 'team@1': 'fail' }, { gate: 'recall-benchmark' })
    await a.trainCodingLeaf()
    expect(await a.settle(async () => (await a.decisionOf(1)) !== undefined)).toBe(true)
    const d = await a.decisionOf(1)
    expect(d?.decision).toBe('unmeasured')
    expect(d?.reason).toMatch(/unreachable/)
    expect(await a.teamLatest()).toBe(0)
  })

  it('a blocked version prefix is never reused by the next compile', async () => {
    const scores: Record<string, number | 'fail'> = { 'general@1': 0.30, 'coding@2': 0.25, 'coding@3': 0.26, 'team@1': 0.10, 'team@2': 0.40 }
    const a = await app(scores, { gate: 'recall-benchmark' })
    await a.trainCodingLeaf()
    expect(await a.settle(async () => (await a.decisionOf(1))?.decision === 'blocked')).toBe(true)
    // second leaf landing → second compile; the fake merge would collide on v000001 if nextVersion ignored staged dirs
    await a.trainCodingLeaf()
    expect(await a.settle(async () => (await a.decisionOf(2)) !== undefined, 6000)).toBe(true)
    const d2 = await a.decisionOf(2)
    expect(d2?.version, 'second compile must stage at v2, not overwrite the blocked v1').toBe(2)
    expect(d2?.decision).toBe('committed')
    expect(await a.teamLatest()).toBe(2)
  })

  it('an UNGATED composite publishes exactly as before — no decision artifacts', async () => {
    const a = await app({}, undefined) // no gate config, no scores needed
    await a.trainCodingLeaf()
    expect(await a.settle(async () => (await a.teamLatest()) === 1)).toBe(true)
    expect(await a.storage.list('adapters/team/decisions/')).toHaveLength(0)
    expect(a.scored, 'ungated compiles must not benchmark').toHaveLength(0)
  })

  it('GET /v1/learning/adapters/:name/decisions lists verdicts newest-first', async () => {
    const a = await app({ 'general@1': 0.30, 'coding@2': 0.25, 'team@1': 0.10 }, { gate: 'recall-benchmark' })
    await a.trainCodingLeaf()
    expect(await a.settle(async () => (await a.decisionOf(1)) !== undefined)).toBe(true)
    const res = await a.ctx.learningApi.app.request('/v1/learning/adapters/team/decisions')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.adapter).toBe('team')
    expect(body.decisions.length).toBeGreaterThanOrEqual(1)
    expect(body.decisions[0].version).toBe(1)
    expect(body.decisions[0].decision).toBe('blocked')
  })
})
