/**
 * Parser and graph quality evaluation over the materialized unified graph (#506 Phase 6).
 *
 * Metrics are computed only from observations in the requested training collections; held-out
 * (evaluation) collections are excluded before any count. Every report carries the graph snapshot,
 * a test-set/config digest and reviewer identity so it can be attached to benchmark evidence.
 */
import { createHash } from 'node:crypto'
import type { CollectionDefinition, KnowledgeGraph, KnowledgeGraphDiagnostic, KnowledgeGraphEdge, KnowledgeGraphNode, KnowledgeGraphObservation, StorageProvider } from '@saip/shared'
import { diagnosticLinkResolution, graphFreshnessIsStale, readGraphFreshness, readStoredKnowledgeGraph } from '@saip/shared'
import { GraphContextError, UNIFIED_GRAPH_TRAINING_KEY } from './unified-graph-context.js'

const SYMBOL_TYPES = new Set(['function', 'class', 'method', 'interface', 'type', 'struct', 'enum', 'const', 'macro', 'module'])
const DOCLANG_TYPES = new Set(['heading', 'paragraph', 'table', 'table_row', 'table_cell', 'formula', 'figure', 'code', 'asset', 'reference'])

export interface GraphQualityMetrics {
  documents: number
  observations: number
  doclang_observations: number
  ast_observations: number
  doclang_documents: number
  ast_documents: number
  nodes: number
  edges: number
  assets: number
  symbols: number
  imports: number
  cross_document_edges: number
  doclang_nodes: number
  code_nodes: number
  parse_errors: number
  parse_error_documents: number
  parse_success_rate: number
  pending_links: number
  re_resolved_links: number
  resolved_links: number
  resolved_member_calls: number
  unresolved_links: number
  ambiguous_links: number
  link_resolution_rate: number
  observation_coverage: number
  pending_link_rate: number
  diagnostics: number
  diagnostic_counts: Record<string, number>
  parser_versions: Record<string, number>
  collections: string[]
  excluded_collections: string[]
}

export interface GraphQualityReport {
  snapshotId: string
  graphDigest: string
  collections: string[]
  heldOutCollections: string[]
  generated_at: string
  metrics: GraphQualityMetrics
  components: {
    parse_success: number
    link_resolution: number
    observation_coverage: number
    graph_density: number
  }
  score: number
  identity: {
    version: 'graph-quality-v1'
    reviewer: 'graph-quality'
    snapshotId: string
    graphDigest: string
    testSetDigest: string
    heldOutCollections: string[]
    representation: 'graph'
    ablation: 'none'
  }
}

function sha256(value: string): string { return createHash('sha256').update(value).digest('hex') }

