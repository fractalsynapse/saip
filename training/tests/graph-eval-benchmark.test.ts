/** Phase 6: graph-quality metrics, DocLang/code recall alignment, ablations and evidence (#506). */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryStorage, type CollectionDefinition } from '@saip/shared'
import { evaluateGraphQuality, createGraphQualityProvider } from '../src/lib/graph-quality-benchmark.js'
import { generateRecallTests, recallVariantsFromParams, runRecallBenchmark } from '../src/lib/knowledge-recall-benchmark.js'

const DOCLANG_MD = `<doclang version="0.11">
  <heading>First Section</heading>
  <text>${'DocLang aligned paragraph text. '.repeat(14)}</text>
  <heading>Second Section</heading>
  <text>${'Second DocLang section body. '.repeat(14)}</text>
</doclang>`
const PROCESSED_MD = `# First Section\n\n${'Processed markdown paragraph text. '.repeat(14)}\n\n# Second Section\n\n${'Second processed section body. '.repeat(14)}\n`
const CODE_TS = `export function add(a: number, b: number) {\n  // ${'code context '.repeat(20)}\n  return a + b\n}\n`

const graphFixture = (): Record<string, any> => {
  const obsA = 'obs:train:a:doclang:ca:doclang@0.11'
  const obsB = 'obs:train:b:code-ast:cb:parser-v1'
  const obsC = 'obs:train:c:code-ast:cc:parser-v2'
  const obsE = 'obs:eval:e:code-ast:ce:parser-v1'
  const node = (id: string, type: string, doc_id: string, source: string, observationIds: string[], fields: Record<string, unknown> = {}) => ({ id, type, doc_id, source, observation_ids: observationIds, ...fields })
  const nodes = [
    node('doc:a', 'document', 'a', 'docs/a.md', [obsA], { title: 'docs/a.md', children: [], parent: null, char_range: [0, 50] }),
    node('node:a:heading', 'heading', 'a', 'docs/a.md', [obsA], { title: 'First Section', parent: 'doc:a', children: [], char_range: [0, 50] }),
    node('doc:b', 'document', 'b', 'src/b.ts', [obsB], { title: 'src/b.ts', children: [], parent: null, char_range: [0, 500] }),
    node('node:b:fn', 'function', 'b', 'src/b.ts', [obsB], { title: 'add', parent: 'doc:b', children: [], char_range: [0, 500] }),
    node('node:b:ref', 'reference', 'b', 'src/b.ts', [obsB], { title: './c.js', target: './c.js', parent: 'doc:b', children: [], char_range: [0, 500] }),
    node('doc:c', 'document', 'c', 'src/c.ts', [obsC], { title: 'src/c.ts', children: [], parent: null, char_range: [0, 50] }),
    node('doc:e', 'document', 'e', 'eval/e.ts', [obsE], { title: 'eval/e.ts', children: [], parent: null, char_range: [0, 50] }),
  ]
  const edges = [
    { id: 'edge:b-to-c', from: 'node:b:ref', to: 'doc:c', type: 'imports', target: './c.js', source: 'src/b.ts', rule: 'ts-relative', resolution: 'resolved', observation_ids: [obsB] },
  ]
  const obs = (id: string, collection: string, document_id: string, source: string, adapter: 'doclang' | 'code-ast', parser: string, hash: string, nodeIds: string[]) => ({
    id, collection, document_id, source, adapter, parser_version: parser, content_hash: hash, document_hash: `h-${document_id}`,
    observed_at: '2026-01-01T00:00:00Z', node_ids: nodeIds, edge_ids: [], diagnostics: [],
  })
  return {
    version: '3.0', id_scheme: 'stable-v3', kind: 'unified', collections: ['train', 'eval'],
    generated_at: '2026-01-01T00:00:00Z', snapshot_id: 'snap:phase6graph',
    summary: { collections: 2, documents: 4, observations: 4, doclang_observations: 1, ast_observations: 3, nodes: 7, edges: 1, assets: 0, diagnostics: 3 },
    nodes, edges,
    observations: [
      obs(obsA, 'train', 'a', 'docs/a.md', 'doclang', 'doclang@0.11', 'ca', ['doc:a', 'node:a:heading']),
      obs(obsB, 'train', 'b', 'src/b.ts', 'code-ast', 'parser-v1', 'cb', ['doc:b', 'node:b:fn', 'node:b:ref']),
      obs(obsC, 'train', 'c', 'src/c.ts', 'code-ast', 'parser-v2', 'cc', ['doc:c']),
      obs(obsE, 'eval', 'e', 'eval/e.ts', 'code-ast', 'parser-v1', 'ce', ['doc:e']),
    ],
    diagnostics: [
      { code: 'ast_syntax_error', severity: 'warning', message: 'one parse error', document_id: 'c', source: 'src/c.ts', collection: 'train', adapter: 'code-ast', observation_id: obsC, rule: 'ast-parse' },
      { code: 'module_not_found', severity: 'warning', message: 'missing module', document_id: 'b', source: 'src/b.ts', collection: 'train', adapter: 'code-ast', observation_id: obsB, source_node: 'node:b:ref', char_range: [0, 10], resolution: 'unresolved', link: { kind: 'import', target: './missing.js', id: 'node:b:ref', char_range: [0, 10] }, rule: 'ts-relative' },
      { code: 'ambiguous_call_target', severity: 'warning', message: 'ambiguous call', document_id: 'b', source: 'src/b.ts', collection: 'train', adapter: 'code-ast', observation_id: obsB, source_node: 'node:b:ref', resolution: 'ambiguous', link: { kind: 'call', target: 'dup' }, rule: 'call-symbol', candidates: ['src/c.ts', 'src/d.ts'] },
    ],
    pending_links: [{ id: 'pending:1', observation_id: obsB, collection: 'train', document_id: 'b', source: 'src/b.ts', source_node: 'node:b:ref', link: { kind: 'import', target: './missing.js' }, code: 'module_not_found', first_seen_at: '2026-01-01T00:00:00Z', last_attempt_at: '2026-01-01T00:00:00Z' }],
    re_resolved_links: [], tombstones: [],
  }
}

