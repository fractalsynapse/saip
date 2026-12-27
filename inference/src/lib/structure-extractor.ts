import { extractCodeStructure, type CodeComment, type ImportBinding, type LocalVariableType } from './code-structure-extractor.js'
import { extensionOfSource, stableNodeId } from './graph-identity.js'

/**
 * Structure extraction for knowledge documents (#376 Phase 1a).
 *
 * Extracts heading hierarchy from processed text and emits a JSON structure sidecar
 * at `knowledge/<id>/structure.json`. The structure graph enables strategy-aligned chunking
 * (Phase 0c) and relational assembly (Phase 3a) by providing semantic boundaries beyond
 * paragraph breaks.
 *
 * Design principles:
 * - Derived, never authoritative: recomputable from source bytes; parser change destroys nothing (#198 lesson)
 * - Versioned by parser identity: `structured_by` + version so stale graphs are detectable
 * - Optional: strategies fall back to flat chunking when structure is absent
 *
 * This module provides the basic heading extractor. Phase 1b adds full markdown heading
 * parsing with edges. Phase 4a adds tree-sitter code symbol extraction.
 */

/** A node in the document structure graph. */
export interface StructureNode {
  /** Unique identifier within this document's structure graph. */
  id: string
  /** Node type. Sections/symbols drive chunking; assets and references link reconstruction state. */
  type: 'document' | 'heading' | 'paragraph' | 'table' | 'formula' | 'figure' | 'page' | 'function' | 'class' | 'method' | 'interface' | 'type' | 'struct' | 'enum' | 'const' | 'macro' | 'module' | 'asset' | 'reference'
  /** Heading depth (1-6 for markdown). Undefined for document-level nodes. */
  depth?: number
  /** Heading/symbol/reference title. Undefined for document-level nodes. */
  title?: string
  /** Character range [start, end) within the processed text that this node covers. */
  char_range: [number, number]
  /** ID of the parent node, or null for the root. */
  parent: string | null
  /** IDs of child nodes, in document order. */
  children: string[]
  /** Asset metadata for image nodes. */
  asset_key?: string
  mime?: string
  alt?: string
  /** Outbound reference target for reference nodes. */
  target?: string
  /** 1-based page number for page-provenance nodes. */
  page?: number
  /** Table shape for table nodes. */
  rows?: number
  columns?: number
  /** Figure caption text associated with an asset node. */
  caption?: string
  /** Raw LaTeX body for formula nodes. */
  formula?: string
  /** Paragraph text for paragraph nodes. */
  text?: string
  /** Original id from a legacy structure entry when this node was rebuilt (#506). */
  legacy_id?: string
  /** Declared return type for callable symbols (#563). */
  return_type?: string
}

/** An edge in the document structure graph representing a relationship between nodes. */
export interface StructureEdge {
  /** Source node ID. */
  from: string
  /** Target node ID. */
  to: string
  /** Relationship type: hierarchy, cross-reference, import, asset ownership, or citation. */
  type: 'contains' | 'references' | 'imports' | 'asset' | 'cites' | 'previous' | 'next'
}

/** A link parsed from processed content, retained for collection-level graph resolution. */
export interface StructureLink {
  kind: 'markdown' | 'image' | 'import' | 'reference' | 'url' | 'call' | 'type'
  target: string
  char_range?: [number, number]
  label?: string
  /** Stable id of the reference node that carries this link, when one exists (#506). */
  id?: string
  /** Imported names retained for symbol-level resolution (#506). */
  names?: string[]
  /** Import syntax that produced the link (import/export/require/source/use/alias). */
  syntax?: string
  /** True for a member-access call whose receiver expression has no simple path (#549). */
  member?: boolean
}

/** A module export fact retained for the module/export index (#547). */
export interface StructureExport {
  /** Exported name, or '*' for a star re-export. */
  name: string
  /** Direct/local symbol, named re-export, star or namespace re-export. */
  kind: 'symbol' | 'reexport' | 'star' | 'namespace'
  /** Original/local symbol name for symbol/reexport facts. */
  imported?: string
  /** Module specifier for re-export facts. */
  module?: string
  /** Structure node id for direct symbol exports. */
  node_id?: string
}

