/**
 * Built-in workflow observation plugin (#581 Phase 2).
 *
 * Each descriptor names the observation measure that feeds it; the generic handler emits every
 * measured descriptor for an observation's workflow. Descriptors also declare which capabilities
 * from WORKFLOW_CAPABILITIES they measure so the coverage guard fails on a declared-but-unmeasured
 * workflow or capability. All names/labels are bounded; existing legacy series remain untouched.
 */
import type { MetricDescriptor, WorkflowMetricPlugin, WorkflowObservation } from '../contracts.js'

const SHORT = [0.1, 0.5, 1, 5, 15, 60, 300] as const
const CHARS = [64, 128, 256, 512, 1024, 1600, 2048, 4096, 8192] as const

const D = (
  name: string, kind: MetricDescriptor['kind'], workflow: MetricDescriptor['workflow'],
  description: string, measure: string | undefined, labels: string[], capabilities: string[],
  buckets?: readonly number[],
): MetricDescriptor => ({
  name, kind, workflow, description, ...(measure ? { measure } : {}),
  ...(labels.length ? { labels } : {}), ...(buckets ? { buckets } : {}),
  capabilities, stability: 'experimental',
})

export const WORKFLOW_OBSERVATION_DESCRIPTORS: readonly MetricDescriptor[] = [
  // data submission
  D('saip_data_submission_submissions_total', 'counter', 'data-submission', 'Data submissions by kind and outcome.', 'submissions', ['kind', 'outcome'], ['accept', 'validate']),
  D('saip_data_submission_bytes_total', 'counter', 'data-submission', 'Accepted submission bytes by kind and format.', 'bytes', ['kind', 'format'], ['accept', 'store']),
  D('saip_data_submission_duplicates_total', 'counter', 'data-submission', 'Duplicate submissions by kind.', 'duplicates', ['kind'], ['deduplicate']),
  D('saip_data_submission_records_total', 'counter', 'data-submission', 'Records persisted by kind.', 'records', ['kind'], ['store']),
  // import
  D('saip_import_runs_total', 'counter', 'import', 'Import runs by provider, collection and status.', 'runs', ['provider', 'collection', 'status'], ['run']),
  D('saip_import_documents_total', 'counter', 'import', 'Imported documents by provider, collection and change state.', 'documents', ['provider', 'collection', 'status'], ['fetch', 'change-detect']),
  D('saip_import_bytes_total', 'counter', 'import', 'Bytes fetched by provider and collection.', 'bytes', ['provider', 'collection'], ['fetch']),
  D('saip_import_failures_total', 'counter', 'import', 'Import failures by provider, collection and reason.', 'failures', ['provider', 'collection', 'reason'], ['failure']),
  D('saip_import_cursor_timestamp_seconds', 'gauge', 'import', 'Newest source cursor timestamp by provider and collection.', 'cursor_timestamp', ['provider', 'collection'], ['cursor']),
  // parsing and collections
  D('saip_parse_jobs_total', 'counter', 'parsing-collections', 'Parse jobs by format, processor and status.', 'jobs', ['format', 'processor', 'status'], ['parse']),
  D('saip_parse_duration_seconds', 'histogram', 'parsing-collections', 'Parse latency by format and processor.', 'duration_seconds', ['format', 'processor', 'status'], ['parse'], SHORT),
  D('saip_parse_conversions_total', 'counter', 'parsing-collections', 'Document conversion attempts by format and status.', 'conversions', ['format', 'status'], ['convert']),
  D('saip_parse_fallbacks_total', 'counter', 'parsing-collections', 'Parser/structure fallbacks by format and outcome.', 'fallbacks', ['format', 'outcome'], ['structure']),
  D('saip_collection_materializations_total', 'counter', 'parsing-collections', 'Collection materialization runs by collection and status.', 'materializations', ['collection', 'status'], ['materialize']),
  D('saip_collection_members', 'gauge', 'parsing-collections', 'Collection member count.', 'members', ['collection'], ['materialize']),
  D('saip_collection_freshness_seconds', 'gauge', 'parsing-collections', 'Age since the last collection snapshot.', 'freshness_seconds', ['collection'], ['freshness']),
  // knowledge graph
  D('saip_graph_ingest_runs_total', 'counter', 'knowledge-graph', 'Graph ingest/rebuild runs by collection and status.', 'runs', ['collection', 'status'], ['ingest']),
  D('saip_graph_build_duration_seconds', 'histogram', 'knowledge-graph', 'Graph build latency by collection and status.', 'duration_seconds', ['collection', 'status'], ['ingest'], SHORT),
  D('saip_graph_documents_total', 'gauge', 'knowledge-graph', 'Graph documents by collection and state.', 'documents', ['collection', 'state'], ['coverage']),
  D('saip_graph_links_total', 'counter', 'knowledge-graph', 'Graph link resolutions by collection and status.', 'links', ['collection', 'status'], ['resolve-links']),
  D('saip_graph_unresolved_links', 'gauge', 'knowledge-graph', 'Unresolved graph links by collection.', 'unresolved_links', ['collection'], ['resolve-links', 'quality']),
  D('saip_graph_stale_collections', 'gauge', 'knowledge-graph', 'Stale graph collections.', 'stale_collections', [], ['freshness']),
  D('saip_graph_quality_score', 'gauge', 'knowledge-graph', 'Graph quality benchmark score by collection and metric.', 'quality_score', ['collection', 'metric'], ['quality']),
  // chunking and linking
  D('saip_chunk_documents_total', 'counter', 'chunking-linking', 'Documents chunked by strategy, format and chunker.', 'documents', ['strategy', 'format', 'chunker'], ['chunk']),
  D('saip_chunk_count_total', 'counter', 'chunking-linking', 'Chunks produced by strategy, format and chunker.', 'chunks', ['strategy', 'format', 'chunker'], ['chunk']),
  D('saip_chunk_size_chars', 'histogram', 'chunking-linking', 'Chunk size in characters by strategy and format.', 'chunk_chars', ['strategy', 'format'], ['chunk'], CHARS),
  D('saip_chunk_graph_envelope_ratio', 'gauge', 'chunking-linking', 'Share of row text occupied by the graph envelope.', 'graph_envelope_ratio', ['strategy', 'format'], ['graph-envelope']),
  D('saip_chunk_truncation_risk_total', 'counter', 'chunking-linking', 'Rows at risk of sequence truncation by strategy and reason.', 'truncation_risk', ['strategy', 'reason'], ['graph-envelope', 'chunk']),
  D('saip_chunk_link_diagnostics_total', 'counter', 'chunking-linking', 'Per-chunk link diagnostics by strategy and kind.', 'link_diagnostics', ['strategy', 'kind'], ['link-diagnostics']),
  D('saip_chunk_weighted_rows_total', 'counter', 'chunking-linking', 'Weighted training rows by strategy and kind.', 'weighted_rows', ['strategy', 'kind'], ['weight']),
  // dataset preparation
  D('saip_dataset_exports_total', 'counter', 'dataset-preparation', 'Dataset exports by strategy and outcome.', 'exports', ['strategy', 'outcome'], ['export']),
  D('saip_dataset_export_duration_seconds', 'histogram', 'dataset-preparation', 'Dataset export latency by strategy.', 'duration_seconds', ['strategy'], ['export', 'manifest'], SHORT),
  D('saip_dataset_rows_total', 'counter', 'dataset-preparation', 'Dataset rows by strategy and role.', 'rows', ['strategy', 'role'], ['export', 'manifest']),
  D('saip_dataset_cursor_new_row_coverage', 'gauge', 'dataset-preparation', 'New-row coverage of the cursor window by strategy and profile.', 'new_row_coverage', ['strategy', 'profile'], ['select-new', 'cursor']),
  D('saip_dataset_cursor_replay_fraction', 'gauge', 'dataset-preparation', 'Replay fraction of the cursor window by strategy and profile.', 'replay_fraction', ['strategy', 'profile'], ['select-replay', 'cursor']),
  D('saip_dataset_cursor_selected_rows', 'gauge', 'dataset-preparation', 'Selected rows in the cursor window by strategy and kind.', 'selected_rows', ['strategy', 'kind'], ['cursor', 'select-new', 'select-replay']),
  D('saip_dataset_skipped_rows_total', 'counter', 'dataset-preparation', 'Rows dropped before export by strategy and reason.', 'skipped_rows', ['strategy', 'reason'], ['filter']),
  D('saip_dataset_heldout_exclusions_total', 'counter', 'dataset-preparation', 'Records excluded as held-out evaluation by strategy and reason.', 'heldout_exclusions', ['strategy', 'reason'], ['held-out-exclusion']),
  D('saip_dataset_row_length_chars', 'histogram', 'dataset-preparation', 'Export row length in characters by strategy.', 'row_chars', ['strategy'], ['filter'], CHARS),
  // training
  D('saip_training_jobs_total', 'counter', 'training', 'Training jobs by strategy and state.', 'jobs', ['strategy', 'state'], ['lifecycle']),
  D('saip_training_duration_seconds', 'histogram', 'training', 'Training job duration by strategy and outcome.', 'duration_seconds', ['strategy', 'outcome'], ['lifecycle'], [1, 5, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600]),
  D('saip_training_steps_total', 'counter', 'training', 'Training steps completed.', 'steps', ['strategy'], ['progress']),
  D('saip_training_loss', 'gauge', 'training', 'Last observed training loss by strategy and kind.', 'loss', ['strategy', 'kind'], ['loss']),
  D('saip_training_throughput_tokens', 'gauge', 'training', 'Training tokens per second by strategy.', 'tokens_per_second', ['strategy'], ['throughput']),
  D('saip_training_memory_bytes', 'gauge', 'training', 'Training GPU memory bytes by strategy.', 'memory_bytes', ['strategy'], ['memory']),
  D('saip_training_artifact_bytes', 'gauge', 'training', 'Training artifact bytes by strategy.', 'artifact_bytes', ['strategy'], ['artifact']),
  // hyperparameter tuning
  D('saip_optuna_asks_total', 'counter', 'hyperparameter-tuning', 'Optuna ask calls by study, space and outcome.', 'asks', ['study', 'space', 'outcome'], ['ask', 'trial']),
  D('saip_optuna_tells_total', 'counter', 'hyperparameter-tuning', 'Optuna tell calls by study, outcome and trial state.', 'tells', ['study', 'outcome', 'state'], ['tell', 'trial']),
  D('saip_optuna_trials_total', 'counter', 'hyperparameter-tuning', 'Optuna trials by study and state.', 'trials', ['study', 'state'], ['trial']),
  D('saip_optuna_trial_value', 'gauge', 'hyperparameter-tuning', 'Trial objective value by study.', 'value', ['study'], ['objective']),
  D('saip_optuna_failures_total', 'counter', 'hyperparameter-tuning', 'Optuna failures by study and reason.', 'failures', ['study', 'reason'], ['failure']),
  D('saip_optuna_trial_duration_seconds', 'histogram', 'hyperparameter-tuning', 'Optuna trial duration by study and state.', 'duration_seconds', ['study', 'state'], ['trial'], SHORT),
  D('saip_optuna_best_trial_value', 'gauge', 'hyperparameter-tuning', 'Best completed trial value by study.', undefined, ['study'], ['objective', 'trial']),
  D('saip_optuna_latest_trial_state', 'gauge', 'hyperparameter-tuning', 'Latest trial state (one-hot) by study and state.', undefined, ['study', 'state'], ['trial']),
  D('saip_optuna_running_trials', 'gauge', 'hyperparameter-tuning', 'Running trial count by study.', undefined, ['study'], ['trial']),
  // benchmarking
  D('saip_benchmark_suites_total', 'counter', 'benchmarking', 'Benchmark suite/provider runs by adapter, suite and status.', 'suites', ['adapter', 'suite', 'provider', 'status'], ['suite']),
  D('saip_benchmark_duration_seconds', 'histogram', 'benchmarking', 'Benchmark suite duration by suite.', 'duration_seconds', ['suite'], ['suite'], SHORT),
  D('saip_benchmark_scores', 'gauge', 'benchmarking', 'Benchmark score by adapter, suite and leg.', 'score', ['adapter', 'suite', 'leg'], ['score']),
  D('saip_benchmark_samples', 'gauge', 'benchmarking', 'Eligible benchmark sample count by adapter and suite.', 'samples', ['adapter', 'suite'], ['sample-size']),
  D('saip_benchmark_variance', 'gauge', 'benchmarking', 'Benchmark score variance by suite.', 'variance', ['suite'], ['variance']),
  D('saip_benchmark_unmeasured_total', 'counter', 'benchmarking', 'Unmeasured benchmark/gate outcomes by adapter, suite and reason.', 'unmeasured', ['adapter', 'suite', 'reason'], ['unmeasured']),
  D('saip_benchmark_gate_decisions_total', 'counter', 'benchmarking', 'Benchmark gate decisions by profile and decision.', 'decisions', ['profile', 'decision'], ['gate']),
  D('saip_benchmark_score_delta', 'gauge', 'benchmarking', 'Paired score delta by profile and decision.', 'score_delta', ['profile', 'decision'], ['gate']),
  // compilation and promotion
  D('saip_composite_compiles_total', 'counter', 'compilation-promotion', 'Composite compile runs by profile and outcome.', 'compiles', ['profile', 'outcome'], ['compile']),
  D('saip_composite_compile_duration_seconds', 'histogram', 'compilation-promotion', 'Composite compile latency by profile and merge.', 'duration_seconds', ['profile', 'merge'], ['compile'], SHORT),
  D('saip_composite_components', 'gauge', 'compilation-promotion', 'Composite component count by profile.', 'components', ['profile'], ['component']),
  D('saip_promotion_decisions_total', 'counter', 'compilation-promotion', 'Promotion decisions by adapter, decision and gate.', 'decisions', ['adapter', 'decision', 'gate'], ['decision']),
  D('saip_cursor_commits_total', 'counter', 'compilation-promotion', 'Accepted cursor commits/rollbacks by adapter and outcome.', 'cursor_commits', ['adapter', 'outcome'], ['cursor-commit']),
  // inference via composites
  D('saip_inference_requests_total', 'counter', 'inference-composite', 'Inference requests by profile, adapter, route and outcome.', 'requests', ['profile', 'adapter', 'route', 'outcome'], ['request', 'error']),
  D('saip_inference_duration_seconds', 'histogram', 'inference-composite', 'Inference request latency by profile, adapter and route.', 'duration_seconds', ['profile', 'adapter', 'route'], ['latency'], [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300]),
  D('saip_inference_tokens_total', 'counter', 'inference-composite', 'Inference tokens by profile, adapter and direction.', 'tokens', ['profile', 'adapter', 'direction'], ['tokens']),
  D('saip_inference_adapter_loads_total', 'counter', 'inference-composite', 'Adapter load/evict events by adapter and outcome.', 'adapter_loads', ['adapter', 'outcome'], ['adapter-load']),
  D('saip_inference_fallbacks_total', 'counter', 'inference-composite', 'Inference fallbacks by profile and reason.', 'fallbacks', ['profile', 'reason'], ['fallback']),
  // sessions
  D('saip_sessions_processed_total', 'counter', 'session-processing', 'Sessions collected/imported by source and outcome.', 'sessions', ['source', 'outcome'], ['collect', 'import']),
  D('saip_session_messages', 'histogram', 'session-processing', 'Messages per session by source.', 'messages', ['source'], ['message-count'], [1, 2, 4, 8, 16, 32, 64, 128]),
  D('saip_session_parse_failures_total', 'counter', 'session-processing', 'Session parse failures by source and reason.', 'failures', ['source', 'reason'], ['parse', 'failure']),
  // feedback and rating
  D('saip_feedback_records_total', 'counter', 'feedback-rating', 'Feedback records by source, kind and rating bucket.', 'records', ['source', 'kind', 'rating_bucket'], ['record', 'rating']),
  D('saip_review_attempts_total', 'counter', 'feedback-rating', 'Review attempts by kind and status.', 'attempts', ['kind', 'status'], ['review']),
  D('saip_review_latency_seconds', 'histogram', 'feedback-rating', 'Review latency by kind.', 'duration_seconds', ['kind'], ['review'], SHORT),
  D('saip_feedback_coverage_ratio', 'gauge', 'feedback-rating', 'Feedback coverage ratio by kind.', 'coverage_ratio', ['kind'], ['coverage']),
  D('saip_review_backlog', 'gauge', 'feedback-rating', 'Pending review backlog by kind.', 'backlog', ['kind'], ['backlog']),
]

