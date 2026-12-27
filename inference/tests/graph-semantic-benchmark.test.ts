/** Regression guard for the independently audited Phase 5 semantic benchmark (#565). */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const artifact = JSON.parse(readFileSync(
  join(import.meta.dirname, '..', '..', 'docs', 'reports', '2026-12-27-graph-precision-phase5-semantic-labeled-edges.json'),
  'utf8',
)) as {
  samples: Array<{ sample_id: string; semantic_label: string; audit: { defect_category: string; correct_target_hint?: string }; disagreement_note: string | null }>
  gated_samples: Array<{ sample_id: string; semantic_label: string; audit: { defect_category: string; expected_target_hint?: string }; disagreement_note: string | null }>
  semantic_precision: { correct: number; incorrect: number; total: number }
  gated_semantic: { gated_correct: number; missed_target: number; total: number }
}
const byId = new Map([...artifact.samples, ...artifact.gated_samples].map((sample) => [sample.sample_id, sample]))

describe('semantic graph benchmark labels', () => {
  it('records the audited semantic precision and gate classification', () => {
    expect(artifact.samples).toHaveLength(252)
    expect(artifact.gated_samples).toHaveLength(80)
    expect(artifact.semantic_precision).toMatchObject({ correct: 245, incorrect: 7, total: 252 })
    expect(artifact.gated_semantic).toMatchObject({ gated_correct: 54, missed_target: 26, total: 80 })
  })

  it('keeps each confirmed published citation error labeled incorrect with its correction note', () => {
    const incorrect = {
      'P4-189': 'doi:10.1016/j.ijheatmasstransfer.2021.121607',
      'P4-191': 'url:https://gamesartist.co.uk/verdant-realms/',
      'P4-204': 'doi:10.1021/acs.jpca.4c05665',
      'P4-209': 'doi:10.1109/jstars.2020.3001445',
      'P4-210': 'url:https://proceedings.mlr.press/r10/tarlow12a.html',
      'P4-213': 'url:https://deepmind.google/models/model-cards/gemini-4-argon',
      'P4-215': 'doi:10.5061/dryad.q573n5tvq',
    }
    for (const [id, hint] of Object.entries(incorrect)) {
      const sample = byId.get(id)!
      expect(sample.semantic_label, id).toBe('incorrect')
      expect(sample.audit.defect_category, id).toBe('wrong_citation_target')
      expect(sample.audit.correct_target_hint, id).toBe(hint)
      expect(sample.disagreement_note, id).toContain('structural oracle')
    }
  })

  it('keeps each confirmed missed target labeled and categorized', () => {
    const missed = Object.fromEntries(artifact.gated_samples
      .filter((sample) => sample.semantic_label === 'missed_target')
      .map((sample) => [sample.sample_id, sample.audit.defect_category]))
    expect(Object.keys(missed)).toHaveLength(26)
    expect(missed).toEqual({
      'G4-006': 'missed_workspace_target',
      'G4-012': 'missed_workspace_target',
      'G4-019': 'parse_error_target',
      'G4-042': 'missing_export_fact',
      'G4-043': 'missing_export_fact',
      'G4-044': 'missing_export_fact',
      'G4-045': 'missing_export_fact',
      'G4-047': 'missing_export_fact',
      'G4-048': 'parse_error_target',
      'G4-049': 'parse_error_target',
      'G4-050': 'missing_export_fact',
      'G4-051': 'missing_export_fact',
      'G4-052': 'missing_export_fact',
      'G4-054': 'missing_export_fact',
      'G4-055': 'missing_export_fact',
      'G4-056': 'missing_export_fact',
      'G4-057': 'missing_export_fact',
      'G4-058': 'missing_export_fact',
      'G4-059': 'missing_export_fact',
      'G4-060': 'parse_error_target',
      'G4-063': 'other',
      'G4-068': 'other',
      'G4-069': 'other',
      'G4-075': 'other',
      'G4-079': 'other',
      'G4-080': 'other',
    })
    for (const sample of artifact.gated_samples.filter((item) => item.semantic_label === 'missed_target')) {
      expect(sample.disagreement_note, sample.sample_id).toContain('semantic verification')
      expect(sample.audit.expected_target_hint, sample.sample_id).toBeTruthy()
    }
  })
  it('keeps every confirmed resolver recovery and remaining miss explicit in the rescore', () => {
    const rescore = JSON.parse(readFileSync(
      join(import.meta.dirname, '..', '..', 'docs', 'reports', '2026-12-27-graph-precision-phase5-semantic-rescore.json'),
      'utf8',
    )) as {
      snapshot_id: string
      published: { correct_retained: number; incorrect_retained: number; changed_target: number; gated_or_missing: number }
      gated: { fixed: number; fixed_ids: string[]; still_missed_ids: string[]; incorrect_resolution: number }
    }
    expect(rescore.snapshot_id).toBe('snap:3d00867e8d31cc00')
    expect(rescore.published).toMatchObject({ correct_retained: 245, incorrect_retained: 7, changed_target: 0, gated_or_missing: 0 })
    expect(rescore.gated.fixed).toBe(18)
    expect(rescore.gated.fixed_ids).toEqual([
      'G4-019', 'G4-042', 'G4-043', 'G4-044', 'G4-045', 'G4-047', 'G4-048', 'G4-049', 'G4-050',
      'G4-051', 'G4-052', 'G4-054', 'G4-055', 'G4-056', 'G4-057', 'G4-058', 'G4-059', 'G4-060',
    ])
    expect(rescore.gated.still_missed_ids).toEqual([
      'G4-006', 'G4-012', 'G4-063', 'G4-068', 'G4-069', 'G4-075', 'G4-079', 'G4-080',
    ])
    expect(rescore.gated.incorrect_resolution).toBe(0)
  })

  it('records the Phase 6 DocLang correction rescore without new incorrect targets', () => {
    const rescore = JSON.parse(readFileSync(
      join(import.meta.dirname, '..', '..', 'docs', 'reports', '2026-12-27-graph-precision-phase6-semantic-rescore.json'),
      'utf8',
    )) as {
      snapshot_id: string
      published: { correct_retained: number; incorrect_retained: number; corrected_total: number; corrected_by_rescore: number; corrected_withheld: number; changed_target: number; withheld_ids: string[]; semantic_precision: { correct: number; incorrect: number; rate: number } }
      gated: { fixed: number; fixed_ids: string[]; still_missed_ids: string[]; incorrect_resolution: number }
    }
    expect(rescore.snapshot_id).toBe('snap:1dec759ffcc12696')
    expect(rescore.published).toMatchObject({ correct_retained: 245, incorrect_retained: 0, corrected_total: 7, corrected_by_rescore: 5, corrected_withheld: 2, changed_target: 0 })
    expect(rescore.published.withheld_ids).toEqual(['P4-204', 'P4-209'])
    expect(rescore.published.semantic_precision).toMatchObject({ correct: 250, incorrect: 0, rate: 1 })
    expect(rescore.gated.fixed).toBe(24)
    expect(rescore.gated.fixed_ids).toEqual(expect.arrayContaining(['G4-063', 'G4-068', 'G4-069', 'G4-075', 'G4-079', 'G4-080']))
    expect(rescore.gated.still_missed_ids).toEqual(['G4-006', 'G4-012'])
    expect(rescore.gated.incorrect_resolution).toBe(0)
  })

  it('records the Phase 7 final code-gap rescore with all gated misses recovered', () => {
    const rescore = JSON.parse(readFileSync(
      join(import.meta.dirname, '..', '..', 'docs', 'reports', '2026-12-27-graph-precision-phase7-semantic-rescore.json'),
      'utf8',
    )) as {
      snapshot_id: string
      published: { correct_retained: number; incorrect_retained: number; corrected_total: number; changed_target: number; gated_or_missing: number; semantic_precision: { correct: number; incorrect: number; rate: number } }
      gated: { fixed: number; still_missed: number; incorrect_resolution: number; fixed_ids: string[]; still_missed_ids: string[]; target_recovery_rate: number }
    }
    expect(rescore.snapshot_id).toBe('snap:8ae9d757f6add49b')
    expect(rescore.published).toMatchObject({ correct_retained: 245, incorrect_retained: 0, corrected_total: 7, changed_target: 0, gated_or_missing: 0 })
    expect(rescore.published.semantic_precision).toMatchObject({ correct: 250, incorrect: 0, rate: 1 })
    expect(rescore.gated).toMatchObject({ fixed: 26, still_missed: 0, incorrect_resolution: 0, target_recovery_rate: 1 })
    expect(rescore.gated.fixed_ids).toEqual(expect.arrayContaining(['G4-006', 'G4-012']))
    expect(rescore.gated.still_missed_ids).toEqual([])
  })
})
