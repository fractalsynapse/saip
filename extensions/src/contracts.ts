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

/** A training strategy contributed by an extension package. */
export interface TrainingStrategyPlugin {
  /** Canonical snake_case, matched against the adapter's `training.strategy`. */
  readonly name: string
  /** Human-readable facts about what the build ignored, filled during `build()`. */
  notes?: string[]
  /** Which resolved scopes this strategy reads. */
  readonly consumes: readonly ScopeKind[]
  /** Dataset format recorded in the job manifest. */
  readonly format: string
  build(input: StrategyInput): Promise<StrategyRow[]>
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
}

export interface BenchmarkSample {
  /** The provider's scalar for this run. */
  score: number
  /** Optional per-component breakdown carried into the suite result for diagnosis. */
  components?: Record<string, number>
  /** Optional evidence identity recorded with the suite result. */
  identity?: BenchmarkProviderIdentity
}

/** A benchmark provider contributed by an extension package. */
export interface BenchmarkProvider {
  readonly name: string
  run(target: BenchmarkTarget, params: Record<string, unknown>): Promise<BenchmarkSample>
}

/** Contribution kinds the training target consumes. */
export const TRAINING_CONTRIBUTION_KINDS = ['strategy', 'benchmark-provider'] as const
/** Contribution kinds reserved for the inference target. */
export const INFERENCE_CONTRIBUTION_KINDS = ['knowledge-source', 'document-processor', 'chunker', 'review-task'] as const