/** A member fact persisted for type-aware receiver resolution (#549). */
export interface StructureMember {
  /** Structure node id of the owning class, interface or object value. */
  owner_id: string
  /** Member name. */
  name: string
  /** Member kind. */
  kind: 'method' | 'property'
  /** Whether the member is static. */
  static?: boolean
  /** Return type for methods/callable properties. */
  return_type?: string
  /** Value/field type for properties and intermediate chain members. */
  value_type?: string
  /** Structure node id of the member symbol target when one exists. */
  node_id?: string
}

/** An inheritance/implementation fact persisted for member resolution (#549). */
export interface StructureHeritage {
  /** Structure node id of the declaring class/interface. */
  owner_id: string
  /** Relationship kind. */
  kind: 'extends' | 'implements'
  /** Target type name. */
  target: string
  /** Optional qualifier before the target type name. */
  qualifier?: string
}

/** The structure sidecar artifact written to knowledge/<id>/structure.json. */
export interface StructureGraph {
  /** Schema version for forward compatibility. */
  version: string
  /** Identity scheme used by node ids. */
  id_scheme?: 'stable-v3'
  /** Parser identity that produced this structure. Includes version for staleness detection. */
  structured_by: string
  /** Full parser/grammar identity when the parser exposes one (#506). */
  parser_version?: string
  /** AST diagnostics retained so malformed source is visible in stored structure (#506). */
  diagnostics?: { has_error: boolean; error_nodes: number }
  /** Ordered list of nodes. First node is always the document root. */
  nodes: StructureNode[]
  /** Explicit edges between nodes. */
  edges: StructureEdge[]
  /** Parsed links (cross-document references, imports, image references). */
  links?: StructureLink[]
  /** Local import/module bindings used to narrow qualified symbol resolution (#506). */
  bindings?: ImportBinding[]
  /** Simple local-variable receiver types used for qualified resolution (#506). */
  variables?: LocalVariableType[]
  /** Normalized AST comments from the code extractor (#506). */
  comments?: CodeComment[]
  /** Module export facts for TypeScript/JavaScript code (#547). */
  exports?: StructureExport[]
  /** Member facts for type-aware receiver resolution (#549). */
  members?: StructureMember[]
  /** Heritage facts for type-aware member resolution (#549). */
  heritage?: StructureHeritage[]
}

/**
 * Extract heading structure from markdown text.
 * Identifies ATX-style headings (# through ######) and builds a parent-child hierarchy
 * based on depth. Each heading node covers the text from its own line to the start of
 * the next heading of equal or lesser depth (or end of document).
 */
export function extractMarkdownStructure(text: string): StructureGraph {
  const nodes: StructureNode[] = []
  const headingRegex = /^(#{1,6})\s+(.+)$/gm

  // Collect all headings with their positions
  const headings: Array<{ depth: number; title: string; start: number; lineEnd: number }> = []
  let match: RegExpExecArray | null
  while ((match = headingRegex.exec(text)) !== null) {
    const depth = match[1].length
    const title = match[2].trim()
    const start = match.index
    const lineEnd = start + match[0].length
    headings.push({ depth, title, start, lineEnd })
  }

  // Build the document root node covering the entire text
  const docId = 'doc-root'
  const docNode: StructureNode = {
    id: docId,
    type: 'document',
    char_range: [0, text.length],
    parent: null,
    children: [],
  }
  nodes.push(docNode)

  if (headings.length === 0) {
    // No headings found — return minimal structure with just the document node
    return { version: '3.0', id_scheme: 'stable-v3', structured_by: 'heading-extractor@1.0.0', nodes, edges: [] }
  }

  // Create heading nodes and assign character ranges
  const headingNodes: StructureNode[] = []
  const usedHeadingIds = new Set<string>()
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i]
    const id = stableNodeId('h', `heading:${h.depth}:${h.title}`, usedHeadingIds)
    // Range extends from heading start to the next heading's start (or end of text)
    const end = i + 1 < headings.length ? headings[i + 1].start : text.length
    headingNodes.push({
      id,
      type: 'heading',
      depth: h.depth,
      title: h.title,
      char_range: [h.start, end],
      parent: null, // assigned below
      children: [],
    })
  }

  // Build parent-child relationships using a stack-based approach
  // A heading's parent is the most recent heading with a strictly lower depth
  const stack: StructureNode[] = [docNode] // stack of ancestors, root is always at bottom
  for (const node of headingNodes) {
    // Pop stack until we find a node with depth < current node's depth
    while (stack.length > 1 && (stack[stack.length - 1].depth ?? 0) >= (node.depth ?? 0)) {
      stack.pop()
    }
    const parent = stack[stack.length - 1]
    node.parent = parent.id
    parent.children.push(node.id)
    stack.push(node)
  }

  nodes.push(...headingNodes)

  // Build explicit edges from parent-child relationships
  const edges: StructureEdge[] = []
  for (const node of [...nodes]) {
    for (const childId of node.children) {
      edges.push({ from: node.id, to: childId, type: 'contains' })
    }
  }

  return { version: '3.0', id_scheme: 'stable-v3', structured_by: 'heading-extractor@1.0.0', nodes, edges }
}

