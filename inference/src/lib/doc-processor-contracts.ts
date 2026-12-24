/**
 * Document processor and formatter contracts.
 *
 * Parsers transform raw bytes into training-ready text; formatters own the conversion from a
 * parser's intermediate representation into that text. Implementations live in their own plugin
 * files — this module only defines the shared types.
 */

export interface ProcessMeta {
  sourceType: 'document' | 'repository' | 'dataset'
  ext?: string
  /** Original source path/URL, useful for image names and graph links. */
  source?: string
  /** Deployment environment supplied by the gateway; processors read their own scoped settings. */
  env?: Record<string, string | undefined>
}

/** A binary asset preserved from a document (embedded image or a tracked image file). */
export interface ProcessedAsset {
  /** Filename under knowledge/<doc-id>/assets/ (already sanitized, no path traversal). */
  key: string
  mime: string
  data: Uint8Array
  alt?: string
  /** Page number / original relationship for provenance. */
  source?: string
}

/** An outbound reference/link parsed from a document, with its position in the intermediate text. */
export interface ProcessedLink {
  kind: 'markdown' | 'image' | 'import' | 'reference' | 'url'
  target: string
  char_range?: [number, number]
  label?: string
}

/** Named failure from one parser/formatter attempt (retrievable on the document manifest). */
export interface ProcessingErrorRecord {
  code: string
  message: string
  task_id?: string
  server_message?: string
  phase?: string
}

/** Timing and outcome for each parser/formatter attempt, including a failed Docling attempt. */
export interface ProcessingAttempt {
  parser: string
  formatter?: string
  started_at: string
  finished_at: string
  elapsed_ms: number
  ok: boolean
  error?: ProcessingErrorRecord
}

export interface ProcessedDoc {
  /** Derived readability view (Markdown); DocLang is canonical when present. */
  intermediate: string
  processedBy: string
  /** Canonical DocLang XML emitted by the Docling runtime for this document. */
  doclang?: string
  /** Parsed frontmatter metadata (YAML). Present when the source document contains a YAML frontmatter block. (#376 Phase 1c) */
  frontmatter?: Record<string, unknown>
  /** Binary assets preserved from the source; written alongside processed.md and linked in the graph. */
  assets?: ProcessedAsset[]
  /** Links/references extracted by the processor for graph construction. */
  links?: ProcessedLink[]
}

/**
 * Document processor plugin contract (#376 Phase 1d).
 * Async to support OCR, model-assisted parsing, and I/O-bound operations.
 * Accepts Uint8Array to support binary inputs (PDF, images, archives).
 *
 * Dispatch chooses the highest-priority accepting processor; equal priority preserves registration
 * order. Docling is the sole PDF parser and uses a higher priority than generic built-ins.
 */
export interface DocProcessor {
  name: string
  priority?: number
  accepts(meta: ProcessMeta): boolean
  process(content: Uint8Array, meta: ProcessMeta): Promise<ProcessedDoc>
  /** Re-render a stored native document (for example DocLang) without a model, when supported. */
  renderDocLang?(doclang: string, format: string, meta: ProcessMeta, assets?: Array<{ key: string; alt?: string; caption?: string }>): Promise<{ format: string; content: unknown; assets?: unknown }>
}
