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
  /** Node type: 'document' for the root, 'heading' for section headings. */
  type: 'document' | 'heading'
  /** Heading depth (1-6 for markdown). Undefined for document-level nodes. */
  depth?: number
  /** Heading title text (without the # prefix). Undefined for document-level nodes. */
  title?: string
  /** Character range [start, end) within the processed text that this node covers. */
  char_range: [number, number]
  /** ID of the parent node, or null for the root. */
  parent: string | null
  /** IDs of child nodes, in document order. */
  children: string[]
}

/** An edge in the document structure graph representing a relationship between nodes. */
export interface StructureEdge {
  /** Source node ID. */
  from: string
  /** Target node ID. */
  to: string
  /** Relationship type. 'contains' for parent→child hierarchy. Future: 'references', 'imports', etc. */
  type: 'contains' | 'references'
}

/** The structure sidecar artifact written to knowledge/<id>/structure.json. */
export interface StructureGraph {
  /** Schema version for forward compatibility. */
  version: string
  /** Parser identity that produced this structure. Includes version for staleness detection. */
  structured_by: string
  /** Ordered list of nodes. First node is always the document root. */
  nodes: StructureNode[]
  /** Explicit edges between nodes. Derived from parent-child relationships; future parsers add cross-references. */
  edges: StructureEdge[]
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
    return { version: '1.0', structured_by: 'heading-extractor@1.0.0', nodes, edges: [] }
  }

  // Create heading nodes and assign character ranges
  const headingNodes: StructureNode[] = []
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i]
    const id = `h${i + 1}`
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

  return { version: '1.0', structured_by: 'heading-extractor@1.0.0', nodes, edges }
}

/**
 * Extract structure from processed text based on content type.
 * Returns a minimal document-level structure for unsupported types.
 */
export function extractStructure(text: string, ext?: string): StructureGraph {
  if (ext === '.md' || ext === '.mdx') {
    return extractMarkdownStructure(text)
  }
  // Non-markdown: return minimal structure with document-level node
  return {
    version: '1.0',
    structured_by: 'minimal@1.0.0',
    nodes: [{
      id: 'doc-root',
      type: 'document',
      char_range: [0, text.length],
      parent: null,
      children: [],
    }],
    edges: [],
  }
}
