/**
 * Deterministic training-side context loader for the materialized unified graph (#506 Phase 5).
 *
 * The strategy asks for its resolved training collections and document ids. This module reads
 * graph/unified/current.json, filters observations to those collections (so held-out/evaluation
 * collections in a broader materialization cannot leak), verifies coverage and document hashes,
 * and builds one deterministic graph envelope + metadata record per chunk. Missing, unreadable,
 * schema-incompatible or stale graph state raises a named GraphContextError rather than silently
 * producing un-enriched rows.
 */
import { createHash } from 'node:crypto'
import type {
  KnowledgeGraph,
  KnowledgeGraphDiagnostic,
  KnowledgeGraphEdge,
  KnowledgeGraphNode,
  KnowledgeGraphObservation,
  PendingGraphLink,
  StorageProvider,
} from '@saip/shared'
import { applyGraphTableProjection, diagnosticLinkResolution, graphFreshnessIsStale, isTableProjection, readGraphFreshness, readStoredKnowledgeGraph, type TableProjection } from '@saip/shared'

export const UNIFIED_GRAPH_TRAINING_KEY = 'graph/unified/current.json'

export class GraphContextError extends Error {
  readonly code: string
  readonly details?: Record<string, unknown>
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'GraphContextError'
    this.code = code
    this.details = details
  }
}

export interface LoadedDocumentGraphContext {
  documentId: string
  source: string
  observations: KnowledgeGraphObservation[]
  observationIds: string[]
  parserVersions: string[]
  nodes: KnowledgeGraphNode[]
  edges: KnowledgeGraphEdge[]
}

export interface LoadedGraphContext {
  snapshotId: string
  digest: string
  /** Consumer-side table projection applied to this in-memory graph view. */
  tableProjection: TableProjection
  /** Snapshot + projection + selected collections/documents fingerprint. */
  contextFingerprint: string
  collections: string[]
  graph: KnowledgeGraph
  observations: KnowledgeGraphObservation[]
  nodes: KnowledgeGraphNode[]
  edges: KnowledgeGraphEdge[]
  nodeMap: Map<string, KnowledgeGraphNode>
  diagnostics: KnowledgeGraphDiagnostic[]
  pendingLinks: PendingGraphLink[]
  documents: Map<string, LoadedDocumentGraphContext>
  /** Requested documents that have no graph adapter (non-code, no DocLang artifact). */
  uncoveredDocuments: string[]
}

export interface GraphContextCoverage {
  documents: number
  covered: number
  missing: number
  observations: number
  nodes: number
  edges: number
  assets: number
  symbols: number
  imports: number
  cross_document_edges: number
  diagnostics: number
  pending_links: number
  unresolved_links: number
  ambiguous_links: number
}

export interface GraphEntityCounts {
  nodes: number
  edges: number
  assets: number
  symbols: number
  imports: number
  cross_document_edges: number
  doclang_nodes: number
  code_nodes: number
}

const SYMBOL_TYPES = new Set(['function', 'class', 'method', 'interface', 'type', 'struct', 'enum', 'const', 'macro', 'module'])
const DOCLANG_TYPES = new Set(['heading', 'paragraph', 'table', 'table_row', 'table_cell', 'formula', 'figure', 'code', 'asset', 'reference'])
const CODE_DOC_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.py', '.ex', '.exs', '.rs', '.sh', '.bash', '.go', '.java', '.rb'])

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function manifestHashOf(manifest: Record<string, unknown> | undefined): string | undefined {
  if (!manifest) return undefined
  for (const key of ['hash', 'content_hash']) {
    const value = manifest[key]
    if (typeof value === 'string' && value.length) return value
  }
  return undefined
}

function graphSupportedDocument(manifest: Record<string, unknown> | undefined): boolean {
  if (!manifest) return false
  if (typeof manifest.doclang_key === 'string' && manifest.doclang_key.length) return true
  const ext = typeof manifest.ext === 'string'
    ? manifest.ext.toLowerCase()
    : (() => { const m = /\.([A-Za-z0-9]+)$/.exec(String(manifest.source ?? '')); return m ? `.${m[1].toLowerCase()}` : '' })()
  return CODE_DOC_EXTS.has(ext)
}

/**
 * Load and validate the materialized graph for the strategy's training document set.
 * `collections` are the resolved training collections; when absent (a raw `documents` scope),
 * every collection in the materialization is eligible.
 */
