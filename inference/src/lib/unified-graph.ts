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
  KnowledgeEdgeType,
  KnowledgeGraphNode,
  KnowledgeGraphObservation,
  KnowledgeGraphLink,
} from '@saip/shared'
import { adaptDocLang, type DocLangAsset, type DocLangTableProjection } from './doclang-graph.js'
import { adaptAstGraph } from './ast-graph.js'
import { createResolver, resolveGraphLink, type ResolutionDocument, type ResolutionExport } from './graph-resolution.js'
import { canonicalExternalIdentity, stableEdgeId, stableNodeId } from './graph-identity.js'
import { isCodeGraphFile } from './structure-extractor.js'
import { buildModuleIndex } from './module-index.js'
import type { GraphDocumentEntry } from './collection-graph.js'

export interface UnifiedGraphBuildOptions {
  /** Collections to project; defaults to every collection named by the supplied entries. */
  collections?: string[]
  /** Table projection for DocLang documents: compact (default) or expanded row/cell nodes. */
  tableProjection?: DocLangTableProjection
  /** Fixed timestamp for deterministic tests/reruns. */
  now?: Date
  /** Previous materialized graph whose observations can seed adapter reuse (#506). */
  previous?: KnowledgeGraph
  /** Disable adapter reuse (always re-run adapters); mainly for byte-identical verification. */
  reuse?: boolean
  /** Observe actual adapter invocations (tests/metrics). */
  onAdapter?: (event: { adapter: 'doclang' | 'code-ast'; documentId: string }) => void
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
  doclangLoaded?: boolean
  structureLoaded?: boolean
  /** Manifest doclang_sha256/doclang_version disagree with the stored DocLang artifact (#506). */
  doclangManifestMismatch?: boolean
}

interface AdapterFacts {
  parserVersion?: string
  contentHash?: string
  nodes: any[]
  edges: any[]
  links: KnowledgeGraphLink[]
  diagnostics: any[]
}

interface AdapterPlan {
  fingerprintByCollection: Map<string, string>
  facts?: AdapterFacts
  cachedByCollection: Map<string, AdapterFacts & { fingerprint: string }>
}

interface ObservationState {
  observation: KnowledgeGraphObservation
  diagnostics: KnowledgeGraphDiagnostic[]
  nodeIds: Set<string>
  edgeIds: Set<string>
}

const SYMBOL_TYPES = new Set(['function', 'class', 'method', 'interface', 'type', 'struct', 'enum', 'const', 'macro', 'module'])

function sha256(value: string): string { return createHash('sha256').update(value).digest('hex') }

function edgeTypeForLink(link: Pick<KnowledgeGraphLink, 'kind' | 'syntax'>): KnowledgeEdgeType {
  if (link.kind === 'import') return 'imports'
  if (link.kind === 'call') return 'calls'
  if (link.kind === 'citation') return 'cites'
  if (link.kind === 'type') return link.syntax === 'implements' ? 'implements' : link.syntax === 'extends' ? 'extends' : 'references'
  return 'references'
}

/** Bump when the DocLang adapter's emitted nodes/links change so incremental reuse re-runs it. */
const DOCLANG_ADAPTER_VERSION = 'phase3c'

function observationId(collection: string, docId: string, adapter: 'doclang' | 'code-ast', contentHash: string | undefined, parserVersion: string | undefined): string {
  const content = (contentHash ?? 'nohash').replace(/^sha256:/, '').slice(0, 12)
  const parser = (parserVersion ?? 'noparser').replace(/[^\w.@-]/g, '_').slice(0, 24)
  return `obs:${collection}:${docId}:${adapter}:${content}:${parser}`
}

async function readContextBase(storage: StorageProvider, entry: GraphDocumentEntry): Promise<DocContext> {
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
  return {
    entry, manifest, assets,
    ...(entry.hash ?? manifest.hash ? { hash: String(entry.hash ?? manifest.hash) } : {}),
    ...(ext ? { ext } : {}),
  }
}

async function loadDoclang(storage: StorageProvider, context: DocContext): Promise<void> {
  if (context.doclangLoaded) return
  context.doclangLoaded = true
  const key = typeof context.manifest.doclang_key === 'string' ? context.manifest.doclang_key : undefined
  if (!key) return
  const doclang = await storage.get(key)
  if (doclang === undefined) return
  context.doclang = doclang
  context.doclangHash = createHash('sha256').update(doclang).digest('hex')
  const version = /<doclang\b[^>]*\bversion="([^"]+)"/i.exec(doclang)?.[1]
  if (version) context.doclangVersion = version
}