const DESCRIPTORS_BY_WORKFLOW = new Map<string, MetricDescriptor[]>()
for (const descriptor of WORKFLOW_OBSERVATION_DESCRIPTORS) {
  const list = DESCRIPTORS_BY_WORKFLOW.get(descriptor.workflow) ?? []
  list.push(descriptor)
  DESCRIPTORS_BY_WORKFLOW.set(descriptor.workflow, list)
}

function labelsFor(descriptor: MetricDescriptor, observation: WorkflowObservation): Record<string, string> | undefined {
  const out: Record<string, string> = {}
  for (const key of descriptor.labels ?? []) {
    let value: unknown = observation.dimensions?.[key]
    if (value === undefined) {
      if (key === 'workflow') value = observation.workflow
      else if (key === 'stage') value = observation.stage
      else if (key === 'outcome') value = observation.outcome
      else if (key === 'source') value = observation.source
    }
    if (value === undefined || value === null || value === '') return undefined
    out[key] = String(value)
  }
  return out
}

export const workflowObservationsPlugin: WorkflowMetricPlugin = {
  id: 'workflow-observations',
  workflows: [
    'data-submission', 'import', 'parsing-collections', 'knowledge-graph', 'chunking-linking',
    'dataset-preparation', 'training', 'hyperparameter-tuning', 'benchmarking',
    'compilation-promotion', 'inference-composite', 'session-processing', 'feedback-rating',
    'metrics-health',
  ],
  descriptors: WORKFLOW_OBSERVATION_DESCRIPTORS,
  install(api) {
    api.onObservation((observation) => {
      for (const descriptor of DESCRIPTORS_BY_WORKFLOW.get(observation.workflow) ?? []) {
        if (!descriptor.measure) continue
        const value = observation.measures[descriptor.measure]
        if (typeof value !== 'number' || !Number.isFinite(value)) continue
        const labels = labelsFor(descriptor, observation)
        if (!labels) continue
        api.emitMetric(descriptor.name, labels, value)
      }
    })
  },
}