export async function loadUnifiedGraphContext(
  storage: StorageProvider,
  options: { collections?: string[]; documentIds: string[]; tableProjection?: TableProjection },
): Promise<LoadedGraphContext> {
  const tableProjection: TableProjection = options.tableProjection ?? 'expanded'
  if (!isTableProjection(tableProjection)) {
    throw new GraphContextError('graph_projection_invalid', `table projection must be compact or expanded (received ${String(tableProjection)})`)
  }
  let graph: KnowledgeGraph | undefined
  try {
    graph = await readStoredKnowledgeGraph(storage, UNIFIED_GRAPH_TRAINING_KEY)
  } catch {
    throw new GraphContextError('graph_unreadable', 'graph/unified/current.json is not readable JSON')
  }
  if (!graph) {
    throw new GraphContextError('graph_not_materialized', 'graph_context requested but no materialized unified graph exists at graph/unified/current.json; run POST /v1/data/graph/rebuild or saip docs graph --rebuild')
  }
  if (graph?.version !== '3.0' || graph?.kind !== 'unified' || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges) || !Array.isArray(graph.observations)) {
    throw new GraphContextError('graph_schema_unsupported', `unified graph schema is not supported (version=${String(graph?.version)}, kind=${String(graph?.kind)})`)
  }
  if (!graph.snapshot_id) {
    throw new GraphContextError('graph_snapshot_missing', 'materialized unified graph has no snapshot_id; rematerialize it before using graph_context')
  }
  const snapshotId = graph.snapshot_id
  let freshness: Awaited<ReturnType<typeof readGraphFreshness>>
  try { freshness = await readGraphFreshness(storage) } catch (error) {
    throw new GraphContextError('graph_stale', `materialized unified graph freshness state is unreadable: ${error instanceof Error ? error.message : String(error)}`, { snapshot_id: snapshotId })
  }
  if (graphFreshnessIsStale(freshness, snapshotId)) {
    const causes = freshness?.causes.map((cause) => `${cause.category}:${cause.reason}`).join(', ') ?? 'unknown'
    throw new GraphContextError('graph_stale', `materialized unified graph ${snapshotId} is stale (${causes}); rematerialize with POST /v1/data/graph/rebuild or saip docs graph --rebuild`, {
      snapshot_id: snapshotId, freshness, invalidated_edges: freshness?.invalidated_edges.length ?? 0,
    })
  }
  // Consumer-side projection: stored compact tables stay compact; this view may expand them in memory.
  graph = applyGraphTableProjection(graph, tableProjection)
  const collections = options.collections?.length ? [...new Set(options.collections)].sort() : [...new Set(graph.collections ?? [])].sort()
  const allowed = new Set(collections)
  const observations = graph.observations.filter((observation) => allowed.has(observation.collection))
  const observationIds = new Set(observations.map((observation) => observation.id))
  const nodes: KnowledgeGraphNode[] = graph.nodes
    .map((node) => ({ ...node, observation_ids: node.observation_ids.filter((id) => observationIds.has(id)) }))
    .filter((node) => node.observation_ids.length > 0)
  const edges: KnowledgeGraphEdge[] = graph.edges
    .map((edge) => ({ ...edge, observation_ids: edge.observation_ids.filter((id) => observationIds.has(id)) }))
    .filter((edge) => edge.observation_ids.length > 0)
  const nodeMap = new Map(nodes.map((node) => [node.id, node]))
  const diagnostics = (graph.diagnostics ?? []).filter((diagnostic) => observationIds.has(diagnostic.observation_id))
  const pendingLinks = (graph.pending_links ?? []).filter((pending) => observationIds.has(pending.observation_id))

  const requested = [...new Set(options.documentIds)].sort()
  const missing: string[] = []
  const stale: string[] = []
  const uncovered: string[] = []
  const documents = new Map<string, LoadedDocumentGraphContext>()
  for (const documentId of requested) {
    const docObservations = observations.filter((observation) => observation.document_id === documentId)
    let manifest: Record<string, unknown> | undefined
    const manifestRaw = await storage.get(`knowledge/${documentId}/manifest.json`)
    if (manifestRaw) {
      try { manifest = JSON.parse(manifestRaw) as Record<string, unknown> } catch { manifest = undefined }
    }
    if (!docObservations.length) {
      // A resolved collection can contain files the graph has no adapter for (for example .yml,
      // .npmrc, or a .json config). They remain training rows but contribute no graph envelope;
      // record them honestly as uncovered rather than failing the whole dataset. A document the
      // graph should support (code extension or DocLang artifact) is still a hard staleness error.
      if (manifest && graphSupportedDocument(manifest)) missing.push(documentId)
      else if (!manifest) missing.push(documentId)
      else uncovered.push(documentId)
      continue
    }
    const expectedHash = manifestHashOf(manifest)
    const docStale = Boolean(expectedHash && docObservations.some((observation) => observation.document_hash && observation.document_hash !== expectedHash))
    if (manifestRaw && !manifest) stale.push(documentId)
    else if (docStale) stale.push(documentId)
    const ids = docObservations.map((observation) => observation.id).sort()
    const nodeSet = new Set(nodes.filter((node) => node.doc_id === documentId).map((node) => node.id))
    const docEdges = edges.filter((edge) => edge.observation_ids.some((id) => ids.includes(id)))
    const docNodes = nodes.filter((node) => node.doc_id === documentId).sort((a, b) => a.id.localeCompare(b.id))
    documents.set(documentId, {
      documentId,
      source: String(docObservations[0].source),
      observations: docObservations.sort((a, b) => a.id.localeCompare(b.id)),
      observationIds: ids,
      parserVersions: [...new Set(docObservations.map((observation) => observation.parser_version ?? 'unknown'))].sort(),
      nodes: docNodes,
      edges: docEdges.sort((a, b) => a.id.localeCompare(b.id)),
    })
    void nodeSet
  }
  if (missing.length || stale.length) {
    const reasons: string[] = []
    if (missing.length) reasons.push(`missing documents: ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? '…' : ''}`)
    if (stale.length) reasons.push(`stale documents (manifest hash differs from graph observation): ${stale.slice(0, 8).join(', ')}${stale.length > 8 ? '…' : ''}`)
    throw new GraphContextError('graph_stale', `materialized unified graph does not cover the current training documents — ${reasons.join('; ')}; rematerialize with POST /v1/data/graph/rebuild or saip docs graph --rebuild`, { missing_documents: missing, stale_documents: stale, collections })
  }
  const digest = snapshotId.startsWith('snap:') ? snapshotId.slice('snap:'.length) : hash(snapshotId)
  const contextFingerprint = hash(JSON.stringify({
    snapshot: snapshotId, table_projection: tableProjection, collections,
    documents: [...documents.keys()].sort(), nodes: nodes.length, edges: edges.length,
  }))
  return {
    snapshotId, digest, tableProjection, contextFingerprint, collections, graph, observations, nodes, edges, nodeMap, diagnostics, pendingLinks, documents, uncoveredDocuments: uncovered.sort(),
  }
}

