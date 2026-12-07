/**
 * Knowledge recall benchmark measurement integrity (#376).
 *
 * The first live cycle exposed two ways a recall benchmark can measure nothing while
 * reporting a number:
 * - every request fails (engine down) → fidelity 0 that reads as "the model knows nothing"
 * - expected sections exceed the generation budget → fidelity is structurally capped near 0
 * Both are pinning-failures here: a benchmark must distinguish "unmeasured" from "zero".
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { MemoryStorage } from '@saip/shared'
import { generateRecallTests, runRecallBenchmark } from '../src/lib/knowledge-recall-benchmark.js'

const longSection = `# Big Document\n\n${'Some long prose. '.repeat(300)}\n` // ~5.4k chars in one section

async function corpus() {
  const storage = new MemoryStorage()
  await storage.put('knowledge/doc-1/source.md', longSection)
  await storage.put('knowledge/doc-1/processed.md', longSection)
  await storage.put('knowledge/doc-1/manifest.json', JSON.stringify({
    id: 'doc-1', source: 'big.md', source_type: 'document',
    processed_key: 'knowledge/doc-1/processed.md', created_at: '2026-01-01T00:00:00Z',
  }))
  await storage.put('knowledge/_index.json', JSON.stringify({ documents: { 'doc-1': { id: 'doc-1' } } }))
  return storage
}

afterEach(() => { vi.restoreAllMocks() })

describe('generateRecallTests — generation-budget integrity', () => {
  it('expected output is bounded by maxSectionChars so the budget can reproduce it', async () => {
    const tests = await generateRecallTests(await corpus(), { maxTestsPerDoc: 3, maxSectionChars: 800 })
    expect(tests.length).toBeGreaterThan(0)
    for (const t of tests) {
      expect(t.expectedOutput.length, 'expected section exceeds the caller budget').toBeLessThanOrEqual(800)
    }
  })

  it('the prompt asks for the opening, matching the bounded expected output', async () => {
    const tests = await generateRecallTests(await corpus(), { maxSectionChars: 800 })
    for (const t of tests) {
      expect(t.prompt.toLowerCase(), 'prompt must scope the ask to the opening, not the whole section').toContain('opening')
      expect(t.expectedOutput.length).toBeLessThanOrEqual(800)
    }
  })
})

describe('runRecallBenchmark — unmeasured is not zero', () => {
  it('throws benchmark_unreachable when every request fails (the cycle-1 shape: 0-3ms, empty)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503 })))
    const tests = await generateRecallTests(await corpus(), { maxTestsPerDoc: 1 })
    await expect(runRecallBenchmark(tests, {
      gatewayUrl: 'http://nowhere', authToken: 'x', adapterId: 'ml-engineer',
    })).rejects.toThrow(/benchmark_unreachable/)
  })

  it('throws benchmark_empty when every 200 carries no content', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true, status: 200,
      json: async () => ({ choices: [{ message: { content: '' } }] }),
    })))
    const tests = await generateRecallTests(await corpus(), { maxTestsPerDoc: 1 })
    await expect(runRecallBenchmark(tests, {
      gatewayUrl: 'http://nowhere', authToken: 'x', adapterId: 'ml-engineer',
    })).rejects.toThrow(/benchmark_empty/)
  })

  it('scores normally when the model actually answers (partial recall is measurable)', async () => {
    const opening = longSection.slice(0, 400)
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true, status: 200,
      json: async () => ({ choices: [{ message: { content: opening } }] }),
    })))
    const tests = await generateRecallTests(await corpus(), { maxTestsPerDoc: 1, maxSectionChars: 400 })
    const result = await runRecallBenchmark(tests, {
      gatewayUrl: 'http://model', authToken: 'x', adapterId: 'ml-engineer',
    })
    expect(result.meanFidelity).toBeGreaterThan(0.8)
  })
})
