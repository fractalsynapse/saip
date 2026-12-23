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

/** Provenance when auto mode fell back from Docling to the local PDF.js parser. */
export interface FallbackProvenance {
  used: true
  reason: string
  parser: string
  formatter?: string
  docling_parser: string
  docling_formatter?: string
  docling_task_id?: string
  docling_error: ProcessingErrorRecord
  attempts: ProcessingAttempt[]
}

export interface ProcessedDoc {
  intermediate: string
  processedBy: string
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
 * order. A configured Docling parser uses a higher priority to override the PDF.js fallback without
 * letting the repository fallback override specific built-in parsers.
 */
export interface DocProcessor {
  name: string
  priority?: number
  accepts(meta: ProcessMeta): boolean
  process(content: Uint8Array, meta: ProcessMeta): Promise<ProcessedDoc>
}

/**
 * Optional OCR/converter seam for PDFs whose pages have no extractable text (#422). The built-in
 * gateway supplies no OCR backend; a deployment or extension can pass one to `createPdfProcessor`.
 */
export interface PdfOcrBackend {
  name: string
  extractText(content: Uint8Array): Promise<string>
}
