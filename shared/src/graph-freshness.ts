/**
 * Durable unified-graph freshness/lifecycle state (#561).
 *
 * Mutations that can change collection membership, document artifacts, parsed facts or
 * dependency targets write `graph/unified/freshness.json` before the graph is rebuilt.
 * Consumers can refuse stale state while status/repair/rebuild paths keep working.
 */
import type { StorageProvider } from './storage.js'
import type { KnowledgeGraph, KnowledgeGraphEdge, KnowledgeGraphNode } from './knowledge-graph.js'
import { readStoredKnowledgeGraph } from './unified-graph-storage.js'

export const GRAPH_FRESHNESS_KEY = 'graph/unified/freshness.json'
export const GRAPH_CURRENT_KEY = 'graph/unified/current.json'

export type GraphFreshnessStatus = 'fresh' | 'stale'
export type GraphInvalidationCategory = 'collection' | 'document' | 'parse' | 'dependency'

export interface GraphInvalidationCause {
  category: GraphInvalidationCategory
  reason: string
  at: string
  collection?: string
  document_ids?: string[]
}

export interface InvalidatedGraphEdge {
  id: string
  type: string
  rule?: string
  from: string
  to: string
  source_document_id?: string
  target_document_id?: string
}

export interface GraphFreshnessState {
  version: 1
  status: GraphFreshnessStatus
  snapshot_id?: string
  checked_at: string
  stale_at?: string
  last_materialized_at?: string
  causes: GraphInvalidationCause[]
  affected_collections: string[]
  affected_documents: string[]
  invalidated_edges: InvalidatedGraphEdge[]
}

export interface GraphInvalidationInput {
  category: GraphInvalidationCategory
  reason: string
  collection?: string
  document_ids?: string[]
  now?: string | Date
  /** Optional already-loaded graph; otherwise the current graph is read from storage. */
  graph?: KnowledgeGraph
}

