/**
 * Durable unified knowledge-graph materialization (#506 Phase 4).
 *
 * Storage layout:
 *   graph/unified/current.json                  current materialized graph
 *   graph/unified/snapshots/<snapshot-id>.json  immutable content-addressed snapshots
 *   graph/unified/snapshots/_index.json         snapshot index
 *
 * Materialization diffs observations by collection/document/adapter and content
 * hash + parser version, retires removed observations/documents/symbols as
 * tombstones, carries unresolved links forward as pending links, records links
 * that become resolved when new targets arrive, and writes a new immutable
 * snapshot only when graph content changes.
 */
import { diagnosticLinkResolution, readStoredKnowledgeGraph, unifiedGraphContentDigest, writeStoredKnowledgeGraph } from '@saip/shared'
import type { StorageProvider } from '@saip/shared'
import type {
  GraphTombstone,
  KnowledgeGraph,
  KnowledgeGraphDiagnostic,
  KnowledgeGraphEdge,
  KnowledgeGraphNode,
  KnowledgeGraphObservation,
  PendingGraphLink,
  ReResolvedGraphLink,
} from '@saip/shared'
import { buildUnifiedKnowledgeGraph, type UnifiedGraphBuildOptions } from './unified-graph.js'
import type { GraphDocumentEntry } from './collection-graph.js'

export const UNIFIED_GRAPH_CURRENT_KEY = 'graph/unified/current.json'
export const UNIFIED_GRAPH_SNAPSHOT_PREFIX = 'graph/unified/snapshots/'
export const UNIFIED_GRAPH_SNAPSHOT_INDEX_KEY = 'graph/unified/snapshots/_index.json'

export interface UnifiedGraphSnapshotMeta {
  id: string
  key: string
  generated_at: string
  previous_snapshot_id?: string
  collections: string[]
  summary: KnowledgeGraph['summary']
}

export interface UnifiedGraphQualityMetrics {
  parse_success_rate: number
  symbols: number
  imports: number
  calls: number
  references: number
  resolved_links: number
  pending_links: number
  unresolved_links: number
  ambiguous_links: number
  resolution_rate: number
  diagnostics: number
  parser_versions: Record<string, number>
}

/** Parse/symbol/resolution quality summary derived from a materialized graph (#506). */
export function unifiedGraphQualityMetrics(graph: KnowledgeGraph): UnifiedGraphQualityMetrics {
  const astObservations = graph.observations.filter((observation) => observation.adapter === 'code-ast')
  const parseErrorObservations = new Set(graph.diagnostics.filter((diagnostic) => diagnostic.code === 'ast_syntax_error' || diagnostic.code.includes('parse_error')).map((diagnostic) => diagnostic.observation_id))
  const parseSuccessRate = astObservations.length > 0 ? Math.max(0, 1 - parseErrorObservations.size / astObservations.length) : 1
  const parserVersions: Record<string, number> = {}
  for (const observation of graph.observations) {
    const key = observation.parser_version ?? 'unknown'
    parserVersions[key] = (parserVersions[key] ?? 0) + 1
  }
  const linkTypes = new Set(['imports', 'references', 'calls', 'extends', 'implements'])
  const resolvedEdges = graph.edges.filter((edge) => linkTypes.has(edge.type) && edge.rule && (!edge.resolution || edge.resolution === 'resolved' || edge.resolution === 'external' || edge.resolution === 'asset')).length
  const pending = graph.pending_links?.length ?? 0
  const unresolved = graph.diagnostics.filter((diagnostic) => diagnosticLinkResolution(diagnostic) === 'unresolved').length
  const ambiguous = graph.diagnostics.filter((diagnostic) => diagnosticLinkResolution(diagnostic) === 'ambiguous').length
  return {
    parse_success_rate: parseSuccessRate,
    symbols: graph.nodes.filter((node) => SYMBOL_TYPES.has(node.type)).length,
    imports: graph.edges.filter((edge) => edge.type === 'imports').length,
    calls: graph.edges.filter((edge) => edge.type === 'calls').length,
    references: graph.edges.filter((edge) => edge.type === 'references').length,
    resolved_links: resolvedEdges,
    pending_links: pending,
    unresolved_links: unresolved,
    ambiguous_links: ambiguous,
    resolution_rate: resolvedEdges + pending > 0 ? resolvedEdges / (resolvedEdges + pending) : 1,
    diagnostics: graph.diagnostics.length,
    parser_versions: Object.fromEntries(Object.entries(parserVersions).sort(([a], [b]) => a.localeCompare(b))),
  }
}

export interface MaterializeUnifiedGraphOptions extends UnifiedGraphBuildOptions {
  /** Suppress snapshot creation/update while still writing current state. Default true. */
  snapshot?: boolean
}

