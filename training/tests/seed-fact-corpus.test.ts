/**
 * The #347 experiment fixture, tested through the REAL exporter rather than by inspection.
 *
 * The seed script writes the same storage shapes the bridge/Data API write; the assertion that matters is
 * that corrective_sft's export turns them into targets — a corpus the pipeline silently rejected would make
 * every downstream measurement meaningless while looking green.
 */
import { describe, it, expect } from 'vitest'
import { MemoryStorage } from '@saip/shared'
import { buildFacts, corpusObjects } from '../scripts/seed-fact-corpus.js'

describe('the fact corpus feeds the real corrective_sft export (#347)', () => {
  it('builds deterministic facts: distinct wrong/right tokens, stable across runs', () => {
    const a = buildFacts(50)
    const b = buildFacts(50)
    expect(a).toEqual(b)
    expect(a.length).toBe(50)
    for (const f of a) {
      expect(f.wrong, `fact ${f.n} wrong token equals the right one`).not.toBe(f.right)
      expect(f.right).toMatch(/^[A-Z]+-\d+$/)
    }
    expect(new Set(a.map((f) => f.right)).size, 'duplicate right tokens weaken the compliance signal').toBe(50)
  })

  it('three seeded facts export as three targets and three rejected rows', async () => {
    const storage = new MemoryStorage()
    const files = corpusObjects(buildFacts(3))
    for (const [k, v] of Object.entries(files)) await storage.put(k, v)

    const { exportDataset } = await import('../src/index.js')
    const { CorrectiveSftService } = await import('../src/plugins/strategy-corrective-sft.js')
    const { WeightedKtoService } = await import('../src/plugins/strategy-weighted-kto.js')
    const { Context } = await import('cordis')
    const ctx = new Context()
    await ctx.plugin(CorrectiveSftService)
    await ctx.plugin(WeightedKtoService as never)
    const job = {
      id: 'train-20261205-test347', adapter: 'coding', strategy: 'corrective_sft', caller: 'test',
      status: 'queued', created_at: '2026-12-05T00:00:00Z', updated_at: '2026-12-05T00:00:00Z',
      params: {}, inherited: {}, data_scopes: ['sessions', 'feedback'], history: [],
    } as never
    const res = await exportDataset({
      job, storage, strategies: [(ctx as any).correctiveSft, (ctx as any).weightedKto],
      config: { training: { methods: { corrective_sft: {} } } },
    } as never)
    expect(res.records, 'the seeded facts did not become training targets').toBe(3)
    const manifest = JSON.parse((await storage.get(res.key))!)
    const rejectedFile = (manifest.files ?? []).find((f: any) => f.key.endsWith('rejected.jsonl'))
    expect(rejectedFile?.records, 'the wrong answers were not kept as rejected rows').toBe(3)
  })
})

/**
 * The recall shape exists because the corrective shape can be satisfied by copying (#347).
 *
 * Measured: after 3 epochs on the four-turn corpus, the gate found compliance 0→0 with 16/16 byte-identical
 * replies — the training instruction contains the correction that spells out the answer, while the gate
 * prompt does not. The two-turn shape removes the shortcut: instruction = the question alone.
 */
describe('the recall shape exports question-only instructions (#347)', () => {
  it('two-turn sessions produce targets whose instruction omits the answer', async () => {
    const { MemoryStorage } = await import('@saip/shared')
    const storage = new MemoryStorage()
    const facts = buildFacts(3)
    for (const [k, v] of Object.entries(corpusObjects(facts, undefined, 'recall'))) await storage.put(k, v)
    // One verdict per session only.
    const fb = (await storage.list('feedback/')).filter((k) => k.endsWith('.json') && !k.endsWith('_index.json'))
    expect(fb.length).toBe(3)

    const { exportDataset } = await import('../src/index.js')
    const { CorrectiveSftService } = await import('../src/plugins/strategy-corrective-sft.js')
    const { WeightedKtoService } = await import('../src/plugins/strategy-weighted-kto.js')
    const { Context } = await import('cordis')
    const ctx = new Context()
    await ctx.plugin(CorrectiveSftService)
    await ctx.plugin(WeightedKtoService as never)
    const job = {
      id: 'train-20261205-recall3', adapter: 'coding', strategy: 'corrective_sft', caller: 'test',
      status: 'queued', created_at: '2026-12-05T00:00:00Z', updated_at: '2026-12-05T00:00:00Z',
      params: {}, inherited: {}, data_scopes: ['sessions', 'feedback'], history: [],
    } as never
    const res = await exportDataset({
      job, storage, strategies: [(ctx as any).correctiveSft, (ctx as any).weightedKto],
      config: { training: { methods: { corrective_sft: {} } } },
    } as never)
    expect(res.records).toBe(3)
    const key = res.key.replace(/manifest\.json$/, 'corrective_sft.strong.jsonl')
    const rows = ((await storage.get(key)) ?? '').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    expect(rows.length).toBe(3)
    for (const r of rows) {
      // The load-bearing assertion: the answer token appears in the OUTPUT only, never in the instruction.
      const token = String(r.output).replace('CODENAME=', '').trim()
      expect(token.length, 'output is not a bare CODENAME line').toBeGreaterThan(0)
      expect(String(r.instruction), 'the instruction leaks the answer — the copy shortcut is back')
        .not.toContain(token)
      expect(String(r.instruction)).toMatch(/CODENAME=<token>/) // the question is there
    }
  })

  it('the corrective shape is recall-extracted: the answer no longer leaks into the instruction (#350)', async () => {
    const { MemoryStorage } = await import('@saip/shared')
    const storage = new MemoryStorage()
    const facts = buildFacts(2)
    for (const [k, v] of Object.entries(corpusObjects(facts))) await storage.put(k, v)
    const { exportDataset } = await import('../src/index.js')
    const { CorrectiveSftService } = await import('../src/plugins/strategy-corrective-sft.js')
    const { WeightedKtoService } = await import('../src/plugins/strategy-weighted-kto.js')
    const { Context } = await import('cordis')
    const ctx = new Context()
    await ctx.plugin(CorrectiveSftService)
    await ctx.plugin(WeightedKtoService as never)
    const job = {
      id: 'train-20261205-corr2', adapter: 'coding', strategy: 'corrective_sft', caller: 'test',
      status: 'queued', created_at: '2026-12-05T00:00:00Z', updated_at: '2026-12-05T00:00:00Z',
      params: {}, inherited: {}, data_scopes: ['sessions', 'feedback'], history: [],
    } as never
    const res = await exportDataset({
      job, storage, strategies: [(ctx as any).correctiveSft, (ctx as any).weightedKto],
      config: { training: { methods: { corrective_sft: {} } } },
    } as never)
    const key = res.key.replace(/manifest\.json$/, 'corrective_sft.strong.jsonl')
    const rows = ((await storage.get(key)) ?? '').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    // Inverted by #350: this test PINNED the copy shortcut (instruction contained the correction's
    // answer token) so a future reader would see it was known. Recall extraction now rebuilds the
    // instruction from the question turn, so the pin asserts the ABSENCE of the leak — if this fails,
    // the transform regressed and correction-shaped corpora teach copying again (#347's measurement).
    for (const r of rows) {
      const token = String(r.output).replace('CODENAME=', '').trim()
      expect(String(r.instruction), 'the correction turn leaked back into the instruction').not.toContain(token)
      expect(String(r.instruction)).toMatch(/question: $/)
    }
  })
})
