/** Structural contracts for collection re-processing (kept separate to avoid service cycles). */

export interface ReprocessPreviewAsset {
  key: string
  mime: string
  data: Uint8Array
  alt?: string
  source?: string
}

export interface ReprocessPreview {
  entry: Record<string, any>
  processor: string
  processedBy: string
  intermediate: string
  /** Canonical DocLang XML when the processor emitted it. */
  doclang?: string
  structure: unknown
  assets: ReprocessPreviewAsset[]
  links: Array<{ kind: string; target: string; label?: string }>
  manifest: Record<string, any>
}

export interface ReprocessIngestionService {
  previewReprocessDocument(
    id: string,
    options?: { expectedProcessor?: string; max_bytes?: number },
  ): Promise<ReprocessPreview>
  rebuildCollectionGraph?(name: string): Promise<void>
}

export class ReprocessPreviewError extends Error {
  constructor(public code: string, message: string) {
    super(message)
    this.name = 'ReprocessPreviewError'
  }
}
