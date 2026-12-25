/**
 * Collection-level knowledge graph index (#487, v3 #506).
 *
 * Joins per-document structure graphs into a collection index with document,
 * section/symbol, asset and external nodes. Links are resolved by language-aware
 * resolvers; an unresolved or ambiguous internal link is never dropped — it is
 * recorded with a named diagnostic and resolution status.
 */
import { posix } from 'node:path'
import type { StorageProvider } from '@saip/shared'
import { stableNodeId } from './graph-identity.js'
import {
  createResolver,
  resolveGraphLink,
  type ResolutionDiagnostic,
  type ResolutionDocument,
  type ResolutionLink,
} from './graph-resolution.js'

export interface GraphDocumentEntry {
  id: string
  source: string
  hash?: string
  ext?: string
  source_revision?: string
  collections?: string[]
  assets?: Array<{ key: string; mime?: string; alt?: string }>
}

interface StoredStructure {
  version?: string
  structured_by?: string
  parser_version?: string
  id_scheme?: string
  nodes?: Array<Record<string, unknown> & { id: string; type: string; title?: string; char_range?: [number, number]; parent?: string | null; children?: string[]; asset_key?: string; target?: string; legacy_id?: string }>
  edges?: Array<{ from: string; to: string; type: string }>
  links?: Array<ResolutionLink & { label?: string }>
}

export interface CollectionGraphNode {
  id: string
  type: string
  title?: string
  doc_id?: string
  source?: string
  ext?: string
  hash?: string
  revision?: string
  parent?: string | null
  children?: string[]
  char_range?: [number, number]
  asset_key?: string
  target?: string
  legacy_id?: string
}

export interface CollectionGraphEdge {
  from: string
  to: string
  type: string
  source?: string
  target?: string
  /** Rule that resolved this edge, for provenance. */
  rule?: string
  /** Imported symbol target for symbol-level import edges. */
  symbol?: string
}

export interface CollectionGraphDocument {
  id: string
  source: string
  ext?: string
  hash?: string
  revision?: string
  structured_by?: string
  parser_version?: string
  assets: Array<{ key: string; mime?: string; alt?: string }>
  links: Array<ResolutionLink & { label?: string; resolved?: string; resolution?: CollectionLinkResolution }>
}

export interface CollectionLinkResolution {
  status: 'resolved' | 'external' | 'unresolved' | 'ambiguous' | 'asset'
  rule: string
  code?: string
  candidates?: string[]
}

export interface GraphDiagnostic extends ResolutionDiagnostic {
  code: string
  document_id: string
  source: string
  link: { kind: string; target: string; syntax?: string; names?: string[] }
  rule: string
  candidates?: string[]
}

export interface CollectionGraph {
  version: '3.0'
  id_scheme: 'stable-v3'
  collection: string
  generated_at: string
  summary: {
    documents: number
    assets: number
    links: number
    nodes: number
    edges: number
    unresolved_links: number
    external_links: number
    diagnostics: number
  }
  documents: Record<string, CollectionGraphDocument>
  nodes: CollectionGraphNode[]
  edges: CollectionGraphEdge[]
  diagnostics: GraphDiagnostic[]
}

export function collectionGraphKey(collection: string): string {
  return `collections/${collection}/graph.json`
}

const SYMBOL_TYPES = new Set(['function', 'class', 'method', 'interface', 'type', 'struct', 'enum', 'const', 'macro', 'module'])