const CODE_GRAPH_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.py', '.ex', '.exs', '.rs', '.sh', '.bash', '.go', '.java', '.rb'])

/** Whether a document extension/source should be rebuilt through the code structure path. */
export function isCodeGraphFile(ext: string | undefined, source?: string): boolean {
  return CODE_GRAPH_EXTS.has(String(ext ?? (source ? extensionOfSource(source) : '')).toLowerCase())
}

/** Code files get symbol nodes and import reference nodes (not just a document root). */
export function extractCodeGraph(text: string, ext: string): StructureGraph {
  const result = extractCodeStructure(text, ext)
  const root: StructureNode = { id: 'doc-root', type: 'document', char_range: [0, text.length], parent: null, children: [] }
  const nodes: StructureNode[] = [root]
  const edges: StructureEdge[] = []
  const links: StructureLink[] = []
  const symbolNodes: StructureNode[] = []
  const usedSymbolIds = new Set<string>()
  for (const sym of result.symbols) {
    const qualified = sym.parent ? `${sym.parent}.${sym.name}` : sym.name
    const id = stableNodeId('sym', `${sym.kind}:${qualified}`, usedSymbolIds)
    const node: StructureNode = {
      id, type: sym.kind as StructureNode['type'], title: sym.name,
      char_range: [Math.max(0, sym.char_range[0]), Math.min(text.length, sym.char_range[1])],
      parent: null, children: [],
      ...(sym.return_type ? { return_type: sym.return_type } : {}),
    }
    symbolNodes.push(node)
    nodes.push(node)
  }
  // Attach symbols to a parent symbol with the same name; top-level symbols hang off the document.
  for (let i = 0; i < symbolNodes.length; i++) {
    const node = symbolNodes[i]
    const sym = result.symbols[i]
    const parent = sym.parent ? symbolNodes.find((candidate) => candidate.title === sym.parent) : undefined
    if (parent) {
      node.parent = parent.id
      parent.children.push(node.id)
      edges.push({ from: parent.id, to: node.id, type: 'contains' })
    } else {
      node.parent = 'doc-root'
      root.children.push(node.id)
      edges.push({ from: 'doc-root', to: node.id, type: 'contains' })
    }
  }
  const usedImportIds = new Set<string>()
  result.imports.forEach((imp) => {
    const syntax = imp.kind ?? 'import'
    const names = [...(imp.names ?? [])].sort()
    const id = stableNodeId('imp', `${syntax}:${imp.module}:${names.join(',')}`, usedImportIds)
    const range: [number, number] = imp.char_range
      ? [Math.max(0, imp.char_range[0]), Math.min(text.length, imp.char_range[1])]
      : (() => { const at = text.indexOf(imp.module); return at >= 0 ? [at, at + imp.module.length] : [0, 0] })()
    const node: StructureNode = { id, type: 'reference', title: imp.module, target: imp.module, char_range: range, parent: 'doc-root', children: [] }
    nodes.push(node)
    root.children.push(id)
    edges.push({ from: 'doc-root', to: id, type: 'imports' })
    links.push({ id, kind: 'import', target: imp.module, char_range: range, names, syntax })
  })

  const usedReferenceIds = new Set<string>()
  const enclosingSymbol = (range: [number, number]): StructureNode | undefined => {
    let best: StructureNode | undefined
    let bestWidth = Infinity
    for (let i = 0; i < symbolNodes.length; i++) {
      const candidate = symbolNodes[i]
      const symbolRange = result.symbols[i]?.char_range
      if (!symbolRange || symbolRange[0] > range[0] || range[0] >= symbolRange[1]) continue
      const width = symbolRange[1] - symbolRange[0]
      if (!best || width < bestWidth) { best = candidate; bestWidth = width }
    }
    return best
  }
  const addReference = (id: string, title: string, target: string, range: [number, number], link: StructureLink) => {
    const caller = enclosingSymbol(range)
    const parent = caller?.id ?? 'doc-root'
    const node: StructureNode = { id, type: 'reference', title, target, char_range: range, parent, children: [] }
    nodes.push(node)
    if (caller) {
      caller.children.push(id)
      edges.push({ from: caller.id, to: id, type: 'contains' })
    } else {
      root.children.push(id)
      edges.push({ from: 'doc-root', to: id, type: 'contains' })
    }
    links.push(link)
  }
  result.calls.forEach((call) => {
    const id = stableNodeId('call', `${call.receiver ? `${call.receiver}.` : ''}${call.name}:${call.char_range[0]}`, usedReferenceIds)
    const range: [number, number] = [Math.max(0, call.char_range[0]), Math.min(text.length, call.char_range[1])]
    const title = call.receiver ? `${call.receiver}.${call.name}` : call.name
    addReference(id, title, call.name, range, { id, kind: 'call', target: call.name, char_range: range, ...(call.receiver ? { label: call.receiver } : {}), ...(call.member ? { member: true } : {}) })
  })
  result.types.forEach((type) => {
    const id = stableNodeId('type', `${type.relation ?? 'reference'}:${type.qualifier ? `${type.qualifier}.` : ''}${type.name}:${type.char_range[0]}`, usedReferenceIds)
    const range: [number, number] = [Math.max(0, type.char_range[0]), Math.min(text.length, type.char_range[1])]
    const title = type.qualifier ? `${type.qualifier}.${type.name}` : type.name
    addReference(id, title, type.name, range, { id, kind: 'type', target: type.name, char_range: range, ...(type.qualifier ? { label: type.qualifier } : {}), ...(type.relation ? { syntax: type.relation } : {}) })
  })
  const findSymbolIndex = (name: string, kind?: string, range?: [number, number], parent?: string): number => {
    if (range && kind) {
      const exact = result.symbols.findIndex((symbol) => symbol.name === name && symbol.kind === kind && symbol.char_range[0] === range[0] && symbol.char_range[1] === range[1])
      if (exact >= 0) return exact
    }
    const parentExact = result.symbols.findIndex((symbol) => symbol.name === name && (!kind || symbol.kind === kind) && (parent !== undefined ? symbol.parent === parent : true))
    if (parentExact >= 0) return parentExact
    return result.symbols.findIndex((symbol) => symbol.name === name && (!kind || symbol.kind === kind))
  }
  const structureMembers: StructureMember[] = []
  for (const fact of result.members ?? []) {
    const ownerIndex = findSymbolIndex(fact.owner, fact.owner_kind, fact.owner_range)
    if (ownerIndex < 0) continue
    const symbolIndex = fact.symbol_name ? findSymbolIndex(fact.symbol_name, fact.symbol_kind, fact.symbol_range, fact.owner) : -1
    structureMembers.push({
      owner_id: symbolNodes[ownerIndex].id,
      name: fact.name, kind: fact.kind,
      ...(fact.static ? { static: true } : {}),
      ...(fact.return_type ? { return_type: fact.return_type } : {}),
      ...(fact.value_type ? { value_type: fact.value_type } : {}),
      ...(symbolIndex >= 0 ? { node_id: symbolNodes[symbolIndex].id } : {}),
    })
  }
  const structureHeritage: StructureHeritage[] = []
  for (const fact of result.heritage ?? []) {
    const ownerIndex = findSymbolIndex(fact.owner, fact.owner_kind, fact.owner_range)
    if (ownerIndex < 0) continue
    structureHeritage.push({
      owner_id: symbolNodes[ownerIndex].id, kind: fact.kind, target: fact.target,
      ...(fact.qualifier ? { qualifier: fact.qualifier } : {}),
    })
  }
  const structureExports: StructureExport[] = []
  for (const fact of result.exports ?? []) {
    let nodeId: string | undefined
    if (fact.kind === 'symbol' && fact.imported) {
      const index = result.symbols.findIndex((symbol) => symbol.name === fact.imported && !symbol.parent)
      if (index >= 0) nodeId = symbolNodes[index]?.id
    }
    structureExports.push({
      name: fact.name, kind: fact.kind,
      ...(fact.imported ? { imported: fact.imported } : {}),
      ...(fact.module ? { module: fact.module } : {}),
      ...(nodeId ? { node_id: nodeId } : {}),
    })
  }
  const includeExports = result.language === 'typescript' || result.language === 'javascript'
  return { version: '3.0', id_scheme: 'stable-v3', structured_by: `code-structure-extractor@2.4.0 (${result.parser})`, ...(result.parser_version ? { parser_version: result.parser_version } : {}), ...(result.diagnostics ? { diagnostics: result.diagnostics } : {}), nodes, edges, links, ...(result.bindings.length ? { bindings: result.bindings } : {}), ...(result.variables.length ? { variables: result.variables } : {}), ...(result.comments.length ? { comments: result.comments } : {}), ...(includeExports ? { exports: structureExports } : {}), ...(structureMembers.length ? { members: structureMembers } : {}), ...(structureHeritage.length ? { heritage: structureHeritage } : {}) }
}