const SYMBOL_TYPES = new Set(['function', 'class', 'method', 'interface', 'type', 'struct', 'enum', 'const', 'macro', 'module'])
function observationKey(observation: Pick<KnowledgeGraphObservation, 'collection' | 'document_id' | 'adapter'>): string {
  return `${observation.collection}|${observation.document_id}|${observation.adapter}`
}

function sameObservation(a: KnowledgeGraphObservation, b: KnowledgeGraphObservation): boolean {
  return a.content_hash === b.content_hash && a.parser_version === b.parser_version && a.document_hash === b.document_hash && a.source === b.source
}

const PENDING_EDGE_TYPES = new Set(['imports', 'references', 'asset', 'calls', 'extends', 'implements'])

function buildPendingEdgeLookup(edges: KnowledgeGraphEdge[]): Map<string, KnowledgeGraphEdge> {
  const lookup = new Map<string, KnowledgeGraphEdge>()
  for (const edge of edges) {
    if (!edge.target || !PENDING_EDGE_TYPES.has(edge.type)) continue
    for (const observationId of edge.observation_ids) {
      const key = `${observationId}\u0000${edge.target}`
      if (!lookup.has(key)) lookup.set(key, edge)
    }
  }
  return lookup
}

function buildResolvedEdgeLookup(edges: KnowledgeGraphEdge[]): Map<string, KnowledgeGraphEdge> {
  const lookup = new Map<string, KnowledgeGraphEdge>()
  for (const edge of edges) {
    // Only a proven in-corpus resolution can promote a pending link. External
    // canonical targets and structural/declared edges must not count as resolved.
    if (!edge.target || edge.resolution !== 'resolved' || !PENDING_EDGE_TYPES.has(edge.type)) continue
    const key = `${edge.from}\u0000${edge.target}`
    if (!lookup.has(key)) lookup.set(key, edge)
  }
  return lookup
}

function derivePendingLinks(
  graph: KnowledgeGraph,
  edgeLookup: Map<string, KnowledgeGraphEdge> = buildPendingEdgeLookup(graph.edges),
): PendingGraphLink[] {
  const pending = new Map<string, PendingGraphLink>()
  for (const diagnostic of graph.diagnostics) {
    if (!diagnostic.link?.target) continue
    const edge = edgeLookup.get(`${diagnostic.observation_id}\u0000${diagnostic.link.target}`)
    const sourceNode = diagnostic.source_node ?? edge?.from ?? `doc:${diagnostic.document_id}`
    const link = diagnostic.link
    const charRange = diagnostic.char_range ?? link.char_range
    const resolution = diagnosticLinkResolution(diagnostic)
    const id = `pending:${diagnostic.observation_id}:${link.kind}:${link.target}:${(link.names ?? []).join(',')}`
    pending.set(id, {
      id,
      observation_id: diagnostic.observation_id,
      collection: diagnostic.collection,
      document_id: diagnostic.document_id,
      source: diagnostic.source,
      source_node: sourceNode,
      link: {
        kind: link.kind, target: link.target,
        ...(link.label ? { label: link.label } : {}),
        ...(link.syntax ? { syntax: link.syntax } : {}),
        ...(link.names ? { names: link.names } : {}),
        ...(charRange ? { char_range: charRange } : {}),
      },
      code: diagnostic.code,
      ...(diagnostic.rule ? { rule: diagnostic.rule } : {}),
      ...(resolution ? { resolution } : {}),
      first_seen_at: graph.generated_at,
      last_attempt_at: graph.generated_at,
      ...(diagnostic.candidates?.length ? { candidates: diagnostic.candidates } : {}),
    })
  }
  return [...pending.values()].sort((a, b) => a.id.localeCompare(b.id))
}

function resolvedEdgeFor(
  graph: KnowledgeGraph,
  pending: PendingGraphLink,
  edgeLookup: Map<string, KnowledgeGraphEdge> = buildResolvedEdgeLookup(graph.edges),
): KnowledgeGraphEdge | undefined {
  return edgeLookup.get(`${pending.source_node}\u0000${pending.link.target}`)
}

