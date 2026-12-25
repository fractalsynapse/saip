/**
 * Unified knowledge-graph schema (#506, graph v3).
 *
 * DocLang document facts and code AST facts both project into this node/edge
 * contract. The graph is a merged projection: every node and edge names the
 * observations that asserted it, and each observation records its adapter,
 * collection, document identity, parser identity and diagnostics.
 */

export type KnowledgeNodeType =
  | 'document'
  | 'heading'
  | 'paragraph'
  | 'code'
  | 'table'
  | 'formula'
  | 'figure'
  | 'page'
  | 'asset'
  | 'reference'
  | 'external'
  | 'function'
  | 'class'
  | 'method'
  | 'interface'
  | 'type'
  | 'struct'
  | 'enum'
  | 'const'
  | 'macro'
  | 'module'

export type KnowledgeEdgeType =
  | 'contains'
  | 'references'
  | 'imports'
  | 'asset'
  | 'cites'
  | 'previous'
  | 'next'
  | 'defines'
  | 'calls'
  | 'implements'
  | 'extends'
  | 'documents'

export interface KnowledgeGraphNode {
  /** Stable global id (document id / document-local stable node id). */
  id: string
  type: KnowledgeNodeType
  title?: string
  doc_id: string
  source: string
  ext?: string
  language?: string
  parent?: string | null
  children?: string[]
  char_range?: [number, number]
  asset_key?: string
  target?: string
  legacy_id?: string
  attributes?: Record<string, unknown>
  /** Observation ids that asserted this node (one per collection/adapter). */
  observation_ids: string[]
}

export interface KnowledgeGraphEdge {
  /** Stable id derived from endpoints, type and target details. */
  id: string
  from: string
  to: string
  type: KnowledgeEdgeType
  source?: string
  target?: string
  rule?: string
  symbol?: string
  /** Observation ids that asserted this edge. */
  observation_ids: string[]
}

export interface KnowledgeGraphLink {
  kind: string
  target: string
  label?: string
  id?: string
  names?: string[]
  syntax?: string
  char_range?: [number, number]
}

export interface KnowledgeGraphDiagnostic {
  code: string
  severity: 'error' | 'warning' | 'info'
  message: string
  document_id: string
  source: string
  collection: string
  adapter: 'doclang' | 'code-ast'
  observation_id: string
  link?: { kind: string; target: string; syntax?: string; names?: string[] }
  rule?: string
  candidates?: string[]
}

export interface KnowledgeGraphObservation {
  id: string
  collection: string
  document_id: string
  source: string
  adapter: 'doclang' | 'code-ast'
  parser_version?: string
  document_hash?: string
  observed_at: string
  node_ids: string[]
  edge_ids: string[]
  diagnostics: KnowledgeGraphDiagnostic[]
}

export interface KnowledgeGraphSummary {
  collections: number
  documents: number
  observations: number
  doclang_observations: number
  ast_observations: number
  nodes: number
  edges: number
  assets: number
  diagnostics: number
}

export interface KnowledgeGraph {
  version: '3.0'
  id_scheme: 'stable-v3'
  kind: 'unified'
  collections: string[]
  generated_at: string
  summary: KnowledgeGraphSummary
  nodes: KnowledgeGraphNode[]
  edges: KnowledgeGraphEdge[]
  observations: KnowledgeGraphObservation[]
  diagnostics: KnowledgeGraphDiagnostic[]
}
