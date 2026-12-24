/**
 * Chunker registry (#376 Phase 0c).
 *
 * Chunking is a formatting decision that belongs to the training strategy layer, not to document
 * processing. The same library should be chunkable different ways depending on the strategy and
 * its sequence_len. This module provides a pluggable registry of chunkers keyed by content type,
 * driven by the resolved sequence_len.
 *
 * The default paragraph-based chunker preserves the byte-exact reassembly invariant from the
 * original implementation: concatenating a document's chunks reproduces its source text. Any
 * replacement chunker must satisfy this invariant — it is asserted in the test suite.
 *
 * Future chunkers (structure-aware, symbol-level) register here and are selected by content type
 * or explicit strategy preference. The registry is threaded from config/Cordis so adding a new
 * chunker does not require editing core code.
 */

/** Metadata about the content being chunked, used to select the appropriate chunker. */
export interface ChunkerMeta {
  /** File extension (e.g. '.md', '.py') if known. */
  ext?: string
  /** Canonical document format when the text is DocLang XML. */
  format?: 'doclang'
  /** Source type classification. */
  sourceType?: 'document' | 'repository' | 'dataset'
  /** Explicit chunker name override (from strategy params or config). */
  chunkerName?: string
  /** Document structure graph loaded from knowledge/<id>/structure.json (#487). */
  structure?: StructureGraph
}

/** Options passed to every chunker, derived from the job's resolved configuration. */
export interface ChunkOptions {
  /** Maximum characters per chunk. Derived from sequence_len × safety factor. */
  maxChars: number
  /** The resolved sequence_len in tokens, for chunkers that need token-aware sizing. */
  sequenceLen: number
}

/** A single chunk produced by a chunker. */
export interface Chunk {
  /** The chunk content. Concatenating all chunks in order must reproduce the source text. */
  content: string
  /** Zero-based position within the document's chunk sequence. */
  index: number
  /** Total number of chunks for this document. Set by the caller after chunking completes. */
  total?: number
}

/**
 * A chunker plugin. Each converts processed text into an ordered sequence of chunks.
 *
 * The reassembly invariant: `chunks.map(c => c.content).join('') === input` for lossless chunkers.
 * This is tested, not claimed.
 */
export interface Chunker {
  /** Canonical snake_case name, matched against chunkerName in meta or config. */
  readonly name: string
  /** Whether this chunker handles the given content type. First match wins. */
  accepts(meta: ChunkerMeta): boolean
  /** Split text into chunks. Must preserve the reassembly invariant unless documented otherwise. */
  chunk(text: string, opts: ChunkOptions, meta: ChunkerMeta): Chunk[]
}

/**
 * Default paragraph-based chunker. Splits on paragraph boundaries, then packs to maxChars.
 *
 * Paragraph-first because markdown/code read as blocks, and packing keeps chunk count low without
 * ever dropping a byte: the pieces rejoin to the input in order. Separators are CAPTURED, not
 * consumed — the first version used `text.split(/\n{2,}/)`, which discarded blank lines and broke
 * the reassembly invariant. It passed every test because those compared whitespace-normalized text
 * rather than bytes.
 */
export const paragraphChunker: Chunker = {
  name: 'paragraph',
  accepts: () => true, // fallback — accepts everything
  chunk(text: string, opts: ChunkOptions): Chunk[] {
    const parts = text.split(/(\n{2,})/)
    const out: Chunk[] = []
    let buf = ''
    const flush = (): void => {
      if (!buf) return
      // Trailing whitespace joins the previous row instead of becoming a whitespace-only record;
      // Axolotl would tokenize a row of newlines as content, and a near-empty row is dataset noise.
      if (!buf.trim() && out.length) out[out.length - 1].content += buf
      else out.push({ content: buf, index: out.length })
      buf = ''
    }
    for (const b of parts) {
      if (b === '') continue
      if (buf && (buf.length + b.length) > opts.maxChars) flush()
      buf += b
      // A block larger than the budget is split further rather than dropped or truncated.
      while (buf.length > opts.maxChars) {
        out.push({ content: buf.slice(0, opts.maxChars), index: out.length })
        buf = buf.slice(opts.maxChars)
      }
    }
    flush()
    // Set total on all chunks
    const total = out.length
    for (const c of out) c.total = total
    return out
  },
}

/**
 * Structure-aware chunker (#376). Uses the structure graph from structure.json to chunk
 * by semantic boundaries (headings for markdown, symbols for code) instead of paragraph breaks.
 * Falls back to paragraph chunking when no structure is available.
 *
 * This produces chunks that respect document semantics — a function stays together,
 * a section stays together — which improves both recall fidelity and assembled-context quality.
 */
export interface StructureNode {
  id: string
  type: string
  depth?: number
  title?: string
  char_range: [number, number]
  parent: string | null
  children: string[]
}

export interface StructureGraph {
  version: string
  structured_by: string
  nodes: StructureNode[]
  edges?: Array<{ from: string; to: string; type: string }>
}

