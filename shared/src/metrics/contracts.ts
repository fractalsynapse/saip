/**
 * Workflow metric plugin contracts (#581).
 *
 * Workflow code emits typed observations; metric plugins own descriptors and map observations to
 * Prometheus series. Plugin authors declare the bounded label set up front so a workflow can evolve
 * its measurements without adding high-cardinality labels or editing the exporter.
 */
import type { RunCorrelation } from '../types.js'

export const WORKFLOW_IDS = [
  'data-submission',
  'import',
  'parsing-collections',
  'knowledge-graph',
  'chunking-linking',
  'dataset-preparation',
  'training',
  'hyperparameter-tuning',
  'benchmarking',
  'compilation-promotion',
  'inference-composite',
  'session-processing',
  'feedback-rating',
  'metrics-health',
] as const

export type WorkflowId = typeof WORKFLOW_IDS[number]

export type MetricKind = 'counter' | 'gauge' | 'histogram'
export type ObservationOutcome = 'succeeded' | 'failed' | 'skipped' | 'deferred' | 'cancelled'
export type ObservationSource = 'inference' | 'training' | 'cli' | 'worker'

/** Workflow/capability registry the coverage guard and plugins are checked against. */
export const WORKFLOW_CAPABILITIES: ReadonlyArray<{ id: WorkflowId; title: string; capabilities: readonly string[] }> = [
  { id: 'data-submission', title: 'Data submission', capabilities: ['accept', 'validate', 'deduplicate', 'store'] },
  { id: 'import', title: 'Import', capabilities: ['run', 'fetch', 'change-detect', 'failure', 'cursor'] },
  { id: 'parsing-collections', title: 'Parsing and collections', capabilities: ['parse', 'convert', 'structure', 'materialize', 'freshness'] },
  { id: 'knowledge-graph', title: 'Knowledge graph', capabilities: ['ingest', 'resolve-links', 'coverage', 'freshness', 'quality'] },
  { id: 'chunking-linking', title: 'Chunking and linking', capabilities: ['chunk', 'weight', 'graph-envelope', 'link-diagnostics'] },
  { id: 'dataset-preparation', title: 'Dataset preparation', capabilities: ['export', 'select-new', 'select-replay', 'cursor', 'filter', 'held-out-exclusion', 'manifest'] },
  { id: 'training', title: 'Training', capabilities: ['lifecycle', 'progress', 'loss', 'throughput', 'memory', 'artifact'] },
  { id: 'hyperparameter-tuning', title: 'Hyperparameter optimization', capabilities: ['ask', 'tell', 'trial', 'objective', 'failure'] },
  { id: 'benchmarking', title: 'Benchmarking', capabilities: ['suite', 'score', 'sample-size', 'variance', 'unmeasured', 'gate'] },
  { id: 'compilation-promotion', title: 'Compilation and promotion', capabilities: ['compile', 'component', 'decision', 'cursor-commit'] },
  { id: 'inference-composite', title: 'Inference via composites', capabilities: ['request', 'latency', 'tokens', 'adapter-load', 'fallback', 'error'] },
  { id: 'session-processing', title: 'Session processing', capabilities: ['collect', 'import', 'parse', 'message-count', 'failure'] },
  { id: 'feedback-rating', title: 'Feedback and rating generation', capabilities: ['record', 'review', 'rating', 'coverage', 'backlog'] },
  { id: 'metrics-health', title: 'Metrics health and catalog', capabilities: ['scrape', 'plugin-error', 'ledger-lag', 'reconciliation'] },
]

/** Bounded dimensions observation producers may attach. IDs/free-text never belong here. */
export const ALLOWED_DIMENSION_KEYS = new Set([
  'workflow', 'stage', 'outcome', 'source', 'profile', 'leg', 'adapter', 'strategy',
  'provider', 'format', 'collection', 'decision', 'reason', 'role', 'kind', 'gate', 'model',
  'study', 'space', 'state', 'side', 'verdict', 'status', 'method', 'route', 'category',
  'variant', 'chunker', 'subject', 'unit', 'plugin', 'suite', 'processor', 'rating_bucket', 'direction', 'merge', 'metric',
])