const collections: CollectionDefinition[] = [
  { name: 'train', kind: 'knowledge', sources: [{ type: 'uploads' }] },
  { name: 'eval', kind: 'knowledge', evaluation: true, sources: [{ type: 'uploads' }] },
]

afterEach(() => { vi.restoreAllMocks() })

async function recallStorage(): Promise<MemoryStorage> {
  const storage = new MemoryStorage()
  await storage.put('knowledge/doc-md/processed.md', PROCESSED_MD)
  await storage.put('knowledge/doc-md/doclang.dclg.xml', DOCLANG_MD)
  await storage.put('knowledge/doc-md/manifest.json', JSON.stringify({
    id: 'doc-md', source: 'docs/doc.md', ext: '.md', hash: 'h-doc-md', processed_key: 'knowledge/doc-md/processed.md', doclang_key: 'knowledge/doc-md/doclang.dclg.xml',
  }))
  await storage.put('knowledge/doc-code/processed.md', CODE_TS)
  await storage.put('knowledge/doc-code/manifest.json', JSON.stringify({
    id: 'doc-code', source: 'src/code.ts', ext: '.ts', hash: 'h-doc-code', processed_key: 'knowledge/doc-code/processed.md',
  }))
  await storage.put('knowledge/_index.json', JSON.stringify({ documents: { 'doc-md': { id: 'doc-md' }, 'doc-code': { id: 'doc-code' } } }))
  return storage
}