export const structureAwareChunker: Chunker = {
  name: 'structure-aware',
  accepts: (meta) => Boolean(meta.structure && meta.structure.nodes.length > 1) || ['.md', '.mdx', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rs', '.go', '.java', '.rb', '.pdf', '.docx'].includes(meta.ext ?? ''),
  chunk(text: string, opts: ChunkOptions, meta: ChunkerMeta & { structure?: StructureGraph }): Chunk[] {
    const structure = meta.structure
    if (!structure || structure.nodes.length <= 1) {
      // No structure available — fall back to paragraph chunking
      return paragraphChunker.chunk(text, opts, meta)
    }

    // Use structure nodes as chunk boundaries
    const chunks: Chunk[] = []
    const headingNodes = structure.nodes.filter((n) => n.type === 'heading' || n.type === 'function' || n.type === 'class' || n.type === 'method')

    if (headingNodes.length === 0) {
      return paragraphChunker.chunk(text, opts, meta)
    }

    // Group small sibling nodes into chunks that fit maxChars
    let buf = ''
    let bufStart = 0
    for (let i = 0; i < headingNodes.length; i++) {
      const node = headingNodes[i]
      const sectionText = text.slice(node.char_range[0], node.char_range[1])

      if (buf.length + sectionText.length > opts.maxChars && buf.length > 0) {
        // Flush current buffer
        chunks.push({ content: buf, index: chunks.length })
        buf = ''
        bufStart = node.char_range[0]
      }

      if (sectionText.length > opts.maxChars) {
        // Section too large — split it with paragraph chunker
        if (buf.length > 0) {
          chunks.push({ content: buf, index: chunks.length })
          buf = ''
        }
        const subChunks = paragraphChunker.chunk(sectionText, opts, meta)
        for (const sc of subChunks) {
          chunks.push({ content: sc.content, index: chunks.length })
        }
      } else {
        buf += sectionText
      }
    }

    // Flush remaining
    if (buf.trim()) {
      chunks.push({ content: buf, index: chunks.length })
    }

    // If nothing was produced (e.g., all nodes were empty), fall back
    if (chunks.length === 0) {
      return paragraphChunker.chunk(text, opts, meta)
    }

    // Set totals
    const total = chunks.length
    for (const c of chunks) c.total = total

    return chunks
  },
}

/** Built-in chunkers. New chunkers register here or via config. */

/**
 * DocLang-aware chunker (#504). DocLang is XML; split on top-level document
 * elements so training sees whole headings/tables/pictures instead of cutting
 * through markup. The root open/close tags are retained in the first/last chunk
 * to preserve the byte-exact reassembly invariant.
 */
export const doclangChunker: Chunker = {
  name: 'doclang',
  accepts: (meta) => meta.format === 'doclang',
  chunk(text: string, opts: ChunkOptions): Chunk[] {
    const rootOpen = /^\s*<doclang\b[^>]*>/i.exec(text)
    const close = /<\/doclang\s*>\s*$/i.exec(text)
    if (!rootOpen || !close || close.index < rootOpen[0].length) return paragraphChunker.chunk(text, opts, { ext: '.dclg.xml' })
    const openEnd = rootOpen[0].length
    const closeStart = close.index
    const body = text.slice(openEnd, closeStart)
    // Walk the body and record the end of each top-level element.
    const ends: number[] = []
    let depth = 0
    for (let i = 0; i < body.length; i++) {
      if (body[i] !== '<') continue
      if (body.startsWith('<!--', i)) { const e = body.indexOf('-->', i + 4); if (e < 0) break; i = e + 2; continue }
      if (body.startsWith('<![CDATA[', i)) { const e = body.indexOf(']]>', i + 9); if (e < 0) break; i = e + 2; continue }
      if (body.startsWith('<?', i)) { const e = body.indexOf('?>', i + 2); if (e < 0) break; i = e + 1; continue }
      const e = body.indexOf('>', i + 1)
      if (e < 0) break
      const tag = body.slice(i, e + 1)
      if (tag.startsWith('<!')) { i = e; continue }
      if (tag.startsWith('</')) { depth = Math.max(0, depth - 1); if (depth === 0) ends.push(e + 1); i = e; continue }
      if (!tag.endsWith('/>')) depth += 1
      i = e
    }
    if (depth !== 0 || ends.length === 0) return paragraphChunker.chunk(text, opts, { ext: '.dclg.xml' })
    const segments: string[] = []
    let cursor = 0
    for (const end of ends) { segments.push(body.slice(cursor, end)); cursor = end }
    if (cursor < body.length) segments[segments.length - 1] += body.slice(cursor)
    const pieces = segments.map((segment, index) => (
      (index === 0 ? rootOpen[0] : '') + segment + (index === segments.length - 1 ? text.slice(closeStart) : '')
    ))
    const out: Chunk[] = []
    let buf = ''
    const flush = () => { if (buf) { out.push({ content: buf, index: out.length }); buf = '' } }
    for (const piece of pieces) {
      let remaining = piece
      while (remaining.length > 0) {
        const room = opts.maxChars - buf.length
        if (remaining.length <= room) { buf += remaining; remaining = '' }
        else if (room > 0) { buf += remaining.slice(0, room); remaining = remaining.slice(room); flush() }
        else { flush() }
      }
    }
    flush()
    for (const c of out) c.total = out.length
    return out
  },
}

export const BUILTIN_CHUNKERS: Chunker[] = [doclangChunker, structureAwareChunker, paragraphChunker]

/**
 * Select a chunker for the given metadata. If chunkerName is specified, match by name.
 * Otherwise, find the first chunker that accepts the meta. Returns undefined if no match.
 */
export function chunkerFor(meta: ChunkerMeta, registered: Chunker[] = BUILTIN_CHUNKERS): Chunker | undefined {
  if (meta.chunkerName) {
    return registered.find((c) => c.name === meta.chunkerName)
  }
  return registered.find((c) => c.accepts(meta))
}

/**
 * Chunk text using the appropriate chunker for the given metadata.
 * Falls back to paragraphChunker if no specific chunker matches.
 */
export function chunkText(
  text: string,
  opts: ChunkOptions,
  meta: ChunkerMeta = {},
  registered: Chunker[] = BUILTIN_CHUNKERS,
): Chunk[] {
  const chunker = chunkerFor(meta, registered) ?? paragraphChunker
  return chunker.chunk(text, opts, meta)
}