/** Label keys that would create unbounded cardinality if used on a Prometheus series. */
export const FORBIDDEN_LABEL_KEYS = new Set([
  'job_id', 'run_id', 'trace_id', 'span_id', 'session_id', 'message_id', 'document_id', 'doc_id',
  'test_id', 'test_case_id', 'feedback_id', 'collection_key', 'path', 'url', 'email', 'user_id',
])

export interface MetricDescriptor {
  /** Prometheus series name, e.g. `saip_training_jobs_total`. */
  name: string
  kind: MetricKind
  workflow: WorkflowId
  description: string
  unit?: 'count' | 'seconds' | 'bytes' | 'ratio' | 'tokens' | 'characters'
  /** Complete label allowlist for this series; omitted/empty means unlabelled. */
  labels?: readonly string[]
  buckets?: readonly number[]
  stability?: 'experimental' | 'stable'
  /** Observation measure key that automatically feeds this descriptor (Phase 2). */
  measure?: string
  /** Capability names from WORKFLOW_CAPABILITIES covered by this descriptor (coverage guard). */
  capabilities?: readonly string[]
}

export interface WorkflowObservation {
  workflow: WorkflowId
  stage: string
  outcome?: ObservationOutcome
  source: ObservationSource
  /** Cross-system identity for this observation, when it belongs to a training cycle. */
  run?: RunCorrelation
  /** Bounded Prometheus dimensions; validated against ALLOWED_DIMENSION_KEYS. */
  dimensions?: Record<string, string | number | boolean | undefined>
  measures: Record<string, number>
  /** Durable per-record reference for ledger/Trackio drilldown; never emitted as a Prometheus label. */
  subject?: { kind: string; id: string }
}

export interface WorkflowMetricPluginApi {
  registerDescriptor(descriptor: MetricDescriptor): void
  onObservation(handler: (observation: WorkflowObservation) => void | Promise<void>): void
  /** Emit a registered descriptor with bounded labels; values must be finite. */
  emitMetric(name: string, labels: Record<string, string | number | boolean | undefined>, value?: number): void
  /** Register a reconciler for durable state that exists without an event (runs every interval). */
  registerReconciler(id: string, handler: (api: WorkflowMetricPluginApi) => void | Promise<void>): void
}

export interface WorkflowMetricPlugin {
  id: string
  workflows: readonly WorkflowId[]
  descriptors: readonly MetricDescriptor[]
  install(api: WorkflowMetricPluginApi): void | Promise<void>
}

export class MetricPluginError extends Error {
  constructor(message: string, readonly code:
    'invalid_descriptor' | 'duplicate_descriptor' | 'invalid_label' | 'invalid_plugin' | 'invalid_observation' | 'unknown_descriptor') {
    super(message)
    this.name = 'MetricPluginError'
  }
}

const NAME = /^saip_[a-z][a-z0-9_]*$/
const LABEL = /^[a-z][a-z0-9_]*$/
const WORKFLOW_SET = new Set<string>(WORKFLOW_IDS)
const SOURCES = new Set<string>(['inference', 'training', 'cli', 'worker'])
const OUTCOMES = new Set<string>(['succeeded', 'failed', 'skipped', 'deferred', 'cancelled'])

