/**
 * Code AST -> unified knowledge-graph adapter (#506).
 *
 * Projects the stored per-document AST structure (graph v3) into the same
 * node/edge schema as DocLang. Asset nodes use the canonical asset identity so
 * DocLang pictures and AST structure assets can merge with provenance; the
 * document node is shared by both adapters. Cross-document resolution is done
 * by the unified builder, not here.
 */
import { stableEdgeId, stableNodeId } from './graph-identity.js'
import type { AdaptedEdge, AdaptedNode, GraphAdapterResult } from './unified-graph-types.js'
import type { KnowledgeGraphLink } from '@saip/shared'

export interface AstGraphDocument {
  id: string
  source: string
  ext?: string
  hash?: string
  language?: string
}

interface AstStructure {
  version?: string
  structured_by?: string
  parser_version?: string
  id_scheme?: string
  diagnostics?: { has_error?: boolean; error_nodes?: number }
  nodes?: Array<Record<string, any> & { id: string; type: string }>
  edges?: Array<{ from: string; to: string; type: string }>
  links?: Array<KnowledgeGraphLink>
}

export function adaptAstGraph(doc: AstGraphDocument, structure: AstStructure): GraphAdapterResult {
  const nodes: AdaptedNode[] = []
  const edges: AdaptedEdge[] = []
  const links: KnowledgeGraphLink[] = []
  const diagnostics: GraphAdapterResult['diagnostics'] = []
  const docId = `doc:${doc.id}`
  const localToGlobal = new Map<string, string>([['doc-root', docId]])
  const usedIds = new Set<string>()

  const rootStructure = structure.nodes?.find((node) => node.id === 'doc-root')
  nodes.push({
    id: docId, type: 'document', title: doc.source, doc_id: doc.id, source: doc.source,
    ...(doc.ext ? { ext: doc.ext } : {}),
    ...(doc.language ? { language: doc.language } : {}),
    parent: null, children: [],
    ...(Array.isArray(rootStructure?.char_range) ? { char_range: rootStructure.char_range as [number, number] } : {}),
    ...(structure.parser_version ? { attributes: { parser_version: structure.parser_version } } : {}),
  })
  const rootNode = nodes[0]

  for (const node of structure.nodes ?? []) {
    if (node.id === 'doc-root') continue
    const isAsset = node.type === 'asset' && typeof node.asset_key === 'string' && node.asset_key
    const localId = isAsset
      ? stableNodeId('asset', `asset:${node.asset_key}`, usedIds)
      : node.id
    const globalId = `node:${doc.id}:${localId}`
    localToGlobal.set(node.id, globalId)
    nodes.push({
      id: globalId,
      type: node.type as AdaptedNode['type'],
      ...(node.title !== undefined ? { title: String(node.title) } : {}),
      doc_id: doc.id, source: doc.source,
      ...(doc.ext ? { ext: doc.ext } : {}),
      ...(doc.language ? { language: doc.language } : {}),
      ...(node.parent !== undefined ? { parent: node.parent === 'doc-root' ? docId : undefined } : {}),
      ...(Array.isArray(node.children) ? { children: [] } : {}),
      ...(Array.isArray(node.char_range) ? { char_range: node.char_range as [number, number] } : {}),
      ...(typeof node.asset_key === 'string' ? { asset_key: node.asset_key } : {}),
      ...(typeof node.target === 'string' ? { target: node.target } : {}),
      ...(typeof node.legacy_id === 'string' ? { legacy_id: node.legacy_id } : {}),
      attributes: {
        ...(node.depth !== undefined ? { depth: node.depth } : {}),
        ...(node.page !== undefined ? { page: node.page } : {}),
        ...(node.rows !== undefined ? { rows: node.rows } : {}),
        ...(node.columns !== undefined ? { columns: node.columns } : {}),
        ...(node.formula !== undefined ? { formula: node.formula } : {}),
        ...(node.caption !== undefined ? { caption: node.caption } : {}),
        ...(node.mime !== undefined ? { mime: node.mime } : {}),
        ...(node.alt !== undefined ? { alt: node.alt } : {}),
      },
    })
  }
  // Resolve parents/children after every local id has a global mapping.
  for (const node of structure.nodes ?? []) {
    if (node.id === 'doc-root') continue
    const globalId = localToGlobal.get(node.id)!
    const adapted = nodes.find((candidate) => candidate.id === globalId)!
    if (node.parent && node.parent !== 'doc-root') {
      const parentId = localToGlobal.get(String(node.parent))
      if (parentId) adapted.parent = parentId
      else adapted.parent = docId
    } else if (node.parent === 'doc-root') {
      adapted.parent = docId
    }
    if (Array.isArray(node.children)) {
      adapted.children = node.children.map((child: string) => localToGlobal.get(child)).filter((child: string | undefined): child is string => Boolean(child))
    }
  }
  // Ensure the document node references top-level nodes and every parent lists its child.
  for (const node of nodes) {
    if (node.id === docId) continue
    const parent = nodes.find((candidate) => candidate.id === node.parent) ?? rootNode
    if (!parent.children) parent.children = []
    if (!parent.children.includes(node.id)) parent.children.push(node.id)
    if (!node.parent) node.parent = parent.id
  }

  for (const edge of structure.edges ?? []) {
    const from = localToGlobal.get(edge.from) ?? docId
    const to = localToGlobal.get(edge.to) ?? docId
    const type = edge.type as AdaptedEdge['type']
    edges.push({ id: stableEdgeId(from, to, type), from, to, type, source: doc.source })
  }
  for (const link of structure.links ?? []) {
    links.push({
      ...link,
      ...(link.id ? { id: localToGlobal.get(link.id) ?? `node:${doc.id}:${link.id}` } : {}),
    })
  }
  if (structure.diagnostics?.has_error) {
    diagnostics.push({
      code: 'ast_syntax_error', severity: 'warning',
      message: `AST parse reported ${structure.diagnostics.error_nodes ?? 0} error node(s)`,
      rule: 'ast-parse',
    })
  }
  return { nodes, edges, links, diagnostics }
}
