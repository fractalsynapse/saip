/**
 * SAIP shared type definitions
 */

/** Adapter scope — visibility/ownership boundary controlling reuse rules */
export type AdapterScope = 'global' | 'domain' | 'project' | 'user'

/** Training linkage declared by a leaf adapter in the registry */
export interface TrainingLinkage {
  /** Registered training strategy plugin name (e.g. 'knowledge_embedding') */
  strategy: string
  /** Data types from the Data API registry that feed this adapter's training */
  data_scopes: string[]
  /**
   * Named collections this strategy consumes (#422). The collection kinds resolve to the
   * strategy's data scopes; the names let the dataset builder read only those collections
   * rather than the whole scope. Absent on legacy adapters.
   */
  collections?: string[]
  /** Strategy-specific defaults for jobs targeting this adapter */
  params?: Record<string, unknown>
}

/** One weighted component inside a composite adapter specification */
export interface CompositeComponent {
  /** Component adapter name (composites may not reference themselves; no cycles) */
  adapter: string
  /** Per-component composition weight wᵢ */
  weight: number
  /** Optional version pin (e.g. '@000012'); default '@latest' resolved at compile time */
  version?: string
}

/** Composition spec for derived adapters merged into a single vLLM artifact */
export interface CompositeSpec {
  /** Overall λ applied to the merged delta; evaluated hyperparameter */
  gain: number
  /** PEFT merge algorithm */
  merge: 'weighted_linear' | 'ties' | 'dare'
  components: CompositeComponent[]
}

/**
 * Profile-level composition data carried by the composite adapter (#422). The strategy legs
 * are the composite components; these maps say which benchmark suite measures each leg and how
 * the leg scores fold into the one aggregate gate score.
 */
export interface ProfileAdapterSpec {
  /** Weight per strategy name in the profile's aggregate benchmark score. */
  benchmarkWeights: Record<string, number>
  /** Suite id measuring each strategy leg; the candidate and incumbent run the same suites. */
  benchmarkSuites: Record<string, string>
}

/** Adapter definition entry in the saip.yaml registry */
export interface AdapterDefinition {
  name: string
  scope: AdapterScope
  project?: string
  user?: string
  description?: string
  /** False for purely-derived (composite) adapters without their own training runs */
  trainable: boolean
  /** Base model this adapter targets; must match all components when compiling */
  base?: string
  /** Present on leaf adapters: how this adapter learns */
  training?: TrainingLinkage
  /**
   * Gate that decides whether a trained version becomes the served one (#385). Absent means
   * today's behavior: a successful job promotes immediately. `recall-benchmark` stages the version
   * and only moves `latest` when the candidate benchmarks above the incumbent by `margin`.
   */
  promotion?: PromotionGate
  /** Present on composite adapters: what it is built from */
  composite?: CompositeSpec
  /** Present on profile composites: how the legs' benchmark scores are aggregated. */
  profile?: ProfileAdapterSpec
}

/** Promotion gate configuration (adapters[].promotion). */
export interface PromotionGate {
  /** Which evaluation must a candidate clear before it can serve. */
  gate: 'recall-benchmark' | 'profile-benchmark'
  /**
   * Improvement required over the incumbent, absolute on the gate scalar (default 0.01).
   * Kept above the loop's measured ±0.005 run-to-run noise so a commit is never a coin flip;
   * with a suite, repeats fold the ±1.5pt single-run spread before the margin applies (#406).
   */
  margin?: number
  /**
   * Id of a declared `suites:` entry (#406). When present, the gate's single scalar is the
   * suite's weighted, repeat-folded score instead of raw recall fidelity. Absent = recall-only.
   */
  suite?: string
}

/** Composition provenance recorded in a compiled adapter's manifest */
export interface CompositionRecord {
  gain: number
  merge: string
  components: Array<{ id: string; version: number; weight: number }>
}

/**
 * Durable data-progression cursor for the knowledge leg (#579).
 *
 * A cursor is keyed by the accepted parent version it belongs to and the collection snapshot it was
 * computed against. It records which document/chunk prefixes were trained (seen), how many rows the
 * last accepted window consumed, and the deterministic replay round. The accepted cursor lives in
 * the adapter lineage (manifest/index cursor_key); the proposal is carried on the job record and
 * dataset manifest until the leaf gate commits the version.
 */
