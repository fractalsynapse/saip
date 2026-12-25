/** Shared adapter result types for the unified knowledge graph (#506). */
import type {
  KnowledgeGraphDiagnostic,
  KnowledgeGraphEdge,
  KnowledgeGraphLink,
  KnowledgeGraphNode,
} from '@saip/shared'

export type AdaptedNode = Omit<KnowledgeGraphNode, 'observation_ids'>
export type AdaptedEdge = Omit<KnowledgeGraphEdge, 'observation_ids'>
export type AdapterDiagnostic = Omit<KnowledgeGraphDiagnostic, 'observation_id' | 'collection' | 'adapter' | 'document_id' | 'source'>

export interface GraphAdapterResult {
  nodes: AdaptedNode[]
  edges: AdaptedEdge[]
  links: KnowledgeGraphLink[]
  diagnostics: AdapterDiagnostic[]
}