/** Attach page, table, formula and paragraph nodes derived from the canonical processed Markdown. */
function attachDocumentBlocks(graph: StructureGraph, text: string): StructureGraph {
  const lines = text.split('\n')
  const starts: number[] = []
  let cursor = 0
  for (const line of lines) {
    starts.push(cursor)
    cursor += line.length + 1
  }
  const nodes = [...graph.nodes]
  const edges = [...graph.edges]
  const root = nodes[0]
  const usedIds = new Set<string>()
  const add = (node: StructureNode) => {
    nodes.push(node)
    root.children.push(node.id)
    edges.push({ from: root.id, to: node.id, type: 'contains' })
  }
  const occupied: Array<[number, number]> = []
  const overlaps = (start: number, end: number) => occupied.some(([from, to]) => start < to && end > from)
  const lineEnd = (index: number) => starts[index] + lines[index].length

  // Page provenance markers are emitted by Docling's formatter as HTML comments.
  const pageRegex = /<!--\s*page:\s*(\d+)\s*-->/g
  let pageMatch: RegExpExecArray | null
  while ((pageMatch = pageRegex.exec(text)) !== null) {
    const page = Number(pageMatch[1])
    const start = pageMatch.index
    const end = start + pageMatch[0].length
    add({ id: stableNodeId('page', `page:${page}`, usedIds), type: 'page', title: `Page ${page}`, page, char_range: [start, end], parent: root.id, children: [] })
    occupied.push([start, end])
  }

  // Markdown pipe tables. A table starts at a header followed by a separator row and continues
  // through consecutive pipe rows; capture shape so downstream consumers do not have to reparse.
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].includes('|') || !/^\s*\|?\s*:?-{3,}/.test(lines[i + 1] ?? '')) continue
    let endLine = i + 2
    while (endLine < lines.length && /^\s*\|/.test(lines[endLine])) endLine += 1
    const start = starts[i]
    const end = lineEnd(endLine - 1)
    if (overlaps(start, end)) continue
    const header = lines[i].trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim())
    add({
      id: stableNodeId('table', `table:${header.join('|')}:${start}`, usedIds), type: 'table', title: header.join(' | ').slice(0, 200),
      rows: Math.max(0, endLine - (i + 2)), columns: header.length,
      char_range: [start, end], parent: root.id, children: [],
    })
    occupied.push([start, end])
    i = endLine - 1
  }

  // Display formulas (including single-line `$$...$$` emitted by the Docling formatter).
  const formulaRegex = /\$\$([\s\S]*?)\$\$/g
  let formulaMatch: RegExpExecArray | null
  while ((formulaMatch = formulaRegex.exec(text)) !== null) {
    const start = formulaMatch.index
    const end = start + formulaMatch[0].length
    if (overlaps(start, end)) continue
    const body = formulaMatch[1].trim()
    add({
      id: stableNodeId('formula', `formula:${body}`, usedIds), type: 'formula', title: body.replace(/\s+/g, ' ').slice(0, 160),
      formula: body, char_range: [start, end], parent: root.id, children: [],
    })
    occupied.push([start, end])
  }

  // Paragraph blocks: prose outside headings, tables, formulas, page markers and image placeholders.
  let paraStart = -1
  let paraLines: string[] = []
  const flushParagraph = (end: number) => {
    if (paraStart < 0) return
    const body = paraLines.join('\n').trim()
    if (body && !overlaps(paraStart, end)) {
      add({
        id: stableNodeId('paragraph', `paragraph:${body}`, usedIds), type: 'paragraph',
        title: body.split('\n')[0].replace(/^#+\s*/, '').slice(0, 160),
        text: body, char_range: [paraStart, end], parent: root.id, children: [],
      })
    }
    paraStart = -1
    paraLines = []
  }
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const start = starts[i]
    const end = lineEnd(i)
    const heading = /^\s{0,3}#{1,6}\s+/.test(line)
    const image = /^\s*!\[/.test(line)
    const blank = line.trim() === ''
    if (heading || image || blank || overlaps(start, end) || lines[i + 1] && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1] ?? '') && line.includes('|')) {
      flushParagraph(start)
      continue
    }
    if (paraStart < 0) paraStart = start
    paraLines.push(line)
  }
  flushParagraph(text.length)

  return { ...graph, nodes, edges }
}