function crossDocumentEdge(edge: KnowledgeGraphEdge, documentId: string, nodeMap: Map<string, KnowledgeGraphNode>): boolean {
  if (edge.resolution === 'external' || edge.to.startsWith('external:')) return true
  const target = nodeMap.get(edge.to)
  if (target?.type === 'external') return true
  if (edge.to === `doc:${documentId}`) return false
  return target ? target.doc_id !== documentId : edge.to.startsWith('doc:')
}

function isCodeDocument(document: LoadedDocumentGraphContext): boolean {
  if (document.observations.some((observation) => observation.adapter === 'code-ast')) return true
  const ext = document.nodes.find((node) => node.ext)?.ext
  return Boolean(ext && CODE_DOC_EXTS.has(ext.toLowerCase()))
}

export function chartAvailableIds(loaded: LoadedGraphContext, documentIds: string[]): { nodeIds: Set<string>; edgeIds: Set<string> } {
  const ids = new Set(documentIds)
  const observationIds = new Set(loaded.observations.filter((observation) => ids.has(observation.document_id)).map((observation) => observation.id))
  return {
    nodeIds: new Set(loaded.nodes.filter((node) => ids.has(node.doc_id)).map((node) => node.id)),
    edgeIds: new Set(loaded.edges.filter((edge) => edge.observation_ids.some((id) => observationIds.has(id))).map((edge) => edge.id)),
  }
}