describe('graph-quality metrics and evidence (#506)', () => {
  it('excludes held-out collections and reports parser/link/graph metrics with snapshot/test-set/reviewer identity', async () => {
    const storage = new MemoryStorage()
    await storage.put('graph/unified/current.json', JSON.stringify(graphFixture()))
    const report = await evaluateGraphQuality(storage, { collections: ['train'], heldOutCollections: ['eval'], now: new Date('2026-02-01T00:00:00Z') })
    expect(report.metrics).toMatchObject({
      documents: 3, observations: 3, doclang_observations: 1, ast_observations: 2,
      doclang_documents: 1, ast_documents: 2, symbols: 1, imports: 1, parse_errors: 1, pending_links: 1,
      unresolved_links: 1, ambiguous_links: 1,
      parse_success_rate: 0.5, link_resolution_rate: 0.5, excluded_collections: ['eval'], collections: ['train'],
    })
    expect(report.metrics.documents).toBe(3)
    expect(report.metrics.parser_versions).toEqual({ 'doclang@0.11': 1, 'parser-v1': 1, 'parser-v2': 1 })
    expect(report.identity).toMatchObject({
      version: 'graph-quality-v1', reviewer: 'graph-quality', snapshotId: 'snap:phase6graph', graphDigest: 'phase6graph',
      heldOutCollections: ['eval'], representation: 'graph', ablation: 'none',
    })
    expect(report.identity.testSetDigest).toMatch(/^[a-f0-9]{64}$/)
    const again = await evaluateGraphQuality(storage, { collections: ['train'], heldOutCollections: ['eval'], now: new Date('2026-02-02T00:00:00Z') })
    expect(again.identity.testSetDigest).toBe(report.identity.testSetDigest)
    // Provider defaults evaluation knowledge collections to held out and persists evidence.
    const provider = createGraphQualityProvider({ storage, collections })
    const sample = await provider.run({ adapter: 'engineer-knowledge', version: 1 }, {})
    expect(sample.identity.heldOutCollections).toEqual(['eval'])
    expect(sample.score).toBeCloseTo(report.score)
    const evidence = (await storage.list('benchmarks/graph-quality/')).filter((key) => key.endsWith('.json'))
    expect(evidence.length).toBe(1)
    expect(JSON.parse((await storage.get(evidence[0]))!)).toMatchObject({ snapshotId: 'snap:phase6graph', identity: { reviewer: 'graph-quality', heldOutCollections: ['eval'] } })
  })

  it('counts workspace-package resolved module targets and preserves gated diagnostics', async () => {
    const storage = new MemoryStorage()
    const fixture = graphFixture()
    fixture.edges.push({ id: 'edge:b-to-c-workspace', from: 'node:b:ref', to: 'doc:c', type: 'imports', target: '@app/c', source: 'src/b.ts', rule: 'workspace-package', resolution: 'resolved', observation_ids: ['obs:train:b:code-ast:cb:parser-v1'] })
    fixture.edges.push({ id: 'edge:b-member-call', from: 'node:b:ref', to: 'node:b:fn', type: 'calls', target: 'add', symbol: 'add', source: 'src/b.ts', rule: 'call-variable-type', resolution: 'resolved', observation_ids: ['obs:train:b:code-ast:cb:parser-v1'] })
    await storage.put('graph/unified/current.json', JSON.stringify(fixture))
    const report = await evaluateGraphQuality(storage, { collections: ['train'], heldOutCollections: ['eval'], now: new Date('2026-02-01T00:00:00Z') })
    expect(report.metrics).toMatchObject({
      imports: 2, resolved_links: 2, resolved_member_calls: 1, pending_links: 1, unresolved_links: 1, ambiguous_links: 1,
      link_resolution_rate: 2 / 3, diagnostic_counts: { ambiguous_call_target: 1, ast_syntax_error: 1, module_not_found: 1 },
    })
  })

  it('fails explicitly when no graph is materialized', async () => {
    await expect(evaluateGraphQuality(new MemoryStorage())).rejects.toMatchObject({ code: 'graph_not_materialized' })
  })
})

