/**
 * Descriptor catalog for the pre-#581 Prometheus series (#403, #417, #422).
 *
 * Names and labels are deliberately unchanged so existing Perses panels keep querying real series.
 * Phase 2 moves the emission sites onto typed workflow observations; until then the existing
 * MetricsService calls remain backward-compatible, and these descriptors make the legacy catalog
 * visible to validation, extension tooling and dashboard coverage.
 */
import type { MetricDescriptor, WorkflowMetricPlugin } from '../contracts.js'
import { workflowObservationsPlugin } from './workflows.js'

/** Training durations run in minutes/hours; mirrors lifecycle-metrics JOB_DURATION_BUCKETS. */
export const JOB_DURATION_BUCKETS = [1, 5, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600] as const
export const HTTP_DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 180, 300] as const
export const DOCLING_DURATION_BUCKETS = [1, 5, 15, 30, 60, 120, 300, 600, 1200, 1800] as const

export const LEGACY_METRIC_DESCRIPTORS: readonly MetricDescriptor[] = [
  { name: 'saip_chat_requests_total', kind: 'counter', workflow: 'inference-composite', description: 'Chat requests accepted by the inference gateway.' },
  { name: 'saip_sessions_collected_total', kind: 'counter', workflow: 'session-processing', description: 'Sessions completed and collected by the inference gateway.' },
  { name: 'saip_data_stored_total', kind: 'counter', workflow: 'data-submission', labels: ['kind'], description: 'Data records stored through the inference Data API.' },
  { name: 'saip_docling_conversions_total', kind: 'counter', workflow: 'parsing-collections', labels: ['format', 'status'], description: 'Docling conversion attempts by format and outcome.' },
  { name: 'saip_docling_conversion_duration_seconds', kind: 'histogram', workflow: 'parsing-collections', labels: ['format', 'status'], buckets: DOCLING_DURATION_BUCKETS, description: 'Docling conversion latency.' },
  { name: 'saip_docling_input_bytes_total', kind: 'counter', workflow: 'parsing-collections', labels: ['format', 'status'], description: 'Input bytes submitted to Docling by format and outcome.' },
  { name: 'saip_collection_syncs_total', kind: 'counter', workflow: 'import', labels: ['collection', 'status'], description: 'Collection sync attempts by collection and outcome.' },
  { name: 'saip_collection_last_sync_timestamp_seconds', kind: 'gauge', workflow: 'import', labels: ['collection'], description: 'Timestamp of the last collection sync attempt.' },
  { name: 'saip_reviews_pending', kind: 'gauge', workflow: 'feedback-rating', description: 'Sessions waiting for a reviewer model or retry.' },
  { name: 'saip_reviews_failed', kind: 'gauge', workflow: 'feedback-rating', description: 'Failed review artifacts.' },
  { name: 'saip_review_outcomes_total', kind: 'counter', workflow: 'feedback-rating', labels: ['kind', 'status'], description: 'Review attempts by review kind and outcome.' },
  { name: 'saip_http_request_duration_seconds', kind: 'histogram', workflow: 'inference-composite', labels: ['method', 'route', 'status'], buckets: HTTP_DURATION_BUCKETS, description: 'Inference gateway HTTP request latency.' },
  { name: 'saip_http_errors_total', kind: 'counter', workflow: 'inference-composite', labels: ['method', 'route', 'status'], description: 'Inference gateway HTTP error responses.' },
  { name: 'saip_learning_jobs_queued_total', kind: 'counter', workflow: 'training', description: 'Learning jobs queued.' },
  { name: 'saip_learning_jobs_total', kind: 'counter', workflow: 'training', labels: ['state'], description: 'Learning job lifecycle transitions by state.' },
  { name: 'saip_profile_leg_outcomes_total', kind: 'counter', workflow: 'training', labels: ['profile', 'leg', 'state'], description: 'Profile leg job terminal outcomes.' },
  { name: 'saip_learning_job_duration_seconds', kind: 'histogram', workflow: 'training', labels: ['state'], buckets: JOB_DURATION_BUCKETS, description: 'Learning job duration by terminal state.' },
  { name: 'saip_learning_fidelity', kind: 'gauge', workflow: 'benchmarking', labels: ['adapter'], description: 'Latest recall-benchmark mean fidelity for an adapter.' },
  { name: 'saip_profile_runs_total', kind: 'counter', workflow: 'training', labels: ['profile', 'status'], description: 'Durable profile runs by status.' },
  { name: 'saip_profile_decisions_total', kind: 'counter', workflow: 'compilation-promotion', labels: ['profile', 'verdict'], description: 'Profile gate decisions by verdict.' },
  { name: 'saip_profile_aggregate_score', kind: 'gauge', workflow: 'benchmarking', labels: ['profile', 'side'], description: 'Latest paired profile aggregate score for candidate and incumbent.' },
  { name: 'saip_profile_last_promotion_timestamp_seconds', kind: 'gauge', workflow: 'compilation-promotion', labels: ['profile'], description: 'Timestamp of the last committed profile promotion.' },
]

/** Health series emitted by the kernel itself. */
export const HEALTH_METRIC_DESCRIPTORS: readonly MetricDescriptor[] = [
  { name: 'saip_metrics_plugin_errors_total', kind: 'counter', workflow: 'metrics-health', labels: ['plugin', 'reason'], description: 'Metric plugin installation/handler/reconciler failures.', capabilities: ['plugin-error'] },
  { name: 'saip_metrics_observations_total', kind: 'counter', workflow: 'metrics-health', labels: ['workflow', 'plugin'], description: 'Workflow observations dispatched to a metric plugin.', capabilities: ['scrape'] },
  { name: 'saip_metrics_invalid_observations_total', kind: 'counter', workflow: 'metrics-health', labels: ['workflow', 'reason'], description: 'Workflow observations rejected by contract validation.', capabilities: ['plugin-error'] },
  { name: 'saip_metrics_ledger_errors_total', kind: 'counter', workflow: 'metrics-health', labels: ['reason'], description: 'Durable observation ledger write failures.', capabilities: ['ledger-lag'] },
  { name: 'saip_metrics_reconcile_runs_total', kind: 'counter', workflow: 'metrics-health', labels: ['plugin', 'status'], description: 'Reconciler runs by plugin and outcome.', capabilities: ['reconciliation'] },
  { name: 'saip_metrics_plugins_registered', kind: 'gauge', workflow: 'metrics-health', description: 'Number of registered workflow metric plugins.', capabilities: ['scrape'] },
  { name: 'saip_metrics_descriptors_registered', kind: 'gauge', workflow: 'metrics-health', description: 'Number of registered metric descriptors.', capabilities: ['scrape'] },
]

export const legacyMetricsPlugin: WorkflowMetricPlugin = {
  id: 'legacy-metrics',
  workflows: [
    'data-submission', 'import', 'parsing-collections', 'training', 'benchmarking',
    'compilation-promotion', 'inference-composite', 'session-processing', 'feedback-rating',
    'metrics-health',
  ],
  descriptors: [...LEGACY_METRIC_DESCRIPTORS, ...HEALTH_METRIC_DESCRIPTORS],
  install() { /* descriptors only: existing MetricsService emitters preserve the series names */ },
}

export const BUILTIN_METRIC_PLUGINS: readonly WorkflowMetricPlugin[] = [legacyMetricsPlugin, workflowObservationsPlugin]
