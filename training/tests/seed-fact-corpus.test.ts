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
