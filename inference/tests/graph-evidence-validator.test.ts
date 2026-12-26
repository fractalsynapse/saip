/** Closeout evidence validator coverage (#506). */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { formatIssueSummary, validateGraphEvidence } from '../../tools/validate-graph-eval-evidence.mjs'

const SNAPSHOT = 'snap:0123456789abcdef'
const GENERATED = '2026-12-25T04:00:00.000Z'
const DIGEST = 'a'.repeat(64)
const TEST_SET = 'b'.repeat(64)
const SCRIPT = fileURLToPath(new URL('../../tools/validate-graph-eval-evidence.mjs', import.meta.url))

function fixtures() {
  const graphQuality = {
    at: '2026-12-25T05:00:00.000Z',
    backfill: { completed: 549, failed: 2, total: 551, errors: [{ id: 'doc-1', ext: '.txt', error: 'failure' }, { id: 'doc-2', ext: '.txt', error: 'failure' }] },
    snapshot: { snapshot_id: SNAPSHOT, previous_snapshot_id: 'snap:previous', generated_at: GENERATED, collections: ['engineer-knowledge', 'engineer-knowledge-eval', 'fractalsynapse-projects'], summary: {} },
    graph_quality: {
      engineer_knowledge: {
        snapshotId: SNAPSHOT, graphDigest: '0123456789abcdef', collections: ['engineer-knowledge'], heldOutCollections: ['engineer-knowledge-eval'],
        metrics: { documents: 2, observations: 4, symbols: 3, imports: 1, cross_document_edges: 1, parse_errors: 0, pending_links: 0 },
        score: 0.92,
        identity: { version: 'graph-quality-v1', reviewer: 'graph-quality', snapshotId: SNAPSHOT, graphDigest: '0123456789abcdef', testSetDigest: DIGEST, heldOutCollections: ['engineer-knowledge-eval'] },
      },
    },
  }
  const recall = {
    at: '2026-12-25T05:30:00.000Z', adapter: 'engineer-knowledge', version: 1, modelId: 'engineer-knowledge@000001',
    snapshotId: SNAPSHOT, snapshotGeneratedAt: GENERATED, testSetDigest: TEST_SET, reviewer: 'recall-benchmark',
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

function codes(graphQuality: any, recall: any): string[] {
  return (validateGraphEvidence(graphQuality, recall) as { errors: Array<{ code: string }> }).errors.map((error) => error.code)
}

const tempDirs: string[] = []
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function writeEvidence(graph: any, recall: any): { dir: string; graphPath: string; recallPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'saip-evidence-'))
  tempDirs.push(dir)
  const graphPath = join(dir, 'graph.json'); const recallPath = join(dir, 'recall.json')
  writeFileSync(graphPath, typeof graph === 'string' ? graph : JSON.stringify(graph))
  writeFileSync(recallPath, typeof recall === 'string' ? recall : JSON.stringify(recall))
  return { dir, graphPath, recallPath }
}

