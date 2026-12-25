/**
 * Unified cross-collection knowledge graph builder (#506 Phase 3).
 *
 * Reads each selected collection's documents, runs the DocLang and code-AST
 * adapters into one node/edge schema, resolves links once against all selected
 * members (so imports can cross collection boundaries), and merges nodes/edges
 * while retaining an observation record per collection + adapter.
 */
import { createHash } from 'node:crypto'
import type { StorageProvider } from '@saip/shared'
import type {
  KnowledgeGraph,
  KnowledgeGraphDiagnostic,
  KnowledgeGraphEdge,
  KnowledgeGraphNode,
  KnowledgeGraphObservation,
  KnowledgeGraphLink,
} from '@saip/shared'
import { adaptDocLang, type DocLangAsset } from './doclang-graph.js'
import { adaptAstGraph } from './ast-graph.js'
import { createResolver, resolveGraphLink, type ResolutionDocument } from './graph-resolution.js'
import { stableEdgeId, stableNodeId } from './graph-identity.js'
import { isCodeGraphFile } from './structure-extractor.js'
import type { GraphDocumentEntry } from './collection-graph.js'

export interface UnifiedGraphBuildOptions {
  /** Collections to project; defaults to every collection named by the supplied entries. */
  collections?: string[]
  /** Fixed timestamp for deterministic tests/reruns. */
  now?: Date
}

interface DocContext {
  entry: GraphDocumentEntry
  manifest: Record<string, any>
  structure?: Record<string, any>
  doclang?: string
  assets: DocLangAsset[]
  hash?: string
  ext?: string
  doclangHash?: string
  structureHash?: string
  doclangVersion?: string
}

interface ObservationState {
  observation: KnowledgeGraphObservation
  diagnostics: KnowledgeGraphDiagnostic[]
  nodeIds: Set<string>
  edgeIds: Set<string>
}

const SYMBOL_TYPES = new Set(['function', 'class', 'method', 'interface', 'type', 'struct', 'enum', 'const', 'macro', 'module'])

function observationId(collection: string, docId: string, adapter: 'doclang' | 'code-ast', contentHash: string | undefined, parserVersion: string | undefined): string {
  const content = (contentHash ?? 'nohash').replace(/^sha256:/, '').slice(0, 12)
  const parser = (parserVersion ?? 'noparser').replace(/[^\w.@-]/g, '_').slice(0, 24)
  return `obs:${collection}:${docId}:${adapter}:${content}:${parser}`
}

function externalNodeId(key: string, used: Set<string>): string {
  return `external:${stableNodeId('ext', key, used).slice(4)}`
}

async function readContext(
  storage: StorageProvider,
  entry: GraphDocumentEntry,
): Promise<DocContext> {
  let manifest: Record<string, any> = {}
  try {
    const raw = await storage.get(`knowledge/${entry.id}/manifest.json`)
    if (raw) manifest = JSON.parse(raw)
  } catch { manifest = {} }
  const ext = entry.ext ?? manifest.ext ?? (entry.source.match(/\.[^./]+$/)?.[0]?.toLowerCase() ?? undefined)
  const assets: DocLangAsset[] = (entry.assets ?? (Array.isArray(manifest.assets) ? manifest.assets : []))
    .filter((asset: any) => asset && typeof asset.key === 'string' && asset.key)
    .map((asset: any) => ({
      key: String(asset.key),
      ...(asset.mime ? { mime: String(asset.mime) } : {}),
      ...(asset.alt ? { alt: String(asset.alt) } : {}),
      ...(asset.caption ? { caption: String(asset.caption) } : {}),
    }))
  const doclangKey = typeof manifest.doclang_key === 'string' ? manifest.doclang_key : undefined
  const doclang = doclangKey ? await storage.get(doclangKey) : undefined
  const doclangVersion = doclang ? /<doclang\b[^>]*\bversion="([^"]+)"/i.exec(doclang)?.[1] : undefined
  let structure: Record<string, any> | undefined
  if (isCodeGraphFile(ext, entry.source)) {
    try {
      const raw = await storage.get(`knowledge/${entry.id}/structure.json`)
      if (raw) structure = JSON.parse(raw)
    } catch { structure = undefined }
  }
  return {
    entry, manifest, ...(structure ? { structure } : {}), ...(doclang !== undefined ? { doclang } : {}), assets,
    ...(entry.hash ?? manifest.hash ? { hash: String(entry.hash ?? manifest.hash) } : {}),
    ...(ext ? { ext } : {}),
    ...(doclang !== undefined ? { doclangHash: createHash('sha256').update(doclang).digest('hex') } : {}),
    ...(structure ? { structureHash: createHash('sha256').update(JSON.stringify(structure)).digest('hex') } : {}),
    ...(doclangVersion ? { doclangVersion } : {}),
  }
}