export function validateMetricDescriptor(descriptor: MetricDescriptor): void {
  if (!descriptor || typeof descriptor !== 'object') {
    throw new MetricPluginError('metric descriptor must be an object', 'invalid_descriptor')
  }
  if (!NAME.test(descriptor.name ?? '')) {
    throw new MetricPluginError(`metric name "${String(descriptor.name)}" must match saip_<workflow>_…`, 'invalid_descriptor')
  }
  if (!['counter', 'gauge', 'histogram'].includes(descriptor.kind)) {
    throw new MetricPluginError(`metric "${descriptor.name}" has unsupported kind "${String(descriptor.kind)}"`, 'invalid_descriptor')
  }
  if (descriptor.kind === 'counter' && !descriptor.name.endsWith('_total')) {
    throw new MetricPluginError(`counter "${descriptor.name}" must end _total`, 'invalid_descriptor')
  }
  if (!WORKFLOW_SET.has(descriptor.workflow)) {
    throw new MetricPluginError(`metric "${descriptor.name}" has unknown workflow "${String(descriptor.workflow)}"`, 'invalid_descriptor')
  }
  if (typeof descriptor.description !== 'string' || descriptor.description.trim() === '') {
    throw new MetricPluginError(`metric "${descriptor.name}" needs a description`, 'invalid_descriptor')
  }
  const labels = descriptor.labels ?? []
  if (new Set(labels).size !== labels.length) {
    throw new MetricPluginError(`metric "${descriptor.name}" repeats a label name`, 'invalid_descriptor')
  }
  for (const label of labels) {
    if (!LABEL.test(label)) throw new MetricPluginError(`metric "${descriptor.name}" has invalid label "${label}"`, 'invalid_label')
    if (FORBIDDEN_LABEL_KEYS.has(label)) throw new MetricPluginError(`metric "${descriptor.name}" uses high-cardinality label "${label}"`, 'invalid_label')
    if (!ALLOWED_DIMENSION_KEYS.has(label)) throw new MetricPluginError(`metric "${descriptor.name}" label "${label}" is not on the dimension allowlist`, 'invalid_label')
  }
  if (descriptor.buckets !== undefined) {
    if (!descriptor.buckets.length || descriptor.buckets.some((b) => !Number.isFinite(b)) || new Set(descriptor.buckets).size !== descriptor.buckets.length) {
      throw new MetricPluginError(`metric "${descriptor.name}" has invalid histogram buckets`, 'invalid_descriptor')
    }
  }
}

export function validateWorkflowObservation(observation: WorkflowObservation): void {
  if (!observation || typeof observation !== 'object') throw new MetricPluginError('observation must be an object', 'invalid_observation')
  if (!WORKFLOW_SET.has(String(observation.workflow))) {
    throw new MetricPluginError(`unknown workflow "${String(observation.workflow)}"`, 'invalid_observation')
  }
  if (typeof observation.stage !== 'string' || observation.stage.trim() === '') {
    throw new MetricPluginError('observation stage must be a non-empty string', 'invalid_observation')
  }
  if (!SOURCES.has(String(observation.source))) {
    throw new MetricPluginError(`unknown observation source "${String(observation.source)}"`, 'invalid_observation')
  }
  if (observation.outcome !== undefined && !OUTCOMES.has(observation.outcome)) {
    throw new MetricPluginError(`unknown observation outcome "${String(observation.outcome)}"`, 'invalid_observation')
  }
  if (!observation.measures || typeof observation.measures !== 'object') {
    throw new MetricPluginError('observation measures must be an object', 'invalid_observation')
  }
  for (const [key, value] of Object.entries(observation.measures)) {
    if (!Number.isFinite(value)) throw new MetricPluginError(`measure "${key}" is not finite`, 'invalid_observation')
  }
  for (const [key, value] of Object.entries(observation.dimensions ?? {})) {
    if (!ALLOWED_DIMENSION_KEYS.has(key) || FORBIDDEN_LABEL_KEYS.has(key)) {
      throw new MetricPluginError(`dimension "${key}" is not on the allowlist`, 'invalid_label')
    }
    if (value !== undefined && (typeof value === 'string' && (value.length > 160 || /[\n\r]/.test(value)))) {
      throw new MetricPluginError(`dimension "${key}" value is too long or multiline`, 'invalid_label')
    }
  }
}

export function validateMetricLabels(descriptor: MetricDescriptor, labels: Record<string, string | number | boolean | undefined>): Record<string, string> {
  const allowed = new Set(descriptor.labels ?? [])
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(labels)) {
    if (value === undefined) continue
    if (!allowed.has(key)) throw new MetricPluginError(`metric "${descriptor.name}" does not allow label "${key}"`, 'invalid_label')
    const text = String(value)
    if (text.length > 160 || /[\n\r]/.test(text)) throw new MetricPluginError(`metric "${descriptor.name}" label "${key}" value is too long or multiline`, 'invalid_label')
    out[key] = text
  }
  return out
}
