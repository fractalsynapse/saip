/**
 * Collection-level knowledge graph index (#487).
 *
 * Per-document structure graphs already record sections/symbols, assets and raw links. This module
 * joins them into one durable index for a knowledge collection: document nodes, their sections /
 * symbols / assets, and cross-document edges for markdown links and code imports resolved against
 * the collection's member paths. Training chunks consult the per-document structure plus its graph
 * context; the collection graph is the map used to reconstruct connected material across chunks.
 */
import { posix } from 'node:path'
import type { StorageProvider } from '@saip/shared'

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
  nodes?: Array<Record<string, unknown> & { id: string; type: string; title?: string; char_range?: [number, number]; parent?: string | null; children?: string[]; asset_key?: string; target?: string }>
  edges?: Array<{ from: string; to: string; type: string }>
  links?: Array<{ kind: string; target: string; label?: string; char_range?: [number, number] }>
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
}

export interface CollectionGraphEdge {
  from: string
  to: string
  type: string
  source?: string
  target?: string
}

export interface CollectionGraphDocument {
  id: string
  source: string
  ext?: string
  hash?: string
  revision?: string
  structured_by?: string
  assets: Array<{ key: string; mime?: string; alt?: string }>
  links: Array<{ kind: string; target: string; label?: string; resolved?: string }>
}

export interface CollectionGraph {
  version: '1.0'
  collection: string
  generated_at: string
  summary: { documents: number; assets: number; links: number; nodes: number; edges: number; unresolved_links: number }
  documents: Record<string, CollectionGraphDocument>
  nodes: CollectionGraphNode[]
  edges: CollectionGraphEdge[]
}

export function collectionGraphKey(collection: string): string {
  return `collections/${collection}/graph.json`
}

const EXTENSIONS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.py', '.rs', '.json', '.md', '.mdx', '.yml', '.yaml', '.toml', '.sh', '.sql', '.css', '.html', '.astro']
const INDEX_FILES = ['index.ts', 'index.tsx', 'index.js', 'index.mjs', '__init__.py', 'README.md']

function resolveSourcePath(docSource: string, target: string): string | undefined {
  const clean = target.split('#')[0].split('?')[0].trim()
  if (!clean || clean.startsWith('http://') || clean.startsWith('https://') || clean.startsWith('mailto:') || clean.startsWith('data:')) return undefined
  if (clean.startsWith('assets/')) return undefined // embedded asset, already linked by the structure graph
  const prefix = docSource.includes('/') ? `${docSource.split('/')[0]}/` : ''
  const baseDir = posix.dirname(docSource)
  if (clean.startsWith('/')) return posix.normalize(`${prefix}${clean.replace(/^\/+/, '')}`)
  return posix.normalize(posix.join(baseDir, clean))
}

function resolveImportSource(docSource: string, target: string): string | undefined {
  const clean = target.trim()
  if (!clean || clean.startsWith('http') || clean.startsWith('node:') || clean.startsWith('@') || (!clean.startsWith('.') && !clean.startsWith('/'))) return undefined
  return resolveSourcePath(docSource, clean)
}

export async function buildCollectionGraph(
  storage: StorageProvider,
  collection: string,
  entries: GraphDocumentEntry[],
  now: Date = new Date(),
): Promise<CollectionGraph> {
  const members = entries.filter((entry) => entry.collections?.includes(collection))
  const bySource = new Map<string, GraphDocumentEntry>()
  for (const entry of members) bySource.set(entry.source, entry)
  const resolveSource = (candidate: string | undefined): GraphDocumentEntry | undefined => {
    if (!candidate) return undefined
    const exact = bySource.get(candidate)
    if (exact) return exact
    for (const suffix of EXTENSIONS.slice(1)) {
      const found = bySource.get(`${candidate}${suffix}`)
      if (found) return found
    }
    for (const index of INDEX_FILES) {
      const found = bySource.get(posix.join(candidate, index))
      if (found) return found
    }
    return undefined
  }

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
  let assetsCount = 0
  let unresolved = 0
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
    for (const node of structure?.nodes ?? []) {
      if (node.id === 'doc-root') continue
      const nodeId = `node:${entry.id}:${node.id}`
      idMap.set(node.id, nodeId)
      nodes.push({
        id: nodeId, type: node.type, title: node.title, doc_id: entry.id, source: entry.source,
        parent: node.parent === 'doc-root' ? docNodeId : node.parent ? `node:${entry.id}:${node.parent}` : null,
        ...(node.children ? { children: node.children.map((child) => `node:${entry.id}:${child}`) } : {}),
        ...(node.char_range ? { char_range: node.char_range } : {}),
        ...(node.asset_key ? { asset_key: node.asset_key } : {}),
        ...(node.target ? { target: node.target } : {}),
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
    for (const link of structure?.links ?? []) {
      const key = `${link.kind}:${link.target}`
      if (seenLinks.has(key)) continue
      seenLinks.add(key)
      linksCount += 1
      const resolved = link.kind === 'import'
        ? resolveSource(resolveImportSource(entry.source, link.target))
        : resolveSource(resolveSourcePath(entry.source, link.target))
      if (resolved) {
        const type = link.kind === 'import' ? 'imports' : 'references'
        edges.push({ from: docNodeId, to: `doc:${resolved.id}`, type, target: link.target })
        docLinks.push({ ...link, resolved: `doc:${resolved.id}` })
      } else {
        unresolved += 1
        const externalId = externalNodes.get(key) ?? `external:${externalNodes.size + 1}`
        if (!externalNodes.has(key)) {
          externalNodes.set(key, externalId)
          nodes.push({ id: externalId, type: 'external', title: link.target, target: link.target })
        }
        edges.push({ from: docNodeId, to: externalId, type: link.kind === 'import' ? 'imports' : 'references', target: link.target })
        docLinks.push({ ...link })
      }
    }
    documents[entry.id] = {
      id: entry.id, source: entry.source, ...(entry.ext ? { ext: entry.ext } : {}), ...(entry.hash ? { hash: entry.hash } : {}),
      ...(entry.source_revision ? { revision: entry.source_revision } : {}),
      ...(structure?.structured_by ? { structured_by: structure.structured_by } : {}),
      assets, links: docLinks,
    }
  }

  return {
    version: '1.0', collection, generated_at: now.toISOString(),
    summary: {
      documents: members.length, assets: assetsCount, links: linksCount,
      nodes: nodes.length, edges: edges.length, unresolved_links: unresolved,
    },
    documents, nodes, edges,
  }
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