function addNode(
  nodes: Map<string, KnowledgeGraphNode>,
  node: KnowledgeGraphNode,
  observationId: string,
): void {
  const existing = nodes.get(node.id)
  if (!existing) {
    nodes.set(node.id, { ...node, observation_ids: [observationId] })
    return
  }
  if (!existing.observation_ids.includes(observationId)) existing.observation_ids.push(observationId)
  // Fill fields that only one adapter can provide without overwriting stronger information.
  if (existing.parent === undefined && node.parent !== undefined) existing.parent = node.parent
  if (existing.children === undefined && node.children !== undefined) existing.children = node.children
  if (existing.title === undefined && node.title !== undefined) existing.title = node.title
  if (existing.asset_key === undefined && node.asset_key !== undefined) existing.asset_key = node.asset_key
  if (existing.target === undefined && node.target !== undefined) existing.target = node.target
  if (existing.char_range === undefined && node.char_range !== undefined) existing.char_range = node.char_range
  if (existing.legacy_id === undefined && node.legacy_id !== undefined) existing.legacy_id = node.legacy_id
  if (existing.attributes === undefined && node.attributes !== undefined) existing.attributes = node.attributes
  if (existing.children && node.children) {
    for (const child of node.children) if (!existing.children.includes(child)) existing.children.push(child)
  }
}
function addEdge(edges: Map<string, KnowledgeGraphEdge>, edge: KnowledgeGraphEdge, observationId: string): void {
  const existing = edges.get(edge.id)
  if (!existing) {
    edges.set(edge.id, { ...edge, observation_ids: [observationId] })
    return
  }
  if (!existing.observation_ids.includes(observationId)) existing.observation_ids.push(observationId)
  if (existing.target === undefined && edge.target !== undefined) existing.target = edge.target
  if (existing.symbol === undefined && edge.symbol !== undefined) existing.symbol = edge.symbol
  if (existing.rule === undefined && edge.rule !== undefined) existing.rule = edge.rule
}

/**
 * Build a merged graph over the selected collections. Documents in multiple
 * collections appear once with one observation per collection and adapter.
 */