describe('closeout graph evidence validator (#506)', () => {
  it('accepts complete staged evidence and renders the issue summary', () => {
    const { graphQuality, recall } = fixtures()
    const result = validateGraphEvidence(graphQuality, recall)
    expect(result).toEqual({ ok: true, errors: [] })
    const summary = formatIssueSummary(graphQuality, recall)
    expect(summary).toContain(`**Snapshot:** \`${SNAPSHOT}\``)
    expect(summary).toContain('**Graph digest:** `0123456789abcdef`')
    expect(summary).toContain(`test-set \`${TEST_SET}\``)
    expect(summary).toContain('`auto` (doclang, n=2)')
    expect(summary).toContain('`graph_context` (doclang, n=2)')
    expect(summary).toContain('`engineer-knowledge-eval`')
  })

  it('returns named errors for missing and stale identity fields', () => {
    const missing = fixtures(); delete (missing.graphQuality.snapshot as any).snapshot_id
    expect(codes(missing.graphQuality, missing.recall)).toContain('missing_field')
    const stale = fixtures(); stale.recall.snapshotId = 'snap:stale'
    expect(codes(stale.graphQuality, stale.recall)).toContain('stale_snapshot')
    const digest = fixtures(); digest.graphQuality.graph_quality.engineer_knowledge.identity.graphDigest = 'f'.repeat(16)
    expect(codes(digest.graphQuality, digest.recall)).toContain('stale_graph_digest')
    const reviewer = fixtures(); delete (reviewer.graphQuality.graph_quality.engineer_knowledge.identity as any).reviewer
    expect(codes(reviewer.graphQuality, reviewer.recall)).toContain('missing_field')
    const model = fixtures(); model.recall.modelId = 'other@000001'
    expect(codes(model.graphQuality, model.recall)).toContain('invalid_field')
    const digestFormat = fixtures(); digestFormat.recall.testSetDigest = 'not-a-digest'
    expect(codes(digestFormat.graphQuality, digestFormat.recall)).toContain('invalid_field')
  })

  it('allows held-out evaluation collections in the materialized graph while keeping training metrics held out', () => {
    const { graphQuality, recall } = fixtures()
    expect(validateGraphEvidence(graphQuality, recall)).toEqual({ ok: true, errors: [] })
    expect(graphQuality.snapshot.collections).toContain('engineer-knowledge-eval')
    expect(graphQuality.graph_quality.engineer_knowledge.collections).not.toContain('engineer-knowledge-eval')
  })

  it('accepts the active training collections when engineer-knowledge was reorganized', () => {
    const active = fixtures()
    active.graphQuality.snapshot.collections = ['machine-learning', 'fractalsynapse-projects', 'engineer-knowledge-eval']
    active.graphQuality.graph_quality.engineer_knowledge.collections = ['machine-learning', 'fractalsynapse-projects']
    expect(validateGraphEvidence(active.graphQuality, active.recall)).toEqual({ ok: true, errors: [] })
    const empty = fixtures()
    empty.graphQuality.graph_quality.engineer_knowledge.collections = []
    expect(codes(empty.graphQuality, empty.recall)).toContain('missing_field')
  })

  it('returns named errors for backfill, held-out, staleness and ablation measurement failures', () => {
    const backfill = fixtures(); backfill.graphQuality.backfill.completed = 500
    expect(codes(backfill.graphQuality, backfill.recall)).toContain('incomplete_backfill')
    const heldOut = fixtures(); heldOut.recall.heldOutCollections = ['other-eval']
    expect(codes(heldOut.graphQuality, heldOut.recall)).toContain('held_out_missing')
    const leak = fixtures(); leak.graphQuality.graph_quality.engineer_knowledge.collections.push('engineer-knowledge-eval')
    expect(codes(leak.graphQuality, leak.recall)).toContain('held_out_leak')
    const stale = fixtures(); stale.recall.at = '2026-12-25T03:00:00.000Z'
    expect(codes(stale.graphQuality, stale.recall)).toContain('stale_evidence')
    const missingArm = fixtures(); delete (missingArm.recall.scoresByVariant as any).graph_context
    expect(codes(missingArm.graphQuality, missingArm.recall)).toContain('unmeasured_arm')
    const zeroArm = fixtures(); zeroArm.recall.scoresByVariant.graph_context.count = 0
    expect(codes(zeroArm.graphQuality, zeroArm.recall)).toContain('unmeasured_arm')
    const noProbe = fixtures(); noProbe.recall.completionProbeCount = 0
    expect(codes(noProbe.graphQuality, noProbe.recall)).toContain('unmeasured_arm')
    const unaligned = fixtures(); unaligned.recall.scoresByVariant.auto.representation = 'processed'
    expect(codes(unaligned.graphQuality, unaligned.recall)).toContain('unaligned_representation')
    const counts = fixtures(); counts.recall.scoresByVariant.auto.count = 1
    expect(codes(counts.graphQuality, counts.recall)).toContain('inconsistent_scores')
  })

  it('CLI exits non-zero with named errors and succeeds for complete evidence', () => {
    const { graphQuality, recall } = fixtures()
    const valid = writeEvidence(graphQuality, recall)
    const okRun = spawnSync(process.execPath, [SCRIPT, '--graph-quality', valid.graphPath, '--recall', valid.recallPath], { encoding: 'utf8' })
    expect(okRun.status, okRun.stderr).toBe(0)
    expect(JSON.parse(okRun.stdout)).toMatchObject({ ok: true, snapshotId: SNAPSHOT, testSetDigest: TEST_SET })

    const markdown = spawnSync(process.execPath, [SCRIPT, '--graph-quality', valid.graphPath, '--recall', valid.recallPath, '--markdown'], { encoding: 'utf8' })
    expect(markdown.status).toBe(0)
    expect(markdown.stdout).toContain('Issue #506 — live unified graph evaluation evidence')

    const invalidGraph = fixtures(); invalidGraph.recall.snapshotId = 'snap:stale'
    const invalid = writeEvidence(invalidGraph.graphQuality, invalidGraph.recall)
    const badRun = spawnSync(process.execPath, [SCRIPT, '--graph-quality', invalid.graphPath, '--recall', invalid.recallPath], { encoding: 'utf8' })
    expect(badRun.status).toBe(1)
    expect(badRun.stderr).toContain('[stale_snapshot]')

    const unreadable = writeEvidence('{', recall)
    const broken = spawnSync(process.execPath, [SCRIPT, '--graph-quality', unreadable.graphPath, '--recall', unreadable.recallPath], { encoding: 'utf8' })
    expect(broken.status).toBe(1)
    expect(broken.stderr).toContain('[evidence_unreadable]')

    const missing = spawnSync(process.execPath, [SCRIPT, '--graph-quality', join(unreadable.dir, 'missing.json'), '--recall', unreadable.recallPath], { encoding: 'utf8' })
    expect(missing.status).toBe(1)
    expect(missing.stderr).toContain('[evidence_missing]')
  })
})
