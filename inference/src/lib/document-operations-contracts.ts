/**
 * Document-operation provider contracts (#489).
 *
 * Comparison and guarded re-processing are capabilities of a document-processing backend, not of
 * Docling specifically. Backends register a provider through the `documentOperations` Cordis service;
 * the CLI resolves providers by capability/name and never imports a backend implementation directly.
 */
import type {
  BatchedReprocessOptions,
  BatchedReprocessResult,
  ReprocessOptions,
  ReprocessResult,
} from './collection-reprocess.js'

export interface DocumentReprocessRequest extends Omit<BatchedReprocessOptions, 'storage' | 'dataDocuments'> {
  /** Provider-specific settings (for example a backend URL or parser preset). */
  providerOptions?: Record<string, unknown>
}

export interface DocumentCompareRequest {
  /** Source revisions (or provider-specific source ids) to compare. */
  ids?: string[]
  /** Output directory for comparison evidence. */
  out?: string
  /** Preflight/readiness check only. */
  check?: boolean
  /** Provider-defined constrained/bounded diagnostic mode. */
  bounded?: boolean
  /** Provider-specific settings (for example a backend URL or parser preset). */
  providerOptions?: Record<string, unknown>
}

export interface DocumentOperationsProvider {
  name: string
  description?: string
  /** Run the provider's preflight/comparison/bounded flow; returns a process-style exit code. */
  compare?(request: DocumentCompareRequest): Promise<number>
  /** Run a guarded collection re-processing flow; implementations choose batched vs all-at-once. */
  reprocess?(request: DocumentReprocessRequest): Promise<ReprocessResult | BatchedReprocessResult>
}