/** Evaluate parser and graph quality over a materialized unified graph. */
export async function evaluateGraphQuality(
  storage: StorageProvider,
  options: { collections?: string[]; heldOutCollections?: string[]; now?: Date } = {},
): Promise<GraphQualityReport> {
  let graph: KnowledgeGraph | undefined
  try { graph = await readStoredKnowledgeGraph(storage, UNIFIED_GRAPH_TRAINING_KEY) } catch { throw new GraphContextError('graph_unreadable', 'graph/unified/current.json is not readable JSON') }
  if (!graph) throw new GraphContextError('graph_not_materialized', 'graph-quality evaluation requires graph/unified/current.json; run POST /v1/data/graph/rebuild or saip docs graph --rebuild')
  if (graph?.version !== '3.0' || graph?.kind !== 'unified' || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges) || !Array.isArray(graph.observations)) {
    throw new GraphContextError('graph_schema_unsupported', `unified graph schema is not supported (version=${String(graph?.version)}, kind=${String(graph?.kind)})`)
  }
  if (!graph.snapshot_id) throw new GraphContextError('graph_snapshot_missing', 'materialized graph has no snapshot_id; rematerialize before evaluation')
  let freshness: Awaited<ReturnType<typeof readGraphFreshness>>
  try { freshness = await readGraphFreshness(storage) } catch (error) {
    throw new GraphContextError('graph_stale', `materialized unified graph freshness state is unreadable: ${error instanceof Error ? error.message : String(error)}`, { snapshot_id: graph.snapshot_id })
  }
  if (graphFreshnessIsStale(freshness, graph.snapshot_id)) {
    const causes = freshness?.causes.map((cause) => `${cause.category}:${cause.reason}`).join(', ') ?? 'unknown'
    throw new GraphContextError('graph_stale', `materialized unified graph ${graph.snapshot_id} is stale (${causes}); rematerialize before evaluation`, {
      snapshot_id: graph.snapshot_id, freshness, invalidated_edges: freshness?.invalidated_edges.length ?? 0,
    })
  }
  const heldOut = [...new Set(options.heldOutCollections ?? [])].sort()
  const allCollections = [...new Set(graph.collections ?? [])].sort()
  const training = (options.collections?.length ? [...new Set(options.collections)] : allCollections)
    .filter((collection) => !heldOut.includes(collection)).sort()
  const allowed = new Set(training)
  const observations = graph.observations.filter((observation) => allowed.has(observation.collection))
  const observationIds = new Set(observations.map((observation) => observation.id))
  const nodes = graph.nodes
    .map((node) => ({ ...node, observation_ids: node.observation_ids.filter((id) => observationIds.has(id)) }))
    .filter((node) => node.observation_ids.length > 0)
  const edges = graph.edges
    .map((edge) => ({ ...edge, observation_ids: edge.observation_ids.filter((id) => observationIds.has(id)) }))
    .filter((edge) => edge.observation_ids.length > 0)
  const diagnostics: KnowledgeGraphDiagnostic[] = (graph.diagnostics ?? []).filter((diagnostic) => observationIds.has(diagnostic.observation_id))
  const pending = (graph.pending_links ?? []).filter((pendingLink) => observationIds.has(pendingLink.observation_id))
  const reResolved = (graph.re_resolved_links ?? []).filter((link) => observationIds.has(link.observation_id))
  const tombstones = (graph.tombstones ?? []).filter((stone) => !stone.collection || allowed.has(stone.collection))

  const docIds = [...new Set(observations.map((observation) => observation.document_id))].sort()
  const doclangObservations = observations.filter((observation) => observation.adapter === 'doclang')
  const astObservations = observations.filter((observation) => observation.adapter === 'code-ast')
  const doclangDocs = new Set(doclangObservations.map((observation) => observation.document_id))
  const astDocs = new Set(astObservations.map((observation) => observation.document_id))
  const parserVersions: Record<string, number> = {}
  for (const observation of observations) {
    const key = observation.parser_version ?? 'unknown'
    parserVersions[key] = (parserVersions[key] ?? 0) + 1
  }
  const diagnosticCounts: Record<string, number> = {}
  for (const diagnostic of diagnostics) diagnosticCounts[diagnostic.code] = (diagnosticCounts[diagnostic.code] ?? 0) + 1
  const parseErrorObservations = new Set(diagnostics.filter((diagnostic) => diagnostic.code === 'ast_syntax_error' || diagnostic.code.includes('parse_error')).map((diagnostic) => diagnostic.observation_id))
  const parseErrorDocs = new Set(diagnostics.filter((diagnostic) => diagnostic.code === 'ast_syntax_error' || diagnostic.code.includes('parse_error')).map((diagnostic) => diagnostic.document_id))
  const observationsById = new Map(observations.map((observation) => [observation.id, observation]))
  const nodesById = new Map(nodes.map((node) => [node.id, node]))
  const crossDocumentEdges = edges.filter((edge) => {
    if (edge.type !== 'imports' && edge.type !== 'references') return false
    if (edge.resolution === 'external' || edge.to.startsWith('external:')) return true
    const sourceDoc = edge.observation_ids.map((id) => observationsById.get(id)?.document_id).find(Boolean)
    if (edge.to.startsWith('doc:')) return edge.to !== `doc:${sourceDoc}`
    const targetNode = nodesById.get(edge.to)
    if (targetNode?.type === 'external') return true
    return targetNode ? targetNode.doc_id !== sourceDoc : false
  }).length
  const resolvedEdges = edges.filter((edge) => (edge.type === 'imports' || edge.type === 'references') && edge.resolution === 'resolved').length
  const memberCallRules = new Set(['call-qualified-binding', 'call-variable-type', 'call-local-qualified', 'call-module-qualified', 'call-member-imported'])
  const resolvedMemberCalls = edges.filter((edge) => edge.type === 'calls' && edge.resolution === 'resolved' && memberCallRules.has(edge.rule ?? '')).length
  const unresolvedDiagnostics = diagnostics.filter((diagnostic) => diagnosticLinkResolution(diagnostic) === 'unresolved').length
  const ambiguousDiagnostics = diagnostics.filter((diagnostic) => diagnosticLinkResolution(diagnostic) === 'ambiguous').length
  const pendingCount = pending.length
  const linkResolutionRate = resolvedEdges + pendingCount > 0 ? resolvedEdges / (resolvedEdges + pendingCount) : 1
  const parseSuccessRate = astObservations.length > 0 ? Math.max(0, 1 - parseErrorObservations.size / astObservations.length) : 1
  const observationCoverage = docIds.length > 0 ? Math.min(1, (doclangDocs.size + astDocs.size) / docIds.length) : 1
  const graphDensity = nodes.length > 0 ? Math.min(1, edges.length / Math.max(1, nodes.length * 2)) : 0
  const score = 0.4 * parseSuccessRate + 0.35 * linkResolutionRate + 0.15 * observationCoverage + 0.10 * graphDensity
  const digest = graph.snapshot_id.startsWith('snap:') ? graph.snapshot_id.slice('snap:'.length) : sha256(graph.snapshot_id)
  const metrics: GraphQualityMetrics = {
    documents: docIds.length,
    observations: observations.length,
    doclang_observations: doclangObservations.length,
    ast_observations: astObservations.length,
    doclang_documents: doclangDocs.size,
    ast_documents: astDocs.size,
    nodes: nodes.length,
    edges: edges.length,
    assets: nodes.filter((node) => node.type === 'asset').length,
    symbols: nodes.filter((node) => SYMBOL_TYPES.has(node.type)).length,
    imports: edges.filter((edge) => edge.type === 'imports').length,
    cross_document_edges: crossDocumentEdges,
    doclang_nodes: nodes.filter((node) => DOCLANG_TYPES.has(node.type)).length,
    code_nodes: nodes.filter((node) => SYMBOL_TYPES.has(node.type) || node.type === 'reference').length,
    parse_errors: diagnostics.filter((diagnostic) => diagnostic.code === 'ast_syntax_error' || diagnostic.code.includes('parse_error')).length,
    parse_error_documents: parseErrorDocs.size,
    parse_success_rate: parseSuccessRate,
    pending_links: pendingCount,
    re_resolved_links: reResolved.length,
    resolved_links: resolvedEdges,
    resolved_member_calls: resolvedMemberCalls,
    unresolved_links: unresolvedDiagnostics,
    ambiguous_links: ambiguousDiagnostics,
    link_resolution_rate: linkResolutionRate,
    observation_coverage: observationCoverage,
    pending_link_rate: resolvedEdges + pendingCount > 0 ? pendingCount / (resolvedEdges + pendingCount) : 0,
    diagnostics: diagnostics.length,
    diagnostic_counts: Object.fromEntries(Object.entries(diagnosticCounts).sort(([a], [b]) => a.localeCompare(b))),
    parser_versions: Object.fromEntries(Object.entries(parserVersions).sort(([a], [b]) => a.localeCompare(b))),
    collections: training,
    excluded_collections: heldOut,
  }
  const testSetDigest = sha256(JSON.stringify({
    snapshot_id: graph.snapshot_id, collections: training, held_out: heldOut,
    metrics: {
      documents: metrics.documents, observations: metrics.observations, nodes: metrics.nodes, edges: metrics.edges,
      parse_errors: metrics.parse_errors, pending_links: metrics.pending_links,
      unresolved_links: metrics.unresolved_links, ambiguous_links: metrics.ambiguous_links,
    },
  }))
  const report: GraphQualityReport = {
    snapshotId: graph.snapshot_id, graphDigest: digest, collections: training, heldOutCollections: heldOut,
    generated_at: (options.now ?? new Date()).toISOString(), metrics,
    components: { parse_success: parseSuccessRate, link_resolution: linkResolutionRate, observation_coverage: observationCoverage, graph_density: graphDensity },
    score,
    identity: {
      version: 'graph-quality-v1', reviewer: 'graph-quality', snapshotId: graph.snapshot_id, graphDigest: digest,
      testSetDigest, heldOutCollections: heldOut, representation: 'graph', ablation: 'none',
    },
  }
  return report
}

