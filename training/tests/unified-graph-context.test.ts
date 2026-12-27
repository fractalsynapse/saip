/** Phase 5 training integration: unified graph context, provenance, sidecars and failures (#506). */
import { describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import { asPlugin } from '../src/plugins/strategy-corrective-sft.js'
import { MemoryStorage, markGraphFresh, markGraphStale, type LearningJobRecord } from '@saip/shared'
import { loadUnifiedGraphContext } from '../src/lib/unified-graph-context.js'
import { evaluateGraphQuality } from '../src/lib/graph-quality-benchmark.js'

const job = (over: Partial<LearningJobRecord> & { params?: Record<string, unknown> } = {}): LearningJobRecord => ({
  id: 'train-graph-phase5', caller: 'adrian', adapter: 'engineer-knowledge', strategy: 'knowledge_embedding',
  data_scopes: ['documents'], data_ids: [], params: {}, inherited: { strategy: true, data_scopes: true },
  status: 'queued', history: [], created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
  ...over,
} as LearningJobRecord)

const DOCLANG_A = `<doclang version="0.11">
  <heading>Doc A</heading>
  <text>Paragraph A with <href uri="../other/c.ts">C source</href> and <formula>x^2</formula>.</text>
  <heading level="2">Table Section</heading>
  <table><caption>Table 1</caption><ched/>A<ched/>B<nl/><fcel/>1<fcel/>2<nl/></table>
  <picture><label value="natural_image"/></picture>
  <code><label value="TypeScript"/><content>const x = 1</content></code>
</doclang>`
const CODE_B = "import { run } from './c.js'\nexport function caller() { return run() }\n"
const CODE_C = 'export function run() { return 1 }\n'
const CODE_D = 'export function secret() { return 2 }\n'

function graphFixture(): Record<string, any> {
  const obsA = 'obs:train:a:doclang:contentA:doclang@0.11'
  const obsAEval = 'obs:eval:a:doclang:contentA:doclang@0.11'
  const obsB = 'obs:train:b:code-ast:contentB:parser-v1'
  const obsC = 'obs:other:c:code-ast:contentC:parser-v1'
  const obsD = 'obs:eval:d:code-ast:contentD:parser-v1'
  const node = (id: string, type: string, fields: Record<string, unknown>, observationIds: string[]) => ({ id, type, doc_id: fields.doc_id ?? '', source: fields.source ?? '', observation_ids: observationIds, ...fields })
  const nodes = [
    node('doc:a', 'document', { doc_id: 'a', source: 'docs/a.md', title: 'docs/a.md', parent: null, children: [], char_range: [0, DOCLANG_A.length] }, [obsA, obsAEval]),
    node('node:a:heading-a', 'heading', { doc_id: 'a', source: 'docs/a.md', title: 'Doc A', parent: 'doc:a', children: ['node:a:paragraph-a', 'node:a:table-a', 'node:a:figure-a', 'node:a:code-a'], char_range: [0, DOCLANG_A.length] }, [obsA]),
    node('node:a:paragraph-a', 'paragraph', { doc_id: 'a', source: 'docs/a.md', title: 'Paragraph A', parent: 'node:a:heading-a', children: ['node:a:ref-a'], char_range: [0, DOCLANG_A.length] }, [obsA]),
    node('node:a:table-a', 'table', {
      doc_id: 'a', source: 'docs/a.md', title: 'Table 1', parent: 'node:a:heading-a', children: [], char_range: [0, DOCLANG_A.length],
      attributes: {
        rows: 2, columns: 2, projection: 'compact',
        table_data: {
          rows: [
            { char_range: [0, DOCLANG_A.length], cells: [
              { marker: 'ched', text: 'A', char_range: [0, DOCLANG_A.length] },
              { marker: 'ched', text: 'B', char_range: [0, DOCLANG_A.length] },
            ] },
            { char_range: [0, DOCLANG_A.length], cells: [
              { marker: 'fcel', text: '1', char_range: [0, DOCLANG_A.length] },
              { marker: 'fcel', text: '2', char_range: [0, DOCLANG_A.length] },
            ] },
          ],
        },
      },
    }, [obsA]),
    node('node:a:formula-a', 'formula', { doc_id: 'a', source: 'docs/a.md', title: 'x^2', parent: 'node:a:paragraph-a', children: [], char_range: [0, DOCLANG_A.length], attributes: { formula: 'x^2' } }, [obsA]),
    node('node:a:figure-a', 'figure', { doc_id: 'a', source: 'docs/a.md', title: 'Figure 1', parent: 'node:a:heading-a', children: [], char_range: [0, DOCLANG_A.length], asset_key: 'fig.png' }, [obsA]),
    node('node:a:asset-a', 'asset', { doc_id: 'a', source: 'docs/a.md', title: 'Figure 1', parent: 'doc:a', children: [], char_range: [0, DOCLANG_A.length], asset_key: 'fig.png' }, [obsA]),
    node('node:a:code-a', 'code', { doc_id: 'a', source: 'docs/a.md', title: 'const x = 1', parent: 'node:a:heading-a', children: [], char_range: [0, DOCLANG_A.length], attributes: { text: 'const x = 1', language: 'TypeScript' } }, [obsA]),
    node('node:a:ref-a', 'reference', { doc_id: 'a', source: 'docs/a.md', title: 'C source', target: '../other/c.ts', parent: 'node:a:paragraph-a', children: [], char_range: [0, DOCLANG_A.length] }, [obsA]),
    node('node:a:orphan', 'paragraph', { doc_id: 'a', source: 'docs/a.md', title: 'orphan outside chunks', parent: 'doc:a', children: [], char_range: [100000, 100001] }, [obsA]),
    node('doc:b', 'document', { doc_id: 'b', source: 'src/b.ts', title: 'src/b.ts', parent: null, children: [], char_range: [0, CODE_B.length] }, [obsB]),
    node('node:b:fn-caller', 'function', { doc_id: 'b', source: 'src/b.ts', title: 'caller', parent: 'doc:b', children: [], char_range: [0, CODE_B.length] }, [obsB]),
    node('node:b:imp-c', 'reference', { doc_id: 'b', source: 'src/b.ts', title: './c.js', target: './c.js', parent: 'doc:b', children: [], char_range: [0, CODE_B.length] }, [obsB]),
    node('doc:c', 'document', { doc_id: 'c', source: 'other/c.ts', title: 'other/c.ts', parent: null, children: [], char_range: [0, CODE_C.length] }, [obsC]),
    node('node:c:fn-run', 'function', { doc_id: 'c', source: 'other/c.ts', title: 'run', parent: 'doc:c', children: [], char_range: [0, CODE_C.length] }, [obsC]),
    node('doc:d', 'document', { doc_id: 'd', source: 'eval/d.ts', title: 'eval/d.ts', parent: null, children: [], char_range: [0, CODE_D.length] }, [obsD]),
    node('node:d:fn-secret', 'function', { doc_id: 'd', source: 'eval/d.ts', title: 'secret', parent: 'doc:d', children: [], char_range: [0, CODE_D.length] }, [obsD]),
  ]
  const edges = [
    { id: 'edge:a-ref-doc-c', from: 'node:a:ref-a', to: 'doc:c', type: 'references', target: '../other/c.ts', source: 'docs/a.md', resolution: 'resolved', rule: 'markdown-relative', observation_ids: [obsA] },
    { id: 'edge:b-imp-doc-c', from: 'node:b:imp-c', to: 'doc:c', type: 'imports', target: './c.js', source: 'src/b.ts', resolution: 'resolved', rule: 'ts-relative', observation_ids: [obsB] },
    { id: 'edge:b-imp-sym-run', from: 'node:b:imp-c', to: 'node:c:fn-run', type: 'imports', target: './c.js', symbol: 'run', source: 'src/b.ts', resolution: 'resolved', rule: 'ts-relative', observation_ids: [obsB] },
    { id: 'edge:b-call-render', from: 'node:b:imp-c', to: 'node:c:fn-run', type: 'calls', target: 'render', symbol: 'render', source: 'src/b.ts', resolution: 'resolved', rule: 'call-variable-type', observation_ids: [obsB] },
  ]
  const observation = (id: string, collection: string, document_id: string, source: string, adapter: 'doclang' | 'code-ast', parser_version: string, content_hash: string, node_ids: string[], edge_ids: string[] = []) => ({
    id, collection, document_id, source, adapter, parser_version, content_hash, document_hash: `h-${document_id}`, observed_at: '2026-01-01T00:00:00.000Z', node_ids, edge_ids, diagnostics: [],
  })
  const observations = [
    observation(obsA, 'train', 'a', 'docs/a.md', 'doclang', 'doclang@0.11', 'contentA', nodes.filter((n) => n.observation_ids.includes(obsA)).map((n) => n.id), ['edge:a-ref-doc-c']),
    observation(obsAEval, 'eval', 'a', 'docs/a.md', 'doclang', 'doclang@0.11', 'contentA', ['doc:a']),
    observation(obsB, 'train', 'b', 'src/b.ts', 'code-ast', 'parser-v1', 'contentB', nodes.filter((n) => n.observation_ids.includes(obsB)).map((n) => n.id), ['edge:b-imp-doc-c', 'edge:b-imp-sym-run', 'edge:b-call-render']),
    observation(obsC, 'other', 'c', 'other/c.ts', 'code-ast', 'parser-v1', 'contentC', nodes.filter((n) => n.observation_ids.includes(obsC)).map((n) => n.id)),
    observation(obsD, 'eval', 'd', 'eval/d.ts', 'code-ast', 'parser-v1', 'contentD', nodes.filter((n) => n.observation_ids.includes(obsD)).map((n) => n.id)),
  ]
  const diagnostics = [
    {
      code: 'call_target_not_found', severity: 'warning', message: 'call target missing has no matching symbol',
      document_id: 'b', source: 'src/b.ts', collection: 'train', adapter: 'code-ast', observation_id: obsB,
      source_node: 'node:b:imp-c', char_range: [0, CODE_B.length], resolution: 'unresolved',
      link: { kind: 'call', target: 'missing', char_range: [0, CODE_B.length] }, rule: 'call-symbol',
    },
    {
      code: 'ambiguous_call_target', severity: 'warning', message: 'call target dup has 2 candidate symbols',
      document_id: 'b', source: 'src/b.ts', collection: 'train', adapter: 'code-ast', observation_id: obsB,
      source_node: 'node:b:imp-c', char_range: [0, CODE_B.length], resolution: 'ambiguous',
      link: { kind: 'call', target: 'dup', char_range: [0, CODE_B.length] }, rule: 'call-symbol',
      candidates: ['other/c.ts', 'eval/d.ts'],
    },
  ]
  const pending = [{
    id: 'pending:train:b:call:missing', observation_id: obsB, collection: 'train', document_id: 'b', source: 'src/b.ts',
    source_node: 'node:b:imp-c', link: { kind: 'call', target: 'missing', char_range: [0, CODE_B.length] },
    code: 'call_target_not_found', rule: 'call-symbol', resolution: 'unresolved',
    first_seen_at: '2026-01-01T00:00:00.000Z', last_attempt_at: '2026-01-01T00:00:00.000Z',
  }]
  return {
    version: '3.0', id_scheme: 'stable-v3', kind: 'unified', collections: ['train', 'other', 'eval'],
    generated_at: '2026-01-01T00:00:00.000Z', snapshot_id: 'snap:phase5graph', summary: {
      collections: 3, documents: 4, observations: 5, doclang_observations: 2, ast_observations: 3,
      nodes: nodes.length, edges: edges.length, assets: 1, diagnostics: diagnostics.length,
    },
    nodes, edges, observations, diagnostics, pending_links: pending, re_resolved_links: [], tombstones: [],
  }
}

async function fixtureStorage(): Promise<MemoryStorage> {
  const storage = new MemoryStorage()
  const docs: Array<{ id: string; source: string; ext: string; text: string; key: string; hash: string; doclang?: string }> = [
    { id: 'a', source: 'docs/a.md', ext: '.md', text: DOCLANG_A, key: 'knowledge/a/doclang.dclg.xml', hash: 'h-a', doclang: `knowledge/a/doclang.dclg.xml` },
    { id: 'b', source: 'src/b.ts', ext: '.ts', text: CODE_B, key: 'knowledge/b/processed.md', hash: 'h-b' },
    { id: 'c', source: 'other/c.ts', ext: '.ts', text: CODE_C, key: 'knowledge/c/processed.md', hash: 'h-c' },
    { id: 'd', source: 'eval/d.ts', ext: '.ts', text: CODE_D, key: 'knowledge/d/processed.md', hash: 'h-d' },
  ]
  for (const doc of docs) {
    const manifest = {
      id: doc.id, source: doc.source, ext: doc.ext, hash: doc.hash, assets: doc.id === 'a' ? [{ key: 'fig.png', caption: 'Figure 1' }] : [],
      ...(doc.doclang ? { doclang_key: doc.doclang } : {}), processed_key: `knowledge/${doc.id}/processed.md`,
    }
    await storage.put(`knowledge/${doc.id}/manifest.json`, JSON.stringify(manifest))
    if (doc.doclang) await storage.put(doc.doclang, doc.text)
    await storage.put(doc.key, doc.text)
    await storage.put(`knowledge/${doc.id}/processed.md`, doc.text)
    await storage.put(`knowledge/${doc.id}/structure.json`, JSON.stringify({ version: '3.0', structured_by: 'test', nodes: [], edges: [], links: [] }))
  }
  await storage.put('knowledge/_index.json', JSON.stringify({ documents: Object.fromEntries(docs.map((doc) => [doc.id, { id: doc.id }])) }))
  await storage.put('graph/unified/current.json', JSON.stringify(graphFixture()))
  return storage
}

const resolvedJob = (params: Record<string, unknown> = {}) => job({
  resolved_collections: [
    { name: 'train', kind: 'knowledge', keys: ['knowledge/a/doclang.dclg.xml', 'knowledge/b/processed.md'] },
    { name: 'other', kind: 'knowledge', keys: ['knowledge/c/processed.md'] },
  ],
  params: { graph_context: true, chunk_chars: 1200, ...params },
})

async function service() {
  const { KnowledgeEmbeddingService } = await import('../src/plugins/strategy-knowledge-embedding.js')
  const ctx = new Context(); await ctx.plugin(KnowledgeEmbeddingService as never)
  return (ctx as any).knowledgeEmbedding
}

describe('unified graph context for knowledge_embedding (#506)', () => {
  it('enriches DocLang and code rows with snapshot, node, observation, parser and digest provenance', async () => {
    const storage = await fixtureStorage()
    const ke = await service()
    const result = await ke.buildWithMetadata({ storage, job: resolvedJob() })
    expect(result.rows.length).toBeGreaterThan(0)
    const aRow = result.rows.find((row: any) => row.provenance.doc_id === 'a')!
    const bRow = result.rows.find((row: any) => row.provenance.doc_id === 'b')!
    expect(aRow.content).toMatch(/^\[graph snapshot=snap:phase5graph digest=phase5graph doc=a source=docs\/a\.md/)
    expect(aRow.content).toContain('obs=["obs:train:a:doclang:contentA:doclang@0.11"]')
    expect(aRow.content).toContain('parsers=["doclang@0.11"]')
    expect(aRow.content).toContain('"headings":[{"id":"node:a:heading-a"')
    expect(aRow.content).toContain('"tables"')
    expect(aRow.content).toContain('"formulas"')
    expect(aRow.content).toContain('"figures"')
    expect(aRow.content).toContain('"code":[{"id":"node:a:code-a"')
    expect(aRow.content).toContain('"assets":["fig.png"]')
    expect(aRow.content).toContain('node:a:ref-a')
    expect(aRow.content).not.toContain('obs:eval:a')
    expect(bRow.content).toContain('parsers=["parser-v1"]')
    expect(bRow.content).toContain('"symbols":[{"id":"node:b:fn-caller"')
    expect(bRow.content).toContain('"imports":')
    expect(bRow.content).toContain('cross=[')
    expect(bRow.content).toContain('"target_document_id":"c"')
    expect(bRow.content).toContain('"symbol":"run"')
    expect(bRow.content).toContain('"resolution":"resolved"')
    expect(bRow.content).toContain('"rule":"ts-relative"')
    expect(bRow.content).toContain('"rule":"call-variable-type"')
    expect(bRow.content).toContain('unresolved=[')
    expect(bRow.content).toContain('"target":"missing"')
    expect(bRow.content).toContain('"candidates":["other/c.ts","eval/d.ts"]')
    // Held-out eval collection is filtered out even though the materialization contains it.
    expect(result.rows.map((row: any) => row.provenance.doc_id)).not.toContain('d')
    expect(JSON.stringify(result)).not.toContain('obs:eval:d')
    expect(result.rows.some((row: any) => row.content.includes('secret'))).toBe(false)
  })

  it('is deterministic and reports used/unused graph coverage in metadata', async () => {
    const storage = await fixtureStorage()
    const ke = await service()
    const first = await ke.buildWithMetadata({ storage, job: resolvedJob() })
    const second = await ke.buildWithMetadata({ storage, job: resolvedJob() })
    expect(second.rows.map((row: any) => row.content)).toEqual(first.rows.map((row: any) => row.content))
    expect(second.metadata).toEqual(first.metadata)
    const graph = first.metadata!.graph_context as any
    expect(graph).toMatchObject({
      snapshot_id: 'snap:phase5graph', graph_digest: 'phase5graph', collections: ['other', 'train'],
      coverage: {
        documents_requested: 3, documents_covered: 3, documents_missing: 0,
        pending_links: 1, unresolved_links: 1, ambiguous_links: 1,
      },
    })
    expect(graph.used.nodes).toBeGreaterThan(0)
    expect(graph.used.edges).toBeGreaterThan(0)
    expect(graph.used.cross_document_edges).toBeGreaterThan(0)
    expect(graph.unused.nodes).toBeGreaterThan(0)
    expect(graph.used.nodes + graph.unused.nodes).toBe(graph.available.nodes)
    expect((first.metadata as any).graph_rows).toEqual((second.metadata as any).graph_rows)
    expect((first.metadata as any).graph_rows.map((row: any) => row.row_key)).toEqual([...new Set((first.metadata as any).graph_rows.map((row: any) => row.row_key))].sort())
  })

  it('materializes compact tables on demand for graph_context while the stored graph stays compact', async () => {
    const storage = await fixtureStorage()
    const storedBefore = JSON.parse((await storage.get('graph/unified/current.json'))!)
    expect(storedBefore.nodes.some((node: any) => node.type === 'table_row' || node.type === 'table_cell')).toBe(false)
    expect(storedBefore.nodes.find((node: any) => node.id === 'node:a:table-a').attributes.table_data).toBeDefined()

    const expanded = await loadUnifiedGraphContext(storage, { collections: ['train', 'other'], documentIds: ['a'] })
    expect(expanded.tableProjection).toBe('expanded')
    expect(expanded.nodes.some((node) => node.type === 'table_row')).toBe(true)
    expect(expanded.nodes.some((node) => node.type === 'table_cell')).toBe(true)
    expect(expanded.contextFingerprint).toMatch(/^[0-9a-f]{64}$/)
    const compact = await loadUnifiedGraphContext(storage, { collections: ['train', 'other'], documentIds: ['a'], tableProjection: 'compact' })
    expect(compact.tableProjection).toBe('compact')
    expect(compact.nodes.some((node) => node.type === 'table_row' || node.type === 'table_cell')).toBe(false)
    expect(compact.contextFingerprint).not.toBe(expanded.contextFingerprint)

    const storedAfter = JSON.parse((await storage.get('graph/unified/current.json'))!)
    expect(storedAfter.nodes.some((node: any) => node.type === 'table_row' || node.type === 'table_cell')).toBe(false)

    const ke = await service()
    const result = await ke.buildWithMetadata({ storage, job: resolvedJob() })
    const graphContext = result.metadata.graph_context as any
    expect(graphContext).toMatchObject({ table_projection: 'expanded' })
    expect(graphContext.context_fingerprint).toMatch(/^[0-9a-f]{64}$/)
    const rows = result.metadata.graph_rows as any[]
    expect(rows.some((row) => row.table_projection === 'expanded' && row.node_ids.some((id: string) => id.includes('table_row-') || id.includes('table_cell-')))).toBe(true)
    expect(rows.every((row) => row.context_fingerprint)).toBe(true)

    const compactResult = await ke.buildWithMetadata({ storage, job: resolvedJob({ graph_table_projection: 'compact' }) })
    const compactContext = compactResult.metadata.graph_context as any
    expect(compactContext.table_projection).toBe('compact')
    expect(compactContext.context_fingerprint).not.toBe(graphContext.context_fingerprint)
    expect((compactResult.metadata.graph_rows as any[]).every((row) => !row.node_ids.some((id: string) => id.includes('table_row-') || id.includes('table_cell-')))).toBe(true)

    await expect(ke.buildWithMetadata({ storage, job: resolvedJob({ graph_table_projection: 'bogus' }) })).rejects.toThrow(/graph_table_projection/)
  })

  it('refuses a durable stale graph and reports freshness and invalidated dependency edges', async () => {
    const storage = await fixtureStorage()
    const stale = await markGraphStale(storage, {
      category: 'document', reason: 'document_stored', collection: 'other', document_ids: ['c'],
    })
    expect(stale.invalidated_edges.map((edge) => edge.id)).toEqual(expect.arrayContaining([
      'edge:b-imp-doc-c', 'edge:b-imp-sym-run', 'edge:b-call-render',
    ]))
    await expect(loadUnifiedGraphContext(storage, { collections: ['train', 'other'], documentIds: ['a'] })).rejects.toMatchObject({
      code: 'graph_stale', details: { snapshot_id: 'snap:phase5graph', invalidated_edges: expect.any(Number) },
    })
    const ke = await service()
    await expect(ke.buildWithMetadata({ storage, job: resolvedJob() })).rejects.toMatchObject({ code: 'graph_stale' })
    await expect(evaluateGraphQuality(storage, { collections: ['train', 'other'] })).rejects.toMatchObject({ code: 'graph_stale' })

    await markGraphFresh(storage, { snapshot_id: 'snap:phase5graph' })
    const loaded = await loadUnifiedGraphContext(storage, { collections: ['train', 'other'], documentIds: ['a'] })
    expect(loaded.snapshotId).toBe('snap:phase5graph')
    expect(loaded.tableProjection).toBe('expanded')
  })

  it('fails explicitly for missing or stale graph state', async () => {
    const ke = await service()
    const missingStorage = new MemoryStorage()
    await missingStorage.put('knowledge/a/manifest.json', JSON.stringify({ id: 'a', source: 'docs/a.md', ext: '.md', hash: 'h-a' }))
    await missingStorage.put('knowledge/a/processed.md', DOCLANG_A)
    const missingJob = job({ resolved_collections: [{ name: 'train', kind: 'knowledge', keys: ['knowledge/a/processed.md'] }], params: { graph_context: true } })
    let missingCode: string | undefined
    try { await ke.build({ storage: missingStorage, job: missingJob }) } catch (error: any) { missingCode = error.code }
    expect(missingCode).toBe('graph_not_materialized')

    const staleStorage = await fixtureStorage()
    const manifest = JSON.parse((await staleStorage.get('knowledge/a/manifest.json'))!)
    manifest.hash = 'changed-after-graph'
    await staleStorage.put('knowledge/a/manifest.json', JSON.stringify(manifest))
    let staleCode: string | undefined
    try { await ke.build({ storage: staleStorage, job: resolvedJob() }) } catch (error: any) { staleCode = error.code }
    expect(staleCode).toBe('graph_stale')
    // Coverage failure for a document absent from the materialization is also named.
    await expect(loadUnifiedGraphContext(staleStorage, { collections: ['train'], documentIds: ['a', 'not-in-graph'] })).rejects.toMatchObject({ code: 'graph_stale' })
  })

  it('writes graph sidecar and manifest snapshot/coverage/used/unused fields during export', async () => {
    const storage = await fixtureStorage()
    const ke = await service()
    const { exportDataset } = await import('../src/index.js')
    const res = await exportDataset({ job: resolvedJob(), storage, strategies: [asPlugin(ke as never)], config: { training: { methods: { knowledge_embedding: {} } } } } as never) as any
    expect(res.graph_context).toMatchObject({ snapshot_id: 'snap:phase5graph', graph_digest: 'phase5graph', table_projection: 'expanded' })
    expect(res.graph_context.context_fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(res.graph_context.metadata_sidecar.key).toContain('graph_metadata.jsonl')
    expect(res.graph_context.metadata_sidecar.records).toBeGreaterThan(0)
    const manifest = JSON.parse((await storage.get(res.key))!)
    expect(manifest.graph_context).toMatchObject({
      snapshot_id: 'snap:phase5graph', graph_digest: 'phase5graph',
      coverage: { documents_requested: 3, documents_covered: 3, documents_missing: 0 },
    })
    expect(manifest.graph_context.used.nodes).toBeGreaterThan(0)
    expect(manifest.graph_context.unused.nodes).toBeGreaterThanOrEqual(0)
    expect(manifest.graph_context.metadata_sidecar).toEqual(res.graph_context.metadata_sidecar)
    const sidecar = await storage.get(manifest.graph_context.metadata_sidecar.key)
    expect(sidecar).toBeTruthy()
    const records = String(sidecar).trim().split('\n').map((line) => JSON.parse(line))
    expect(records.length).toBe(manifest.graph_context.metadata_sidecar.records)
    expect(records[0]).toMatchObject({ snapshot_id: 'snap:phase5graph', graph_digest: 'phase5graph' })
    expect(records.some((record: any) => record.document_id === 'a' && record.observation_ids.includes('obs:train:a:doclang:contentA:doclang@0.11'))).toBe(true)
    expect(records.some((record: any) => record.document_id === 'a' && record.table_projection === 'expanded' && record.node_ids.some((id: string) => id.includes('table_row-') || id.includes('table_cell-')))).toBe(true)
    expect(records.some((record: any) => record.document_id === 'b' && record.code?.symbols.length)).toBe(true)
    expect(records.some((record: any) => record.document_id === 'b' && record.link_diagnostics.some((diagnostic: any) => diagnostic.link_target === undefined && diagnostic.target === 'missing'))).toBe(true)
    expect(records.some((record: any) => record.document_id === 'b' && record.link_diagnostics.some((diagnostic: any) => diagnostic.target === 'dup' && diagnostic.candidates?.length === 2))).toBe(true)
    expect(records.some((record: any) => record.document_id === 'd')).toBe(false)
  })

  it('records non-graph-supported collection documents as uncovered without failing graph_context', async () => {
    const storage = await fixtureStorage()
    await storage.put('knowledge/e/manifest.json', JSON.stringify({ id: 'e', source: 'config/e.yml', ext: '.yml', hash: 'h-e', processed_key: 'knowledge/e/processed.md' }))
    await storage.put('knowledge/e/processed.md', 'name: unsupported config\n')
    const ke = await service()
    const { exportDataset } = await import('../src/index.js')
    const customJob = job({
      resolved_collections: [{ name: 'train', kind: 'knowledge', keys: ['knowledge/a/doclang.dclg.xml', 'knowledge/b/processed.md', 'knowledge/e/processed.md'] }],
      params: { graph_context: true, chunk_chars: 1200 },
    })
    const res = await exportDataset({ job: customJob, storage, strategies: [ke], config: { training: { methods: { knowledge_embedding: {} } } } } as never) as any
    const manifest = JSON.parse((await storage.get(res.key))!)
    expect(manifest.graph_context.coverage).toMatchObject({ documents_requested: 3, documents_covered: 2, documents_missing: 1 })
    const sidecar = await storage.get(manifest.graph_context.metadata_sidecar.key)
    expect(sidecar).toBeTruthy()
    expect(sidecar).not.toContain('"document_id":"e"')
    // The unsupported document still contributes a training row, without a graph envelope.
    const payload = await storage.get('jobs/' + customJob.id + '/dataset/dataset/knowledge_embedding.jsonl')
    expect(payload).toContain('unsupported config')
    expect(manifest.files.some((file: any) => file.key.endsWith('knowledge_embedding.jsonl'))).toBe(true)
  })
})
