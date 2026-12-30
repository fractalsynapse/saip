/** Phase 5 training controls tests (#581). */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  collectTrainingEvidence, evaluateCorpusEligibility, evaluateRetentionProbes,
  planValidationSplit, selectBestCheckpoint, validationEvaluationDecision,
} from '../src/lib/phase5-training.js'

describe('Phase 5 training controls (#581)', () => {
  it('plans a deterministic validation split from trainable rows', () => {
    const a = planValidationSplit(100, 0.2, 'seed-a')
    const b = planValidationSplit(100, 0.2, 'seed-a')
    expect(a).toEqual(b)
    expect(a.validation_count).toBe(20)
    expect(a.train_count).toBe(80)
    expect(a.validation_indexes).toHaveLength(20)
    expect(new Set(a.validation_indexes).size).toBe(20)
    expect(planValidationSplit(3, 0.2, 'seed-a').validation_count).toBe(0)
  })

  it('selects the best checkpoint and stops early after patience', () => {
    const selected = selectBestCheckpoint([
      { step: 10, eval_loss: 0.9 }, { step: 20, eval_loss: 0.5 }, { step: 30, eval_loss: 0.4 }, { step: 40, eval_loss: 0.6 },
    ], { patience: 2 })
    expect(selected).toMatchObject({ rule: 'min-eval-loss-v1', best_step: 30, best_metric: 0.4, stopped_early: false })
    const early = selectBestCheckpoint([
      { step: 10, eval_loss: 0.5 }, { step: 20, eval_loss: 0.6 }, { step: 30, eval_loss: 0.7 }, { step: 40, eval_loss: 0.8 },
    ], { patience: 2 })
    expect(early).toMatchObject({ best_step: 10, stopped_early: true, evaluated_steps: 4 })
    expect(selectBestCheckpoint([{ step: 5 }])).toMatchObject({ rule: 'latest-checkpoint', best_step: 5 })
  })

  it('reports retention/forgetting probes against a threshold', () => {
    const passed = evaluateRetentionProbes([0.8, 0.9, 0.7], [0.78, 0.88, 0.69])
    expect(passed.passed).toBe(true)
    expect(passed.probes).toBe(3)
    expect(passed.retention_ratio).toBeCloseTo(0.979, 2)
    const failed = evaluateRetentionProbes([0.8, 0.9], [0.2, 0.3])
    expect(failed.passed).toBe(false)
    expect(failed.forgetting_delta).toBeLessThan(0)
  })

  it('collects evidence from trainer_state or latest checkpoint', () => {
    expect(collectTrainingEvidence('/tmp/surely-missing-saip-dir-xyz')).toMatchObject({ source: 'latest-checkpoint', retention: null })
  })


  it('reads eval loss from every checkpoint trainer state and persists per-checkpoint losses', () => {
    const dir = mkdtempSync(join(tmpdir(), 'saip-checkpoint-'))
    try {
      mkdirSync(join(dir, 'checkpoint-32'))
      mkdirSync(join(dir, 'checkpoint-64'))
      mkdirSync(join(dir, 'checkpoint-96'))
      writeFileSync(join(dir, 'checkpoint-32', 'trainer_state.json'), JSON.stringify({ log_history: [{ step: 32, eval_loss: 0.9 }] }))
      writeFileSync(join(dir, 'checkpoint-64', 'trainer_state.json'), JSON.stringify({ log_history: [{ step: 64, eval_loss: 0.5 }] }))
      writeFileSync(join(dir, 'checkpoint-96', 'trainer_state.json'), JSON.stringify({ log_history: [{ step: 96, eval_loss: 0.7 }] }))
      const evidence = collectTrainingEvidence(dir, { patience: 1 })
      expect(evidence.checkpoint).toMatchObject({ rule: 'min-eval-loss-v1', best_step: 64, best_metric: 0.5, evaluated_steps: 3, stopped_early: true })
      expect(evidence.checkpoint.evaluated).toEqual([{ step: 32, eval_loss: 0.9 }, { step: 64, eval_loss: 0.5 }, { step: 96, eval_loss: 0.7 }])
      expect(evidence.checkpoint_eval).toEqual({ 'checkpoint-32': 0.9, 'checkpoint-64': 0.5, 'checkpoint-96': 0.7 })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })


  it('disables validation/early stopping below the minimum validation-row count', () => {
    const tiny = validationEvaluationDecision(planValidationSplit(15, 0.2, 'focus'))
    expect(tiny).toMatchObject({ enabled: false, reason: 'validation_rows_below_minimum', minimum_validation_rows: 10, validation_rows: 3 })
    const normal = validationEvaluationDecision(planValidationSplit(100, 0.2, 'seed'))
    expect(normal).toMatchObject({ enabled: true, minimum_validation_rows: 10, validation_rows: 20 })
  })

  it('refuses underpopulated/stale behavior or preference legs and reports review metrics', () => {
    const bad = evaluateCorpusEligibility({ kind: 'behavior', rows: 4, sessions: 4, feedbackRecords: 4, reviewedRecords: 1, ratings: [5, -2, 0], minRows: 50, minReviews: 20 })
    expect(bad.eligible).toBe(false)
    expect(bad.reasons.join(' ')).toContain('leg_insufficient_rows')
    expect(bad.reasons.join(' ')).toContain('leg_insufficient_reviews')
    expect(bad.rating_distribution).toMatchObject({ positive: 1, negative: 1, zero: 1 })
    expect(bad.review_coverage).toBeCloseTo(0.25)
    const good = evaluateCorpusEligibility({ kind: 'preference', rows: 120, sessions: 100, feedbackRecords: 80, reviewedRecords: 60, ratings: [4, 5, -3], minRows: 50, minReviews: 20 })
    expect(good).toMatchObject({ eligible: true, rows: 120, reviewed_records: 60 })
    expect(good.rating_distribution).toMatchObject({ positive: 2, negative: 1 })
    expect(good.review_coverage).toBe(0.6)
  })
})
