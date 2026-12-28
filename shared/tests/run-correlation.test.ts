/** Correlation identity spanning job/dataset/gate evidence (#581 Phase 0). */
import { describe, expect, it } from 'vitest'
import { runCorrelationFor } from '../src/correlation.js'

describe('runCorrelationFor (#581)', () => {
  it('joins job, dataset, cursor, graph and optuna identity', () => {
    const correlation = runCorrelationFor({
      job: {
        id: 'train-1', adapter: 'engineer-knowledge', strategy: 'knowledge_embedding',
        profile: 'engineer', profile_run_id: 'prun-1', warm_start_parent: 'engineer-knowledge@000001',
        optuna_study: 'saip-engineer-knowledge', optuna_trial: 3,
      },
      dataset: { key: 'jobs/train-1/dataset/manifest.json', sha256: 'abc123', records: 500 },
      cursor: {
        schema_version: 1, adapter: 'engineer-knowledge', parent: null,
        trained_with_parent: 'engineer-knowledge@000001',
        collections: [], collection_digest: 'snap-1', seen: {}, replay_round: 1,
        window: {
          row_budget: 500, selected_rows: 500, selected_chunks: 500, new_rows: 500, replay_rows: 0,
          new_rows_available: 48144, replay_rows_available: 0, replay_fraction: 0, replay_fraction_requested: 0.2,
          new_row_coverage: 0.01,
          new_bounds: { from_document: null, to_document: null, from_chunk: null, to_chunk: null },
          replay_bounds: { from_document: null, to_document: null, from_chunk: null, to_chunk: null },
        },
      },
      graphContext: { snapshot_id: 'snap:g', graph_digest: 'g', context_fingerprint: 'fp' },
    })
    expect(correlation).toMatchObject({
      job_id: 'train-1', profile: 'engineer', profile_run_id: 'prun-1', leg: 'engineer-knowledge',
      parent: 'engineer-knowledge@000001', optuna_trial: 3, optuna_study: 'saip-engineer-knowledge',
      dataset_sha256: 'abc123', dataset_records: 500,
      cursor_collection_digest: 'snap-1', cursor_trained_with_parent: 'engineer-knowledge@000001',
      graph_snapshot_id: 'snap:g', graph_digest: 'g', graph_context_fingerprint: 'fp',
    })
    expect(correlation.cursor_rows).toEqual({ selected: 500, new: 500, replay: 0, replay_fraction: 0, new_row_coverage: 0.01 })
  })
})
