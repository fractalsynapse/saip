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
  /** Source type classification. */
  sourceType?: 'document' | 'repository' | 'dataset'
  /** Explicit chunker name override (from strategy params or config). */
  chunkerName?: string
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

/** Built-in chunkers. New chunkers register here or via config. */
export const BUILTIN_CHUNKERS: Chunker[] = [paragraphChunker]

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