export interface KnowledgeCursorCollection {
  name: string
  digest: string
  snapshot_id?: string
  updated_at?: string
}

export interface KnowledgeCursorSeen {
  /** Content fingerprint of the document at the time it was seen. */
  hash: string
  /** Number of chunks from the start of this document already trained. */
  next_chunk: number
  /** Total chunks in the document when this progress was recorded; a mismatch is a stale cursor. */
  chunk_total: number
}

export interface KnowledgeCursorBounds {
  from_document: string | null
  to_document: string | null
  from_chunk: number | null
  to_chunk: number | null
}

export interface KnowledgeCursorWindow {
  /** Row budget derived from max_steps × micro_batch_size × gradient_accumulation_steps; null means unbounded. */
  row_budget: number | null
  selected_rows: number
  selected_chunks: number
  new_rows: number
  replay_rows: number
  new_rows_available: number
  replay_rows_available: number
  replay_fraction: number
  replay_fraction_requested: number
  new_row_coverage: number
  new_bounds: KnowledgeCursorBounds
  replay_bounds: KnowledgeCursorBounds
  /** Phase 5 deterministic balanced-selection metadata. */
  selection_policy?: 'balanced-diversity-v1'
  selection_seed?: string
  max_chunks_per_document?: number
  collection_coverage?: Record<string, number>
  format_coverage?: Record<string, number>
  graph_coverage?: { covered_documents: number; uncovered_documents: number; uncovered_ids?: string[] }
  changed_rows?: number
  per_document_chunks?: Record<string, number>
}

export interface KnowledgeCursor {
  schema_version: 1
  adapter: string
  /** Accepted parent id this cursor belongs to; null in the job/dataset proposal before promotion. */
  parent: string | null
  /** Parent whose accepted cursor seeded this window (the parent that was committed at cycle start). */
  trained_with_parent: string
  collections: KnowledgeCursorCollection[]
  collection_digest: string
  seen: Record<string, KnowledgeCursorSeen>
  replay_round: number
  window: KnowledgeCursorWindow
}

/** Adapter manifest stored in R2 at adapters/<id>/manifest.json */
export interface AdapterManifest {
  id: string
  base_model: string
  base_revision?: string
  rank: number
  alpha: number
  version: number
  parent?: string
  training_run?: string
  training_method?: 'knowledge_embedding' | 'corrective_sft' | 'weighted_kto'
  /** Registry linkage that produced this version (leaf adapters) */
  strategy?: string
  data_scopes?: string[]
  /** Present when this artifact was compiled from components (composite adapters) */
  composition?: CompositionRecord
  /** Optuna trial that selected the job parameters producing this leaf version, when enabled. */
  optuna_trial?: number
  optuna_study?: string
  /** Storage key of the accepted knowledge cursor for this version (#579). */
  cursor_key?: string
  /** Cross-system correlation identity (job/dataset/optuna) that produced this version (#581). */
  correlation?: RunCorrelation
  metrics?: Record<string, number>
  created_at: string
  updated_at: string
}

/** One promoted version's entry in the index. Enough to answer "what produced this" without reading the version manifest. */
export interface AdapterVersionEntry {
  job_id: string
  base_model: string
  trained_at: string
  records?: number
  /** Accepted warm-start parent id for this version, when it continued an earlier adapter. */
  parent?: string
  /** Storage key of the accepted data cursor for this version, when the knowledge leg produced one (#579). */
  cursor_key?: string
  /** Cross-system correlation identity that produced this version (#581). */
  correlation?: RunCorrelation
}

/** One adapter lineage: its versions and the pointer `@latest` resolves through. */
export interface AdapterLineage {
  latest: number
  versions: Record<string, AdapterVersionEntry>
}