export function countGraphEntities(
  loaded: LoadedGraphContext,
  nodeIds: Set<string>,
  edgeIds: Set<string>,
  documentIds: string[],
): GraphEntityCounts {
  const nodes = loaded.nodes.filter((node) => nodeIds.has(node.id))
  const edges = loaded.edges.filter((edge) => edgeIds.has(edge.id))
  const ids = new Set(documentIds)
  return {
    nodes: nodes.length,
    edges: edges.length,
    assets: nodes.filter((node) => node.type === 'asset').length,
    symbols: nodes.filter((node) => SYMBOL_TYPES.has(node.type)).length,
    imports: edges.filter((edge) => edge.type === 'imports').length,
    cross_document_edges: edges.filter((edge) => {
      const sourceDoc = edge.observation_ids.map((id) => loaded.observations.find((observation) => observation.id === id)?.document_id).find(Boolean)
      return sourceDoc ? crossDocumentEdge(edge, sourceDoc, loaded.nodeMap) : false
    }).length,
    doclang_nodes: nodes.filter((node) => DOCLANG_TYPES.has(node.type)).length,
    code_nodes: nodes.filter((node) => SYMBOL_TYPES.has(node.type) || node.type === 'reference').length,
  }
}

export function graphContextCoverage(loaded: LoadedGraphContext): GraphContextCoverage {
  const documentIds = [...loaded.documents.keys()].sort()
  const available = chartAvailableIds(loaded, documentIds)
  const counts = countGraphEntities(loaded, available.nodeIds, available.edgeIds, documentIds)
  return {
    documents: documentIds.length,
    covered: loaded.documents.size,
    missing: 0,
    observations: loaded.observations.filter((observation) => loaded.documents.has(observation.document_id)).length,
    nodes: counts.nodes,
    edges: counts.edges,
    assets: counts.assets,
    symbols: counts.symbols,
    imports: counts.imports,
    cross_document_edges: counts.cross_document_edges,
    diagnostics: loaded.diagnostics.length,
    pending_links: loaded.pendingLinks.length,
    unresolved_links: loaded.diagnostics.filter((diagnostic) => diagnosticLinkResolution(diagnostic) === 'unresolved').length,
    ambiguous_links: loaded.diagnostics.filter((diagnostic) => diagnosticLinkResolution(diagnostic) === 'ambiguous').length,
  }
}

function rangesForChunks(text: string, chunks: Array<{ content: string }>): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  let cursor = 0
  for (const chunk of chunks) {
    let at = text.indexOf(chunk.content, cursor)
    if (at < 0) at = text.indexOf(chunk.content)
    if (at >= 0) { ranges.push([at, at + chunk.content.length]); cursor = at + chunk.content.length }
    else { ranges.push([cursor, cursor + chunk.content.length]); cursor += chunk.content.length }
  }
  return ranges
}

function sectionPathFor(node: KnowledgeGraphNode, nodeMap: Map<string, KnowledgeGraphNode>): string[] {
  const path: string[] = []
  const visited = new Set<string>()
  let current: KnowledgeGraphNode | undefined = node
  while (current && !visited.has(current.id)) {
    visited.add(current.id)
    if ((current.type === 'heading' || SYMBOL_TYPES.has(current.type)) && current.title) path.unshift(current.title)
    current = current.parent ? nodeMap.get(current.parent) : undefined
  }
  return path
}

function contextAttributes(node: KnowledgeGraphNode): Record<string, unknown> | undefined {
  if (!node.attributes) return undefined
  if (node.type !== 'table') return node.attributes
  // Context tables keep the pre-projection shape (rows/columns/caption/text). The compact
  // summary/projection/table_data fields are materialization metadata, not prompt evidence;
  // row/cell projection is represented by the expanded nodes and the metadata fingerprint.
  const { summary: _summary, projection: _projection, table_data: _tableData, ...attributes } = node.attributes
  return attributes
}

function compactNode(node: KnowledgeGraphNode): Record<string, unknown> {
  const attributes = contextAttributes(node)
  return {
    id: node.id,
    type: node.type,
    ...(node.title ? { title: node.title } : {}),
    ...(node.asset_key ? { asset_key: node.asset_key } : {}),
    ...(node.target ? { target: node.target } : {}),
    ...(attributes ? { attributes } : {}),
  }
}

function edgeSummary(edge: KnowledgeGraphEdge, nodeMap: Map<string, KnowledgeGraphNode>): Record<string, unknown> {
  const target = nodeMap.get(edge.to)
  const source = nodeMap.get(edge.from)
  return {
    id: edge.id,
    from: edge.from,
    to: edge.to,
    type: edge.type,
    ...(edge.target ? { target: edge.target } : {}),
    ...(edge.symbol ? { symbol: edge.symbol } : {}),
    ...(edge.rule ? { rule: edge.rule } : {}),
    ...(edge.resolution ? { resolution: edge.resolution } : {}),
    ...(edge.confidence !== undefined ? { confidence: edge.confidence } : {}),
    ...(source?.title ? { source_title: source.title } : {}),
    ...(target?.title ? { target_title: target.title } : {}),
    ...(target?.doc_id ? { target_document_id: target.doc_id } : {}),
    ...(target?.source ? { target_source: target.source } : {}),
    ...(edge.observation_ids.length ? { observation_ids: [...edge.observation_ids].sort() } : {}),
  }
}