export async function buildUnifiedKnowledgeGraph(
  storage: StorageProvider,
  entries: GraphDocumentEntry[],
  options: UnifiedGraphBuildOptions = {},
): Promise<KnowledgeGraph> {
  const now = options.now ?? new Date()
  const selectedCollections = [...new Set(options.collections ?? entries.flatMap((entry) => entry.collections ?? []))].sort()
  const selected = new Set(selectedCollections)
  const members = entries.filter((entry) => (entry.collections ?? []).some((collection) => selected.has(collection)))
  const contexts = new Map<string, DocContext>()
  let cursor = 0
  const workers = Array.from({ length: Math.min(16, Math.max(1, members.length)) }, async () => {
    while (cursor < members.length) {
      const entry = members[cursor++]
      contexts.set(entry.id, await readContext(storage, entry))
    }
  })
  await Promise.all(workers)

  const resolutionDocuments: ResolutionDocument[] = members.map((entry) => {
    const context = contexts.get(entry.id)!
    return { id: entry.id, source: entry.source, ...(context.ext ? { ext: context.ext } : {}), assets: context.assets }
  })
  const lookup = createResolver(resolutionDocuments)

  const nodeMap = new Map<string, KnowledgeGraphNode>()
  const edgeMap = new Map<string, KnowledgeGraphEdge>()
  const observations: KnowledgeGraphObservation[] = []
  const diagnostics: KnowledgeGraphDiagnostic[] = []
  const usedExternalIds = new Set<string>()

  for (const collection of selectedCollections) {
    const ids = members.filter((entry) => entry.collections?.includes(collection)).map((entry) => entry.id).sort()
    for (const id of ids) {
      const context = contexts.get(id)!
      const { entry } = context
      const docNodeId = `doc:${entry.id}`
      const ext = context.ext ?? entry.ext
      const observationSpecs: Array<{ adapter: 'doclang' | 'code-ast'; parserVersion?: string; contentHash?: string; nodes: any[]; edges: any[]; links: KnowledgeGraphLink[]; diagnostics: any[] }> = []
      if (context.doclang !== undefined) {
        const adapted = adaptDocLang({ id: entry.id, source: entry.source, ...(ext ? { ext } : {}), ...(context.hash ? { hash: context.hash } : {}) }, context.doclang, context.assets)
        observationSpecs.push({ adapter: 'doclang', parserVersion: `doclang@${context.doclangVersion ?? '0.11'}`, contentHash: context.doclangHash, ...adapted })
      }
      if (context.structure && isCodeGraphFile(ext, entry.source)) {
        const adapted = adaptAstGraph({ id: entry.id, source: entry.source, ...(ext ? { ext } : {}), ...(context.hash ? { hash: context.hash } : {}) }, context.structure)
        observationSpecs.push({ adapter: 'code-ast', ...(context.structure.parser_version ? { parserVersion: String(context.structure.parser_version) } : {}), contentHash: context.structureHash, ...adapted })
      }
      for (const spec of observationSpecs) {
        const obsId = observationId(collection, entry.id, spec.adapter, spec.contentHash, spec.parserVersion)
        const state: ObservationState = {
          observation: {
            id: obsId, collection, document_id: entry.id, source: entry.source, adapter: spec.adapter,
            ...(spec.parserVersion ? { parser_version: spec.parserVersion } : {}),
            ...(spec.contentHash ? { content_hash: spec.contentHash } : {}),
            ...(context.hash ? { document_hash: context.hash } : {}),
            observed_at: now.toISOString(), node_ids: [], edge_ids: [], diagnostics: [],
          },
          diagnostics: [], nodeIds: new Set(), edgeIds: new Set(),
        }
        const ensureNode = (node: KnowledgeGraphNode) => { addNode(nodeMap, node, obsId); state.nodeIds.add(node.id) }
        const ensureEdge = (edge: KnowledgeGraphEdge) => { addEdge(edgeMap, edge, obsId); state.edgeIds.add(edge.id) }
        for (const node of spec.nodes) ensureNode({ ...node, observation_ids: [] })
        for (const edge of spec.edges) ensureEdge({ ...edge, observation_ids: [] })
        for (const diagnostic of spec.diagnostics) {
          const full: KnowledgeGraphDiagnostic = {
            ...diagnostic, document_id: entry.id, source: entry.source, collection, adapter: spec.adapter, observation_id: obsId,
          }
          state.diagnostics.push(full); diagnostics.push(full); state.observation.diagnostics.push(full)
        }

        // Resolve every link emitted by this observation against the selected member set.
        for (const link of spec.links) {
          const outcome = resolveGraphLink(
            { id: entry.id, source: entry.source, ...(ext ? { ext } : {}), assets: context.assets },
            { kind: link.kind, target: link.target, ...(link.label ? { label: link.label } : {}), ...(link.names ? { names: link.names } : {}), ...(link.syntax ? { syntax: link.syntax } : {}) },
            lookup,
          )
          const sourceNode = link.id && nodeMap.has(link.id) ? link.id : docNodeId
          const type = link.kind === 'import' ? 'imports' : 'references'
          const addResolutionDiagnostic = (code: string, message: string, severity: 'error' | 'warning' | 'info' = 'warning', candidates?: string[]) => {
            const full: KnowledgeGraphDiagnostic = {
              code, message, severity, document_id: entry.id, source: entry.source, collection, adapter: spec.adapter, observation_id: obsId,
              link: { kind: link.kind, target: link.target, ...(link.syntax ? { syntax: link.syntax } : {}), ...(link.names ? { names: link.names } : {}) },
              rule: outcome.rule, ...(candidates?.length ? { candidates } : {}),
            }
            state.diagnostics.push(full); diagnostics.push(full); state.observation.diagnostics.push(full)
          }
          if (outcome.status === 'resolved' && outcome.document) {
            const targetDocId = `doc:${outcome.document.id}`
            if (!nodeMap.has(targetDocId)) {
              ensureNode({
                id: targetDocId, type: 'document', title: outcome.document.source, doc_id: outcome.document.id, source: outcome.document.source,
                parent: null, children: [], observation_ids: [],
              })
            }
            ensureEdge({ id: stableEdgeId(sourceNode, targetDocId, type), from: sourceNode, to: targetDocId, type, source: entry.source, target: link.target, rule: outcome.rule, observation_ids: [] })
            // Additive symbol-level imports, matching the collection graph contract.
            if (link.kind === 'import' && link.names?.length) {
              const targetStructure = contexts.get(outcome.document.id)?.structure
              const targetNodes: Array<Record<string, any>> = (targetStructure?.nodes ?? []).filter((node: any) => SYMBOL_TYPES.has(node.type) && node.title)
              if (targetNodes.length) {
                for (const name of link.names) {
                  const matches = targetNodes.filter((node) => node.title === name)
                  for (const target of matches) {
                    const targetNodeId = `node:${outcome.document.id}:${target.id}`
                    ensureEdge({
                      id: stableEdgeId(sourceNode, targetNodeId, 'imports', link.target, name), from: sourceNode, to: targetNodeId,
                      type: 'imports', source: entry.source, target: link.target, symbol: name, rule: outcome.rule, observation_ids: [],
                    })
                  }
                  if (!matches.length) addResolutionDiagnostic('imported_symbol_not_found', `imported symbol ${name} was not found in ${outcome.document.source}`)
                }
              }
            }
          } else if (outcome.status === 'asset' && outcome.assetKey) {
            const assetId = `node:${entry.id}:${stableNodeId('asset', `asset:${outcome.assetKey}`)}`
            if (nodeMap.has(assetId)) {
              ensureEdge({ id: stableEdgeId(sourceNode, assetId, 'asset', `assets/${outcome.assetKey}`, 'stored-asset'), from: sourceNode, to: assetId, type: 'asset', source: entry.source, target: `assets/${outcome.assetKey}`, rule: outcome.rule, observation_ids: [] })
            } else {
              addResolutionDiagnostic('asset_not_found', `stored asset ${outcome.assetKey} is not in the unified graph`)
            }
          } else if (outcome.status === 'external') {
            const externalId = externalNodeId(`${link.kind}:${link.target}`, usedExternalIds)
            ensureNode({ id: externalId, type: 'external', title: link.target, doc_id: '', source: link.target, target: link.target, observation_ids: [] })
            ensureEdge({ id: stableEdgeId(sourceNode, externalId, type, link.target), from: sourceNode, to: externalId, type, source: entry.source, target: link.target, rule: outcome.rule, observation_ids: [] })
          } else {
            const code = outcome.diagnostic?.code ?? 'link_unresolved'
            const message = outcome.diagnostic?.message ?? `unresolved link ${link.target}`
            const externalId = externalNodeId(`${link.kind}:${link.target}`, usedExternalIds)
            ensureNode({ id: externalId, type: 'external', title: link.target, doc_id: '', source: link.target, target: link.target, observation_ids: [] })
            ensureEdge({ id: stableEdgeId(sourceNode, externalId, type, link.target), from: sourceNode, to: externalId, type, source: entry.source, target: link.target, rule: outcome.rule, observation_ids: [] })
            addResolutionDiagnostic(code, message, outcome.diagnostic?.severity ?? 'warning', outcome.candidates)
          }
        }
        state.observation.node_ids = [...state.nodeIds].sort()
        state.observation.edge_ids = [...state.edgeIds].sort()
        state.observation.diagnostics = [...state.diagnostics]
        observations.push(state.observation)
      }
    }
  }

  const nodes = [...nodeMap.values()].sort((a, b) => a.id.localeCompare(b.id))
  const edges = [...edgeMap.values()].sort((a, b) => a.id.localeCompare(b.id))
  observations.sort((a, b) => a.id.localeCompare(b.id))
  diagnostics.sort((a, b) => `${a.observation_id}:${a.code}:${a.link?.target ?? ''}`.localeCompare(`${b.observation_id}:${b.code}:${b.link?.target ?? ''}`))
  const uniqueDocuments = new Set(nodes.filter((node) => node.type === 'document').map((node) => node.doc_id)).size
  return {
    version: '3.0', id_scheme: 'stable-v3', kind: 'unified', collections: selectedCollections, generated_at: now.toISOString(),
    summary: {
      collections: selectedCollections.length,
      documents: uniqueDocuments,
      observations: observations.length,
      doclang_observations: observations.filter((o) => o.adapter === 'doclang').length,
      ast_observations: observations.filter((o) => o.adapter === 'code-ast').length,
      nodes: nodes.length,
      edges: edges.length,
      assets: nodes.filter((node) => node.type === 'asset').length,
      diagnostics: diagnostics.length,
    },
    nodes, edges, observations, diagnostics,
  }
}