/** Stable counts for manifests and closeout evidence. */
export function summarizeDocumentStructure(graph: StructureGraph): {
  headings: number
  paragraphs: number
  tables: number
  formulas: number
  figures: number
  page_markers: number
  pages: number
  assets: number
} {
  const ofType = (type: StructureNode['type']) => graph.nodes.filter((node) => node.type === type).length
  const pages = graph.nodes.filter((node) => node.type === 'page').map((node) => Number(node.page ?? 0))
  return {
    headings: ofType('heading'),
    paragraphs: ofType('paragraph'),
    tables: ofType('table'),
    formulas: ofType('formula'),
    figures: ofType('asset') + ofType('figure'),
    page_markers: ofType('page'),
    pages: pages.length ? Math.max(...pages) : 0,
    assets: ofType('asset'),
  }
}

export interface StructureAssetInput {
  key: string
  mime?: string
  alt?: string
  source?: string
  size_bytes?: number
  sha256?: string
  caption?: string
}

/**
 * Recompute the derived structure graph and manifest metadata from persisted processed Markdown,
 * the previous structure sidecar and stored asset metadata. Pure: no parser/GPU/storage access, so
 * a dry-run backfill can report exactly what would change.
 */
export function rebuildDocumentStructure(input: {
  processed: string
  ext?: string
  manifest: Record<string, any>
  oldStructure?: StructureGraph | Record<string, any>
  storedAssets?: StructureAssetInput[]
}): {
  structure: StructureGraph
  manifest: Record<string, any>
  summary: ReturnType<typeof summarizeDocumentStructure>
} {
  const manifest = JSON.parse(JSON.stringify(input.manifest))
  const old = input.oldStructure as any
  const byKey = new Map<string, StructureAssetInput>()
  for (const asset of Array.isArray(manifest.assets) ? manifest.assets : []) {
    if (asset?.key) byKey.set(String(asset.key), { ...asset, key: String(asset.key) })
  }
  for (const node of Array.isArray(old?.nodes) ? old.nodes : []) {
    if (node?.type !== 'asset' || !node.asset_key) continue
    const key = String(node.asset_key)
    byKey.set(key, {
      ...(byKey.get(key) ?? { key }),
      ...(node.mime ? { mime: String(node.mime) } : {}),
      ...(node.alt ? { alt: String(node.alt) } : {}),
      ...(node.caption ? { caption: String(node.caption) } : {}),
    })
  }
  const referencedAssetKeys = new Set<string>(byKey.keys())
  for (const node of Array.isArray(old?.nodes) ? old.nodes : []) {
    if (node?.type === 'asset' && node.asset_key) referencedAssetKeys.add(String(node.asset_key))
  }
  for (const link of Array.isArray(old?.links) ? old.links : []) {
    if (link?.kind === 'image' && typeof link.target === 'string' && link.target.startsWith('assets/')) {
      referencedAssetKeys.add(link.target.slice('assets/'.length))
    }
  }
  for (const match of input.processed.matchAll(/!\[[^\]]*\]\(assets\/([^)]+)\)/g)) referencedAssetKeys.add(match[1])
  for (const asset of input.storedAssets ?? []) {
    const key = String(asset.key)
    // Stored asset directories can retain old page images after a Docling apply. Only
    // referenced images belong in the Docling manifest and structure graph.
    if (!referencedAssetKeys.has(key)) continue
    byKey.set(key, { ...(byKey.get(key) ?? { key }), ...asset, key })
  }
  const assets = [...byKey.values()]
  const ext = input.ext ?? (typeof manifest.source === 'string' ? extensionOfSource(manifest.source) : undefined)
  const structure = extractDocumentGraph(input.processed, ext, {
    ...(Array.isArray(old?.links) && old.links.length ? { links: old.links } : {}),
    ...(assets.length ? { assets: assets.map((asset) => ({ key: asset.key, ...(asset.mime ? { mime: asset.mime } : {}), ...(asset.alt ? { alt: asset.alt } : {}) })) } : {}),
  })
  // v3 rebuilds keep a legacy_id on nodes that correspond to a pre-v3 entry so callers can
  // migrate references without guessing from positional ids.
  const oldNodes = Array.isArray(old?.nodes) ? old.nodes.filter((node: any) => node?.id && node.id !== 'doc-root') : []
  const legacyKey = (node: any) => `${node.type}:${node.title ?? node.asset_key ?? node.target ?? ''}:${node.depth ?? ''}:${node.page ?? ''}`
  const candidates = new Map<string, StructureNode[]>()
  for (const node of structure.nodes) {
    if (node.id === 'doc-root') continue
    const key = legacyKey(node)
    const list = candidates.get(key) ?? []
    list.push(node)
    candidates.set(key, list)
  }
  for (const oldNode of oldNodes) {
    const list = candidates.get(legacyKey(oldNode))
    const match = list?.shift()
    if (match && oldNode.id !== match.id) match.legacy_id = String(oldNode.id)
  }
  const summary = summarizeDocumentStructure(structure)
  for (const asset of assets) {
    const node = structure.nodes.find((candidate) => candidate.type === 'asset' && candidate.asset_key === asset.key)
    if (node?.caption) asset.caption = node.caption
  }
  manifest.assets = assets.map((asset) => ({
    key: asset.key,
    mime: asset.mime ?? 'application/octet-stream',
    ...(asset.size_bytes !== undefined ? { size_bytes: asset.size_bytes } : {}),
    ...(asset.sha256 ? { sha256: asset.sha256 } : {}),
    ...(asset.alt ? { alt: asset.alt } : {}),
    ...(asset.source ? { source: asset.source } : {}),
    ...(asset.caption ? { caption: asset.caption } : {}),
  }))
  manifest.structure_summary = summary
  if (summary.pages > 0) manifest.pages = summary.pages
  else delete manifest.pages
  return { structure, manifest, summary }
}

