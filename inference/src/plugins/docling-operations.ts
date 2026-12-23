/**
 * Docling operations Cordis service (#489).
 *
 * Exposes the live comparison and guarded collection re-processing capabilities to in-process
 * callers (notably the `saip docling` command) without them reaching into another service's
 * private config or importing temporary scripts. The durable state machines stay in
 * `lib/docling-compare.ts` and `lib/collection-reprocess.ts`; this plugin is their typed service seam.
 */
import { Service } from 'cordis'
import type { DataDocumentsService } from './data-documents.js'
import type { StorageProvider } from '../lib/backends.js'
import { runDoclingCompare } from '../lib/docling-compare.js'
import {
  reprocessCollection,
  reprocessCollectionBatched,
  type BatchedReprocessOptions,
  type BatchedReprocessResult,
  type ReprocessOptions,
  type ReprocessResult,
} from '../lib/collection-reprocess.js'

declare module 'cordis' {
  interface Context {
    doclingOperations?: DoclingOperationsService
  }
}

export interface DoclingOperationsConfig {
  storage: StorageProvider
  dataDocuments: DataDocumentsService
}

export type DoclingReprocessOptions = Omit<ReprocessOptions, 'storage' | 'dataDocuments'>
export type DoclingBatchedReprocessOptions = Omit<BatchedReprocessOptions, 'storage' | 'dataDocuments'>

export class DoclingOperationsService extends Service {
  static readonly provide = 'doclingOperations'

  constructor(ctx: any, private readonly cfg: DoclingOperationsConfig) {
    super(ctx, 'doclingOperations')
  }

  /** Run the live comparison/bounded harness; returns the process-style exit code. */
  compare(argv: string[]): Promise<number> {
    return runDoclingCompare(argv)
  }

  reprocess(options: DoclingReprocessOptions): Promise<ReprocessResult> {
    return reprocessCollection({ ...options, storage: this.cfg.storage, dataDocuments: this.cfg.dataDocuments })
  }

  reprocessBatched(options: DoclingBatchedReprocessOptions): Promise<BatchedReprocessResult> {
    return reprocessCollectionBatched({ ...options, storage: this.cfg.storage, dataDocuments: this.cfg.dataDocuments })
  }
}
