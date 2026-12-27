/** Automatic semantic benchmark rescore against the committed built-graph projection (#569). */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const SCORER = fileURLToPath(new URL('../../tools/score-graph-semantic-benchmark.mjs', import.meta.url))
const FIXTURE = fileURLToPath(new URL('./fixtures/graph-semantic-regression.json.gz', import.meta.url))
const BENCHMARK = fileURLToPath(new URL('../../docs/reports/2026-12-27-graph-precision-phase5-semantic-labeled-edges.json', import.meta.url))

describe('semantic benchmark CI regression', () => {
  it('rescores the committed labeled set against the committed built-graph projection without regression', () => {
    expect(existsSync(FIXTURE), 'run node tools/build-graph-semantic-regression-fixture.mjs after a graph rebuild').toBe(true)
    const dir = mkdtempSync(join(tmpdir(), 'saip-semantic-ci-'))
    try {
      const out = join(dir, 'rescore.json')
      const run = spawnSync(process.execPath, [SCORER, '--benchmark', BENCHMARK, '--graph', FIXTURE, '--out', out, '--issue', '569', '--ci'], { encoding: 'utf8' })
      expect(run.status, `${run.stderr}\n${run.stdout}`).toBe(0)
      expect(run.stderr).toContain('semantic_regression: ok')
      const result = JSON.parse(readFileSync(out, 'utf8'))
      expect(result.published).toMatchObject({
        correct_retained: 245,
        incorrect_retained: 0,
        corrected_total: 7,
        changed_target: 0,
        gated_or_missing: 0,
      })
      expect(result.published.semantic_precision).toMatchObject({ correct: 250, incorrect: 0, rate: 1 })
      expect(result.gated).toMatchObject({ fixed: 26, still_missed: 0, incorrect_resolution: 0 })
      expect(result.gated.fixed_ids).toEqual(expect.arrayContaining(['G4-006', 'G4-012']))
      expect(result.gated.still_missed_ids).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fails the CI check when the labeled set regresses', () => {
    const dir = mkdtempSync(join(tmpdir(), 'saip-semantic-ci-fail-'))
    try {
      const graph = join(dir, 'empty.json'); const out = join(dir, 'rescore.json')
      writeFileSync(graph, JSON.stringify({ snapshot_id: 'snap:empty', nodes: [], edges: [], pending_links: [] }))
      const run = spawnSync(process.execPath, [SCORER, '--benchmark', BENCHMARK, '--graph', graph, '--out', out, '--issue', '569', '--ci'], { encoding: 'utf8' })
      expect(run.status).toBe(1)
      expect(run.stderr).toContain('semantic_regression:')
      const result = JSON.parse(readFileSync(out, 'utf8'))
      expect(result.published.incorrect_retained).toBe(0)
      expect(result.gated.still_missed).toBe(26)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