function linkDiagnosticSummary(diagnostic: KnowledgeGraphDiagnostic): Record<string, unknown> {
  const link = diagnostic.link
  const range = diagnostic.char_range ?? link?.char_range
  return {
    observation_id: diagnostic.observation_id,
    code: diagnostic.code,
    severity: diagnostic.severity,
    message: diagnostic.message,
    ...(link?.kind ? { kind: link.kind } : {}),
    ...(link?.target ? { target: link.target } : {}),
    ...(link?.label ? { label: link.label } : {}),
    ...(link?.syntax ? { syntax: link.syntax } : {}),
    ...(link?.names?.length ? { names: link.names } : {}),
    ...(diagnostic.rule ? { rule: diagnostic.rule } : {}),
    ...(diagnostic.resolution ? { resolution: diagnostic.resolution } : {}),
    ...(diagnostic.source_node ? { source_node: diagnostic.source_node } : {}),
    ...(range ? { char_range: range } : {}),
    ...(diagnostic.candidates?.length ? { candidates: diagnostic.candidates } : {}),
  }
}

export interface GraphChunkContext {
  header: string
  metadata: Record<string, unknown>
  nodeIds: string[]
  edgeIds: string[]
}

/**
 * Build deterministic graph envelopes and metadata records for one document's chunks.
 * Node/edge ids, sections, DocLang facts, code symbols/imports and cross-document edges are
 * derived from the materialized graph filtered by the training collections.
 */
/** Budget the graph envelope to a bounded character count (Phase 5). */
export function budgetGraphHeader(header: string, maxChars: number | undefined): { header: string; truncated: boolean; original_chars: number; max_chars?: number } {
  if (maxChars === undefined || !Number.isFinite(maxChars) || maxChars <= 0) return { header, truncated: false, original_chars: header.length }
  const limit = Math.floor(maxChars)
  if (header.length <= limit) return { header, truncated: false, original_chars: header.length, max_chars: limit }
  return { header: `${header.slice(0, Math.max(0, limit - 1))}\u2026`, truncated: true, original_chars: header.length, max_chars: limit }
}

