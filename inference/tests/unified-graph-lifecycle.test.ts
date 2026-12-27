/** Graph lifecycle/freshness, retention, stale-consumer and bounded traversal tests (#561). */
import { describe, expect, it } from 'vitest'
import {
  GRAPH_CURRENT_KEY, GRAPH_FRESHNESS_KEY, markGraphFresh, markGraphStale, readGraphFreshness,
  type KnowledgeGraph,
} from '@saip/shared'
import { writeStoredKnowledgeGraph } from '@saip/shared'
import { MemoryStorage } from '../src/lib/backends.js'
import { bootAuthed } from './helpers/authed.js'
import { pruneUnifiedKnowledgeGraph, UNIFIED_GRAPH_SNAPSHOT_INDEX_KEY } from '../src/lib/unified-graph-store.js'

function queryGraph(): KnowledgeGraph {
  const node = (id: string, type: KnowledgeGraph['nodes'][number]['type'] = 'function') => ({
    id, type, title: id, doc_id: 'doc', source: 'test', observation_ids: ['obs:doc:code-ast'],
  })
  const edge = (id: string, from: string, to: string, type: KnowledgeGraph['edges'][number]['type']) => ({
    id, from, to, type, resolution: 'resolved' as const, rule: type === 'calls' ? 'call-symbol' : 'ts-relative', observation_ids: ['obs:doc:code-ast'],
  })
  const nodes = [node('node:a:fn'), node('node:b:fn'), node('node:c:fn'), node('node:d:fn'), node('node:e:fn')]
  return {
    version: '3.0', id_scheme: 'stable-v3', kind: 'unified', collections: ['machine-learning'],
    generated_at: '2026-12-26T00:00:00.000Z', snapshot_id: 'snap:query', summary: {
      collections: 1, documents: 1, observations: 1, doclang_observations: 0, ast_observations: 1,
      nodes: nodes.length, edges: 5, assets: 0, diagnostics: 0,
    },
    nodes,
    edges: [
      edge('edge:a-b', 'node:a:fn', 'node:b:fn', 'imports'),
      edge('edge:a-c', 'node:a:fn', 'node:c:fn', 'calls'),
      edge('edge:b-d', 'node:b:fn', 'node:d:fn', 'imports'),
      edge('edge:c-d', 'node:c:fn', 'node:d:fn', 'calls'),
      edge('edge:d-e', 'node:d:fn', 'node:e:fn', 'references'),
    ],
    observations: [{
      id: 'obs:doc:code-ast', collection: 'machine-learning', document_id: 'doc', source: 'test',
      adapter: 'code-ast', parser_version: 'p1', content_hash: 'c', document_hash: 'h',
      observed_at: '2026-12-26T00:00:00.000Z', node_ids: nodes.map((n) => n.id), edge_ids: [], diagnostics: [],
    }],
    diagnostics: [], pending_links: [], re_resolved_links: [], tombstones: [],
  }
}