export async function buildCollectionGraph(
  storage: StorageProvider,
  collection: string,
  entries: GraphDocumentEntry[],
  now: Date = new Date(),
): Promise<CollectionGraph> {
  const members = entries.filter((entry) => entry.collections?.includes(collection))
  const lookup = createResolver(members.map((entry) => ({ id: entry.id, source: entry.source, ext: entry.ext, assets: entry.assets })) as ResolutionDocument[])

  const structures = new Map<string, StoredStructure | undefined>()
  // Bounded concurrency: a collection may be thousands of files, and R2 is the slow side.
  let cursor = 0
  const workers = Array.from({ length: Math.min(16, Math.max(1, members.length)) }, async () => {
    while (cursor < members.length) {
      const entry = members[cursor++]
      try {
        const raw = await storage.get(`knowledge/${entry.id}/structure.json`)
        if (raw) structures.set(entry.id, JSON.parse(raw) as StoredStructure)
      } catch { structures.set(entry.id, undefined) }
    }
  })
  await Promise.all(workers)

  const nodes: CollectionGraphNode[] = []
  const edges: CollectionGraphEdge[] = []
  const documents: Record<string, CollectionGraphDocument> = {}
  const externalNodes = new Map<string, string>()
  const diagnostics: GraphDiagnostic[] = []
  const usedExternalIds = new Set<string>()
  let assetsCount = 0
  let unresolved = 0
  let externalLinks = 0
  let linksCount = 0

  for (const entry of members) {
    const structure = structures.get(entry.id)
    const docNodeId = `doc:${entry.id}`
    nodes.push({
      id: docNodeId, type: 'document', title: entry.source, doc_id: entry.id, source: entry.source,
      ...(entry.ext ? { ext: entry.ext } : {}), ...(entry.hash ? { hash: entry.hash } : {}),
      ...(entry.source_revision ? { revision: entry.source_revision } : {}),
    })
    const assets = entry.assets ?? structure?.nodes?.filter((node) => node.type === 'asset').map((node) => ({ key: String(node.asset_key ?? ''), mime: node.mime as string | undefined, alt: node.alt as string | undefined })).filter((asset) => asset.key) ?? []
    assetsCount += assets.length
    const docLinks: CollectionGraphDocument['links'] = []
    const idMap = new Map<string, string>([['doc-root', docNodeId]])
    const assetNodeByKey = new Map<string, string>()
    for (const node of structure?.nodes ?? []) {
      if (node.id === 'doc-root') continue
      const nodeId = `node:${entry.id}:${node.id}`
      idMap.set(node.id, nodeId)
      if (node.type === 'asset' && node.asset_key) assetNodeByKey.set(String(node.asset_key), nodeId)
      nodes.push({
        id: nodeId, type: node.type, title: node.title, doc_id: entry.id, source: entry.source,
        parent: node.parent === 'doc-root' ? docNodeId : node.parent ? `node:${entry.id}:${node.parent}` : null,
        ...(node.children ? { children: node.children.map((child) => `node:${entry.id}:${child}`) } : {}),
        ...(node.char_range ? { char_range: node.char_range } : {}),
        ...(node.asset_key ? { asset_key: node.asset_key } : {}),
        ...(node.target ? { target: node.target } : {}),
        ...(node.legacy_id ? { legacy_id: node.legacy_id } : {}),
      })
      if (node.type === 'asset') {
        edges.push({ from: docNodeId, to: nodeId, type: 'asset', ...(node.asset_key ? { target: `assets/${node.asset_key}` } : {}) })
      }
    }
    for (const edge of structure?.edges ?? []) {
      const from = idMap.get(edge.from) ?? (edge.from === 'doc-root' ? docNodeId : `node:${entry.id}:${edge.from}`)
      const to = idMap.get(edge.to) ?? (edge.to === 'doc-root' ? docNodeId : `node:${entry.id}:${edge.to}`)
      edges.push({ from, to, type: edge.type })
    }
    const seenLinks = new Set<string>()
    const resolutionEntry: ResolutionDocument = { id: entry.id, source: entry.source, ...(entry.ext ? { ext: entry.ext } : {}), assets }
    for (const link of structure?.links ?? []) {
      const key = `${link.kind}:${link.target}`
      if (seenLinks.has(key)) continue
      seenLinks.add(key)
      linksCount += 1
      const outcome = resolveGraphLink(resolutionEntry, link, lookup)
      const sourceNode = link.id && idMap.has(link.id) ? idMap.get(link.id)! : docNodeId
      const resolution: CollectionLinkResolution = {
        status: outcome.status,
        rule: outcome.rule,
        ...(outcome.diagnostic ? { code: outcome.diagnostic.code } : {}),
        ...(outcome.candidates?.length ? { candidates: outcome.candidates } : {}),
      }
      if (outcome.status === 'resolved' && outcome.document) {
        const targetDoc = outcome.document
        const targetNodeId = `doc:${targetDoc.id}`
        edges.push({ from: docNodeId, to: targetNodeId, type: link.kind === 'import' ? 'imports' : 'references', target: link.target, rule: outcome.rule })
        docLinks.push({ ...link, resolved: targetNodeId, resolution })
        // Symbol-level import edges are additive: the document-level edge remains for compatibility.
        const targetStructure = structures.get(targetDoc.id)
        const targetSymbols = (targetStructure?.nodes ?? []).filter((node) => SYMBOL_TYPES.has(node.type) && node.title)
        if (link.kind === 'import') {
          const names = link.names?.length ? link.names : (link.syntax && ['alias', 'use', 'import', 'require'].includes(link.syntax) ? [link.target] : [])
          if (names.length && targetSymbols.length) {
            for (const name of names) {
              const matches = targetSymbols.filter((node) => node.title === name)
              for (const target of matches) {
                edges.push({
                  from: sourceNode, to: `node:${targetDoc.id}:${target.id}`, type: 'imports',
                  target: link.target, symbol: name, rule: outcome.rule,
                })
              }
              if (!matches.length) {
                diagnostics.push({
                  code: 'imported_symbol_not_found', severity: 'warning',
                  message: `imported symbol ${name} was not found in ${targetDoc.source}`,
                  document_id: entry.id, source: entry.source,
                  link: { kind: link.kind, target: link.target, ...(link.syntax ? { syntax: link.syntax } : {}), ...(link.names ? { names: link.names } : {}) },
                  rule: outcome.rule,
                })
              }
            }
          }
        }
      } else if (outcome.status === 'asset') {
        const assetNodeId = outcome.assetKey ? assetNodeByKey.get(outcome.assetKey) : undefined
        docLinks.push({ ...link, ...(assetNodeId ? { resolved: assetNodeId } : {}), resolution })
      } else if (outcome.status === 'external') {
        externalLinks += 1
        const externalId = externalNodeId(`${link.kind}:${link.target}`, externalNodes, nodes, usedExternalIds, link.target)
        edges.push({ from: sourceNode, to: externalId, type: link.kind === 'import' ? 'imports' : 'references', target: link.target, rule: outcome.rule })
        docLinks.push({ ...link, resolution })
      } else {
        unresolved += 1
        const externalId = externalNodeId(`${link.kind}:${link.target}`, externalNodes, nodes, usedExternalIds, link.target)
        edges.push({ from: sourceNode, to: externalId, type: link.kind === 'import' ? 'imports' : 'references', target: link.target, rule: outcome.rule })
        docLinks.push({ ...link, resolution })
        diagnostics.push({
          code: outcome.diagnostic?.code ?? 'link_unresolved',
          severity: outcome.diagnostic?.severity ?? 'warning',
          message: outcome.diagnostic?.message ?? `unresolved link ${link.target}`,
          document_id: entry.id, source: entry.source,
          link: { kind: link.kind, target: link.target, ...(link.syntax ? { syntax: link.syntax } : {}), ...(link.names ? { names: link.names } : {}) },
          rule: outcome.rule,
          ...(outcome.candidates?.length ? { candidates: outcome.candidates } : {}),
        })
      }
    }
    documents[entry.id] = {
      id: entry.id, source: entry.source, ...(entry.ext ? { ext: entry.ext } : {}), ...(entry.hash ? { hash: entry.hash } : {}),
      ...(entry.source_revision ? { revision: entry.source_revision } : {}),
      ...(structure?.structured_by ? { structured_by: structure.structured_by } : {}),
      ...(structure?.parser_version ? { parser_version: structure.parser_version } : {}),
      assets, links: docLinks,
    }
  }

  return {
    version: '3.0', id_scheme: 'stable-v3', collection, generated_at: now.toISOString(),
    summary: {
      documents: members.length, assets: assetsCount, links: linksCount,
      nodes: nodes.length, edges: edges.length, unresolved_links: unresolved,
      external_links: externalLinks, diagnostics: diagnostics.length,
    },
    documents, nodes, edges, diagnostics,
  }
}

function externalNodeId(
  key: string,
  externalNodes: Map<string, string>,
  nodes: CollectionGraphNode[],
  used: Set<string>,
  target: string,
): string {
  const existing = externalNodes.get(key)
  if (existing) return existing
  const id = `external:${stableNodeId('ext', key, used).slice(4)}`
  externalNodes.set(key, id)
  nodes.push({ id, type: 'external', title: target, target })
  return id
}

export async function rebuildCollectionGraph(
  storage: StorageProvider,
  collection: string,
  entries: GraphDocumentEntry[],
): Promise<CollectionGraph> {
  const graph = await buildCollectionGraph(storage, collection, entries)
  await storage.put(collectionGraphKey(collection), JSON.stringify(graph, null, 2))
  return graph
}