/**
 * Global adapter index stored at `adapters/_index.json`.
 *
 * This replaced the earlier `{ adapters: Record<canonicalId, AdapterManifest>, aliases: {...} }`
 * shape in #198b. That design kept two objects in charge of one fact — a promotion wrote the version
 * record and then moved an alias — so a crash in between left `@latest` naming bytes that were never
 * uploaded. Holding `latest` inside the lineage makes the index write the single commit point, which
 * is what the promotion ordering in `training/src/plugins/r2-sync.ts` depends on. No `aliases` map
 * exists anymore: `@latest` is derived, so it cannot go stale.
 */
export interface AdapterIndex {
  adapters: Record<string, AdapterLineage>
  updated_at: string
}

/**
 * Correlation record shared by job, dataset and gate evidence (#581 Phase 0).
 *
 * Trackio and Optuna can only be joined back to SAIP objects when every artifact of one training
 * cycle names the same job/data/graph/cursor/trial identity. This record is the bounded, durable
 * identity; per-step and per-record detail stays in Trackio/Optuna/storage.
 */
export interface RunCorrelation {
  job_id?: string
  profile?: string
  profile_run_id?: string
  leg?: string
  strategy?: string
  adapter?: string
  version?: number
  parent?: string
  optuna_study?: string
  optuna_trial?: number
  dataset_key?: string
  dataset_sha256?: string
  dataset_records?: number
  cursor_collection_digest?: string
  cursor_trained_with_parent?: string
  cursor_rows?: { selected: number; new: number; replay: number; replay_fraction: number; new_row_coverage: number }
  graph_snapshot_id?: string
  graph_digest?: string
  graph_context_fingerprint?: string
  components?: Array<{ adapter: string; version: number; job_id?: string }>
  test_set_digest?: string
  profile_version?: number
  gate_decision?: string
  /** Phase 5 training-control evidence. */
  checkpoint?: Record<string, unknown>
  validation?: Record<string, unknown>
  retention?: Record<string, unknown>
}

export type LearningJobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'

/** One append-only status change. `detail` carries the runner's short reason, never a log blob. */
export interface JobHistoryEntry {
  at: string
  status: string
  detail?: string
}

/**
 * Persisted learning-job record, stored at `jobs/<id>.json` (design record §2.2).
 *
 * Every field has a named consumer: `dataset.sha256` is the determinism proof #196 is judged by,
 * `artifact` is what `r2Sync` uploads, `version` is assigned only at promotion so a succeeded job
 * that was never promoted says so by leaving it absent, and `history` is the audit trail a
 * training run needs when the process that ran it is gone.
 *
 * There is deliberately no `progress` field: nothing produces a meaningful fraction, and a number
 * that is always 0 or always guessed is worse than no number.
 */
export interface LearningJobRecord {
  id: string
  /** Authenticated principal, from the existing x-saip-caller/principal path. */
  caller?: string
  adapter: string
  strategy: string
  data_scopes: string[]
  /** Named collections selected for this job, when the adapter declares training.collections. */
  collections?: string[]
  /** Profile that requested this job, when created by profile orchestration (#422). */
  profile?: string
  /** Durable profile run that created or reused this job (#422). */
  profile_run_id?: string
  /** Digest of the strategy definition and resolved collection inputs used by profile orchestration (#422). */
  input_fingerprint?: string
  /** Member keys resolved for each selected collection at queue time. */
  resolved_collections?: ResolvedCollection[]
  data_ids?: string[]
  params: Record<string, unknown>
  inherited: { strategy: boolean; data_scopes: boolean; collections?: boolean }
  status: LearningJobStatus
  error?: { code: string; message: string }
  /**
   * P3 output. `sha256` is the determinism proof: it covers the canonical concatenation of the
   * trained bucket files, while `files` keeps each bucket's own hash, record count and loss weight.
   * A rejected sidecar may appear in `files` with `role: 'rejected'` and no weight — it is written for
   * provenance and is never listed in the generated Axolotl config.
   */
  dataset?: {
    key: string
    sha256: string
    records: number
    format: string
    files?: Array<{ key: string; sha256: string; records: number; weight?: number; role: 'target' | 'rejected' }>
    guidance_records?: number
    improved_response_records?: number
    review_metadata?: { key: string; sha256: string; records: number }
    kto_weights?: { desirable: number; undesirable: number }
    kto_weight_semantics?: {
      field: 'weight'
      applied: string
      global_factors: string[]
      sampling_fractions_used: false
    }
  }
  config?: { key: string; sha256: string }
  artifact?: { prefix: string; base_model: string }
  /** Assigned at promotion ONLY; links back via the adapters index. */
  version?: number
  /** Accepted warm-start parent id, when this job continued from an earlier adapter. */
  warm_start_parent?: string
  /** Optuna trial that selected this job's training parameters, when optimization is enabled. */
  optuna_trial?: number
  /** Optuna study that issued `optuna_trial`. */
  optuna_study?: string
  /** Cross-system correlation identity for this training cycle (#581 Phase 0). */
  correlation?: RunCorrelation
  /** Proposed knowledge data cursor for this job (#579); committed to lineage only by the leaf gate. */
  cursor?: KnowledgeCursor
  history: JobHistoryEntry[]
  created_at: string
  updated_at: string
}