function mergePreviousGraph(
  previous: KnowledgeGraph | undefined,
  current: KnowledgeGraph,
  now: Date,
): KnowledgeGraph {
  if (!previous) {
    const pending = derivePendingLinks(current)
    return { ...current, pending_links: pending, re_resolved_links: [], tombstones: [] }
  }
  const currentObservationsByKey = new Map(current.observations.map((observation) => [observationKey(observation), observation]))
  const previousObservationsByKey = new Map(previous.observations.map((observation) => [observationKey(observation), observation]))
  const tombstones: GraphTombstone[] = [...(previous.tombstones ?? [])]
  const retiredAt = now.toISOString()
  const priorSnapshotId = previous.snapshot_id

  // Preserve observation timestamps when nothing about the observation changed.
  for (const observation of current.observations) {
    const prior = previousObservationsByKey.get(observationKey(observation))
    if (prior && prior.id === observation.id && sameObservation(prior, observation)) observation.observed_at = prior.observed_at
  }
  const currentObservationIds = new Set(current.observations.map((observation) => observation.id))
  const currentByKey = new Map(current.observations.map((observation) => [observationKey(observation), observation]))
  const priorCollectionByDoc = new Map<string, string>()
  for (const observation of previous.observations) {
    if (!priorCollectionByDoc.has(observation.document_id)) priorCollectionByDoc.set(observation.document_id, observation.collection)
  }
  for (const prior of previous.observations) {
    const replacement = currentByKey.get(observationKey(prior))
    const unchanged = replacement && replacement.id === prior.id && sameObservation(replacement, prior)
    if (unchanged) continue
    tombstones.push({
      entity_type: 'observation', entity_id: prior.id, retired_at: retiredAt,
      reason: replacement ? 'observation_replaced' : 'observation_removed',
      collection: prior.collection, document_id: prior.document_id, source: prior.source,
      ...(prior.parser_version ? { title: prior.parser_version } : {}), ...(priorSnapshotId ? { previous_snapshot_id: priorSnapshotId } : {}),
    })
  }

  const currentNodes = new Map(current.nodes.map((node) => [node.id, node]))
  const currentDocIds = new Set(current.nodes.filter((node) => node.type === 'document').map((node) => node.doc_id))
  const priorDocNodes = new Map<string, KnowledgeGraphNode>()
  for (const node of previous.nodes) {
    if (node.type === 'document' && !priorDocNodes.has(node.doc_id)) priorDocNodes.set(node.doc_id, node)
  }
  const retiredDocs = new Set<string>()
  for (const node of previous.nodes) {
    if (currentNodes.has(node.id)) continue
    const collection = priorCollectionByDoc.get(node.doc_id)
    if (node.type === 'document') {
      tombstones.push({
        entity_type: 'document', entity_id: node.id, retired_at: retiredAt, reason: 'document_removed',
        ...(collection ? { collection } : {}),
        document_id: node.doc_id, source: node.source, title: node.title,
        ...(priorSnapshotId ? { previous_snapshot_id: priorSnapshotId } : {}),
      })
      retiredDocs.add(node.doc_id)
      continue
    }
    const symbol = SYMBOL_TYPES.has(node.type)
    tombstones.push({
      entity_type: symbol ? 'symbol' : 'node', entity_id: node.id, retired_at: retiredAt,
      reason: symbol ? 'symbol_removed' : 'node_removed',
      ...(collection ? { collection } : {}),
      document_id: node.doc_id, source: node.source, ...(node.title ? { title: node.title } : {}),
      ...(priorSnapshotId ? { previous_snapshot_id: priorSnapshotId } : {}),
    })
  }
  // Removed documents also retire nodes from those documents that may have been omitted in current.
  for (const [docId, priorDoc] of priorDocNodes) {
    if (currentDocIds.has(docId) || retiredDocs.has(docId)) continue
    const collection = priorCollectionByDoc.get(docId)
    tombstones.push({
      entity_type: 'document', entity_id: priorDoc.id, retired_at: retiredAt, reason: 'document_removed',
      ...(collection ? { collection } : {}),
      document_id: docId, source: priorDoc.source, title: priorDoc.title,
      ...(priorSnapshotId ? { previous_snapshot_id: priorSnapshotId } : {}),
    })
  }

  const priorPending = previous.pending_links?.length ? previous.pending_links : derivePendingLinks(previous)
  const priorPendingById = new Map(priorPending.map((pending) => [pending.id, pending]))
  const currentPending = derivePendingLinks(current, buildPendingEdgeLookup(current.edges)).map((pending) => {
    const prior = priorPendingById.get(pending.id)
    return prior ? { ...pending, first_seen_at: prior.first_seen_at } : pending
  })
  const currentPendingIds = new Set(currentPending.map((pending) => pending.id))
  const reResolved: ReResolvedGraphLink[] = []
  const resolvedEdgeLookup = priorPending.some((prior) => !currentPendingIds.has(prior.id))
    ? buildResolvedEdgeLookup(current.edges)
    : undefined
  for (const prior of priorPending) {
    if (currentPendingIds.has(prior.id)) continue
    if (!currentObservationIds.has(prior.observation_id)) continue
    const edge = resolvedEdgeFor(current, prior, resolvedEdgeLookup)
    if (!edge) continue
    reResolved.push({ ...prior, last_attempt_at: now.toISOString(), resolved_at: now.toISOString(), resolved_to: edge.to })
  }
  const history = [...(previous.re_resolved_links ?? [])]
  const historyIds = new Set(history.map((entry) => entry.id))
  for (const resolved of reResolved) if (!historyIds.has(resolved.id)) { history.push(resolved); historyIds.add(resolved.id) }

  const seenTombstones = new Set<string>()
  const dedupedTombstones = tombstones.filter((stone) => {
    const key = `${stone.entity_type}:${stone.entity_id}:${stone.reason}`
    if (seenTombstones.has(key)) return false
    seenTombstones.add(key)
    return true
  }).sort((a, b) => `${a.entity_type}:${a.entity_id}:${a.reason}`.localeCompare(`${b.entity_type}:${b.entity_id}:${b.reason}`))

  return {
    ...current,
    pending_links: currentPending,
    re_resolved_links: history.sort((a, b) => a.id.localeCompare(b.id)),
    tombstones: dedupedTombstones,
  }
}

