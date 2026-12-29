/**
 * Public implementation contracts for extension packages (#422).
 *
 * These are the stable shapes target gateways validate and consume. Extension packages import
 * them as types from `@saip/extensions` (the peer dependency) and never need to import
 * `@saip/inference` or `@saip/training` internals.
 */

import type { LearningJobRecord, ScopeKind, StorageProvider } from '@saip/shared'

/** Model-review provenance and guidance retained on a training row (#422). */
export interface StrategyReview {
  id: string
  kind: 'success' | 'reaction'
  success?: boolean
  rating?: number
  strengths?: string
  guidance?: string
  improved_response?: string
  task?: string
  model?: string
  resolved_model?: string
  prompt_version?: string
  schema_version?: string
  /** Whether the row content is the original assistant response or the reviewer's improvement. */
  content_source?: 'original' | 'improved'
}

/** One row of an Axolotl-ready dataset. Absent `weight` means context, not signal. */
export interface StrategyRow {
  role: string
  content: string
  /** |reward| / 3 for a rated message; undefined for context-only turns, which are never targets. */
  weight?: number
  /**
   * SFT rows use the string form ('correct' = keep and reinforce, 'corrected' = exclude from targets).
   * Preference rows use a **boolean** — axolotl's KTO `field_label` is desirable/undesirable.
   */
  label?: 'correct' | 'corrected' | boolean
  /** Where the row came from, so a bad dataset can be traced to a session instead of guessed at. */
  provenance?: { session_id: string; message_id?: string }
  /** Sort key. Emitted, because a dataset whose order cannot be re-derived is not reproducible. */
  created_at: string
  /** Explicit context replacing the accumulated conversation for THIS target's instruction. */
  instruction_context?: Array<{ role: string; content: string }>
  /** KTO prompt context: the question this completion answers, plus the user's reaction. */
  prompt?: string
  /** Magnitude bucket name; the only route a reward magnitude takes to the trainer. */
  bucket?: string
  /** Per-row audit dimensions; never a trainer weight. */
  dimensions?: Record<string, number>
  /** Model-review verdict, guidance and provenance carried into the dataset contract (#422). */
  review?: StrategyReview
}

export interface StrategyInput {
  storage: StorageProvider
  job: LearningJobRecord
}

/** Optional structured build metadata (for example graph-context coverage and sidecar rows). */
export interface StrategyBuildMetadata {
  [key: string]: unknown
}

/** Result of a strategy build that also reports dataset-level metadata. */
export interface StrategyBuildResult {
  rows: StrategyRow[]
  metadata?: StrategyBuildMetadata
}

/** A training strategy contributed by an extension package. */
export interface TrainingStrategyPlugin {
  /** Canonical snake_case, matched against an adapter's `training.strategy`. */
  readonly name: string
  /** Human-readable facts about what the build ignored, filled during `build()`. */
  notes?: string[]
  /** Which resolved scopes this strategy reads. */
  readonly consumes: readonly ScopeKind[]
  /** Dataset format recorded in the job manifest. */
  readonly format: string
  build(input: StrategyInput): Promise<StrategyRow[]>
  /** Optional build+metadata path; dataset export writes metadata sidecars and manifest fields. */
  buildWithMetadata?(input: StrategyInput): Promise<StrategyBuildResult>
}

/** The artifact under measurement: a pinned adapter version. */
export interface BenchmarkTarget {
  adapter: string
  version: number
}

/** Evidence identity a benchmark provider attaches to its sample (#422). */
export interface BenchmarkProviderIdentity {
  /** Provider/version marker (e.g. a harness version or pinned evaluator name). */
  version?: string
  /** Digest of the exact test set/config used for this measurement. */
  testSetDigest?: string
  /** Reviewer or instrument identity, when distinct from the provider name. */
  reviewer?: string
  /** Materialized unified graph snapshot used by this measurement (#506). */
  snapshotId?: string
  /** Content digest of the materialized graph snapshot. */
  graphDigest?: string
  /** Collections held out for this evaluation. */
  heldOutCollections?: string[]
  /** Evaluation representation or ablation arm (auto/doclang/processed/graph_context). */
  representation?: string
  /** Named ablation when multiple arms were measured. */
  ablation?: string
}

export interface BenchmarkTestResult {
  id: string
  score: number
  [key: string]: unknown
}

export interface BenchmarkSample {
  /** The provider's scalar for this run. */
  score: number
  /** Optional per-component breakdown carried into the suite result for diagnosis. */
  components?: Record<string, number>
  /** Optional per-test rows for benchmark evidence and candidate/incumbent comparison. */
  tests?: BenchmarkTestResult[]
  /** Optional evidence identity recorded with the suite result. */
  identity?: BenchmarkProviderIdentity
}