function iso(value?: string | Date): string {
  if (value === undefined) return new Date().toISOString()
  return value instanceof Date ? value.toISOString() : value
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** Resolved edges whose validity depends on a target document/symbol/export/import. */
export function isDependencyGraphEdge(edge: Pick<KnowledgeGraphEdge, 'type' | 'rule' | 'resolution'>): boolean {
  if (edge.resolution !== 'resolved') return false
  if (edge.type === 'imports' || edge.type === 'calls' || edge.type === 'extends' || edge.type === 'implements') return true
  return Boolean(edge.rule && /(?:^|[-_])(?:import|export|symbol|call|type)(?:[-_]|$)/i.test(edge.rule))
}

function documentIdForNode(nodeId: string, nodeMap: Map<string, KnowledgeGraphNode>): string | undefined {
  const node = nodeMap.get(nodeId)
  if (node?.doc_id) return node.doc_id
  if (nodeId.startsWith('doc:')) return nodeId.slice(4)
  return undefined
}

function invalidatedEdgesFor(
  graph: KnowledgeGraph | undefined,
  input: GraphInvalidationInput,
): InvalidatedGraphEdge[] {
  if (!graph) return []
  const collectionDocs = input.collection
    ? [...new Set(graph.observations.filter((observation) => observation.collection === input.collection).map((observation) => observation.document_id))]
    : []
  const changedDocs = new Set(input.document_ids?.length ? input.document_ids : collectionDocs)
  const allDocs = changedDocs.size === 0
  const nodeMap = new Map(graph.nodes.map((node) => [node.id, node]))
  const invalidated: InvalidatedGraphEdge[] = []
  for (const edge of graph.edges) {
    if (!isDependencyGraphEdge(edge)) continue
    const fromDoc = documentIdForNode(edge.from, nodeMap)
    const toDoc = documentIdForNode(edge.to, nodeMap)
    const affected = allDocs || (fromDoc && changedDocs.has(fromDoc)) || (toDoc && changedDocs.has(toDoc))
    if (!affected) continue
    invalidated.push({
      id: edge.id, type: edge.type,
      ...(edge.rule ? { rule: edge.rule } : {}),
      from: edge.from, to: edge.to,
      ...(fromDoc ? { source_document_id: fromDoc } : {}),
      ...(toDoc ? { target_document_id: toDoc } : {}),
    })
  }
  return invalidated.sort((a, b) => a.id.localeCompare(b.id))
}

export async function readGraphFreshness(storage: StorageProvider): Promise<GraphFreshnessState | undefined> {
  const raw = await storage.get(GRAPH_FRESHNESS_KEY)
  if (raw === undefined) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { throw new Error('graph freshness state is not readable JSON') }
  if (!isObject(parsed) || parsed.version !== 1 || (parsed.status !== 'fresh' && parsed.status !== 'stale') || typeof parsed.checked_at !== 'string') {
    throw new Error('graph freshness state has an unsupported shape')
  }
  const causes = Array.isArray(parsed.causes) ? parsed.causes.filter(isObject).map((cause) => ({
    category: String(cause.category ?? 'collection') as GraphInvalidationCategory,
    reason: String(cause.reason ?? 'unknown'),
    at: String(cause.at ?? parsed.checked_at),
    ...(typeof cause.collection === 'string' ? { collection: cause.collection } : {}),
    ...(Array.isArray(cause.document_ids) ? { document_ids: cause.document_ids.map(String) } : {}),
  })) : []
  const edges = Array.isArray(parsed.invalidated_edges) ? parsed.invalidated_edges.filter(isObject).map((edge) => ({
    id: String(edge.id ?? ''), type: String(edge.type ?? ''),
    ...(typeof edge.rule === 'string' ? { rule: edge.rule } : {}),
    from: String(edge.from ?? ''), to: String(edge.to ?? ''),
    ...(typeof edge.source_document_id === 'string' ? { source_document_id: edge.source_document_id } : {}),
    ...(typeof edge.target_document_id === 'string' ? { target_document_id: edge.target_document_id } : {}),
  })).filter((edge) => edge.id && edge.from && edge.to) : []
  return {
    version: 1,
    status: parsed.status,
    ...(typeof parsed.snapshot_id === 'string' ? { snapshot_id: parsed.snapshot_id } : {}),
    checked_at: parsed.checked_at,
    ...(typeof parsed.stale_at === 'string' ? { stale_at: parsed.stale_at } : {}),
    ...(typeof parsed.last_materialized_at === 'string' ? { last_materialized_at: parsed.last_materialized_at } : {}),
    causes,
    affected_collections: Array.isArray(parsed.affected_collections) ? parsed.affected_collections.map(String).sort() : [],
    affected_documents: Array.isArray(parsed.affected_documents) ? parsed.affected_documents.map(String).sort() : [],
    invalidated_edges: edges.sort((a, b) => a.id.localeCompare(b.id)),
  }
}

/**
 * True when a freshness record says the current graph is stale. A missing record is
 * legacy/unknown (consumers still run their dynamic document/hash checks); a fresh
 * record for a different snapshot is also stale.
 */
export function graphFreshnessIsStale(state: GraphFreshnessState | undefined, snapshotId?: string): boolean {
  if (!state) return false
  if (state.status === 'stale') return true
  return Boolean(snapshotId && state.snapshot_id && state.snapshot_id !== snapshotId)
}

/** Write a fresh state after a successful graph materialization/refresh. */
export async function markGraphFresh(
  storage: StorageProvider,
  options: { snapshot_id?: string; now?: string | Date; checked_at?: string },
): Promise<GraphFreshnessState> {
  const at = iso(options.now ?? options.checked_at)
  const state: GraphFreshnessState = {
    version: 1,
    status: 'fresh',
    ...(options.snapshot_id ? { snapshot_id: options.snapshot_id } : {}),
    checked_at: at,
    last_materialized_at: at,
    causes: [],
    affected_collections: [],
    affected_documents: [],
    invalidated_edges: [],
  }
  await storage.put(GRAPH_FRESHNESS_KEY, JSON.stringify(state, null, 2))
  return state
}

/** Durable stale mark; merges causes/dependents and records affected dependency edges. */
export async function markGraphStale(
  storage: StorageProvider,
  input: GraphInvalidationInput,
): Promise<GraphFreshnessState> {
  const at = iso(input.now)
  let graph = input.graph
  if (!graph) {
    try { graph = await readStoredKnowledgeGraph(storage, GRAPH_CURRENT_KEY) } catch { graph = undefined }
  }
  let existing: GraphFreshnessState | undefined
  try { existing = await readGraphFreshness(storage) } catch { existing = undefined }
  const collectionDocs = input.collection
    ? [...new Set(graph?.observations.filter((observation) => observation.collection === input.collection).map((observation) => observation.document_id) ?? [])]
    : []
  const affectedDocs = new Set([
    ...(existing?.affected_documents ?? []),
    ...(input.document_ids?.length ? input.document_ids : collectionDocs),
  ])
  const affectedCollections = new Set([
    ...(existing?.affected_collections ?? []),
    ...(input.collection ? [input.collection] : []),
  ])
  if (graph) {
    for (const observation of graph.observations) {
      if (affectedDocs.has(observation.document_id)) affectedCollections.add(observation.collection)
      if (input.collection && affectedDocs.has(observation.document_id)) affectedCollections.add(observation.collection)
    }
  }
  if (input.document_ids?.length) for (const documentId of input.document_ids) {
    const collections = graph?.observations.filter((observation) => observation.document_id === documentId).map((observation) => observation.collection) ?? []
    for (const collection of collections) affectedCollections.add(collection)
  }
  const causes = [...(existing?.causes ?? [])]
  const cause: GraphInvalidationCause = {
    category: input.category, reason: input.reason, at,
    ...(input.collection ? { collection: input.collection } : {}),
    ...(input.document_ids?.length ? { document_ids: [...new Set(input.document_ids)].sort() } : {}),
  }
  const causeKey = (value: GraphInvalidationCause) => JSON.stringify([value.category, value.reason, value.collection ?? '', value.document_ids ?? []])
  const existingCause = causes.findIndex((item) => causeKey(item) === causeKey(cause))
  if (existingCause >= 0) causes[existingCause] = cause
  else causes.push(cause)
  const invalidated = new Map((existing?.invalidated_edges ?? []).map((edge) => [edge.id, edge]))
  for (const edge of invalidatedEdgesFor(graph, input)) invalidated.set(edge.id, edge)
  const state: GraphFreshnessState = {
    version: 1,
    status: 'stale',
    ...(graph?.snapshot_id ? { snapshot_id: graph.snapshot_id } : existing?.snapshot_id ? { snapshot_id: existing.snapshot_id } : {}),
    checked_at: at,
    stale_at: existing?.stale_at ?? at,
    ...(existing?.last_materialized_at ? { last_materialized_at: existing.last_materialized_at } : {}),
    causes: causes.sort((a, b) => a.at.localeCompare(b.at) || causeKey(a).localeCompare(causeKey(b))),
    affected_collections: [...affectedCollections].sort(),
    affected_documents: [...affectedDocs].sort(),
    invalidated_edges: [...invalidated.values()].sort((a, b) => a.id.localeCompare(b.id)),
  }
  await storage.put(GRAPH_FRESHNESS_KEY, JSON.stringify(state, null, 2))
  return state
}
