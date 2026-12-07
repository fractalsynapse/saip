/**
 * Incremental processing for ingestion sources (#376 Phase 2d).
 *
 * Tracks document hashes per source so re-polls can skip unchanged content.
 * This avoids redundant processing when a repository or search source is
 * polled on a schedule — only new or modified documents flow through the
 * processor pipeline.
 *
 * Hash-based change detection complements the existing dedup-by-hash in
 * data-documents.ts (which prevents duplicate storage). This layer operates
 * earlier, at the ingestion boundary, reducing unnecessary I/O and processing.
 */

import { createHash } from 'node:crypto'
import type { IngestedDocument } from './ingestion-sources.js'

/** A recorded document state within a source snapshot. */
export interface DocumentRecord {
  /** Document source path (e.g. `repo-name/src/index.ts`). */
  source: string
  /** SHA-256 hash of the document content. */
  hash: string
}

/** A point-in-time snapshot of a source's ingested documents. */
export interface SourceSnapshot {
  /** Documents ingested in this snapshot. */
  documents: DocumentRecord[]
  /** ISO 8601 timestamp of the ingestion run. */
  timestamp: string
  /** Git commit SHA if available (for git-based sources). */
  commitSha?: string
}

/** Result of filtering a document batch against a previous snapshot. */
export interface FilterResult {
  /** Documents that are new or modified since the last ingestion. */
  new: IngestedDocument[]
  /** Documents whose content hash matches the previous snapshot. */
  unchanged: IngestedDocument[]
  /** Document source paths that existed before but are no longer present. */
  removed: string[]
}

/** Compute SHA-256 hash of document content. */
function hashContent(content: Uint8Array): string {
  return 'sha256:' + createHash('sha256').update(content).digest('hex')
}

/**
 * Tracks document state across ingestion runs to enable incremental processing.
 * In-memory only — resets on process restart. Production deployments should
 * persist snapshots to storage for durability.
 */
export class IncrementalTracker {
  private snapshots = new Map<string, SourceSnapshot>()

  /**
   * Filter a document batch against the previous snapshot for this source.
   * Returns new/modified documents, unchanged documents, and removed paths.
   * Updates the internal snapshot after filtering.
   */
  filterNew(sourceName: string, documents: IngestedDocument[]): FilterResult {
    const prev = this.snapshots.get(sourceName)
    const prevMap = new Map<string, string>() // source → hash
    if (prev) {
      for (const rec of prev.documents) {
        prevMap.set(rec.source, rec.hash)
      }
    }

    const newDocs: IngestedDocument[] = []
    const unchangedDocs: IngestedDocument[] = []
    const currentSources = new Set<string>()

    for (const doc of documents) {
      const hash = hashContent(doc.content)
      currentSources.add(doc.source)

      const prevHash = prevMap.get(doc.source)
      if (prevHash === hash) {
        unchangedDocs.push(doc)
      } else {
        newDocs.push(doc)
      }
    }

    // Detect removed documents
    const removed: string[] = []
    if (prev) {
      for (const rec of prev.documents) {
        if (!currentSources.has(rec.source)) {
          removed.push(rec.source)
        }
      }
    }

    // Update snapshot
    this.snapshots.set(sourceName, {
      documents: documents.map((d) => ({ source: d.source, hash: hashContent(d.content) })),
      timestamp: new Date().toISOString(),
    })

    return { new: newDocs, unchanged: unchangedDocs, removed }
  }

  /** Get the current snapshot for a source, or undefined if never ingested. */
  getSnapshot(sourceName: string): SourceSnapshot | undefined {
    return this.snapshots.get(sourceName)
  }

  /** Clear tracking state for a specific source. */
  clearSource(sourceName: string): void {
    this.snapshots.delete(sourceName)
  }

  /** Clear all tracking state. */
  clearAll(): void {
    this.snapshots.clear()
  }
}