describe('DocLang/code-aligned held-out recall and ablation arms (#506)', () => {
  it('auto-aligns Markdown to DocLang and code to processed code, and emits both ablation arms when requested', async () => {
    const storage = await recallStorage()
    const auto = await generateRecallTests(storage, { maxTestsPerDoc: 1, minChunkChars: 120, maxSectionChars: 400 })
    expect(auto).toEqual(expect.arrayContaining([
      expect.objectContaining({ documentId: 'doc-md', representation: 'doclang', variant: 'auto' }),
      expect.objectContaining({ documentId: 'doc-code', representation: 'code', variant: 'auto' }),
    ]))
    const doclangTest = auto.find((test) => test.documentId === 'doc-md')!
    expect(doclangTest.expectedOutput).toContain('DocLang aligned paragraph')
    const codeTest = auto.find((test) => test.documentId === 'doc-code')!
    expect(codeTest.expectedOutput).toContain('code context')
    expect(codeTest.category).toBe('code')

    const ablation = await generateRecallTests(storage, { maxTestsPerDoc: 1, minChunkChars: 120, maxSectionChars: 400, variants: ['processed', 'doclang'] })
    expect(ablation.some((test) => test.documentId === 'doc-md' && test.variant === 'processed' && test.representation === 'processed')).toBe(true)
    expect(ablation.some((test) => test.documentId === 'doc-md' && test.variant === 'doclang' && test.representation === 'doclang')).toBe(true)
    expect(ablation.some((test) => test.variant === 'doclang' && test.documentId === 'doc-code')).toBe(false)
    expect(ablation.every((test) => test.id.includes(`-${test.variant}-`))).toBe(true)
    expect(recallVariantsFromParams({ ablation: 'all' })).toEqual(['processed', 'doclang', 'graph_context'])
  })

  it('supports a graph-context arm from the materialized unified graph', async () => {
    const storage = await recallStorage()
    await storage.put('graph/unified/current.json', JSON.stringify({
      version: '3.0', id_scheme: 'stable-v3', kind: 'unified', collections: ['eval'], generated_at: '2026-01-01T00:00:00Z', snapshot_id: 'snap:phase6recall',
      summary: { collections: 1, documents: 1, observations: 1, doclang_observations: 1, ast_observations: 0, nodes: 2, edges: 0, assets: 0, diagnostics: 0 },
      nodes: [
        { id: 'doc:doc-md', type: 'document', doc_id: 'doc-md', source: 'docs/doc.md', title: 'docs/doc.md', parent: null, children: ['node:doc-md:h'], char_range: [0, DOCLANG_MD.length], observation_ids: ['obs:eval:doc-md:doclang:c:doclang@0.11'] },
        { id: 'node:doc-md:h', type: 'heading', doc_id: 'doc-md', source: 'docs/doc.md', title: 'First Section', parent: 'doc:doc-md', children: [], char_range: [0, DOCLANG_MD.length], observation_ids: ['obs:eval:doc-md:doclang:c:doclang@0.11'] },
      ], edges: [], diagnostics: [],
      observations: [{ id: 'obs:eval:doc-md:doclang:c:doclang@0.11', collection: 'eval', document_id: 'doc-md', source: 'docs/doc.md', adapter: 'doclang', parser_version: 'doclang@0.11', content_hash: 'c', document_hash: 'h-doc-md', observed_at: '2026-01-01T00:00:00Z', node_ids: ['doc:doc-md', 'node:doc-md:h'], edge_ids: [], diagnostics: [] }],
    }))
    const tests = await generateRecallTests(storage, { documents: ['doc-md'], variants: ['graph_context'], maxTestsPerDoc: 1, minChunkChars: 120, maxSectionChars: 400, graphCollections: ['eval'] })
    expect(tests).toHaveLength(1)
    expect(tests[0].variant).toBe('graph_context')
    expect(tests[0].snapshotId).toBe('snap:phase6recall')
    expect(tests[0].completionPrefix).toMatch(/^\[graph snapshot=snap:phase6recall digest=phase6recall doc=doc-md/)
    expect(tests[0].prompt).toContain('[graph snapshot=snap:phase6recall')
    expect(tests[0].representation).toBe('doclang')
  })

  it('aggregates ablation scores and records held-out evidence identity', async () => {
    const storage = await recallStorage()
    const tests = await generateRecallTests(storage, { maxTestsPerDoc: 1, minChunkChars: 120, maxSectionChars: 400, variants: ['processed', 'doclang'] })
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: any) => {
      const body = JSON.parse(init.body)
      const expected = tests.find((test) => body.prompt?.includes(test.completionPrefix) || body.prompt?.includes(test.documentId))?.expectedOutput ?? ''
      return { ok: true, status: 200, json: async () => ({ choices: [{ text: expected }] }) }
    }))
    const result = await runRecallBenchmark(tests, {
      gatewayUrl: 'http://gateway', authToken: 'x', adapterId: 'engineer-knowledge', completionsUrl: 'http://engine/v1', modelId: 'engineer-knowledge@000007',
      heldOutCollections: ['engineer-knowledge-eval'],
    })
    expect(result.scoresByVariant).toHaveProperty('processed')
    expect(result.scoresByVariant).toHaveProperty('doclang')
    expect(result.reviewer).toBe('recall-benchmark')
    expect(result.heldOutCollections).toEqual(['engineer-knowledge-eval'])
  })
})
