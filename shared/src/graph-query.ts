/**
 * Bounded graph lookup/traversal helpers (#561).
 *
 * Shared by the graph API and CLI so node lookup, neighbor expansion and subgraph
 * traversal enforce the same direction/type/depth/limit bounds and deterministic order.
 */
import type { KnowledgeGraph, KnowledgeGraphEdge, KnowledgeGraphNode } from './knowledge-graph.js'

export type GraphDirection = 'both' | 'in' | 'out'

export const DEFAULT_NEIGHBOR_LIMIT = 50
export const MAX_NEIGHBOR_LIMIT = 500
export const DEFAULT_SUBGRAPH_DEPTH = 2
export const MAX_SUBGRAPH_DEPTH = 5
export const DEFAULT_SUBGRAPH_LIMIT = 200
export const MAX_SUBGRAPH_LIMIT = 1000

export class GraphQueryError extends Error {
  readonly code: string
  readonly details?: Record<string, unknown>
  readonly status: number
  constructor(code: string, message: string, details?: Record<string, unknown>, status = 400) {
    super(message)
    this.name = 'GraphQueryError'
    this.code = code
    this.details = details
    this.status = status
  }
}

export interface GraphQueryOptions {
  direction?: GraphDirection | string
  limit?: number | string
  depth?: number | string
  edge_types?: string[] | string
}

export interface GraphNeighbor {
  node: KnowledgeGraphNode
  edge: KnowledgeGraphEdge
  direction: 'in' | 'out'
}

export interface GraphNeighborResult {
  node: KnowledgeGraphNode
  direction: GraphDirection
  limit: number
  total: number
  truncated: boolean
  neighbors: GraphNeighbor[]
}

export interface GraphSubgraphResult {
  start: KnowledgeGraphNode
  depth: number
  limit: number
  direction: GraphDirection
  edge_types?: string[]
  truncated: boolean
  nodes: KnowledgeGraphNode[]
  edges: KnowledgeGraphEdge[]
}

export function parseGraphDirection(value: unknown): GraphDirection {
  if (value === undefined || value === null || value === '') return 'both'
  if (value === 'both' || value === 'in' || value === 'out') return value
  throw new GraphQueryError('invalid_graph_query', 'direction must be one of both, in, out')
}

export function parseEdgeTypes(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined
  const parts = Array.isArray(value) ? value.map(String) : String(value).split(',')
  const types = [...new Set(parts.map((part) => part.trim()).filter(Boolean))].sort()
  return types.length ? types : undefined
}

function boundedInt(value: unknown, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined || value === null || value === '') return fallback
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new GraphQueryError('invalid_graph_query', `${name} must be an integer between ${min} and ${max}`)
  }
  return parsed
}

function nodeMapOf(graph: KnowledgeGraph): Map<string, KnowledgeGraphNode> {
  return new Map(graph.nodes.map((node) => [node.id, node]))
}

function resolveNode(graph: KnowledgeGraph, id: string): KnowledgeGraphNode {
  if (typeof id !== 'string' || !id.trim()) throw new GraphQueryError('invalid_graph_query', 'node id is required')
  const node = graph.nodes.find((candidate) => candidate.id === id)
  if (!node) throw new GraphQueryError('graph_node_not_found', `graph node not found: ${id}`, { node_id: id }, 404)
  return node
}

/** Look up one node by exact id. */
export function lookupGraphNode(graph: KnowledgeGraph, id: string): KnowledgeGraphNode {
  return resolveNode(graph, id)
}