export function buildUnifiedGraphChunkContexts(input: {
  loaded: LoadedGraphContext
  documentId: string
  chunks: Array<{ content: string }>
  text: string
  /** Phase 5: bound the graph envelope so it cannot crowd out the body. */
  maxHeaderChars?: number
}): GraphChunkContext[] {
  const document = input.loaded.documents.get(input.documentId)
  if (!document) throw new GraphContextError('graph_stale', `document ${input.documentId} is absent from the loaded unified graph`, { document_id: input.documentId })
  const nodeMap = input.loaded.nodeMap
  const ranges = rangesForChunks(input.text, input.chunks)
  const docNodeId = `doc:${input.documentId}`
  const codeDocument = isCodeDocument(document)
  const docDiagnostics = input.loaded.diagnostics
    .filter((diagnostic) => diagnostic.document_id === input.documentId && diagnosticLinkResolution(diagnostic) !== undefined)
    .sort((a, b) => `${a.observation_id}:${a.code}:${a.link?.target ?? ''}`.localeCompare(`${b.observation_id}:${b.code}:${b.link?.target ?? ''}`))
  return input.chunks.map((chunk, index) => {
    const [start, end] = ranges[index]
    const overlapping = document.nodes.filter((node) => node.char_range && node.char_range[0] < end && node.char_range[1] > start)
    const nodeIds = new Set<string>([docNodeId, ...overlapping.map((node) => node.id)])
    const nodeList = [...nodeIds].sort()
    const selected = document.nodes.filter((node) => nodeIds.has(node.id)).sort((a, b) => a.id.localeCompare(b.id))
    const relatedEdges = document.edges
      .filter((edge) => edge.type !== 'contains' && (nodeIds.has(edge.from) || nodeIds.has(edge.to)))
      .sort((a, b) => a.id.localeCompare(b.id))
    const edgeIds = relatedEdges.map((edge) => edge.id)
    const relatedDiagnostics = docDiagnostics
      .filter((diagnostic) => {
        if (diagnostic.source_node && nodeIds.has(diagnostic.source_node)) return true
        const range = diagnostic.char_range ?? diagnostic.link?.char_range
        return !range || (range[0] < end && range[1] > start)
      })
      .map(linkDiagnosticSummary)
    const crossDocument = relatedEdges
      .filter((edge) => crossDocumentEdge(edge, input.documentId, nodeMap))
      .map((edge) => edgeSummary(edge, nodeMap))
    const sections: string[] = []
    for (const node of selected) {
      const path = sectionPathFor(node, nodeMap)
      if (path.length) {
        const joined = path.join(' > ')
        if (!sections.includes(joined)) sections.push(joined)
      }
    }
    const pick = (types: string[]) => selected.filter((node) => types.includes(node.type)).map(compactNode)
    const doclang = {
      headings: pick(['heading']),
      paragraphs: pick(['paragraph']),
      tables: pick(['table']),
      formulas: pick(['formula']),
      figures: pick(['figure']),
      code: pick(['code']),
      assets: [...new Set(selected.filter((node) => node.type === 'asset' && node.asset_key).map((node) => node.asset_key!))].sort(),
      references: selected.filter((node) => node.type === 'reference').map((node) => ({ id: node.id, target: node.target, ...(node.title ? { title: node.title } : {}) })).sort((a, b) => a.id.localeCompare(b.id)),
    }
    const code = codeDocument ? {
      symbols: selected.filter((node) => SYMBOL_TYPES.has(node.type)).map(compactNode),
      imports: relatedEdges.filter((edge) => edge.type === 'imports').map((edge) => edgeSummary(edge, nodeMap)),
      references: selected.filter((node) => node.type === 'reference').map(compactNode),
      cross_document: crossDocument,
    } : undefined
    const assets = [...new Set([
      ...selected.filter((node) => node.type === 'asset' && node.asset_key).map((node) => node.asset_key!),
      ...selected.filter((node) => node.type === 'figure' && node.asset_key).map((node) => node.asset_key!),
    ])].sort()
    const links = doclang.references.map((reference) => reference.target).filter((value): value is string => typeof value === 'string').sort()
    const section = sections[0] ?? ''
    const fullHeader = `[graph snapshot=${input.loaded.snapshotId} digest=${input.loaded.digest} doc=${input.documentId} source=${document.source} chunk=${index + 1}/${input.chunks.length} obs=${JSON.stringify(document.observationIds)} parsers=${JSON.stringify(document.parserVersions)} nodes=${JSON.stringify(nodeList)} section=${JSON.stringify(section)} sections=${JSON.stringify(sections)} doclang=${JSON.stringify(doclang)} ${codeDocument ? `code=${JSON.stringify(code)}` : 'code=none'} cross=${JSON.stringify(crossDocument)} unresolved=${JSON.stringify(relatedDiagnostics)} assets=${JSON.stringify(assets)} links=${JSON.stringify(links)}]`
    const budgetedHeader = budgetGraphHeader(fullHeader, input.maxHeaderChars)
    const headerTruncated = budgetedHeader.truncated
    const header = budgetedHeader.header
    const metadata: Record<string, unknown> = {
      header_truncated: headerTruncated,
      header_chars: header.length,
      header_original_chars: budgetedHeader.original_chars,
      body_chars: chunk.content.length,
      row_key: `${input.documentId}#c${index}`,
      snapshot_id: input.loaded.snapshotId,
      graph_digest: input.loaded.digest,
      table_projection: input.loaded.tableProjection,
      context_fingerprint: hash(JSON.stringify({
        context: input.loaded.contextFingerprint, document_id: input.documentId, chunk: index + 1,
        table_projection: input.loaded.tableProjection, node_ids: nodeList, edge_ids: edgeIds,
      })),
      document_id: input.documentId,
      source: document.source,
      chunk: index + 1,
      chunks: input.chunks.length,
      observation_ids: document.observationIds,
      parser_versions: document.parserVersions,
      node_ids: nodeList,
      edge_ids: edgeIds,
      section,
      sections,
      doclang,
      ...(codeDocument ? { code } : {}),
      cross_document: crossDocument,
      link_diagnostics: relatedDiagnostics,
      assets,
      links,
    }
    return { header, metadata, nodeIds: nodeList, edgeIds }
  })
}