async function loadStructure(storage: StorageProvider, context: DocContext): Promise<void> {
  if (context.structureLoaded) return
  context.structureLoaded = true
  if (!isCodeGraphFile(context.ext, context.entry.source)) return
  try {
    const raw = await storage.get(`knowledge/${context.entry.id}/structure.json`)
    if (raw) context.structure = JSON.parse(raw)
  } catch { context.structure = undefined }
  if (context.structure) context.structureHash = createHash('sha256').update(JSON.stringify(context.structure)).digest('hex')
}

/** Read the complete adapter inputs (non-incremental path). */
async function readContext(storage: StorageProvider, entry: GraphDocumentEntry): Promise<DocContext> {
  const context = await readContextBase(storage, entry)
  const doclangKey = typeof context.manifest.doclang_key === 'string' ? context.manifest.doclang_key : undefined
  if (doclangKey) await loadDoclang(storage, context)
  await loadStructure(storage, context)
  return context
}

function normalizedAssets(context: DocContext): Array<Record<string, string>> {
  return context.assets.map((asset) => ({
    key: asset.key,
    ...(asset.mime ? { mime: asset.mime } : {}),
    ...(asset.alt ? { alt: asset.alt } : {}),
    ...(asset.caption ? { caption: asset.caption } : {}),
  }))
}

function contextFingerprint(adapter: 'doclang' | 'code-ast', collection: string, context: DocContext, contentHash: string | undefined, parserVersion: string | undefined, tableProjection?: DocLangTableProjection): string {
  return sha256(JSON.stringify({
    version: 1, adapter, collection, document_id: context.entry.id, source: context.entry.source,
    ...(context.ext ? { ext: context.ext } : {}),
    ...(context.hash ? { document_hash: context.hash } : {}),
    ...(contentHash ? { content_hash: contentHash } : {}),
    ...(parserVersion ? { parser_version: parserVersion } : {}),
    ...(adapter === 'doclang' ? { assets: normalizedAssets(context), table_projection: tableProjection ?? 'compact' } : {}),
  }))
}

function previousObservationKey(collection: string, docId: string, adapter: 'doclang' | 'code-ast'): string {
  return `${collection}|${docId}|${adapter}`
}

/** Reuse an unchanged observation without invoking its adapter: own nodes/edges + raw links are sufficient. */
function cachedAdapterFacts(previous: KnowledgeGraph, observation: KnowledgeGraphObservation, context: DocContext): AdapterFacts & { fingerprint: string } | undefined {
  if (!observation.fingerprint || !Array.isArray(observation.links)) return undefined
  const docId = context.entry.id
  const ownDocNode = `doc:${docId}`
  const ownNodePrefix = `node:${docId}:`
  const nodeIds = new Set(observation.node_ids)
  const nodes = previous.nodes
    .filter((node) => nodeIds.has(node.id) && node.observation_ids.includes(observation.id) && node.type !== 'external'
      && (node.id === ownDocNode || node.id.startsWith(ownNodePrefix)))
    .map((node) => ({ ...node, observation_ids: [] as string[] }))
  const edgeIds = new Set(observation.edge_ids)
  const edges = previous.edges
    .filter((edge) => edgeIds.has(edge.id) && edge.observation_ids.includes(observation.id) && !(edge as any).rule)
    .map((edge) => ({ ...edge, observation_ids: [] as string[] }))
  const diagnostics = previous.diagnostics.filter((diagnostic) => diagnostic.observation_id === observation.id && !diagnostic.link)
  return {
    ...(observation.parser_version ? { parserVersion: observation.parser_version } : {}),
    ...(observation.content_hash ? { contentHash: observation.content_hash } : {}),
    nodes, edges, links: observation.links, diagnostics, fingerprint: observation.fingerprint,
  }
}