function incident(
  graph: KnowledgeGraph,
  nodeId: string,
  direction: GraphDirection,
  edgeTypes: string[] | undefined,
): Array<{ edge: KnowledgeGraphEdge; neighborId: string; direction: 'in' | 'out' }> {
  const allowed = edgeTypes ? new Set(edgeTypes) : undefined
  const out: Array<{ edge: KnowledgeGraphEdge; neighborId: string; direction: 'in' | 'out' }> = []
  for (const edge of graph.edges) {
    if (allowed && !allowed.has(edge.type)) continue
    if (edge.from === nodeId && (direction === 'both' || direction === 'out')) {
      out.push({ edge, neighborId: edge.to, direction: 'out' })
    }
    if (edge.to === nodeId && edge.from !== nodeId && (direction === 'both' || direction === 'in')) {
      out.push({ edge, neighborId: edge.from, direction: 'in' })
    }
  }
  return out.sort((a, b) => a.edge.id.localeCompare(b.edge.id) || a.direction.localeCompare(b.direction) || a.neighborId.localeCompare(b.neighborId))
}

/** Expand one node's incident neighbors, bounded by limit and optional edge types/direction. */
export function expandGraphNeighbors(
  graph: KnowledgeGraph,
  id: string,
  options: GraphQueryOptions = {},
): GraphNeighborResult {
  const node = resolveNode(graph, id)
  const direction = parseGraphDirection(options.direction)
  const edgeTypes = parseEdgeTypes(options.edge_types)
  const limit = boundedInt(options.limit, DEFAULT_NEIGHBOR_LIMIT, 1, MAX_NEIGHBOR_LIMIT, 'limit')
  const nodeMap = nodeMapOf(graph)
  const candidates: GraphNeighbor[] = []
  for (const item of incident(graph, id, direction, edgeTypes)) {
    const neighbor = nodeMap.get(item.neighborId)
    if (!neighbor) continue
    candidates.push({ node: neighbor, edge: item.edge, direction: item.direction })
  }
  const total = candidates.length
  const neighbors = candidates.slice(0, limit)
  return { node, direction, limit, total, truncated: total > neighbors.length, neighbors }
}

/** Bounded breadth-first subgraph traversal from a start node. */
export function traverseGraphSubgraph(
  graph: KnowledgeGraph,
  id: string,
  options: GraphQueryOptions = {},
): GraphSubgraphResult {
  const start = resolveNode(graph, id)
  const direction = parseGraphDirection(options.direction)
  const edgeTypes = parseEdgeTypes(options.edge_types)
  const depth = boundedInt(options.depth, DEFAULT_SUBGRAPH_DEPTH, 0, MAX_SUBGRAPH_DEPTH, 'depth')
  const limit = boundedInt(options.limit, DEFAULT_SUBGRAPH_LIMIT, 1, MAX_SUBGRAPH_LIMIT, 'limit')
  const nodeMap = nodeMapOf(graph)
  const nodes = new Map<string, KnowledgeGraphNode>([[start.id, start]])
  const edges = new Map<string, KnowledgeGraphEdge>()
  const queue: Array<{ id: string; depth: number }> = [{ id: start.id, depth: 0 }]
  let truncated = false

  while (queue.length) {
    const current = queue.shift()!
    const candidates = incident(graph, current.id, direction, edgeTypes)
    if (current.depth >= depth) {
      if (candidates.some((item) => nodeMap.has(item.neighborId) && !nodes.has(item.neighborId))) truncated = true
      continue
    }
    for (const item of candidates) {
      const neighbor = nodeMap.get(item.neighborId)
      if (!neighbor) continue
      if (!nodes.has(neighbor.id)) {
        if (nodes.size >= limit) { truncated = true; continue }
        nodes.set(neighbor.id, neighbor)
        queue.push({ id: neighbor.id, depth: current.depth + 1 })
      }
      if (nodes.has(neighbor.id) && nodes.has(current.id)) edges.set(item.edge.id, item.edge)
    }
  }

  return {
    start, depth, limit, direction,
    ...(edgeTypes ? { edge_types: edgeTypes } : {}),
    truncated,
    nodes: [...nodes.values()].sort((a, b) => a.id.localeCompare(b.id)),
    edges: [...edges.values()].sort((a, b) => a.id.localeCompare(b.id)),
  }
}
