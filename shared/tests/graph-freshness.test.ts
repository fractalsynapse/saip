import { describe, expect, it } from 'vitest'
import {
  GRAPH_CURRENT_KEY, GRAPH_FRESHNESS_KEY, graphFreshnessIsStale, markGraphFresh, markGraphStale,
  readGraphFreshness, type KnowledgeGraph,
} from '../src/index.js'
import { MemoryStorage } from '../src/storage.js'

function fixtureGraph(): KnowledgeGraph {
  const observation = (collection: string, document_id: string) => ({
    id: `obs:${collection}:${document_id}`, collection, document_id, source: `docs/${document_id}.ts`,
    adapter: 'code-ast' as const, parser_version: 'p1', content_hash: `c-${document_id}`, document_hash: `h-${document_id}`,
    observed_at: '2026-01-01T00:00:00.000Z', node_ids: [], edge_ids: [], diagnostics: [],
  })
  const node = (id: string, type: KnowledgeGraph['nodes'][number]['type'], doc_id: string, observation_ids: string[]) => ({
    id, type, title: id, doc_id, source: `docs/${doc_id}.ts`, observation_ids,
  })
  const obsA = 'obs:known:a', obsB = 'obs:known:b', obsC = 'obs:other:c', obsD = 'obs:other:d'
  const nodes = [
    node('doc:a', 'document', 'a', [obsA]), node('node:a:fn', 'function', 'a', [obsA]), node('node:a:ref', 'reference', 'a', [obsA]),
    node('doc:b', 'document', 'b', [obsB]), node('node:b:fn', 'function', 'b', [obsB]),
    node('doc:c', 'document', 'c', [obsC]), node('node:c:fn', 'function', 'c', [obsC]),
    node('doc:d', 'document', 'd', [obsD]), node('node:d:fn', 'function', 'd', [obsD]),
    node('doi:10.1/x', 'external', '', []),
  ]
  const edge = (id: string, from: string, to: string, type: KnowledgeGraph['edges'][number]['type'], resolution: KnowledgeGraph['edges'][number]['resolution'], rule?: string) => ({
    id, from, to, type, resolution, ...(rule ? { rule } : {}), observation_ids: [obsA],
  })
  return {
    version: '3.0', id_scheme: 'stable-v3', kind: 'unified', collections: ['known', 'other'],
    generated_at: '2026-01-01T00:00:00.000Z', snapshot_id: 'snap:fresh', summary: {
      collections: 2, documents: 4, observations: 4, doclang_observations: 0, ast_observations: 4,
      nodes: nodes.length, edges: 6, assets: 0, diagnostics: 0,
    },
    nodes,
    edges: [
      edge('e-import', 'node:a:ref', 'node:b:fn', 'imports', 'resolved', 'ts-relative'),
      edge('e-call', 'node:a:fn', 'node:b:fn', 'calls', 'resolved', 'call-symbol'),
      edge('e-type', 'node:c:fn', 'node:a:fn', 'references', 'resolved', 'type-symbol'),
      edge('e-consumer', 'node:d:fn', 'node:c:fn', 'imports', 'resolved', 'workspace-package'),
      edge('e-unresolved', 'node:a:ref', 'node:b:fn', 'imports', 'unresolved', 'ts-relative'),
      edge('e-cites', 'node:a:ref', 'doi:10.1/x', 'cites', 'external', 'citation-doi'),
    ],
    observations: [observation('known', 'a'), observation('known', 'b'), observation('other', 'c'), observation('other', 'd')],
    diagnostics: [], pending_links: [], re_resolved_links: [], tombstones: [],
  }
}

describe('durable graph freshness and dependency invalidation (#561)', () => {
  it('marks fresh/stale state, merges causes and records dependent edges for a changed document', async () => {
    const storage = new MemoryStorage()
    const graph = fixtureGraph()
    await storage.put(GRAPH_CURRENT_KEY, JSON.stringify(graph))
    const fresh = await markGraphFresh(storage, { snapshot_id: 'snap:fresh', now: '2026-01-02T00:00:00.000Z' })
    expect(fresh).toMatchObject({ status: 'fresh', snapshot_id: 'snap:fresh', causes: [], invalidated_edges: [] })
    expect(await readGraphFreshness(storage)).toEqual(fresh)
    expect(graphFreshnessIsStale(fresh, 'snap:fresh')).toBe(false)
    expect(graphFreshnessIsStale(fresh, 'snap:other')).toBe(true)
    expect(graphFreshnessIsStale(undefined, 'snap:fresh')).toBe(false)

    const stale = await markGraphStale(storage, {
      category: 'document', reason: 'document_stored', document_ids: ['b'], now: '2026-01-02T01:00:00.000Z',
    })
    expect(stale).toMatchObject({
      status: 'stale', snapshot_id: 'snap:fresh', stale_at: '2026-01-02T01:00:00.000Z',
      affected_collections: ['known'], affected_documents: ['b'],
    })
    expect(stale.causes).toEqual([expect.objectContaining({ category: 'document', reason: 'document_stored', document_ids: ['b'] })])
    expect(stale.invalidated_edges.map((edge) => edge.id)).toEqual(['e-call', 'e-import'])
    expect(stale.invalidated_edges.find((edge) => edge.id === 'e-import')).toMatchObject({
      type: 'imports', rule: 'ts-relative', source_document_id: 'a', target_document_id: 'b',
    })
    expect(graphFreshnessIsStale(stale, 'snap:fresh')).toBe(true)

    const dependency = await markGraphStale(storage, {
      category: 'document', reason: 'document_removed', document_ids: ['a'], now: '2026-01-02T02:00:00.000Z',
    })
    expect(dependency.invalidated_edges.map((edge) => edge.id)).toEqual(['e-call', 'e-import', 'e-type'])
    expect(dependency.causes).toHaveLength(2)
    expect(dependency.affected_documents).toEqual(['a', 'b'])

    const cleared = await markGraphFresh(storage, { snapshot_id: 'snap:new', now: '2026-01-02T03:00:00.000Z' })
    expect(cleared).toMatchObject({ status: 'fresh', causes: [], invalidated_edges: [], affected_documents: [] })
    expect(graphFreshnessIsStale(cleared, 'snap:new')).toBe(false)
  })

  it('invalidates all resolved dependency edges in a changed collection without unrelated edges', async () => {
    const storage = new MemoryStorage()
    await storage.put(GRAPH_CURRENT_KEY, JSON.stringify(fixtureGraph()))
    const stale = await markGraphStale(storage, {
      category: 'collection', reason: 'collection_sync', collection: 'known', now: '2026-01-02T00:00:00.000Z',
    })
    expect(stale.affected_collections).toEqual(['known'])
    expect(stale.affected_documents).toEqual(['a', 'b'])
    expect(stale.invalidated_edges.map((edge) => edge.id)).toEqual(['e-call', 'e-import', 'e-type'])
    expect(stale.invalidated_edges.some((edge) => edge.id === 'e-unresolved')).toBe(false)
    expect(stale.invalidated_edges.some((edge) => edge.id === 'e-cites')).toBe(false)
  })

  it('reports corrupt freshness state instead of treating it as fresh', async () => {
    const storage = new MemoryStorage()
    await storage.put(GRAPH_FRESHNESS_KEY, '{not json')
    await expect(readGraphFreshness(storage)).rejects.toThrow(/not readable JSON/)
    await storage.put(GRAPH_FRESHNESS_KEY, JSON.stringify({ version: 1, status: 'unknown' }))
    await expect(readGraphFreshness(storage)).rejects.toThrow(/unsupported shape/)
  })
})
