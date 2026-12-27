#!/usr/bin/env node
/**
 * Closeout evidence validator for the unified AST + DocLang graph goal (#506).
 *
 * Reads the staged `live-graph-eval.json` and `live-recall-eval.json` files produced by the
 * post-backfill live evaluation run and validates snapshot/graph/test-set/reviewer/model/held-out
 * identity plus measured per-variant recall scores. It performs no network or GPU work.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const DEFAULT_GRAPH_QUALITY = 'var/docling-smoke/live-graph-eval.json'
export const DEFAULT_RECALL = 'var/docling-smoke/live-recall-eval.json'
export const REQUIRED_VARIANTS = ['auto', 'graph_context']
export const REQUIRED_EVAL_COLLECTION = 'engineer-knowledge-eval'
const DIGEST_RE = /^[a-f0-9]{64}$/
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonEmpty = (value) => typeof value === 'string' && value.trim().length > 0
const finiteScore = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
const isoTime = (value) => typeof value === 'string' && ISO_RE.test(value) && Number.isFinite(Date.parse(value))

function errors() {
  const list = []
  const add = (code, field, message) => list.push({ code, field, message })
  return { list, add }
}

function needString(obj, path, add, code = 'missing_field') {
  const parts = path.split('.')
  let value = obj
  for (const part of parts) value = isObject(value) ? value[part] : undefined
  if (!nonEmpty(value)) { add(code, path, 'required non-empty string is missing'); return undefined }
  return value
}

function needArray(obj, path, add, code = 'missing_field') {
  const parts = path.split('.')
  let value = obj
  for (const part of parts) value = isObject(value) ? value[part] : undefined
  if (!Array.isArray(value) || value.length === 0) { add(code, path, 'required non-empty array is missing'); return undefined }
  return value
}

function validateIso(obj, path, add) {
  const value = needString(obj, path, add)
  if (value !== undefined && !isoTime(value)) add('invalid_field', path, 'expected an ISO-8601 UTC timestamp')
  return value
}

/** Validate parsed graph-quality and recall evidence objects. */
export function validateGraphEvidence(graphQuality, recall, options = {}) {
  const { list: found, add } = errors()
  const requiredCollection = options.evalCollection ?? REQUIRED_EVAL_COLLECTION
  const requiredVariants = options.requiredVariants ?? REQUIRED_VARIANTS
  if (!isObject(graphQuality)) add('missing_field', 'graph_quality', 'graph-quality evidence object is missing')
  if (!isObject(recall)) add('missing_field', 'recall', 'recall evidence object is missing')
  if (!isObject(graphQuality) || !isObject(recall)) return { ok: false, errors: found }

  // Backfill completion and recorded failures.
  if (!isObject(graphQuality.backfill)) add('missing_field', 'graph_quality.backfill', 'backfill summary is missing')
  else {
    for (const key of ['completed', 'failed', 'total']) {
      const value = graphQuality.backfill[key]
      if (!Number.isInteger(value) || value < 0) add('invalid_field', `graph_quality.backfill.${key}`, 'expected a non-negative integer')
    }
    if ([graphQuality.backfill.completed, graphQuality.backfill.failed, graphQuality.backfill.total].every(Number.isInteger)
      && graphQuality.backfill.completed + graphQuality.backfill.failed !== graphQuality.backfill.total) {
      add('incomplete_backfill', 'graph_quality.backfill', `completed+failed=${graphQuality.backfill.completed + graphQuality.backfill.failed} does not equal total=${graphQuality.backfill.total}`)
    }
    if (Number.isInteger(graphQuality.backfill.failed) && graphQuality.backfill.failed > 0) {
      if (!Array.isArray(graphQuality.backfill.errors) || graphQuality.backfill.errors.length < graphQuality.backfill.failed) {
        add('missing_field', 'graph_quality.backfill.errors', 'failed backfill documents must be recorded with error details')
      }
    }
  }

  const topSnapshot = needString(graphQuality, 'snapshot.snapshot_id', add)
  const snapshotGeneratedAt = validateIso(graphQuality, 'snapshot.generated_at', add)
  const topCollections = needArray(graphQuality, 'snapshot.collections', add)
  const graphAt = validateIso(graphQuality, 'at', add)
  if (snapshotGeneratedAt && graphAt && Date.parse(graphAt) < Date.parse(snapshotGeneratedAt)) {
    add('stale_evidence', 'graph_quality.at', `evidence timestamp ${graphAt} predates snapshot ${snapshotGeneratedAt}`)
  }

  const quality = isObject(graphQuality.graph_quality) ? graphQuality.graph_quality.engineer_knowledge : undefined
  if (!isObject(quality)) add('missing_field', 'graph_quality.graph_quality.engineer_knowledge', 'engineer-knowledge graph-quality report is missing')
  else {
    const snapshot = needString(quality, 'snapshotId', add)
    const digest = needString(quality, 'graphDigest', add)
    const collections = needArray(quality, 'collections', add)
    const heldOut = needArray(quality, 'heldOutCollections', add)
    const score = quality.score
    if (typeof score !== 'number' || !Number.isFinite(score)) add('unmeasured_metric', 'graph_quality.graph_quality.engineer_knowledge.score', 'graph-quality score must be a finite number')
    if (!isObject(quality.metrics)) add('missing_field', 'graph_quality.graph_quality.engineer_knowledge.metrics', 'graph-quality metrics are missing')
    else {
      for (const key of ['documents', 'observations']) {
        const value = quality.metrics[key]
        if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) add('unmeasured_metric', `graph_quality.graph_quality.engineer_knowledge.metrics.${key}`, 'expected a positive measured count')
      }
    }
    if (!isObject(quality.identity)) add('missing_field', 'graph_quality.graph_quality.engineer_knowledge.identity', 'graph-quality identity is missing')
    else {
      needString(quality.identity, 'version', add)
      needString(quality.identity, 'reviewer', add)
      const identitySnapshot = needString(quality.identity, 'snapshotId', add)
      const identityDigest = needString(quality.identity, 'graphDigest', add)
      needString(quality.identity, 'testSetDigest', add)
      needArray(quality.identity, 'heldOutCollections', add)
      if (identitySnapshot && snapshot && identitySnapshot !== snapshot) add('stale_snapshot', 'graph_quality.graph_quality.engineer_knowledge.identity.snapshotId', `identity snapshot ${identitySnapshot} differs from report snapshot ${snapshot}`)
      if (identityDigest && digest && identityDigest !== digest) add('stale_graph_digest', 'graph_quality.graph_quality.engineer_knowledge.identity.graphDigest', `identity digest ${identityDigest} differs from report digest ${digest}`)
      const heldOutIdentity = Array.isArray(quality.identity.heldOutCollections) ? quality.identity.heldOutCollections : []
      if (Array.isArray(heldOut) && holdOutDiff(heldOut, heldOutIdentity)) add('held_out_mismatch', 'graph_quality.graph_quality.engineer_knowledge.identity.heldOutCollections', 'identity held-out collections differ from report held-out collections')
    }
    if (snapshot && topSnapshot && snapshot !== topSnapshot) add('stale_snapshot', 'graph_quality.graph_quality.engineer_knowledge.snapshotId', `graph-quality snapshot ${snapshot} differs from materialized snapshot ${topSnapshot}`)
    if (digest && quality.identity && quality.identity.graphDigest && digest !== quality.identity.graphDigest) add('stale_graph_digest', 'graph_quality.graph_quality.engineer_knowledge.graphDigest', 'graph digest differs from identity digest')
    if (Array.isArray(heldOut)) {
      if (!heldOut.includes(requiredCollection)) add('held_out_missing', 'graph_quality.graph_quality.engineer_knowledge.heldOutCollections', `required held-out collection ${requiredCollection} is missing`)
      if (Array.isArray(collections) && collections.some((name) => heldOut.includes(name))) add('held_out_leak', 'graph_quality.graph_quality.engineer_knowledge.collections', 'training collections overlap held-out collections')
      if (Array.isArray(collections)) {
        if (!collections.length) add('held_out_missing', 'graph_quality.graph_quality.engineer_knowledge.collections', 'training collections are missing')
        if (Array.isArray(topCollections) && collections.some((name) => !topCollections.includes(name))) {
          add('held_out_missing', 'graph_quality.graph_quality.engineer_knowledge.collections', 'training collections are missing from the materialized snapshot')
        }
      }
    }
    if (isObject(quality.identity) && Array.isArray(quality.identity.heldOutCollections) && heldOut && !quality.identity.heldOutCollections.includes(requiredCollection)) {
      add('held_out_missing', 'graph_quality.graph_quality.engineer_knowledge.identity.heldOutCollections', `identity held-out collections do not include ${requiredCollection}`)
    }
  }

  // Recall evidence.
  const recallAt = validateIso(recall, 'at', add)
  const snapshotId = needString(recall, 'snapshotId', add)
  const snapshotAt = validateIso(recall, 'snapshotGeneratedAt', add)
  const testSetDigest = needString(recall, 'testSetDigest', add)
  if (testSetDigest && !DIGEST_RE.test(testSetDigest)) add('invalid_field', 'recall.testSetDigest', 'test-set digest must be a 64-character lowercase hex digest')
  needString(recall, 'reviewer', add)
  const adapter = needString(recall, 'adapter', add)
  const modelId = needString(recall, 'modelId', add)
  if (adapter && adapter !== 'engineer-knowledge') add('invalid_field', 'recall.adapter', `expected engineer-knowledge, got ${adapter}`)
  if (adapter && modelId && !modelId.startsWith(`${adapter}@`)) add('invalid_field', 'recall.modelId', `model identity does not belong to adapter ${adapter}`)
  const version = recall.version
  if (!Number.isInteger(version) || version <= 0) add('invalid_field', 'recall.version', 'expected a positive integer adapter version')
  if (snapshotId && topSnapshot && snapshotId !== topSnapshot) add('stale_snapshot', 'recall.snapshotId', `recall snapshot ${snapshotId} differs from materialized snapshot ${topSnapshot}`)
  if (snapshotAt && snapshotGeneratedAt && snapshotAt !== snapshotGeneratedAt) add('stale_evidence', 'recall.snapshotGeneratedAt', `recall used snapshot generated_at ${snapshotAt}, current snapshot generated_at ${snapshotGeneratedAt}`)
  if (recallAt && snapshotAt && Date.parse(recallAt) < Date.parse(snapshotAt)) add('stale_evidence', 'recall.at', `recall evidence timestamp ${recallAt} predates snapshot ${snapshotAt}`)

  const recallHeldOut = needArray(recall, 'heldOutCollections', add)
  if (recallHeldOut && !recallHeldOut.includes(requiredCollection)) add('held_out_missing', 'recall.heldOutCollections', `required held-out collection ${requiredCollection} is missing`)

  const totalTests = recall.totalTests
  if (!Number.isInteger(totalTests) || totalTests <= 0) add('invalid_field', 'recall.totalTests', 'expected a positive integer test count')
  const testCount = recall.testCount
  if (!Number.isInteger(testCount) || testCount <= 0) add('invalid_field', 'recall.testCount', 'expected a positive integer generated test count')
  if (totalTests !== undefined && testCount !== undefined && Number.isInteger(totalTests) && Number.isInteger(testCount) && totalTests !== testCount) add('inconsistent_scores', 'recall.totalTests', `totalTests=${totalTests} differs from testCount=${testCount}`)
  if (!Number.isInteger(recall.completionProbeCount) || recall.completionProbeCount <= 0) add('unmeasured_arm', 'recall.completionProbeCount', 'no completion-probe measurements; chat fallback cannot count as measured recall')
  else if (Number.isInteger(totalTests) && recall.completionProbeCount > totalTests) add('invalid_field', 'recall.completionProbeCount', 'completion probe count exceeds totalTests')
  for (const key of ['meanFidelity', 'meanCoverage', 'meanHallucinationRate']) {
    if (!finiteScore(recall[key])) add('invalid_field', `recall.${key}`, 'expected a finite score between 0 and 1')
  }

  const variants = recall.scoresByVariant
  if (!isObject(variants)) add('missing_field', 'recall.scoresByVariant', 'per-variant recall scores are missing')
  else {
    let counts = 0
    for (const variant of requiredVariants) {
      const bucket = variants[variant]
      if (!isObject(bucket)) { add('unmeasured_arm', `recall.scoresByVariant.${variant}`, `required recall arm ${variant} is missing`); continue }
      if (!Number.isInteger(bucket.count) || bucket.count <= 0) add('unmeasured_arm', `recall.scoresByVariant.${variant}.count`, `arm ${variant} has no measured tests`)
      for (const key of ['meanFidelity', 'meanCoverage', 'meanHallucinationRate']) {
        if (typeof bucket[key] !== 'number' || !Number.isFinite(bucket[key])) add('unmeasured_arm', `recall.scoresByVariant.${variant}.${key}`, `arm ${variant} has no finite ${key}`)
        else if (bucket[key] < 0 || bucket[key] > 1) add('invalid_field', `recall.scoresByVariant.${variant}.${key}`, 'expected a score between 0 and 1')
      }
      if (!nonEmpty(bucket.representation)) add('missing_field', `recall.scoresByVariant.${variant}.representation`, 'variant representation is missing')
      else if (bucket.representation !== 'doclang') add('unaligned_representation', `recall.scoresByVariant.${variant}.representation`, `expected DocLang-aligned representation, got ${bucket.representation}`)
      if (Number.isInteger(bucket.count)) counts += bucket.count
    }
    for (const [variant, bucket] of Object.entries(variants)) {
      if (!isObject(bucket)) { add('unmeasured_arm', `recall.scoresByVariant.${variant}`, 'variant score is not an object'); continue }
      if (!Number.isInteger(bucket.count) || bucket.count <= 0) add('unmeasured_arm', `recall.scoresByVariant.${variant}.count`, `arm ${variant} has no measured tests`)
      for (const key of ['meanFidelity', 'meanCoverage', 'meanHallucinationRate']) {
        if (typeof bucket[key] !== 'number' || !Number.isFinite(bucket[key])) add('unmeasured_arm', `recall.scoresByVariant.${variant}.${key}`, `arm ${variant} has no finite ${key}`)
      }
    }
    if (Number.isInteger(totalTests) && totalTests > 0 && counts !== totalTests) add('inconsistent_scores', 'recall.scoresByVariant', `variant counts sum to ${counts}, expected totalTests=${totalTests}`)
  }
  if (Array.isArray(recall.variants) && requiredVariants.some((variant) => !recall.variants.includes(variant))) add('unmeasured_arm', 'recall.variants', `variants list must include ${requiredVariants.join(', ')}`)
  if (Array.isArray(recall.representations) && !recall.representations.includes('doclang')) add('unaligned_representation', 'recall.representations', 'DocLang representation is missing')
  if (recall.repeats !== undefined) {
    if (!isObject(recall.repeats)) add('invalid_field', 'recall.repeats', 'repeat metadata must be an object')
    else {
      const repeats = recall.repeats
      if (!Number.isInteger(repeats.count) || repeats.count < 1) add('invalid_field', 'recall.repeats.count', 'repeat count must be a positive integer')
      if (!Number.isInteger(repeats.completed) || repeats.completed !== repeats.count) add('inconsistent_scores', 'recall.repeats.completed', `completed repeats ${repeats.completed} differ from count ${repeats.count}`)
      if (!Array.isArray(repeats.runs) || repeats.runs.length !== repeats.count) add('inconsistent_scores', 'recall.repeats.runs', `expected ${repeats.count} per-run records`)
      if (isObject(repeats.overall)) {
        for (const metric of ['fidelity', 'coverage', 'hallucination']) {
          const stats = repeats.overall[metric]
          if (!isObject(stats) || typeof stats.mean !== 'number' || typeof stats.stdDev !== 'number' || typeof stats.min !== 'number' || typeof stats.max !== 'number') {
            add('unmeasured_arm', `recall.repeats.overall.${metric}`, 'repeat mean/spread statistics are missing')
          }
        }
      } else add('missing_field', 'recall.repeats.overall', 'repeat overall statistics are missing')
      if (!isObject(repeats.perArm)) add('missing_field', 'recall.repeats.perArm', 'per-arm repeat statistics are missing')
      else for (const variant of requiredVariants) {
        const arm = repeats.perArm[variant]
        if (!isObject(arm)) { add('unmeasured_arm', `recall.repeats.perArm.${variant}`, `repeat statistics for arm ${variant} are missing`); continue }
        for (const metric of ['fidelity', 'coverage', 'hallucination']) {
          const stats = arm[metric]
          if (!isObject(stats) || typeof stats.mean !== 'number' || typeof stats.stdDev !== 'number' || typeof stats.min !== 'number' || typeof stats.max !== 'number') {
            add('unmeasured_arm', `recall.repeats.perArm.${variant}.${metric}`, `repeat mean/spread is missing for ${variant}.${metric}`)
          }
        }
      }
    }
  }

  return { ok: found.length === 0, errors: found }
}