/** What `jobs/_index.json` holds per job — enough to filter a list without reading every record. */
export interface LearningJobSummary {
  status: LearningJobStatus
  adapter: string
  strategy: string
  created_at: string
  updated_at: string
  /** Input fingerprint when known. Profile orchestration reads this hint instead of full job history (#483). */
  input_fingerprint?: string
}

/** Index of job summaries. Single-writer: only the training gateway mutates `jobs/`. */
export interface LearningJobIndex {
  jobs: Record<string, LearningJobSummary>
  updated_at: string
}

/** Selector clause naming a subset of the knowledge corpus (saip.yaml `libraries:`). */
export interface LibraryFilter {
  tags?: string[]
  source_type?: 'document' | 'repository' | 'dataset'
  ids?: string[]
}

/** A named library as declared in config. Membership is derived, never authored. */
export interface LibraryDefinition {
  name: string
  description?: string
  filter?: LibraryFilter
  /** Names of other libraries whose members are included in this one (#376 Phase 3b). */
  includes?: string[]
}

/**
 * Materialized library at `libraries/<name>/manifest.json` (#196, epic #64 B3).
 *
 * A manifest records the filter that produced the membership alongside the member keys, so a
 * reader can see *why* a library contains what it does, and so pruning after a config edit is a
 * delete rather than a guess. It is a view over `knowledge/` — no document bytes are copied here,
 * which is what keeps a filter change from duplicating the corpus.
 */
export interface LibraryManifest {
  name: string
  filter: LibraryFilter
  /** Knowledge document keys, sorted. */
  members: string[]
  count: number
  updated_at: string
}

/** Registry of materialized libraries, so a stale manifest can be detected and pruned. */
export interface LibraryIndex {
  libraries: Record<string, { count: number; updated_at: string }>
  updated_at: string
}

/** Knowledge manifest stored in R2 at knowledge/<id>/manifest.json */
export interface KnowledgeManifest {
  id: string
  source: string
  source_type: 'document' | 'repository' | 'dataset'
  license?: string
  hash: string
  size_bytes: number
  created_at: string
  updated_at: string
  tags?: string[]
  /** How the bytes arrived: Data API upload or a collection source. */
  origin?: 'upload' | 'source'
  /** Source revision for provenance: Git commit or versioned arxiv id. */
  source_revision?: string
}

/** Session manifest stored in R2 at sessions/<id>/manifest.json */
export interface SessionManifest {
  id: string
  caller: string
  adapter_id: string
  started_at: string
  completed_at?: string
  message_count: number
  artifact_count: number
}

/** Review task kind (#422). Success reviews judge whether a turn achieved its objective; reactions
 * rate a turn using the human's next message as evidence. */
export type ReviewKind = 'success' | 'reaction'

/** Collection kind (#422). Knowledge collections own documents; session and feedback collections
 * are saved selectors resolved by the training gateway. */
export type CollectionKind = 'knowledge' | 'sessions' | 'feedback'

/** Resolved membership snapshot for one named collection, recorded on a learning job (#422). */
export interface ResolvedCollection {
  name: string
  kind: CollectionKind
  keys: string[]
}