function addNode(
  nodes: Map<string, KnowledgeGraphNode>,
  node: KnowledgeGraphNode,
  observationId: string,
): void {
  const existing = nodes.get(node.id)
  if (!existing) {
    nodes.set(node.id, { ...node, observation_ids: [observationId], confidence: node.confidence ?? 1 })
    return
  }
  if (!existing.observation_ids.includes(observationId)) existing.observation_ids.push(observationId)
  if (existing.confidence === undefined) existing.confidence = node.confidence ?? 1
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
    edges.set(edge.id, { ...edge, observation_ids: [observationId], confidence: edge.confidence ?? 1, resolution: edge.resolution ?? 'declared' })
    return
  }
  if (!existing.observation_ids.includes(observationId)) existing.observation_ids.push(observationId)
  if (existing.confidence === undefined) existing.confidence = edge.confidence ?? 1
  if (existing.resolution === undefined) existing.resolution = edge.resolution ?? 'declared'
  if (existing.target === undefined && edge.target !== undefined) existing.target = edge.target
  if (existing.symbol === undefined && edge.symbol !== undefined) existing.symbol = edge.symbol
  if (existing.rule === undefined && edge.rule !== undefined) existing.rule = edge.rule
}

/**
 * Build the module export table for a code document. New structures persist
 * explicit export facts; older structures fall back to top-level symbols and
 * the `syntax: export` links already retained for re-exports.
 */