function holdOutDiff(a, b) {
  const left = [...new Set(a)].sort(); const right = [...new Set(b)].sort()
  return left.length !== right.length || left.some((value, index) => value !== right[index])
}

/** Render the issue #506 evidence summary for a validated pair. */
export function formatIssueSummary(graphQuality, recall) {
  const g = graphQuality
  const q = g.graph_quality.engineer_knowledge
  const r = recall
  const lines = [
    '## Issue #506 — live unified graph evaluation evidence',
    '',
    `- **Snapshot:** \`${g.snapshot.snapshot_id}\` (generated \`${g.snapshot.generated_at}\`)`,
    `- **Graph digest:** \`${q.graphDigest}\``,
    `- **Materialized collections:** ${g.snapshot.collections.map((name) => `\`${name}\``).join(', ')}`,
    `- **Held-out collections:** ${q.heldOutCollections.map((name) => `\`${name}\``).join(', ')}`,
    `- **Backfill:** ${g.backfill.completed}/${g.backfill.total} completed; ${g.backfill.failed} failed (${(g.backfill.errors ?? []).map((entry) => entry.id).join(', ') || 'none'})`,
    `- **Graph quality** (\`${q.identity.reviewer}\`, test-set \`${q.identity.testSetDigest}\`): score **${q.score}**; ${q.metrics.documents} documents, ${q.metrics.observations} observations, ${q.metrics.symbols} symbols, ${q.metrics.imports} imports, ${q.metrics.cross_document_edges} cross-document edges, ${q.metrics.parse_errors} parse errors, ${q.metrics.pending_links} pending links`,
    `- **Engineer-knowledge recall** (\`${r.reviewer}\`, model \`${r.modelId}\`, test-set \`${r.testSetDigest}\`): ${r.totalTests} tests, completion probes ${r.completionProbeCount}/${r.totalTests}; mean fidelity **${r.meanFidelity}**, coverage ${r.meanCoverage}, hallucination ${r.meanHallucinationRate}`,
  ]
  for (const variant of Object.keys(r.scoresByVariant ?? {}).sort()) {
    const bucket = r.scoresByVariant[variant]
    lines.push(`  - \`${variant}\` (${bucket.representation}, n=${bucket.count}): fidelity ${bucket.meanFidelity}, coverage ${bucket.meanCoverage}, hallucination ${bucket.meanHallucinationRate}`)
  }
  if (r.repeats) {
    const armSummary = Object.keys(r.repeats.perArm ?? {}).sort().map((variant) => {
      const arm = r.repeats.perArm[variant]
      return `${variant} fidelity ${arm.fidelity.mean.toFixed(6)}±${arm.fidelity.stdDev.toFixed(6)} (range ${arm.fidelity.min.toFixed(6)}–${arm.fidelity.max.toFixed(6)})`
    }).join('; ')
    lines.push(`- **Repeated runs:** ${r.repeats.completed}/${r.repeats.count} completed; per-arm mean±stdDev: ${armSummary}`)
  }
  lines.push('', `- **Answer/evidence file:** \`var/docling-smoke/live-recall-eval.json\`, result \`${r.resultId}\` at \`${r.resultKey}\``)
  return lines.join('\n')
}

