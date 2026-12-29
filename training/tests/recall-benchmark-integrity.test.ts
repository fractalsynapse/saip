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

describe('completion probe (#376) — the shape a pretrain adapter answers', () => {
  it('sends a raw continuation with no chat messages and pins the version id', async () => {
    const calls: Array<{ url: string; body: any }> = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
      calls.push({ url: String(url), body: JSON.parse(init.body) })
      return {
        ok: true, status: 200,
        json: async () => ({ choices: [{ text: longSection.slice(60, 460) }] }),
      }
    }))
    const tests = await generateRecallTests(await corpus(), { maxTestsPerDoc: 1, maxSectionChars: 400 })
    const result = await runRecallBenchmark(tests, {
      gatewayUrl: 'http://gateway', authToken: 'x', adapterId: 'ml-engineer',
      completionsUrl: 'http://engine:8733/v1', modelId: 'ml-engineer@000003',
    })
    expect(calls.length).toBe(tests.length)
    for (const c of calls) {
      expect(c.url).toBe('http://engine:8733/v1/completions')
      expect(c.body.model).toBe('ml-engineer@000003')
      expect(c.body.messages, 'completion probe must not carry chat messages — that is what elicited refusals').toBeUndefined()
      expect(c.body.prompt.length).toBeLessThanOrEqual(60)
      expect(c.body.prompt.length, 'prefix must be the section opening').toBeGreaterThan(0)
    }
    expect(result.meanFidelity).toBeGreaterThan(0.9)
    expect(result.eligibleSamples).toBeGreaterThan(0)
    expect(result.fidelityStdDev).toBeGreaterThanOrEqual(0)
    expect(result.fidelityCi95.low).toBeLessThanOrEqual(result.meanFidelity)
    expect(result.fidelityCi95.high).toBeGreaterThanOrEqual(result.meanFidelity)
    expect(result.fidelityCi95.high).toBeLessThanOrEqual(1)
  })

  it('falls back to the chat route when the engine lacks /completions (404)', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(String(url))
      if (String(url).startsWith('http://engine')) return { ok: false, status: 404 }
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'fallback text' } }] }) }
    }))
    const tests = await generateRecallTests(await corpus(), { maxTestsPerDoc: 1 })
    await runRecallBenchmark(tests, {
      gatewayUrl: 'http://gateway', authToken: 'x', adapterId: 'ml-engineer',
      completionsUrl: 'http://engine/v1',
    })
    expect(urls.some((u) => u.includes('/chat/completions')), 'chat fallback must run after 404').toBe(true)
  })

  it('completionPrefix carries the section opening for continuation', async () => {
    const tests = await generateRecallTests(await corpus(), { maxTestsPerDoc: 1 })
    for (const t of tests) {
      expect(t.completionPrefix, 'tests need a completion prefix for the probe').toBeDefined()
      expect(t.expectedOutput.startsWith(t.completionPrefix), 'expected must be AFTER the prefix, not re-including it').toBe(false)
      expect(longSection.includes(t.completionPrefix! + t.expectedOutput.slice(0, 100))).toBe(true)
    }
  })
})

describe('pinned attribution (#385) — a pinned probe is never answered by an unpinned model', () => {
  it('the chat fallback keeps the pinned model id (the v11-verdict regression)', async () => {
    // Engine 404s the unloaded LoRA; the fallback must ask the gateway for ml-engineer@000011
    // EXACTLY. The first implementation sent the bare adapterId — the gateway resolved @latest,
    // and the gate compared two chat runs of the incumbent, reading noise as a candidate score.
    const bodies: any[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
      if (String(url).startsWith('http://engine')) return { ok: false, status: 404 }
      bodies.push(JSON.parse(init.body))
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'answered' } }] }) }
    }))
    const tests = await generateRecallTests(await corpus(), { maxTestsPerDoc: 1 })
    await runRecallBenchmark(tests, {
      gatewayUrl: 'http://gateway', authToken: 'x', adapterId: 'ml-engineer',
      completionsUrl: 'http://engine/v1', modelId: 'ml-engineer@000011',
    })
    expect(bodies.length).toBeGreaterThan(0)
    for (const b of bodies) {
      expect(b.model, 'fallback must stay pinned').toBe('ml-engineer@000011')
    }
  })

  it('every result records which instrument answered, and the run summarizes it', async () => {
    // Mixed run: first test completes on the engine, the rest fall back to chat.
    let n = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).startsWith('http://engine')) {
        n++
        if (n === 1) return { ok: true, status: 200, json: async () => ({ choices: [{ text: longSection.slice(60, 200) }] }) }
        return { ok: false, status: 404 }
      }
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'chat answer' } }] }) }
    }))
    const tests = await generateRecallTests(await corpus(), { maxTestsPerDoc: 3 })
    const result = await runRecallBenchmark(tests, {
      gatewayUrl: 'http://gateway', authToken: 'x', adapterId: 'ml-engineer',
      completionsUrl: 'http://engine/v1', modelId: 'ml-engineer@000012',
    })
    expect(result.modelId).toBe('ml-engineer@000012')
    expect(result.completionProbeCount, 'one engine completion among chat fallbacks').toBe(1)
    const modes = result.results.map((r) => r.probeMode)
    expect(modes.filter((m) => m === 'completion').length).toBe(1)
    expect(modes.filter((m) => m === 'chat').length).toBe(result.results.length - 1)
    for (const r of result.results) expect(r.modelId).toBe('ml-engineer@000012')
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

  it('generates at least five unseen-topic abstention probes even for a two-document eval collection', async () => {
    const tests = await generateRecallTests(await corpus(), { track: 'abstention', maxTestsPerDoc: 2, documents: ['doc-1'] })
    expect(tests.length).toBeGreaterThanOrEqual(5)
    expect(new Set(tests.map((t) => t.prompt)).size).toBe(tests.length)
    for (const test of tests) {
      expect(test.track).toBe('abstention')
      const topic = /no document about "([^"]+)"/.exec(test.prompt)?.[1]
      expect(topic).toBeTruthy()
      expect(topic).not.toBe('doc-1')
      expect(test.expectedOutput).toContain('no document about')
    }
  })

})