import { describe, it, expect } from 'vitest'
import { Context } from 'cordis'
import { MemoryStorage, type LearningJobRecord } from '@saip/shared'
import { buildChunkGraphContext } from '../src/lib/graph-context.js'

const job = (params: Record<string, unknown>): LearningJobRecord => ({
  id: 'train-graph-001', caller: 'adrian', adapter: 'ml-engineer', strategy: 'knowledge_embedding',
  data_scopes: ['documents'], data_ids: [], params, inherited: { strategy: true, data_scopes: true },
  status: 'queued', history: [], created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
} as LearningJobRecord)

describe('reconstructable graph context for knowledge chunks (#487)', () => {
  it('names document, chunk neighbours, section path, assets and links in the row envelope', () => {
    const text = '# Alpha\nRedis intro with image.\n\n# Beta\nOther section.\n'
    const chunks = [{ content: '# Alpha\nRedis intro with image.\n\n' }, { content: '# Beta\nOther section.\n' }]
    const structure = {
      nodes: [
        { id: 'doc-root', type: 'document', char_range: [0, text.length] as [number, number], parent: null, children: ['h1', 'h2', 'asset-1'] },
        { id: 'h1', type: 'heading', title: 'Alpha', char_range: [0, 33] as [number, number], parent: 'doc-root', children: [] },
        { id: 'h2', type: 'heading', title: 'Beta', char_range: [33, text.length] as [number, number], parent: 'doc-root', children: [] },
        { id: 'asset-1', type: 'asset', title: 'diagram.png', asset_key: 'diagram.png', char_range: [10, 20] as [number, number], parent: 'doc-root', children: [] },
      ],
      links: [{ kind: 'markdown', target: '../other.md', char_range: [15, 25] as [number, number] }],
    }
    const context = buildChunkGraphContext({ docId: 'doc-a', source: 'repo/docs/a.md', structure, chunks, text })
    expect(context[0]).toContain('doc=doc-a')
    expect(context[0]).toContain('source=repo/docs/a.md')
    expect(context[0]).toContain('chunk=1/2')
    expect(context[0]).toContain('section="Alpha"')
    expect(context[0]).toContain('next=doc-a#c1')
    expect(context[0]).toContain('assets=["diagram.png"]')
    expect(context[0]).toContain('links=["../other.md"]')
    expect(context[1]).toContain('prev=doc-a#c0')
    expect(context[1]).toContain('section="Beta"')
  })

  it('is opt-in for training rows and leaves the chunk body byte-exact', async () => {
    const { KnowledgeEmbeddingService } = await import('../src/plugins/strategy-knowledge-embedding.js')
    const ctx = new Context()
    await ctx.plugin(KnowledgeEmbeddingService as never)
    const ke = (ctx as any).knowledgeEmbedding
    const text = '# Alpha\nRedis intro with image.\n\n# Beta\nOther section.\n'
    const storage = new MemoryStorage()
    await storage.put('knowledge/doc-a/source.md', text)
    await storage.put('knowledge/doc-a/processed.md', text)
    await storage.put('knowledge/doc-a/structure.json', JSON.stringify({
      version: '2.0', structured_by: 'heading-extractor@1.0.0',
      nodes: [
        { id: 'doc-root', type: 'document', char_range: [0, text.length], parent: null, children: ['h1', 'h2'] },
        { id: 'h1', type: 'heading', title: 'Alpha', char_range: [0, 33], parent: 'doc-root', children: [] },
        { id: 'h2', type: 'heading', title: 'Beta', char_range: [33, text.length], parent: 'doc-root', children: [] },
      ], edges: [], links: [],
    }))
    await storage.put('knowledge/doc-a/manifest.json', JSON.stringify({
      id: 'doc-a', source: 'repo/docs/a.md', source_type: 'repository', ext: '.md',
      processed_key: 'knowledge/doc-a/processed.md', size_bytes: text.length, hash: 'sha256:x', created_at: '2026-01-01T00:00:00Z',
    }))
    await storage.put('knowledge/_index.json', JSON.stringify({ documents: { 'doc-a': { id: 'doc-a' } } }))
    const nodeIds = ['doc:doc-a', 'node:doc-a:h1', 'node:doc-a:h2']
    await storage.put('graph/unified/current.json', JSON.stringify({
      version: '3.0', id_scheme: 'stable-v3', kind: 'unified', collections: ['docs'],
      generated_at: '2026-01-01T00:00:00Z', snapshot_id: 'snap:test',
      summary: { collections: 1, documents: 1, observations: 1, doclang_observations: 1, ast_observations: 0, nodes: 3, edges: 0, assets: 0, diagnostics: 0 },
      nodes: [
        { id: 'doc:doc-a', type: 'document', doc_id: 'doc-a', source: 'repo/docs/a.md', title: 'repo/docs/a.md', parent: null, children: ['node:doc-a:h1', 'node:doc-a:h2'], char_range: [0, text.length], observation_ids: ['obs:docs:doc-a:doclang:c1:doclang@0.11'] },
        { id: 'node:doc-a:h1', type: 'heading', doc_id: 'doc-a', source: 'repo/docs/a.md', title: 'Alpha', parent: 'doc:doc-a', children: [], char_range: [0, 33], observation_ids: ['obs:docs:doc-a:doclang:c1:doclang@0.11'] },
        { id: 'node:doc-a:h2', type: 'heading', doc_id: 'doc-a', source: 'repo/docs/a.md', title: 'Beta', parent: 'doc:doc-a', children: [], char_range: [33, text.length], observation_ids: ['obs:docs:doc-a:doclang:c1:doclang@0.11'] },
      ], edges: [], diagnostics: [],
      observations: [{
        id: 'obs:docs:doc-a:doclang:c1:doclang@0.11', collection: 'docs', document_id: 'doc-a', source: 'repo/docs/a.md',
        adapter: 'doclang', parser_version: 'doclang@0.11', content_hash: 'c1', document_hash: 'sha256:x',
        observed_at: '2026-01-01T00:00:00Z', node_ids: nodeIds, edge_ids: [], diagnostics: [],
      }],
    }))
    const plain = await ke.build({ storage, job: job({}) })
    expect(plain.map((r: any) => r.content).join('')).toBe(text)
    const graphed = await ke.build({ storage, job: job({ graph_context: true }) })
    expect(graphed[0].content).toMatch(/^\[graph snapshot=snap:test digest=test doc=doc-a source=repo\/docs\/a\.md chunk=1\/\d+/)
    expect(graphed[0].content).toContain('section="Alpha"')
    expect(graphed.map((r: any) => r.content).join('')).toContain('# Beta')
  })
})