function argsFor(argv) {
  const opts = { graph: DEFAULT_GRAPH_QUALITY, recall: DEFAULT_RECALL, markdown: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--markdown') opts.markdown = true
    else if (arg === '--graph-quality') opts.graph = argv[++i]
    else if (arg.startsWith('--graph-quality=')) opts.graph = arg.slice('--graph-quality='.length)
    else if (arg === '--recall') opts.recall = argv[++i]
    else if (arg.startsWith('--recall=')) opts.recall = arg.slice('--recall='.length)
    else throw new Error(`unknown argument: ${arg}`)
  }
  return opts
}

function readJsonFile(path, label) {
  let raw
  try { raw = readFileSync(resolve(path), 'utf8') } catch (error) {
    if (error?.code === 'ENOENT') return { error: { code: 'evidence_missing', field: label, message: `file not found: ${path}` } }
    return { error: { code: 'evidence_unreadable', field: label, message: `cannot read ${path}: ${error?.message ?? error}` } }
  }
  try { return { value: JSON.parse(raw) } } catch (error) { return { error: { code: 'evidence_unreadable', field: label, message: `invalid JSON in ${path}: ${error?.message ?? error}` } } }
}

function main(argv = process.argv.slice(2)) {
  let opts
  try { opts = argsFor(argv) } catch (error) { console.error(`error: ${error.message}`); return 2 }
  if (opts.help) {
    console.log('Usage: node tools/validate-graph-eval-evidence.mjs [--graph-quality <file>] [--recall <file>] [--markdown]')
    console.log(`Defaults: ${DEFAULT_GRAPH_QUALITY}, ${DEFAULT_RECALL}`)
    return 0
  }
  const graph = readJsonFile(opts.graph, 'graph_quality')
  const recall = readJsonFile(opts.recall, 'recall')
  const errors = [...(graph.error ? [graph.error] : []), ...(recall.error ? [recall.error] : [])]
  const result = errors.length ? { ok: false, errors } : validateGraphEvidence(graph.value, recall.value)
  if (!result.ok) {
    for (const error of result.errors) console.error(`[${error.code}] ${error.field}: ${error.message}`)
    console.error(`evidence validation failed: ${result.errors.length} error(s)`)
    return 1
  }
  if (opts.markdown) console.log(formatIssueSummary(graph.value, recall.value))
  else console.log(JSON.stringify({ ok: true, snapshotId: graph.value.snapshot.snapshot_id, graphDigest: graph.value.graph_quality.engineer_knowledge.graphDigest, testSetDigest: recall.value.testSetDigest, reviewer: recall.value.reviewer, modelId: recall.value.modelId, heldOutCollections: recall.value.heldOutCollections, scoresByVariant: recall.value.scoresByVariant }, null, 2))
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main()
}