function resolutionExports(structure: any, docId: string): ResolutionExport[] | undefined {
  if (Array.isArray(structure?.exports)) {
    return structure.exports
      .filter((fact: any) => typeof fact?.name === 'string' && ['symbol', 'reexport', 'star', 'namespace'].includes(fact.kind))
      .map((fact: any) => ({
        name: fact.name, kind: fact.kind,
        ...(typeof fact.imported === 'string' ? { imported: fact.imported } : {}),
        ...(typeof fact.module === 'string' ? { module: fact.module } : {}),
        ...(typeof fact.node_id === 'string' ? { node_id: `node:${docId}:${fact.node_id}` } : {}),
      }))
  }
  const links = Array.isArray(structure?.links)
    ? structure.links.filter((link: any) => link?.syntax === 'export' && typeof link.target === 'string')
    : []
  const topLevelSymbols = Array.isArray(structure?.nodes)
    ? structure.nodes.filter((node: any) => SYMBOL_TYPES.has(node.type) && typeof node.title === 'string' && node.title && node.parent === 'doc-root')
    : []
  if (!links.length && !topLevelSymbols.length) return undefined
  const facts: ResolutionExport[] = []
  for (const node of topLevelSymbols) {
    facts.push({ name: node.title, kind: 'symbol', imported: node.title, node_id: `node:${docId}:${node.id}` })
  }
  for (const link of links) {
    const names = Array.isArray(link.names) ? link.names.filter((name: unknown): name is string => typeof name === 'string' && name.length > 0) : []
    if (names.length) {
      for (const name of names) facts.push({ name, kind: 'reexport', imported: name, module: link.target })
    } else {
      facts.push({ name: '*', kind: 'star', module: link.target })
    }
  }
  return facts.length ? facts : undefined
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
  const tableProjection: DocLangTableProjection = options.tableProjection === 'expanded' ? 'expanded' : 'compact'
  const selectedCollections = [...new Set(options.collections ?? entries.flatMap((entry) => entry.collections ?? []))].sort()
  const selected = new Set(selectedCollections)
  const members = entries.filter((entry) => (entry.collections ?? []).some((collection) => selected.has(collection)))
  const contexts = new Map<string, DocContext>()
  const previous = options.previous
  const reuse = Boolean(previous) && options.reuse !== false
  await Promise.all(members.map(async (entry) => {
    const context = await readContextBase(storage, entry)
    if (context.manifest.doclang_key) {
      // Always read the stored artifact so manifest identity can be checked against it. A stale
      // manifest must not license skipping the DocLang adapter (#506).
      await loadDoclang(storage, context)
      const manifestHash = typeof context.manifest.doclang_sha256 === 'string'
        ? String(context.manifest.doclang_sha256).replace(/^sha256:/, '') : undefined
      const manifestVersion = typeof context.manifest.doclang_version === 'string' ? String(context.manifest.doclang_version) : undefined
      if ((manifestHash !== undefined && manifestHash !== context.doclangHash)
        || (manifestVersion !== undefined && manifestVersion !== context.doclangVersion)) {
        context.doclangManifestMismatch = true
      }
    }
    await loadStructure(storage, context)
    contexts.set(entry.id, context)
  }))

  const resolutionDocuments: ResolutionDocument[] = members.map((entry) => {
    const context = contexts.get(entry.id)!
    const structureParentTypes = new Map<string, string>((context.structure?.nodes ?? []).map((node: any) => [String(node.id), String(node.type)]))
    const symbols = context.structure && isCodeGraphFile(context.ext, entry.source)
      ? (context.structure.nodes ?? [])
        .filter((node: any) => SYMBOL_TYPES.has(node.type) && node.title)
        .map((node: any) => {
          const parentType = node.parent && node.parent !== 'doc-root' ? structureParentTypes.get(String(node.parent)) : undefined
          return {
            name: String(node.title), kind: String(node.type), node_id: `node:${entry.id}:${String(node.id)}`,
            ...(parentType ? { parent_kind: parentType } : {}),
            ...(typeof node.return_type === 'string' ? { return_type: node.return_type } : {}),
            ...(Array.isArray(node.char_range) && node.char_range.length === 2 ? { char_range: node.char_range as [number, number] } : {}),
          }
        })
      : []
    const bindings = Array.isArray(context.structure?.bindings) ? context.structure!.bindings : []
    const variables = Array.isArray(context.structure?.variables) ? context.structure!.variables : []
    const members = Array.isArray(context.structure?.members)
      ? context.structure!.members
        .filter((member: any) => typeof member?.owner_id === 'string' && typeof member.name === 'string' && (member.kind === 'method' || member.kind === 'property'))
        .map((member: any) => ({
          owner_id: `node:${entry.id}:${String(member.owner_id)}`, name: String(member.name), kind: member.kind,
          ...(member.static === true ? { static: true } : {}),
          ...(typeof member.return_type === 'string' ? { return_type: member.return_type } : {}),
          ...(typeof member.value_type === 'string' ? { value_type: member.value_type } : {}),
          ...(typeof member.node_id === 'string' ? { node_id: `node:${entry.id}:${String(member.node_id)}` } : {}),
        }))
      : []
    const heritage = Array.isArray(context.structure?.heritage)
      ? context.structure!.heritage
        .filter((fact: any) => typeof fact?.owner_id === 'string' && (fact.kind === 'extends' || fact.kind === 'implements') && typeof fact.target === 'string' && fact.target)
        .map((fact: any) => ({
          owner_id: `node:${entry.id}:${String(fact.owner_id)}`, kind: fact.kind, target: String(fact.target),
          ...(typeof fact.qualifier === 'string' ? { qualifier: fact.qualifier } : {}),
        }))
      : []
    const ext = (context.ext ?? entry.ext ?? '').toLowerCase()
    const isTypeScriptLike = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)
    const exports = context.structure && isCodeGraphFile(context.ext, entry.source) && isTypeScriptLike
      ? resolutionExports(context.structure, entry.id)
      : undefined
    return {
      id: entry.id, source: entry.source, ...(context.ext ? { ext: context.ext } : {}), assets: context.assets,
      ...(symbols.length ? { symbols } : {}),
      ...(bindings.length ? { bindings } : {}),
      ...(variables.length ? { variables } : {}),
      ...(members.length ? { members } : {}),
      ...(heritage.length ? { heritage } : {}),
      ...(exports !== undefined ? { exports } : {}),
    }
  })
  const moduleIndex = await buildModuleIndex(storage, members)
  const lookup = createResolver(resolutionDocuments, moduleIndex)
  const resolutionDocumentById = new Map(resolutionDocuments.map((document) => [document.id, document]))

  const previousObservations = new Map<string, KnowledgeGraphObservation>()
  if (reuse && previous) {
    for (const observation of previous.observations) {
      previousObservations.set(previousObservationKey(observation.collection, observation.document_id, observation.adapter), observation)
    }
  }

  const plans = new Map<string, { doclang?: AdapterPlan; ast?: AdapterPlan }>()
  for (const entry of members) {
    const context = contexts.get(entry.id)!
    const docCollections = selectedCollections.filter((collection) => entry.collections?.includes(collection))
    const plan: { doclang?: AdapterPlan; ast?: AdapterPlan } = {}
    const doclangCandidate = context.doclang !== undefined
    if (context.manifest.doclang_key && doclangCandidate) {
      const fingerprintByCollection = new Map<string, string>()
      const cachedByCollection = new Map<string, AdapterFacts & { fingerprint: string }>()
      let needsAdapt = !reuse || context.doclangManifestMismatch === true
      for (const collection of docCollections) {
        const fingerprint = contextFingerprint('doclang', collection, context, context.doclangHash, `doclang@${context.doclangVersion ?? '0.11'}+${DOCLANG_ADAPTER_VERSION}`, tableProjection)
        fingerprintByCollection.set(collection, fingerprint)
        const prior = previousObservations.get(previousObservationKey(collection, entry.id, 'doclang'))
        const cached = reuse && previous && prior ? cachedAdapterFacts(previous, prior, context) : undefined
        if (cached && cached.fingerprint === fingerprint) cachedByCollection.set(collection, cached)
        else needsAdapt = true
      }
      if (needsAdapt) {
        await loadDoclang(storage, context)
        if (context.doclang !== undefined) {
          const parserVersion = `doclang@${context.doclangVersion ?? '0.11'}+${DOCLANG_ADAPTER_VERSION}`
          for (const collection of docCollections) fingerprintByCollection.set(collection, contextFingerprint('doclang', collection, context, context.doclangHash, parserVersion, tableProjection))
          options.onAdapter?.({ adapter: 'doclang', documentId: entry.id })
          const adapted = adaptDocLang({ id: entry.id, source: entry.source, ...(context.ext ? { ext: context.ext } : {}), ...(context.hash ? { hash: context.hash } : {}) }, context.doclang, context.assets, { tableProjection })
          plan.doclang = { fingerprintByCollection, facts: { ...adapted, parserVersion, contentHash: context.doclangHash }, cachedByCollection: new Map() }
        }
      } else {
        plan.doclang = { fingerprintByCollection, cachedByCollection }
      }
    }
    if (context.structure && isCodeGraphFile(context.ext, entry.source)) {
      const parserVersion = context.structure.parser_version ? String(context.structure.parser_version) : undefined
      const fingerprintByCollection = new Map<string, string>()
      const cachedByCollection = new Map<string, AdapterFacts & { fingerprint: string }>()
      let needsAdapt = !reuse
      for (const collection of docCollections) {
        const fingerprint = contextFingerprint('code-ast', collection, context, context.structureHash, parserVersion)
        fingerprintByCollection.set(collection, fingerprint)
        const prior = previousObservations.get(previousObservationKey(collection, entry.id, 'code-ast'))
        const cached = reuse && previous && prior ? cachedAdapterFacts(previous, prior, context) : undefined
        if (cached && cached.fingerprint === fingerprint) cachedByCollection.set(collection, cached)
        else needsAdapt = true
      }
      if (needsAdapt) {
        options.onAdapter?.({ adapter: 'code-ast', documentId: entry.id })
        const adapted = adaptAstGraph({ id: entry.id, source: entry.source, ...(context.ext ? { ext: context.ext } : {}), ...(context.hash ? { hash: context.hash } : {}) }, context.structure)
        plan.ast = { fingerprintByCollection, facts: { ...adapted, ...(parserVersion ? { parserVersion } : {}), contentHash: context.structureHash }, cachedByCollection: new Map() }
      } else {
        plan.ast = { fingerprintByCollection, cachedByCollection }
      }
    }
    plans.set(entry.id, plan)
  }

  const nodeMap = new Map<string, KnowledgeGraphNode>()
  const edgeMap = new Map<string, KnowledgeGraphEdge>()
  const observations: KnowledgeGraphObservation[] = []
  const diagnostics: KnowledgeGraphDiagnostic[] = []

  for (const collection of selectedCollections) {
    const ids = members.filter((entry) => entry.collections?.includes(collection)).map((entry) => entry.id).sort()
    for (const id of ids) {
      const context = contexts.get(id)!
      const { entry } = context
      const docNodeId = `doc:${entry.id}`
      const ext = context.ext ?? entry.ext
      const observationSpecs: Array<{ adapter: 'doclang' | 'code-ast'; parserVersion?: string; contentHash?: string; nodes: any[]; edges: any[]; links: KnowledgeGraphLink[]; diagnostics: any[]; fingerprint?: string }> = []
      const plan = plans.get(id)!
      for (const adapter of ['doclang', 'code-ast'] as const) {
        const adapterPlan = adapter === 'doclang' ? plan.doclang : plan.ast
        if (!adapterPlan) continue
        const facts = adapterPlan.cachedByCollection.get(collection) ?? adapterPlan.facts
        if (!facts) continue
        observationSpecs.push({
          adapter,
          ...(facts.parserVersion ? { parserVersion: facts.parserVersion } : {}),
          ...(facts.contentHash ? { contentHash: facts.contentHash } : {}),
          nodes: facts.nodes, edges: facts.edges, links: facts.links, diagnostics: facts.diagnostics,
          ...(adapterPlan.fingerprintByCollection.get(collection) ? { fingerprint: adapterPlan.fingerprintByCollection.get(collection) } : {}),
        })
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
            links: spec.links,
            ...(spec.fingerprint ? { fingerprint: spec.fingerprint } : {}),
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
            resolutionDocumentById.get(entry.id) ?? { id: entry.id, source: entry.source, ...(ext ? { ext } : {}), assets: context.assets },
            { kind: link.kind, target: link.target, ...(link.label ? { label: link.label } : {}), ...(link.names ? { names: link.names } : {}), ...(link.syntax ? { syntax: link.syntax } : {}), ...(link.member ? { member: true } : {}), ...(link.candidates?.length ? { candidates: link.candidates } : {}), ...(link.char_range ? { char_range: link.char_range } : {}) },
            lookup,
          )
          const sourceNode = link.id && nodeMap.has(link.id) ? link.id : docNodeId
          const evidenceRange = link.char_range ?? nodeMap.get(sourceNode)?.char_range
          const type = edgeTypeForLink(link)
          const resolutionStatus = outcome.status
          const confidence = resolutionStatus === 'resolved'
            ? (outcome.rule.endsWith('-symbol') ? 0.8 : 1)
            : resolutionStatus === 'external' || resolutionStatus === 'asset' ? 1
              : resolutionStatus === 'ambiguous' ? 0.5 : 0.2
          const linkEdgeFields = { confidence, resolution: resolutionStatus }
          const addResolutionDiagnostic = (
            code: string,
            message: string,
            severity: 'error' | 'warning' | 'info' = 'warning',
            candidates?: string[],
            resolutionOverride?: 'unresolved' | 'ambiguous',
          ) => {
            const resolution = resolutionOverride
              ?? (resolutionStatus === 'unresolved' || resolutionStatus === 'ambiguous' ? resolutionStatus : undefined)
            const full: KnowledgeGraphDiagnostic = {
              code, message, severity, document_id: entry.id, source: entry.source, collection, adapter: spec.adapter, observation_id: obsId,
              source_node: sourceNode,
              ...(evidenceRange ? { char_range: evidenceRange } : {}),
              ...(resolution ? { resolution } : {}),
              link: {
                kind: link.kind, target: link.target,
                ...(link.label ? { label: link.label } : {}),
                ...(link.syntax ? { syntax: link.syntax } : {}),
                ...(link.names ? { names: link.names } : {}),
                ...(link.id ? { id: link.id } : {}),
                ...(link.candidates?.length ? { candidates: link.candidates } : {}),
                ...(link.char_range ? { char_range: link.char_range } : {}),
              },
              rule: outcome.rule, ...(candidates?.length ? { candidates } : {}),
            }
            state.diagnostics.push(full); diagnostics.push(full); state.observation.diagnostics.push(full)
          }
          if (outcome.status === 'resolved' && outcome.nodeId) {
            const targetNode = nodeMap.get(outcome.nodeId)
            const targetIsFormula = targetNode?.type === 'formula'
            if (targetNode && targetIsFormula) {
              ensureEdge({ id: stableEdgeId(sourceNode, outcome.nodeId, type, link.target, link.label), from: sourceNode, to: outcome.nodeId, type, source: entry.source, target: link.target, ...(link.label ? { symbol: link.label } : {}), rule: outcome.rule, observation_ids: [], ...linkEdgeFields })
            } else {
              addResolutionDiagnostic('equation_target_missing', `equation target node ${outcome.nodeId} is not a formula in the unified graph`, 'warning', undefined, 'unresolved')
            }
          } else if (outcome.status === 'resolved' && outcome.document) {
            const targetDocId = `doc:${outcome.document.id}`
            if (!nodeMap.has(targetDocId)) {
              ensureNode({
                id: targetDocId, type: 'document', title: outcome.document.source, doc_id: outcome.document.id, source: outcome.document.source,
                parent: null, children: [], observation_ids: [],
              })
            }
            ensureEdge({ id: stableEdgeId(sourceNode, targetDocId, type), from: sourceNode, to: targetDocId, type, source: entry.source, target: link.target, rule: outcome.rule, observation_ids: [], ...linkEdgeFields })
            // Additive symbol-level imports, matching the collection graph contract.
            if (link.kind === 'import' && link.names?.length) {
              if (outcome.exports !== undefined) {
                for (const name of link.names) {
                  const targets = outcome.exports.filter((target) => target.name === name)
                  for (const target of targets) {
                    if (!target.symbolId) continue
                    ensureEdge({
                      id: stableEdgeId(sourceNode, target.symbolId, 'imports', link.target, name), from: sourceNode, to: target.symbolId,
                      type: 'imports', source: entry.source, target: link.target, symbol: name, rule: outcome.rule, observation_ids: [], ...linkEdgeFields,
                    })
                  }
                  if (!targets.length) {
                    const failure = outcome.exportFailures?.find((item) => item.name === name)
                    if (failure) {
                      addResolutionDiagnostic(failure.code, failure.message, 'warning', failure.candidates, failure.resolution)
                    } else {
                      addResolutionDiagnostic('imported_symbol_not_found', `imported symbol ${name} was not found in ${outcome.document.source}`, 'warning', undefined, 'unresolved')
                    }
                  }
                }
              } else {
                const targetStructure = contexts.get(outcome.document.id)?.structure
                const targetNodes: Array<Record<string, any>> = (targetStructure?.nodes ?? []).filter((node: any) => SYMBOL_TYPES.has(node.type) && node.title)
                if (targetNodes.length) {
                  for (const name of link.names) {
                    const matches = targetNodes.filter((node) => node.title === name)
                    for (const target of matches) {
                      const targetNodeId = `node:${outcome.document.id}:${target.id}`
                      ensureEdge({
                        id: stableEdgeId(sourceNode, targetNodeId, 'imports', link.target, name), from: sourceNode, to: targetNodeId,
                        type: 'imports', source: entry.source, target: link.target, symbol: name, rule: outcome.rule, observation_ids: [], ...linkEdgeFields,
                      })
                    }
                    if (!matches.length) addResolutionDiagnostic('imported_symbol_not_found', `imported symbol ${name} was not found in ${outcome.document.source}`, 'warning', undefined, 'unresolved')
                  }
                }
              }
            }
            if ((link.kind === 'call' || link.kind === 'type') && outcome.symbolId) {
              const type = edgeTypeForLink(link)
              ensureEdge({
                id: stableEdgeId(sourceNode, outcome.symbolId, type, link.target, outcome.symbol), from: sourceNode, to: outcome.symbolId,
                type, source: entry.source, target: link.target, ...(outcome.symbol ? { symbol: outcome.symbol } : {}), rule: outcome.rule, observation_ids: [], ...linkEdgeFields,
              })
            }
          } else if (outcome.status === 'asset' && outcome.assetKey) {
            const assetId = `node:${entry.id}:${stableNodeId('asset', `asset:${outcome.assetKey}`)}`
            if (nodeMap.has(assetId)) {
              ensureEdge({ id: stableEdgeId(sourceNode, assetId, 'asset', `assets/${outcome.assetKey}`, 'stored-asset'), from: sourceNode, to: assetId, type: 'asset', source: entry.source, target: `assets/${outcome.assetKey}`, rule: outcome.rule, observation_ids: [], ...linkEdgeFields })
            } else {
              addResolutionDiagnostic('asset_not_found', `stored asset ${outcome.assetKey} is not in the unified graph`)
            }
          } else if (outcome.status === 'external') {
            const external = canonicalExternalIdentity(outcome.rule, link.target)
            ensureNode({
              id: external.id, type: 'external', title: link.target, doc_id: '', source: link.target, target: link.target,
              attributes: { external_scheme: external.scheme }, observation_ids: [],
            })
            ensureEdge({ id: stableEdgeId(sourceNode, external.id, type, link.target), from: sourceNode, to: external.id, type, source: entry.source, target: link.target, rule: outcome.rule, observation_ids: [], ...linkEdgeFields })
          } else {
            const code = outcome.diagnostic?.code ?? 'link_unresolved'
            const message = outcome.diagnostic?.message ?? `unresolved link ${link.target}`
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
