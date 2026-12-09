/**
 * Staleness detection for knowledge libraries (#376 Phase 5b).
 *
 * Flags libraries where documents exceed their domain's typical revision cadence.
 * For engineers following active repos, this might be weeks; for accounting standards, years.
 */

/** A document with its creation date. */
export interface DocumentDate {
  id: string
  createdAt: string // ISO 8601
}

/** Configuration for staleness detection on a library. */
export interface LibraryStalenessConfig {
  libraryName: string
  /** Maximum age in days before a document is considered stale. */
  maxAgeDays: number
  /** Documents with their creation dates. */
  documentDates: DocumentDate[]
}

/** Result of staleness detection. */
export interface StalenessResult {
  libraryName: string
  /** Whether any documents are stale. */
  isStale: boolean
  /** Percentage of documents that are stale (0-100). */
  stalePercentage: number
  /** Documents exceeding the max age. */
  staleDocuments: DocumentDate[]
  /** Documents within the max age. */
  freshDocuments: DocumentDate[]
  /** The configured max age in days. */
  maxAgeDays: number
}

/**
 * Detect stale documents in a library based on configured cadence.
 */
export function detectStaleness(config: LibraryStalenessConfig, now: Date = new Date()): StalenessResult {
  const cutoffMs = now.getTime() - config.maxAgeDays * 24 * 60 * 60 * 1000
  const stale: DocumentDate[] = []
  const fresh: DocumentDate[] = []

  for (const doc of config.documentDates) {
    const docTime = new Date(doc.createdAt).getTime()
    if (docTime < cutoffMs) {
      stale.push(doc)
    } else {
      fresh.push(doc)
    }
  }

  const total = config.documentDates.length
  const stalePercentage = total > 0 ? Math.round((stale.length / total) * 100) : 0

  return {
    libraryName: config.libraryName,
    isStale: stale.length > 0,
    stalePercentage,
    staleDocuments: stale,
    freshDocuments: fresh,
    maxAgeDays: config.maxAgeDays,
  }
}
