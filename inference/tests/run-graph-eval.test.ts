/** Checked-in live graph evaluation runner (#506). */
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { aggregateRepeatedRecall, invokeValidator, parseRunGraphEvalArgs, resolveEngineerEvaluationCollections, resolveServingEndpoints, runLiveEvaluation } from '../../tools/run-graph-eval.mjs'

const SCRIPT = fileURLToPath(new URL('../../tools/run-graph-eval.mjs', import.meta.url))
const VALIDATOR = fileURLToPath(new URL('../../tools/validate-graph-eval-evidence.mjs', import.meta.url))
const tempDirs: string[] = []
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function tempDir(): string { const dir = mkdtempSync(join(tmpdir(), 'saip-run-eval-')); tempDirs.push(dir); return dir }

function options(overrides: Record<string, unknown> = {}) {
  return { dryRun: false, graphQuality: '/tmp/graph.json', recall: '/tmp/recall.json', backfillProgress: '/tmp/progress.json', validator: '/tmp/validator.mjs', ...overrides }
}

function validEvidence() {
  const snapshot = 'snap:0123456789abcdef'; const generated = '2026-12-25T04:00:00.000Z'; const digest = 'a'.repeat(64); const testSet = 'b'.repeat(64)
  const graphQuality = {
    at: '2026-12-25T05:00:00.000Z',
    backfill: { completed: 549, failed: 2, total: 551, errors: [{ id: 'doc-1', ext: '.txt', error: 'failure' }, { id: 'doc-2', ext: '.txt', error: 'failure' }] },
    snapshot: { snapshot_id: snapshot, generated_at: generated, collections: ['engineer-knowledge', 'fractalsynapse-projects'] },
    graph_quality: { engineer_knowledge: {
      snapshotId: snapshot, graphDigest: '0123456789abcdef', collections: ['engineer-knowledge'], heldOutCollections: ['engineer-knowledge-eval'],
      metrics: { documents: 2, observations: 4 }, score: 0.92,
      identity: { version: 'graph-quality-v1', reviewer: 'graph-quality', snapshotId: snapshot, graphDigest: '0123456789abcdef', testSetDigest: digest, heldOutCollections: ['engineer-knowledge-eval'] },
    } },
  }
  const recall = {
    at: '2026-12-25T05:30:00.000Z', adapter: 'engineer-knowledge', version: 1, modelId: 'engineer-knowledge@000001',
    snapshotId: snapshot, snapshotGeneratedAt: generated, testSetDigest: testSet, reviewer: 'recall-benchmark',
    heldOutCollections: ['engineer-knowledge-eval'], totalTests: 4, testCount: 4, completionProbeCount: 4,
    meanFidelity: 0.8, meanCoverage: 0.75, meanHallucinationRate: 0.1,
    scoresByVariant: {
      auto: { meanFidelity: 0.82, meanCoverage: 0.76, meanHallucinationRate: 0.1, count: 2, representation: 'doclang' },
      graph_context: { meanFidelity: 0.78, meanCoverage: 0.74, meanHallucinationRate: 0.1, count: 2, representation: 'doclang' },
    },
    variants: ['auto', 'graph_context'], representations: ['doclang'], resultId: 'recall-x', resultKey: 'benchmarks/engineer-knowledge/recall-x.json',
  }
  return { graphQuality, recall }
}

