/**
 * Run-correlation identity for job/dataset/gate evidence (#581 Phase 0).
 *
 * One training cycle spans a job, exported dataset, graph snapshot, cursor, Optuna trial, Trackio
 * run, benchmark records and gate decision. This helper produces the bounded identity all of them
 * carry so the evidence can be joined without copying raw records into each sink.
 */
import type { KnowledgeCursor, LearningJobRecord, RunCorrelation } from './types.js'

export interface RunCorrelationInput {
  job: Partial<LearningJobRecord>
  dataset?: { key?: string; sha256?: string; records?: number }
  cursor?: KnowledgeCursor
  graphContext?: Record<string, unknown>
  parent?: string
  components?: RunCorrelation['components']
  testSetDigest?: string
  profileVersion?: number
  gateDecision?: string
}

export function runCorrelationFor(input: RunCorrelationInput): RunCorrelation {
  const { job, dataset, cursor, graphContext } = input
  const graph = graphContext ?? {}
  const cursorWindow = cursor?.window
  const correlation: RunCorrelation = {}
  const set = <K extends keyof RunCorrelation>(key: K, value: RunCorrelation[K] | undefined): void => {
    if (value !== undefined) correlation[key] = value
  }
  set('job_id', job.id)
  set('profile', job.profile)
  set('profile_run_id', job.profile_run_id)
  set('leg', job.adapter)
  set('adapter', job.adapter)
  set('strategy', job.strategy)
  set('parent', input.parent ?? job.warm_start_parent)
  set('optuna_study', job.optuna_study)
  set('optuna_trial', job.optuna_trial)
  set('dataset_key', dataset?.key)
  set('dataset_sha256', dataset?.sha256)
  set('dataset_records', dataset?.records)
  set('cursor_collection_digest', cursor?.collection_digest)
  set('cursor_trained_with_parent', cursor?.trained_with_parent)
  if (cursorWindow) {
    set('cursor_rows', {
      selected: cursorWindow.selected_rows,
      new: cursorWindow.new_rows,
      replay: cursorWindow.replay_rows,
      replay_fraction: cursorWindow.replay_fraction,
      new_row_coverage: cursorWindow.new_row_coverage,
    })
  }
  if (typeof graph.snapshot_id === 'string') set('graph_snapshot_id', graph.snapshot_id)
  if (typeof graph.graph_digest === 'string') set('graph_digest', graph.graph_digest)
  if (typeof graph.context_fingerprint === 'string') set('graph_context_fingerprint', graph.context_fingerprint)
  set('components', input.components)
  set('test_set_digest', input.testSetDigest)
  set('profile_version', input.profileVersion)
  set('gate_decision', input.gateDecision)
  return correlation
}