/** A benchmark provider contributed by an extension package. */
export interface BenchmarkProvider {
  readonly name: string
  run(target: BenchmarkTarget, params: Record<string, unknown>): Promise<BenchmarkSample>
}

/** Minimal storage view exposed to extension knowledge sources. */
export interface ExtensionKnowledgeStorage {
  get(key: string): Promise<string | undefined>
  put(key: string, value: string): Promise<void>
  list(prefix: string): Promise<string[]>
}

export interface KnowledgeSourceIngestInput {
  /** Source identifier, e.g. `<collection>/<relative-path>`. */
  source: string
  source_type?: 'document' | 'repository' | 'dataset'
  content: Uint8Array
  tags?: string[]
  license?: string
  /** Revision/commit/version provenance when the source has one. */
  revision?: string
}

export interface KnowledgeSourceIngestResult {
  status: 'ingested' | 'duplicate' | 'failed'
  id?: string
  error?: { code: string; message: string }
}

export interface KnowledgeSourceContext {
  collection: string
  sourceIndex: number
  /** The source object from the collection declaration (type plus package-specific options). */
  config: Record<string, unknown>
  /** Persisted state from the previous successful sync, when the source returned one. */
  state?: unknown
  storage: ExtensionKnowledgeStorage
  /** Run one document through the gateway's processor/storage/index pipeline. */
  ingest(input: KnowledgeSourceIngestInput): Promise<KnowledgeSourceIngestResult>
}

export interface KnowledgeSourceSyncResult {
  fetched?: number
  ingested: number
  duplicates: number
  failed: number
  skipped?: Array<{ path: string; reason: string }>
  errors?: Array<{ source?: string; code: string; message: string }>
  /** Persisted for the next sync under the collection's per-source state key. */
  state?: unknown
}

export interface KnowledgeSourceContribution {
  /** Must equal the contribution name and the source `type` used in saip.yaml. */
  type: string
  sync(context: KnowledgeSourceContext): Promise<KnowledgeSourceSyncResult>
}

export interface ExtensionProcessMeta {
  sourceType: 'document' | 'repository' | 'dataset'
  ext?: string
  /** Deployment environment; processors may read their own scoped integration settings. */
  env?: Record<string, string | undefined>
}

export interface ExtensionProcessedDoc {
  intermediate: string
  processedBy: string
  frontmatter?: Record<string, unknown>
}

export interface DocumentProcessorContribution {
  name: string
  /** Higher values win dispatch; equal priority preserves registration order. */
  priority?: number
  accepts(meta: ExtensionProcessMeta): boolean
  process(content: Uint8Array, meta: ExtensionProcessMeta): Promise<ExtensionProcessedDoc>
}

export interface ExtensionChunkerMeta {
  ext?: string
  sourceType?: 'document' | 'repository' | 'dataset'
  chunkerName?: string
}

export interface ExtensionChunkOptions {
  maxChars: number
  sequenceLen: number
}

export interface ExtensionChunk {
  content: string
  index: number
  total?: number
}

export interface ChunkerContribution {
  name: string
  accepts(meta: ExtensionChunkerMeta): boolean
  /** Lossless chunkers must satisfy `chunks.map(c => c.content).join('') === text`. */
  chunk(text: string, options: ExtensionChunkOptions, meta: ExtensionChunkerMeta): ExtensionChunk[]
}

export interface ExtensionChatMessage {
  role: string
  content: string
}

export interface ReviewTaskInput {
  task: { name: string; kind: 'success' | 'reaction' }
  sessionId: string
  target: { id?: string; index: number; content: string }
  transcript: ExtensionChatMessage[]
  human?: ExtensionChatMessage
  evidenceIds: string[]
}

export interface ReviewTaskOutput {
  success?: boolean
  strengths?: string
  guidance?: string
  rating?: number
  improved_response?: string
}

export interface ReviewTaskContribution {
  name: string
  kind: 'success' | 'reaction'
  /** Prompt/schema version recorded in reviewer provenance; defaults to the task declaration. */
  version?: string
  prompt(input: ReviewTaskInput): ExtensionChatMessage[]
  responseSchema: { name: string; schema: Record<string, unknown> }
  parse(raw: string): ReviewTaskOutput
}

/** Contribution kinds the training target consumes. */
export const TRAINING_CONTRIBUTION_KINDS = ['strategy', 'benchmark-provider'] as const
/** Contribution kinds reserved for the inference target. */
export const INFERENCE_CONTRIBUTION_KINDS = ['knowledge-source', 'document-processor', 'chunker', 'review-task'] as const