/** Provenance for a feedback record produced by a model review rather than a human click. */
export interface ReviewerProvenance {
  /** Requested reference: `producer` for the session's producing model, or an adapter reference. */
  model: string
  /** Concrete served model used for the call (e.g. `general@000004`). */
  resolved_model?: string
  /** Review task name from configuration. */
  task: string
  prompt_version?: string
  schema_version?: string
  /** ISO 8601 time the reviewer produced the verdict; defaults to `created_at` when omitted. */
  reviewed_at?: string
}

/** Who produced a feedback record. `model-review` is structured success/reaction review output;
 * `systemone` is the legacy self-rating and must not be conflated with either `human` or a review. */
export type FeedbackSource = 'human' | 'systemone' | 'model-review'

/** Feedback record stored in R2 at feedback/<id>.json */
export interface FeedbackRecord {
  id: string
  session_id: string
  message_id?: string
  /** Zero-based position of the target message in the stored conversation, when known. */
  message_index?: number
  /**
   * Scalar reward for a human arrow or legacy self-rating. Required for those sources; absent on
   * `model-review` records, whose outcomes are `success`/`rating`. Keeping it absent means old
   * reward-based consumers ignore reviews until they explicitly handle the review fields.
   */
  reward?: number
  confidence?: number
  dimensions?: Record<string, number>
  feedback_text?: string
  /**
   * Who produced the verdict (#299). `human` is an ↑/↓ the operator clicked in the harness; `systemone`
   * is the legacy model scoring its own turn; `model-review` is a structured success review or reaction
   * rating. The distinction is load-bearing: `weighted_kto` must not weight a self-rating as a user
   * approval, and treating a missing value as unknown rather than as `human` would invalidate every
   * record written before this field existed. Absent therefore means `human`, and the API echoes the
   * resolved value so the inference is visible.
   */
  source?: FeedbackSource
  /**
   * Model self-rating on the operator's −5..+5 scale, distinct from `reward` (the corrective_sft
   * keep/reinforce scalar, validated against `feedback.rewardRange`). Only meaningful with
   * `source: 'systemone'`; rejected outside the range so a malformed self-rating cannot pass as a score.
   */
  approval?: number
  /** Kind of structured model review. Required when `source` is `model-review`. */
  review_kind?: ReviewKind
  /** Decision-model reaction rating on the −5..+5 scale; present for reaction reviews only. */
  rating?: number
  /** Success verdict; present for success reviews only. */
  success?: boolean
  /** What a reviewed turn did well (success reviews). */
  strengths?: string
  /** What a reviewed turn could improve; the guidance SFT consumes. */
  guidance?: string
  /** Reviewer-supplied improved completion, when present. */
  improved_response?: string
  /** Message ids the review used as evidence; for reactions this includes the following human message. */
  evidence_message_ids?: string[]
  /** Reviewer identity and version fields. */
  reviewer?: ReviewerProvenance
  /**
   * The human message that made this turn consequential (#299). The KTO design runs its two invocations
   * *at a turn boundary ending in a human consequence* and conditions the guidance call on that next
   * message; without this id the pairing is unrecoverable from stored data.
   */
  pair_message_id?: string
  created_at: string
}

/** User → adapter mapping entry */
export interface UserEntry {
  id: string
  adapters: {
    inference: string
    training: string
  }
}

/** Platform mode */
export type PlatformMode = 'awake' | 'asleep' | 'down'

/**
 * A composite compile plan: which promoted adapter versions combine into which composite, and how.
 *
 * Declared in shared rather than in the gateway that first produced it (#244) because two packages now
 * need the identical shape: `inference` plans and reports staleness, `training` executes the merge and
 * records the composition. The previous arrangement — a plan type inside `inference/src/lib` — meant the
 * executor would have to define its own copy, which is how a producer and a consumer drift on field names.
 * #233 paid for exactly that with a manifest whose shape each side had imagined.
 */
export interface CompilePlan {
  /** Composite adapter name, without version. */
  name: string
  gain: number
  /** Merge algorithm. Only `weighted_linear` has an executor today; others must be refused, not degraded. */
  merge: string
  /** Base checkpoint every component must share; a mismatch makes the composite meaningless. */
  base?: string
  components: Array<{ id: string; version: number; weight: number }>
}
