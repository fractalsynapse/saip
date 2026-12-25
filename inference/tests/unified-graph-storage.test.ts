import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '@saip/shared'
import {
  SHARDED_GRAPH_CHUNK_SIZE, SHARDED_GRAPH_FORMAT, SHARDED_GRAPH_ELEMENT_THRESHOLD,
  readStoredKnowledgeGraph, unifiedGraphContentDigest, writeStoredKnowledgeGraph,
} from '@saip/shared'

function graph(nodeCount: number): any {
  const now = '2026-12-25T00:00:00.000Z'
  return {
    version: '3.0', id_scheme: 'stable-v3', kind: 'unified', collections: ['c'],
    generated_at: now, snapshot_id: 'snap:test', summary: { collections: 1, documents: 1, observations: 0, doclang_observations: 0, ast_observations: 0, nodes: nodeCount, edges: 0, assets: 0, diagnostics: 0 },
    nodes: Array.from({ length: nodeCount }, (_, i) => ({ id: `node:${i}`, type: 'paragraph', title: `p${i}`, observation_ids: ['o1'] })),
    edges: [], observations: [], diagnostics: [], pending_links: [], re_resolved_links: [], tombstones: [],
  }
}

describe('sharded unified graph storage (#525)', () => {
  it('keeps small graphs as historical single-object JSON', async () => {
    const storage = new MemoryStorage()
    const small = graph(2)
    await writeStoredKnowledgeGraph(storage, 'graph/unified/current.json', small)
    const raw = JSON.parse((await storage.get('graph/unified/current.json'))!)
    expect(raw.version).toBe('3.0')
    expect(await readStoredKnowledgeGraph(storage, 'graph/unified/current.json')).toEqual(small)
  })

  it('round-trips large graphs through a manifest and chunks without changing shape', async () => {
    const storage = new MemoryStorage()
    const large = graph(SHARDED_GRAPH_ELEMENT_THRESHOLD + 1)
    const result = await writeStoredKnowledgeGraph(storage, 'graph/unified/current.json', large)
    expect(result.sharded).toBe(true)
    expect(result.chunks).toHaveLength(Math.ceil(large.nodes.length / SHARDED_GRAPH_CHUNK_SIZE))
    const manifest = JSON.parse((await storage.get('graph/unified/current.json'))!)
    expect(manifest.format).toBe(SHARDED_GRAPH_FORMAT)
    expect(manifest.metadata.nodes).toBeUndefined()
    expect(manifest.sections.nodes.count).toBe(large.nodes.length)
    const restored = await readStoredKnowledgeGraph(storage, 'graph/unified/current.json')
    expect(restored).toEqual(large)
  })

  it('computes a deterministic digest ignoring timestamps and changes with content', () => {
    const a = graph(3)
    const b = graph(3)
    b.generated_at = '2027-01-01T00:00:00.000Z'
    b.snapshot_id = 'snap:other'
    b.nodes[0].observed_at = '2027-01-01T00:00:00.000Z'
    expect(unifiedGraphContentDigest(a)).toBe(unifiedGraphContentDigest(b))
    b.nodes[0].title = 'changed'
    expect(unifiedGraphContentDigest(a)).not.toBe(unifiedGraphContentDigest(b))
  })
})