describe('live graph evaluation command (#506)', () => {
  it('derives serving endpoints from inference/.env ports and honors explicit overrides', () => {
    expect(resolveServingEndpoints({}, { SAIP_INFERENCE_PORT: '8711', SAIP_VLLM_PORT: '8733' })).toEqual({
      gateway: 'http://127.0.0.1:8711', engine: 'http://127.0.0.1:8733/v1',
    })
    expect(resolveServingEndpoints({ SAIP_LIVE_GATEWAY: 'http://gw:9000', SAIP_LIVE_ENGINE: 'http://eng:9001/v1' }, { SAIP_INFERENCE_PORT: '8711' })).toEqual({
      gateway: 'http://gw:9000', engine: 'http://eng:9001/v1',
    })
    expect(resolveServingEndpoints({}, {})).toEqual({ gateway: 'http://127.0.0.1:8000', engine: 'http://127.0.0.1:8081/v1' })
  })

  it('returns a side-effect-free dry-run plan without touching dependencies', async () => {
    const opts = options({ dryRun: true, graphQuality: '/tmp/graph.json', recall: '/tmp/recall.json' })
    const plan = await runLiveEvaluation(opts, null)
    expect(plan).toMatchObject({ dryRun: true, graphQualityPath: '/tmp/graph.json', recallPath: '/tmp/recall.json' })
    expect(plan.steps.map((step: any) => step.step)).toEqual(['precondition', 'materialize', 'graph-quality', 'recall', 'write', 'validate'])
    expect(plan.steps.find((step: any) => step.step === 'recall').description).toContain('never started by this command')
    expect(parseRunGraphEvalArgs(['--dry-run', '--graph-quality', 'g.json'])).toMatchObject({ dryRun: true, graphQuality: 'g.json' })
  })

  it('refuses to evaluate until the backfill has finished', async () => {
    const order: string[] = []
    const deps = {
      readBackfill: async () => { order.push('read'); return { completed: 300, failed: 2, total: 551, finishedAt: null } },
      evaluateGraph: async () => { order.push('graph'); return {} },
      evaluateRecall: async () => { order.push('recall'); return {} },
      writeJson: async () => { order.push('write') },
      validate: async () => { order.push('validate'); return { ok: true } },
    }
    await expect(runLiveEvaluation(options(), deps)).rejects.toMatchObject({ code: 'backfill_incomplete' })
    expect(order).toEqual(['read'])
  })

  it('runs graph-quality, recall, writes evidence, then invokes the validator', async () => {
    const order: string[] = []
    const deps = {
      readBackfill: async () => { order.push('read'); return { completed: 549, failed: 2, total: 551, finishedAt: '2026-12-25T04:00:00.000Z' } },
      evaluateGraph: async () => { order.push('graph'); return { snapshot: { snapshot_id: 'snap:x' } } },
      evaluateRecall: async () => { order.push('recall'); return { testSetDigest: 'x' } },
      writeJson: async (path: string) => { order.push(`write:${path}`) },
      validate: async (graphPath: string, recallPath: string) => { order.push(`validate:${graphPath}:${recallPath}`); return { ok: true, stdout: 'summary', stderr: '' } },
    }
    const result = await runLiveEvaluation(options(), deps)
    expect(result).toMatchObject({ dryRun: false, validation: { ok: true, stdout: 'summary' } })
    expect(order).toEqual(['read', 'graph', 'write:/tmp/graph.json', 'recall', 'write:/tmp/recall.json', 'validate:/tmp/graph.json:/tmp/recall.json'])
  })

  it('surfaces validator rejection as a named failure after writing evidence', async () => {
    const order: string[] = []
    const deps = {
      readBackfill: async () => ({ completed: 549, failed: 2, total: 551, finishedAt: '2026-12-25T04:00:00.000Z' }),
      evaluateGraph: async () => ({ snapshot: {} }),
      evaluateRecall: async () => ({ testSetDigest: 'x' }),
      writeJson: async (path: string) => { order.push(`write:${path}`) },
      validate: async () => { order.push('validate'); return { ok: false, stderr: '[stale_snapshot] recall.snapshotId: stale', stdout: '' } },
    }
    await expect(runLiveEvaluation(options(), deps)).rejects.toMatchObject({ code: 'evidence_validation_failed', details: { stderr: expect.stringContaining('[stale_snapshot]') } })
    expect(order).toEqual(['write:/tmp/graph.json', 'write:/tmp/recall.json', 'validate'])
  })

  it('invokes the real validator on completion and reports named errors', () => {
    const dir = tempDir()
    const { graphQuality, recall } = validEvidence()
    const graphPath = join(dir, 'graph.json'); const recallPath = join(dir, 'recall.json')
    writeFileSync(graphPath, JSON.stringify(graphQuality)); writeFileSync(recallPath, JSON.stringify(recall))
    const ok = invokeValidator(VALIDATOR, graphPath, recallPath)
    expect(ok.ok).toBe(true)
    expect(ok.stdout).toContain('Issue #506 — live unified graph evaluation evidence')
    const stale = JSON.parse(JSON.stringify(recall)); stale.snapshotId = 'snap:stale'
    writeFileSync(recallPath, JSON.stringify(stale))
    const failed = invokeValidator(VALIDATOR, graphPath, recallPath)
    expect(failed.ok).toBe(false)
    expect(failed.stderr).toContain('[stale_snapshot]')
  })

  it('CLI --dry-run prints the plan without creating evidence files', () => {
    const dir = tempDir()
    const graphPath = join(dir, 'graph.json'); const recallPath = join(dir, 'recall.json')
    const run = spawnSync(process.execPath, [SCRIPT, '--dry-run', '--graph-quality', graphPath, '--recall', recallPath, '--backfill-progress', join(dir, 'progress.json'), '--validator', VALIDATOR], { encoding: 'utf8' })
    expect(run.status, run.stderr).toBe(0)
    const plan = JSON.parse(run.stdout)
    expect(plan.dryRun).toBe(true)
    expect(plan.steps.some((step: any) => step.step === 'validate')).toBe(true)
    expect(existsSync(graphPath)).toBe(false)
    expect(existsSync(recallPath)).toBe(false)
  })


  it('falls back to active training collections when the historical engineer-knowledge collection is gone', () => {
    expect(resolveEngineerEvaluationCollections(['machine-learning', 'fractalsynapse-projects', 'engineer-knowledge-eval'], ['engineer-knowledge-eval'])).toEqual(['machine-learning', 'fractalsynapse-projects'])
    expect(resolveEngineerEvaluationCollections(['engineer-knowledge', 'engineer-knowledge-eval'], ['engineer-knowledge-eval'])).toEqual(['engineer-knowledge'])
  })

  it('parses --repeats, runs each repeat and reports per-arm mean and spread', async () => {
    expect(parseRunGraphEvalArgs(['--repeats', '3'])).toMatchObject({ repeats: 3 })
    expect(parseRunGraphEvalArgs(['--repeats=2'])).toMatchObject({ repeats: 2 })
    expect(() => parseRunGraphEvalArgs(['--repeats', '0'])).toThrow(/positive integer/)
    expect(() => parseRunGraphEvalArgs(['--repeats', '1.5'])).toThrow(/positive integer/)
    const run = (fidelity: number) => ({
      resultId: `r-${fidelity}`, resultKey: `benchmarks/engineer-knowledge/r-${fidelity}.json`, at: `2026-12-27T17:00:0${Math.round(fidelity * 10)}.000Z`,
      totalTests: 4, completionProbeCount: 4, testSetDigest: 'digest',
      meanFidelity: fidelity, meanCoverage: 0.5, meanHallucinationRate: 0.2,
      scoresByVariant: {
        auto: { meanFidelity: fidelity, meanCoverage: 0.4, meanHallucinationRate: 0.3, count: 2, representation: 'doclang' },
        graph_context: { meanFidelity: fidelity - 0.1, meanCoverage: 0.6, meanHallucinationRate: 0.1, count: 2, representation: 'doclang' },
      },
    })
    const aggregated = aggregateRepeatedRecall([run(0.8), run(0.9), run(1.0)], 3)
    expect(aggregated.meanFidelity).toBeCloseTo(0.9)
    expect(aggregated.repeats).toMatchObject({ count: 3, completed: 3 })
    expect(aggregated.repeats.overall.fidelity).toMatchObject({ mean: 0.9, min: 0.8, max: 1.0, range: expect.closeTo(0.2), n: 3 })
    expect(aggregated.repeats.overall.fidelity.stdDev).toBeCloseTo(Math.sqrt(0.02 / 3))
    expect(aggregated.repeats.perArm.auto.fidelity).toMatchObject({ mean: 0.9, min: 0.8, max: 1.0 })
    expect(aggregated.repeats.perArm.graph_context.coverage.mean).toBeCloseTo(0.6)
    expect(aggregated.repeats.runs).toHaveLength(3)
    expect(aggregated.scoresByVariant.auto.meanFidelity).toBeCloseTo(0.9)
    expect(aggregated.scoresByVariant.auto.count).toBe(2)

    const order: string[] = []
    let call = 0
    const deps = {
      readBackfill: async () => ({ completed: 1, failed: 0, total: 1, finishedAt: '2026-12-27T17:00:00.000Z' }),
      evaluateGraph: async () => ({ snapshot: { snapshot_id: 'snap:x' } }),
      evaluateRecall: async () => { call += 1; order.push(`recall:${call}`); return run(0.8 + call / 10) },
      writeJson: async (path: string) => { order.push(`write:${path}`) },
      validate: async () => { order.push('validate'); return { ok: true, stdout: '', stderr: '' } },
    }
    const result = await runLiveEvaluation(options({ repeats: 3 }), deps)
    expect(order).toEqual(['write:/tmp/graph.json', 'recall:1', 'recall:2', 'recall:3', 'write:/tmp/recall.json', 'validate'])
    // graph-quality is written before the repeats; recall repeats run after it.
    expect(order.indexOf('write:/tmp/graph.json')).toBe(0)
    expect(order.filter((entry) => entry.startsWith('recall:'))).toEqual(['recall:1', 'recall:2', 'recall:3'])
    expect(result.recall.repeats.count).toBe(3)
  })

  it('validates repeat metadata along with the single-run evidence shape', () => {
    const dir = tempDir()
    const { graphQuality, recall } = validEvidence()
    const run = (fidelity: number) => ({ ...recall, resultId: `recall-${fidelity}`, meanFidelity: fidelity })
    const aggregated = aggregateRepeatedRecall([run(0.8), run(0.9)], 2)
    const graphPath = join(dir, 'graph.json'); const recallPath = join(dir, 'recall.json')
    writeFileSync(graphPath, JSON.stringify(graphQuality)); writeFileSync(recallPath, JSON.stringify(aggregated))
    const ok = invokeValidator(VALIDATOR, graphPath, recallPath)
    expect(ok.ok, ok.stderr).toBe(true)
    expect(ok.stdout).toContain('- **Repeated runs:** 2/2 completed')
    const broken = JSON.parse(JSON.stringify(aggregated)); broken.repeats.completed = 1
    writeFileSync(recallPath, JSON.stringify(broken))
    expect(invokeValidator(VALIDATOR, graphPath, recallPath).stderr).toContain('[inconsistent_scores]')
  })
})