describe('unified graph lifecycle and freshness (#561)', () => {
  it('prunes snapshots and safely compacts old tombstones with dry-run by default', async () => {
    const storage = new MemoryStorage()
    const now = new Date('2026-12-27T00:00:00.000Z')
    const current: KnowledgeGraph = {
      ...queryGraph(),
      generated_at: '2026-12-26T00:00:00.000Z',
      snapshot_id: 'snap:current',
      tombstones: [
        { entity_type: 'node', entity_id: 'old', retired_at: '2026-11-01T00:00:00.000Z', reason: 'node_removed' },
        { entity_type: 'node', entity_id: 'recent', retired_at: '2026-12-20T00:00:00.000Z', reason: 'node_removed' },
        { entity_type: 'node', entity_id: 'malformed', retired_at: 'not-a-date', reason: 'node_removed' },
      ],
    }
    const snapshots = [
      { id: 'snap:old1', generated_at: '2026-12-24T00:00:00.000Z' },
      { id: 'snap:old2', generated_at: '2026-12-25T00:00:00.000Z' },
      { id: 'snap:current', generated_at: '2026-12-26T00:00:00.000Z' },
    ]
    await writeStoredKnowledgeGraph(storage, GRAPH_CURRENT_KEY, current)
    for (const meta of snapshots) {
      await writeStoredKnowledgeGraph(storage, `graph/unified/snapshots/${meta.id}.json`, { ...current, snapshot_id: meta.id })
    }
    await storage.put(UNIFIED_GRAPH_SNAPSHOT_INDEX_KEY, JSON.stringify({
      snapshots: snapshots.map((meta) => ({
        id: meta.id, key: `graph/unified/snapshots/${meta.id}.json`, generated_at: meta.generated_at,
        collections: current.collections, summary: current.summary,
      })),
    }, null, 2))
    await markGraphFresh(storage, { snapshot_id: 'snap:current', now })

    const dry = await pruneUnifiedKnowledgeGraph(storage, { keepSnapshots: 2, tombstoneAgeDays: 30, now })
    expect(dry).toMatchObject({
      apply: false, dry_run: true, tombstones_before: 3, tombstones_kept: 2, tombstones_removed: 1,
      snapshots_before: 3, snapshots_removed: ['snap:old1', 'snap:old2'],
    })
    expect(dry.compaction_snapshot).toMatch(/^snap:/)
    expect(dry.snapshots_kept).toEqual(expect.arrayContaining(['snap:current', dry.compaction_snapshot]))
    expect(JSON.parse((await storage.get(GRAPH_CURRENT_KEY))!).tombstones).toHaveLength(3)
    expect(JSON.parse((await storage.get(UNIFIED_GRAPH_SNAPSHOT_INDEX_KEY))!).snapshots).toHaveLength(3)

    const applied = await pruneUnifiedKnowledgeGraph(storage, { apply: true, keepSnapshots: 2, tombstoneAgeDays: 30, now })
    expect(applied).toMatchObject({ apply: true, dry_run: false, current_snapshot_before: 'snap:current', tombstones_removed: 1, snapshots_removed: ['snap:old1', 'snap:old2'] })
    const compacted = JSON.parse((await storage.get(GRAPH_CURRENT_KEY))!) as KnowledgeGraph
    expect(compacted.snapshot_id).toBe(applied.compaction_snapshot)
    expect(compacted.previous_snapshot_id).toBe('snap:current')
    expect(compacted.tombstones?.map((stone) => stone.entity_id).sort()).toEqual(['malformed', 'recent'])
    const index = JSON.parse((await storage.get(UNIFIED_GRAPH_SNAPSHOT_INDEX_KEY))!).snapshots as Array<{ id: string }>
    expect(index.map((entry) => entry.id).sort()).toEqual([applied.compaction_snapshot!, 'snap:current'].sort())
    expect(await storage.get('graph/unified/snapshots/snap:old1.json')).toBeUndefined()
    expect(await storage.get('graph/unified/snapshots/snap:old2.json')).toBeUndefined()
    expect(await storage.get(`graph/unified/snapshots/${applied.compaction_snapshot}.json`)).toBeDefined()
    expect(await storage.get('graph/unified/snapshots/snap:current.json')).toBeDefined()
    expect((await readGraphFreshness(storage))?.snapshot_id).toBe(applied.compaction_snapshot)
    expect(await pruneUnifiedKnowledgeGraph(storage, { keepSnapshots: 2, tombstoneAgeDays: 30, now })).toMatchObject({ tombstones_removed: 0, snapshots_removed: [] })
    await expect(pruneUnifiedKnowledgeGraph(new MemoryStorage())).rejects.toMatchObject({ code: 'graph_not_materialized' })
    await expect(pruneUnifiedKnowledgeGraph(storage, { keepSnapshots: 0 })).rejects.toMatchObject({ code: 'invalid_prune_options' })
  })

  it('refuses stale graph queries but reports freshness in status', async () => {
    const { app, storage } = await bootAuthed()
    const graph = queryGraph()
    await writeStoredKnowledgeGraph(storage, GRAPH_CURRENT_KEY, graph)
    await markGraphFresh(storage, { snapshot_id: 'snap:query' })

    const fresh = await app.request('/v1/data/graph')
    expect(fresh.status).toBe(200)
    expect(fresh.headers.get('x-graph-freshness')).toBe('fresh')
    const statusFresh = await (await app.request('/v1/data/graph/status')).json()
    expect(statusFresh).toMatchObject({ materialized: true, stale: false, freshness: { status: 'fresh', snapshot_id: 'snap:query' } })

    const stale = await markGraphStale(storage, { category: 'document', reason: 'document_stored', collection: 'machine-learning', document_ids: ['doc'] })
    expect(stale.invalidated_edges.map((edge) => edge.id)).toEqual(expect.arrayContaining(['edge:a-b', 'edge:a-c', 'edge:b-d', 'edge:c-d']))
    const refused = await app.request('/v1/data/graph')
    expect(refused.status).toBe(409)
    const refusedBody = await refused.json()
    expect(refusedBody.error.code).toBe('graph_stale')
    expect(refusedBody.error.details.freshness.status).toBe('stale')
    expect(refusedBody.error.details.invalidated_edges).toBeGreaterThan(0)
    const nodeRefused = await app.request('/v1/data/graph/node?id=node:a:fn')
    expect(nodeRefused.status).toBe(409)
    expect((await nodeRefused.json()).error.code).toBe('graph_stale')
    const statusStale = await (await app.request('/v1/data/graph/status')).json()
    expect(statusStale).toMatchObject({ materialized: true, stale: true, freshness: { status: 'stale' } })
    expect(statusStale.freshness.causes[0]).toMatchObject({ category: 'document', reason: 'document_stored' })
    expect(await readGraphFreshness(storage)).toMatchObject({ status: 'stale' })
  })

  it('supports node lookup, bounded neighbors and bounded subgraphs with validation', async () => {
    const { app, storage } = await bootAuthed()
    await writeStoredKnowledgeGraph(storage, GRAPH_CURRENT_KEY, queryGraph())
    await markGraphFresh(storage, { snapshot_id: 'snap:query' })

    const lookup = await (await app.request('/v1/data/graph/node?id=node:a:fn')).json()
    expect(lookup).toMatchObject({ node: { id: 'node:a:fn', type: 'function' }, freshness: 'fresh' })
    const pathLookup = await (await app.request('/v1/data/graph/nodes/node:a:fn')).json()
    expect(pathLookup.node.id).toBe('node:a:fn')

    const neighbors = await (await app.request('/v1/data/graph/neighbors?id=node:d:fn&direction=both&limit=2')).json()
    expect(neighbors.total).toBe(3)
    expect(neighbors.truncated).toBe(true)
    expect(neighbors.neighbors).toHaveLength(2)
    expect(neighbors.neighbors.map((item: any) => item.node.id)).toEqual(['node:b:fn', 'node:c:fn'])
    const pathNeighbors = await (await app.request('/v1/data/graph/nodes/node:d:fn/neighbors?direction=in&edgeTypes=calls')).json()
    expect(pathNeighbors.neighbors.map((item: any) => item.node.id)).toEqual(['node:c:fn'])

    const subgraph = await (await app.request('/v1/data/graph/subgraph?start=node:a:fn&depth=3&limit=10')).json()
    expect(subgraph).toMatchObject({ depth: 3, limit: 10, direction: 'both', truncated: false })
    expect(subgraph.nodes).toHaveLength(5)
    const bounded = await (await app.request('/v1/data/graph/subgraph?id=node:a:fn&depth=1&limit=2')).json()
    expect(bounded.nodes).toHaveLength(2)
    expect(bounded.truncated).toBe(true)

    const invalidDepth = await app.request('/v1/data/graph/subgraph?start=node:a:fn&depth=9')
    expect(invalidDepth.status).toBe(400)
    expect((await invalidDepth.json()).error.code).toBe('invalid_graph_query')
    const invalidDirection = await app.request('/v1/data/graph/neighbors?id=node:a:fn&direction=sideways')
    expect(invalidDirection.status).toBe(400)
    expect((await invalidDirection.json()).error.code).toBe('invalid_graph_query')
    const missing = await app.request('/v1/data/graph/node?id=node:missing')
    expect(missing.status).toBe(404)
    expect((await missing.json()).error.code).toBe('graph_node_not_found')
  })

  it('marks the graph stale when an uploaded document or dependency is removed', async () => {
    const { app, storage } = await bootAuthed()
    const upload = async (source: string, content: string) => {
      const res = await app.request('/v1/data/documents', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ collection: 'machine-learning', source, source_type: 'repository', content }),
      })
      expect(res.status).toBe(201)
      return (await res.json()).id as string
    }
    const a = await upload('src/a.ts', "import { run } from './b.js'\nexport function caller() { return run() }\n")
    const b = await upload('src/b.ts', 'export function run() { return 1 }\n')
    const rebuild = await app.request('/v1/data/graph/rebuild', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ collections: ['machine-learning'] }),
    })
    expect(rebuild.status).toBe(200)
    expect((await readGraphFreshness(storage))?.status).toBe('fresh')

    const removed = await app.request(`/v1/data/documents/${b}`, { method: 'DELETE' })
    expect(removed.status).toBe(204)
    const freshness = await readGraphFreshness(storage)
    expect(freshness).toMatchObject({ status: 'stale', affected_documents: [b] })
    expect(freshness?.causes).toEqual(expect.arrayContaining([
      expect.objectContaining({ category: 'document', reason: 'document_removed', document_ids: [b] }),
    ]))
    expect(freshness?.invalidated_edges.some((edge) => edge.type === 'imports' && (edge.source_document_id === a || edge.target_document_id === b || edge.target_document_id === a))).toBe(true)
    const refused = await app.request('/v1/data/graph')
    expect(refused.status).toBe(409)
    expect((await refused.json()).error.code).toBe('graph_stale')

    const rebuilt = await app.request('/v1/data/graph/rebuild', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ collections: ['machine-learning'] }),
    })
    expect(rebuilt.status).toBe(200)
    const fresh = await readGraphFreshness(storage)
    expect(fresh).toMatchObject({ status: 'fresh', causes: [], invalidated_edges: [] })
  })
})