export async function readUnifiedKnowledgeGraph(storage: StorageProvider): Promise<KnowledgeGraph | undefined> {
  try { return await readStoredKnowledgeGraph(storage, UNIFIED_GRAPH_CURRENT_KEY) } catch { return undefined }
}

export async function listUnifiedGraphSnapshots(storage: StorageProvider): Promise<UnifiedGraphSnapshotMeta[]> {
  const raw = await storage.get(UNIFIED_GRAPH_SNAPSHOT_INDEX_KEY)
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as { snapshots?: UnifiedGraphSnapshotMeta[] }
    return Array.isArray(parsed.snapshots) ? parsed.snapshots : []
  } catch { return [] }
}

export async function readUnifiedGraphSnapshot(storage: StorageProvider, id: string): Promise<KnowledgeGraph | undefined> {
  try { return await readStoredKnowledgeGraph(storage, `${UNIFIED_GRAPH_SNAPSHOT_PREFIX}${id}.json`) } catch { return undefined }
}

/**
 * Materialize the unified graph. Reuses unchanged observations, diffs removed
 * observations/documents/symbols into tombstones, re-resolves pending links
 * against newly arrived targets, and stores an immutable snapshot when content
 * changes.
 */
export async function materializeUnifiedKnowledgeGraph(
  storage: StorageProvider,
  entries: GraphDocumentEntry[],
  options: MaterializeUnifiedGraphOptions = {},
): Promise<KnowledgeGraph> {
  const now = options.now ?? new Date()
  const previous = await readUnifiedKnowledgeGraph(storage)
  const built = await buildUnifiedKnowledgeGraph(storage, entries, { ...options, now, ...(previous ? { previous } : {}) })
  const merged = mergePreviousGraph(previous, built, now)
  const digest = unifiedGraphContentDigest(merged)
  const snapshotId = `snap:${digest.slice(0, 16)}`
  const unchanged = previous?.snapshot_id === snapshotId
  const previousSnapshotId = unchanged ? previous?.previous_snapshot_id : previous?.snapshot_id
  const graph: KnowledgeGraph = {
    ...merged,
    generated_at: now.toISOString(),
    snapshot_id: snapshotId,
    ...(previousSnapshotId ? { previous_snapshot_id: previousSnapshotId } : {}),
  }
  const snapshotEnabled = options.snapshot !== false
  if (snapshotEnabled) {
    const snapshotKey = `${UNIFIED_GRAPH_SNAPSHOT_PREFIX}${snapshotId}.json`
    const existing = await storage.get(snapshotKey)
    if (!existing) {
      const snapshot: KnowledgeGraph = { ...graph, previous_snapshot_id: previous?.snapshot_id }
      await writeStoredKnowledgeGraph(storage, snapshotKey, snapshot)
      const index = await listUnifiedGraphSnapshots(storage)
      if (!index.some((entry) => entry.id === snapshotId)) {
        index.push({
          id: snapshotId, key: snapshotKey, generated_at: now.toISOString(),
          ...(previous?.snapshot_id ? { previous_snapshot_id: previous.snapshot_id } : {}),
          collections: graph.collections, summary: graph.summary,
        })
        index.sort((a, b) => a.generated_at.localeCompare(b.generated_at) || a.id.localeCompare(b.id))
        await storage.put(UNIFIED_GRAPH_SNAPSHOT_INDEX_KEY, JSON.stringify({ snapshots: index }, null, 2))
      }
    }
  }
  await writeStoredKnowledgeGraph(storage, UNIFIED_GRAPH_CURRENT_KEY, graph)
  return graph
}
