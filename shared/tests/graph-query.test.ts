import { describe, expect, it } from 'vitest'
import {
  expandGraphNeighbors, GraphQueryError, lookupGraphNode, traverseGraphSubgraph, type KnowledgeGraph,
} from '../src/index.js'

function fixtureGraph(): KnowledgeGraph {
  const node = (id: string, type: KnowledgeGraph['nodes'][number]['type'] = 'function') => ({
    id, type, title: id, doc_id: id.replace(/^node:/, '').split(':')[0], source: 'test', observation_ids: ['obs'],
  })
  const edge = (id: string, from: string, to: string, type: KnowledgeGraph['edges'][number]['type']) => ({
    id, from, to, type, observation_ids: ['obs'],
  })
  const nodes = [node('node:a:fn'), node('node:b:fn'), node('node:c:fn'), node('node:d:fn'), node('node:e:fn')]
  return {
    version: '3.0', id_scheme: 'stable-v3', kind: 'unified', collections: ['test'],
    generated_at: '2026-01-01T00:00:00.000Z', snapshot_id: 'snap:q', summary: {
      collections: 1, documents: 5, observations: 1, doclang_observations: 0, ast_observations: 1,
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
    observations: [], diagnostics: [], pending_links: [], re_resolved_links: [], tombstones: [],
  }
}

describe('bounded graph lookup/traversal (#561)', () => {
  it('looks up nodes and expands neighbors with direction, edge-type and limit bounds', () => {
    const graph = fixtureGraph()
    expect(lookupGraphNode(graph, 'node:a:fn').id).toBe('node:a:fn')
    expect(() => lookupGraphNode(graph, 'node:missing')).toThrow(GraphQueryError)
    try { lookupGraphNode(graph, 'node:missing') } catch (error: any) { expect(error.code).toBe('graph_node_not_found') }

    const out = expandGraphNeighbors(graph, 'node:a:fn', { direction: 'out' })
    expect(out).toMatchObject({ direction: 'out', total: 2, truncated: false })
    expect(out.neighbors.map((item) => [item.direction, item.node.id, item.edge.id])).toEqual([
      ['out', 'node:b:fn', 'edge:a-b'], ['out', 'node:c:fn', 'edge:a-c'],
    ])
    const incoming = expandGraphNeighbors(graph, 'node:d:fn', { direction: 'in', edge_types: 'calls' })
    expect(incoming.neighbors.map((item) => item.node.id)).toEqual(['node:c:fn'])
    const both = expandGraphNeighbors(graph, 'node:d:fn', { direction: 'both' })
    expect(both.total).toBe(3)
    const limited = expandGraphNeighbors(graph, 'node:d:fn', { direction: 'both', limit: 1 })
    expect(limited).toMatchObject({ total: 3, truncated: true })
    expect(limited.neighbors).toHaveLength(1)
    expect(() => expandGraphNeighbors(graph, 'node:a:fn', { limit: 501 })).toThrow(/limit must be an integer/)
    expect(() => expandGraphNeighbors(graph, 'node:a:fn', { direction: 'sideways' as any })).toThrow(/direction/)
  })

  it('traverses bounded subgraphs deterministically and reports truncation', () => {
    const graph = fixtureGraph()
    const depthTwo = traverseGraphSubgraph(graph, 'node:a:fn', { depth: 2, limit: 50 })
    expect(depthTwo).toMatchObject({ depth: 2, limit: 50, direction: 'both', truncated: true })
    expect(depthTwo.nodes.map((node) => node.id)).toEqual(['node:a:fn', 'node:b:fn', 'node:c:fn', 'node:d:fn'])
    expect(depthTwo.edges.map((edge) => edge.id)).toEqual(['edge:a-b', 'edge:a-c', 'edge:b-d', 'edge:c-d'])

    const full = traverseGraphSubgraph(graph, 'node:a:fn', { depth: 3, limit: 50 })
    expect(full).toMatchObject({ depth: 3, limit: 50, direction: 'both', truncated: false })
    expect(full.nodes.map((node) => node.id)).toEqual(['node:a:fn', 'node:b:fn', 'node:c:fn', 'node:d:fn', 'node:e:fn'])

    const depthOne = traverseGraphSubgraph(graph, 'node:a:fn', { depth: 1 })
    expect(depthOne.nodes.map((node) => node.id)).toEqual(['node:a:fn', 'node:b:fn', 'node:c:fn'])
    expect(depthOne.truncated).toBe(true)

    const callsOnly = traverseGraphSubgraph(graph, 'node:a:fn', { depth: 2, edge_types: ['calls'] })
    expect(callsOnly.nodes.map((node) => node.id)).toEqual(['node:a:fn', 'node:c:fn', 'node:d:fn'])
    expect(callsOnly.edge_types).toEqual(['calls'])

    const limited = traverseGraphSubgraph(graph, 'node:a:fn', { depth: 5, limit: 2 })
    expect(limited.nodes).toHaveLength(2)
    expect(limited.truncated).toBe(true)

    const zero = traverseGraphSubgraph(graph, 'node:a:fn', { depth: 0 })
    expect(zero.nodes.map((node) => node.id)).toEqual(['node:a:fn'])
    expect(zero.edges).toEqual([])
    expect(zero.truncated).toBe(true)

    expect(() => traverseGraphSubgraph(graph, 'node:a:fn', { depth: 6 })).toThrow(/depth must be an integer/)
    expect(() => traverseGraphSubgraph(graph, 'node:a:fn', { limit: 0 })).toThrow(/limit must be an integer/)
  })
})