/** Attach asset nodes and parsed links to any base graph. */
function attachLinksAndAssets(
  graph: StructureGraph,
  text: string,
  options: {
    links?: StructureLink[]
    assets?: Array<{ key: string; mime?: string; alt?: string }>
  },
): StructureGraph {
  const nodes = [...graph.nodes]
  const edges = [...graph.edges]
  const links: StructureLink[] = graph.links ? [...graph.links] : []
  const root = nodes[0]
  const usedIds = new Set<string>(nodes.map((node) => node.id))
  const addNode = (node: StructureNode, edgeType: StructureEdge['type']) => {
    nodes.push(node)
    if (root) root.children.push(node.id)
    edges.push({ from: root?.id ?? 'doc-root', to: node.id, type: edgeType })
  }
  const assetKeys = new Set<string>()
  for (const asset of options.assets ?? []) {
    assetKeys.add(asset.key)
    const needle = `assets/${asset.key}`
    let at = text.indexOf(needle)
    let matched = needle
    if (at < 0) {
      matched = asset.key
      at = text.indexOf(matched)
    }
    const captionPattern = /^(?:Figure|Fig\.)\s+\d+\s*[:.][^\n]*/gim
    const before = text.slice(Math.max(0, at - 10000), Math.max(0, at))
    const captionMatches = [...before.matchAll(captionPattern)]
    let caption = captionMatches.at(-1)?.[0].trim()
    if (!caption && at >= 0) {
      const after = text.slice(at + matched.length, at + matched.length + 5000)
      caption = /^(?:Figure|Fig\.)\s+\d+\s*[:.][^\n]*/im.exec(after)?.[0].trim()
    }
    addNode({
      id: stableNodeId('asset', `asset:${asset.key}`, usedIds), type: 'asset', title: caption ?? asset.alt ?? asset.key,
      char_range: at >= 0 ? [at, Math.min(text.length, at + matched.length)] : [0, 0],
      parent: 'doc-root', children: [], asset_key: asset.key,
      ...(asset.mime ? { mime: asset.mime } : {}), ...(asset.alt ? { alt: asset.alt } : {}),
      ...(caption ? { caption } : {}),
    }, 'asset')
  }
  // Captions that are not adjacent to an extracted image still belong in the structure graph.
  const attachedCaptions = new Set(nodes.filter((node) => node.type === 'asset' && node.caption).map((node) => String(node.caption)))
  for (const match of text.matchAll(/^(?:Figure|Fig\.)\s+\d+\s*[:.][^\n]*/gim)) {
    const captionText = match[0].trim()
    if (!captionText || attachedCaptions.has(captionText)) continue
    const start = match.index ?? 0
    addNode({
      id: stableNodeId('figure', `figure:${captionText}`, usedIds), type: 'figure', title: captionText.slice(0, 200), caption: captionText,
      char_range: [start, start + match[0].length], parent: 'doc-root', children: [],
    }, 'contains')
  }
  // Deduplicate against links already extracted by the caller (for example on a v3 rebuild),
  // then against the incoming option links; asset placeholder links already have an asset node.
  const seen = new Set<string>(links.map((link) => `${link.kind}:${link.target}`))
  for (const link of options.links ?? []) {
    const key = `${link.kind}:${link.target}`
    if (seen.has(key)) continue
    seen.add(key)
    links.push(link)
    // An image placeholder whose bytes are already a stored asset needs no separate reference node;
    // keep the link record so collection/context consumers still see the original target.
    if (link.kind === 'image' && [...assetKeys].some((assetKey) => link.target.endsWith(assetKey))) continue
    const range: [number, number] = link.char_range
      ? [Math.max(0, link.char_range[0]), Math.min(text.length, link.char_range[1])]
      : (() => { const at = text.indexOf(link.target); return at >= 0 ? [at, at + link.target.length] : [0, 0] })()
    addNode({
      id: `ref-${links.length}`, type: 'reference', title: link.label ?? link.target, target: link.target,
      char_range: range, parent: 'doc-root', children: [],
    }, link.kind === 'import' ? 'imports' : 'references')
  }
  return { ...graph, nodes, edges, links }
}