/** Benchmark provider for graph-quality suites. Evaluation collections from the deployment config are held out. */
export function createGraphQualityProvider(deps: { storage: StorageProvider; collections: CollectionDefinition[] }): { name: string; run: (target: unknown, params: Record<string, unknown>) => Promise<{ score: number; components: Record<string, number>; identity: GraphQualityReport['identity'] }> } {
  return {
    name: 'graph-quality',
    async run(_target, params) {
      const evaluation = deps.collections.filter((collection) => collection.kind === 'knowledge' && collection.evaluation === true).map((collection) => collection.name)
      const heldOut = [...new Set([...evaluation, ...(Array.isArray(params.held_out_collections) ? params.held_out_collections.map(String) : [])])]
      const requested = Array.isArray(params.collections) ? params.collections.map(String) : undefined
      const report = await evaluateGraphQuality(deps.storage, {
        ...(requested ? { collections: requested } : {}),
        heldOutCollections: heldOut,
      })
      const id = `graph-quality-${Date.now().toString(36)}`
      await deps.storage.put(`benchmarks/graph-quality/${id}.json`, JSON.stringify({ id, ...report }, null, 2))
      return {
        score: report.score,
        components: {
          parse_success: report.components.parse_success,
          link_resolution: report.components.link_resolution,
          observation_coverage: report.components.observation_coverage,
          graph_density: report.components.graph_density,
          documents: report.metrics.documents,
          nodes: report.metrics.nodes,
          edges: report.metrics.edges,
          symbols: report.metrics.symbols,
          imports: report.metrics.imports,
          cross_document_edges: report.metrics.cross_document_edges,
          pending_links: report.metrics.pending_links,
          unresolved_links: report.metrics.unresolved_links,
          ambiguous_links: report.metrics.ambiguous_links,
          diagnostics: report.metrics.diagnostics,
        },
        identity: report.identity,
      }
    },
  }
}