/**
 * Extract the full document graph. Markdown/DOCX/PDF use heading structure; code files get symbol
 * and import nodes; every document gets asset nodes and cross-reference link records.
 */
export function extractDocumentGraph(
  text: string,
  ext?: string,
  options: {
    links?: StructureLink[]
    assets?: Array<{ key: string; mime?: string; alt?: string }>
  } = {},
): StructureGraph {
  let graph: StructureGraph
  if (ext === '.md' || ext === '.mdx' || ext === '.docx' || ext === '.pdf') {
    graph = extractMarkdownStructure(text)
    graph = attachDocumentBlocks(graph, text)
    if (ext === '.md' || ext === '.mdx') {
      const markdownLinks: StructureLink[] = []
      const imageRegex = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
      let m: RegExpExecArray | null
      while ((m = imageRegex.exec(text)) !== null) markdownLinks.push({ kind: 'image', target: m[2], label: m[1], char_range: [m.index, m.index + m[0].length] })
      const linkRegex = /\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
      while ((m = linkRegex.exec(text)) !== null) {
        if (text[m.index - 1] !== '!') markdownLinks.push({ kind: 'markdown', target: m[2], label: m[1], char_range: [m.index, m.index + m[0].length] })
      }
      options = { ...options, links: [...(options.links ?? []), ...markdownLinks] }
    }
  } else if (ext && CODE_GRAPH_EXTS.has(ext)) {
    graph = extractCodeGraph(text, ext)
  } else {
    graph = {
      version: '3.0', id_scheme: 'stable-v3', structured_by: 'minimal@2.0.0',
      nodes: [{ id: 'doc-root', type: 'document', char_range: [0, text.length], parent: null, children: [] }],
      edges: [], links: [],
    }
  }
  return attachLinksAndAssets(graph, text, options)
}

/**
 * Extract structure from processed text based on content type.
 * Returns a minimal document-level structure for unsupported types.
 */
export function extractStructure(text: string, ext?: string): StructureGraph {
  return extractDocumentGraph(text, ext)
}
