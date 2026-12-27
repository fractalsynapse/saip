#!/usr/bin/env node
/**
 * Live unified-graph closeout evaluation runner (#506).
 *
 * This is the checked-in replacement for the staged `var/docling-smoke` scripts. It:
 *   1. requires the DocLang backfill to have finished;
 *   2. materializes `graph/unified/current.json` over all knowledge collections;
 *   3. records graph-quality evidence for the engineer knowledge leg and all training collections;
 *   4. runs engineer-knowledge recall over `engineer-knowledge-eval` with DocLang-aligned `auto`
 *      and `graph_context` arms;
 *   5. invokes `tools/validate-graph-eval-evidence.mjs --markdown` on completion.
 *
 * It NEVER starts the GPU or inference/vLLM serving stack: the serving stack must already be
 * running for the recall step, and the command fails with `serving_unavailable` otherwise.
 * `--dry-run` prints the plan without reading storage, materializing, calling a model, writing
 * evidence or invoking the validator.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'

export const REPO = fileURLToPath(new URL('..', import.meta.url))
export const DEFAULT_GRAPH_QUALITY = 'var/docling-smoke/live-graph-eval.json'
export const DEFAULT_RECALL = 'var/docling-smoke/live-recall-eval.json'
export const DEFAULT_BACKFILL_PROGRESS = 'var/docling-smoke/backfill-progress.json'
export const DEFAULT_VALIDATOR = 'tools/validate-graph-eval-evidence.mjs'
export const EVAL_COLLECTION = 'engineer-knowledge-eval'
export const EVAL_ADAPTER = 'engineer-knowledge'
export const RECALL_VARIANTS = ['auto', 'graph_context']

export class LiveEvaluationError extends Error {
  constructor(code, message, details) {
    super(`${code}: ${message}`)
    this.name = 'LiveEvaluationError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

/** Prefer the historical collection name when present; otherwise measure the active training collections. */
export function resolveEngineerEvaluationCollections(collections, evaluationNames = []) {
  const training = collections.filter((name) => !evaluationNames.includes(name))
  return training.includes('engineer-knowledge') ? ['engineer-knowledge'] : training
}

export function parseRunGraphEvalArgs(argv) {
  const opts = {
    dryRun: false, help: false,
    graphQuality: DEFAULT_GRAPH_QUALITY, recall: DEFAULT_RECALL,
    backfillProgress: DEFAULT_BACKFILL_PROGRESS, validator: DEFAULT_VALIDATOR,
    repeats: 1,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--graph-quality') opts.graphQuality = argv[++i]
    else if (arg.startsWith('--graph-quality=')) opts.graphQuality = arg.slice('--graph-quality='.length)
    else if (arg === '--recall') opts.recall = argv[++i]
    else if (arg.startsWith('--recall=')) opts.recall = arg.slice('--recall='.length)
    else if (arg === '--backfill-progress') opts.backfillProgress = argv[++i]
    else if (arg.startsWith('--backfill-progress=')) opts.backfillProgress = arg.slice('--backfill-progress='.length)
    else if (arg === '--validator') opts.validator = argv[++i]
    else if (arg.startsWith('--validator=')) opts.validator = arg.slice('--validator='.length)
    else if (arg === '--repeats') opts.repeats = Number(argv[++i])
    else if (arg.startsWith('--repeats=')) opts.repeats = Number(arg.slice('--repeats='.length))
    else throw new Error(`unknown argument: ${arg}`)
  }
  for (const key of ['graphQuality', 'recall', 'backfillProgress', 'validator']) {
    if (!opts[key]) throw new Error(`missing value for option ${key}`)
  }
  if (!Number.isInteger(opts.repeats) || opts.repeats < 1) throw new Error('--repeats must be a positive integer')
  return opts
}

function dryRunPlan(opts) {
  return {
    dryRun: true,
    graphQualityPath: opts.graphQuality,
    recallPath: opts.recall,
    backfillProgressPath: opts.backfillProgress,
    validatorPath: opts.validator,
    repeats: opts.repeats ?? 1,
    steps: [
      { step: 'precondition', description: `require finishedAt in ${opts.backfillProgress}` },
      { step: 'materialize', description: 'materialize graph/unified/current.json over all knowledge collections' },
      { step: 'graph-quality', description: `evaluate engineer-knowledge + all training graph quality and write ${opts.graphQuality}` },
      { step: 'recall', description: `run ${EVAL_ADAPTER} recall over ${EVAL_COLLECTION} with ${RECALL_VARIANTS.join('+')} arms for ${opts.repeats ?? 1} repeat(s); serving stack must already be running (never started by this command)` },
      { step: 'write', description: `write ${opts.recall}` },
      { step: 'validate', description: `invoke ${opts.validator} --graph-quality ${opts.graphQuality} --recall ${opts.recall} --markdown` },
    ],
  }
}

const RECALL_METRICS = ['meanFidelity', 'meanCoverage', 'meanHallucinationRate']
const METRIC_LABELS = { meanFidelity: 'fidelity', meanCoverage: 'coverage', meanHallucinationRate: 'hallucination' }

function spreadStats(values) {
  const finite = values.filter((value) => typeof value === 'number' && Number.isFinite(value))
  if (!finite.length) return undefined
  const mean = finite.reduce((sum, value) => sum + value, 0) / finite.length
  const variance = finite.reduce((sum, value) => sum + (value - mean) ** 2, 0) / finite.length
  return {
    n: finite.length,
    mean,
    min: Math.min(...finite),
    max: Math.max(...finite),
    range: Math.max(...finite) - Math.min(...finite),
    stdDev: Math.sqrt(variance),
  }
}

/**
 * Aggregate repeated single-run recall evidence. Top-level metrics stay compatible
 * with the existing single-run validator; `repeats` carries per-run values and
 * per-arm mean/spread so run-to-run fluctuation is visible (#569).
 */
export function aggregateRepeatedRecall(runs, repeatsValue = runs.length) {
  if (!Array.isArray(runs) || runs.length === 0) throw new Error('cannot aggregate an empty recall run list')
  const first = runs[0]
  const overall = {}
  for (const metric of RECALL_METRICS) overall[metric] = spreadStats(runs.map((run) => run[metric]))
  const variantNames = [...new Set(runs.flatMap((run) => Object.keys(run.scoresByVariant ?? {})))].sort()
  const scoresByVariant = {}
  const perArm = {}
  for (const variant of variantNames) {
    const buckets = runs.map((run) => run.scoresByVariant?.[variant]).filter(Boolean)
    const firstBucket = buckets[0]
    if (!firstBucket) continue
    const variantMetrics = {}
    const aggregatedBucket = {
      representation: firstBucket.representation,
      count: firstBucket.count,
    }
    for (const metric of RECALL_METRICS) {
      const stats = spreadStats(buckets.map((bucket) => bucket[metric]))
      variantMetrics[METRIC_LABELS[metric]] = stats
      if (stats) aggregatedBucket[metric] = stats.mean
    }
    scoresByVariant[variant] = aggregatedBucket
    perArm[variant] = {
      testsPerRun: firstBucket.count,
      runs: buckets.length,
      representation: firstBucket.representation,
      ...variantMetrics,
    }
  }
  return {
    ...first,
    at: runs[runs.length - 1]?.at ?? first.at,
    meanFidelity: overall.meanFidelity?.mean ?? first.meanFidelity,
    meanCoverage: overall.meanCoverage?.mean ?? first.meanCoverage,
    meanHallucinationRate: overall.meanHallucinationRate?.mean ?? first.meanHallucinationRate,
    scoresByVariant,
    repeats: {
      count: repeatsValue,
      completed: runs.length,
      overall: {
        fidelity: overall.meanFidelity,
        coverage: overall.meanCoverage,
        hallucination: overall.meanHallucinationRate,
      },
      perArm,
      runs: runs.map((run, index) => ({
        index: index + 1,
        resultId: run.resultId,
        resultKey: run.resultKey,
        at: run.at,
        testSetDigest: run.testSetDigest,
        totalTests: run.totalTests,
        completionProbeCount: run.completionProbeCount,
        meanFidelity: run.meanFidelity,
        meanCoverage: run.meanCoverage,
        meanHallucinationRate: run.meanHallucinationRate,
        scoresByVariant: run.scoresByVariant,
      })),
    },
  }
}

/**
 * Orchestrate the live evaluation with injectable dependencies. Pure for tests and dry-runs.
 * Expected deps: readBackfill(), evaluateGraph(backfill), evaluateRecall(graphEvidence, runIndex),
 * writeJson(path, value), validate(graphPath, recallPath) -> { ok, stdout, stderr }.
 */
export async function runLiveEvaluation(options, deps) {
  if (options.dryRun) return dryRunPlan(options)
  const backfill = await deps.readBackfill()
  if (!backfill || !backfill.finishedAt) {
    throw new LiveEvaluationError('backfill_incomplete', `DocLang backfill has not finished (${options.backfillProgress} has no finishedAt); refusing to evaluate a partial corpus`)
  }
  const graphEvidence = await deps.evaluateGraph(backfill)
  await deps.writeJson(options.graphQuality, graphEvidence)
  const repeats = options.repeats ?? 1
  const runs = []
  for (let index = 0; index < repeats; index++) runs.push(await deps.evaluateRecall(graphEvidence, index))
  const recallEvidence = repeats > 1 ? aggregateRepeatedRecall(runs, repeats) : runs[0]
  await deps.writeJson(options.recall, recallEvidence)
  const validation = await deps.validate(options.graphQuality, options.recall)
  if (!validation?.ok) {
    throw new LiveEvaluationError('evidence_validation_failed', 'tools/validate-graph-eval-evidence.mjs rejected the evidence', { stderr: validation?.stderr, stdout: validation?.stdout })
  }
  return { dryRun: false, graphQuality: graphEvidence, recall: recallEvidence, validation }
}

/** Invoke the checked-in validator; exported so the actual invocation is testable. */
export function invokeValidator(validatorPath, graphQualityPath, recallPath) {
  const run = spawnSync(process.execPath, [validatorPath, '--graph-quality', graphQualityPath, '--recall', recallPath, '--markdown'], { encoding: 'utf8' })
  return { ok: run.status === 0, stdout: run.stdout ?? '', stderr: run.stderr ?? '', status: run.status }
}

function readDotEnv(path) {
  if (!existsSync(path)) return {}
  const env = {}
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim())
    if (!match) continue
    let value = match[2].trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1)
    env[match[1]] = value
  }
  return env
}

function loadEnv() {
  return readDotEnv(resolve(REPO, '.env'))
}

/** Resolve serving endpoints from explicit env overrides or the compose project's inference/.env ports. */
export function resolveServingEndpoints(env = {}, portsEnv = {}) {
  const gatewayPort = portsEnv.SAIP_INFERENCE_PORT || '8000'
  const enginePort = portsEnv.SAIP_VLLM_PORT || '8081'
  return {
    gateway: env.SAIP_LIVE_GATEWAY || `http://127.0.0.1:${gatewayPort}`,
    engine: env.SAIP_LIVE_ENGINE || `http://127.0.0.1:${enginePort}/v1`,
  }
}

function readBackfillProgress(path) {
  try {
    const raw = readFileSync(path, 'utf8')
    return JSON.parse(raw)
  } catch { return undefined }
}


async function main(argv = process.argv.slice(2)) {
  let opts
  try { opts = parseRunGraphEvalArgs(argv) } catch (error) { console.error(`error: ${error.message}`); return 2 }
  if (opts.help) {
    console.log('Usage: node tools/run-graph-eval.mjs [--dry-run] [--graph-quality <file>] [--recall <file>] [--backfill-progress <file>] [--validator <file>] [--repeats <n>]')
    console.log('Requires the DocLang backfill finishedAt and an already-running inference/vLLM serving stack; never starts serving or the GPU.')
    console.log(`Defaults: ${DEFAULT_GRAPH_QUALITY}, ${DEFAULT_RECALL}, ${DEFAULT_BACKFILL_PROGRESS}, ${DEFAULT_VALIDATOR}`)
    return 0
  }
  const resolved = {
    dryRun: opts.dryRun,
    graphQuality: resolve(REPO, opts.graphQuality),
    recall: resolve(REPO, opts.recall),
    backfillProgress: resolve(REPO, opts.backfillProgress),
    validator: resolve(REPO, opts.validator),
    repeats: opts.repeats,
  }
  if (resolved.dryRun) {
    const plan = await runLiveEvaluation(resolved, null)
    console.log(JSON.stringify(plan, null, 2))
    return 0
  }

  const env = loadEnv()
  Object.assign(process.env, env)
  const storageConfigPath = resolve(REPO, 'saip.yaml')
  let storage
  let config
  let materializeUnifiedKnowledgeGraph
  let readStoredKnowledgeGraph
  let evaluateGraphQuality
  let generateRecallTests
  let runRecallBenchmark
  try {
    const loadModule = (relative) => import(pathToFileURL(resolve(REPO, relative)).href)
    const { loadConfig } = await loadModule('inference/dist/lib/config.js')
    const { storageProviderFor } = await loadModule('shared/dist/storage.js')
    ;({ readStoredKnowledgeGraph } = await loadModule('shared/dist/unified-graph-storage.js'))
    ;({ materializeUnifiedKnowledgeGraph } = await loadModule('inference/dist/lib/unified-graph-store.js'))
    ;({ evaluateGraphQuality } = await loadModule('training/dist/lib/graph-quality-benchmark.js'))
    ;({ generateRecallTests, runRecallBenchmark } = await loadModule('training/dist/lib/knowledge-recall-benchmark.js'))
    config = loadConfig(storageConfigPath)
    storage = await storageProviderFor({ config, env })
  } catch (error) {
    console.error(`error: cannot load evaluation dependencies: ${error?.message ?? error}`)
    return 1
  }

  const portsEnv = readDotEnv(resolve(REPO, 'inference/.env'))
  const { gateway, engine } = resolveServingEndpoints(process.env, portsEnv)
  const authToken = env.SAIP_GATEWAY_TOKEN || ''
  const health = async (url) => {
    try { const res = await fetch(url, { signal: AbortSignal.timeout(5000) }); return res.ok } catch { return false }
  }
  const engineHealth = (() => { try { return new URL('/health', engine).href } catch { return `${engine.replace(/\/v1\/?$/, '')}/health` } })()
  const deps = {
    readBackfill: async () => readBackfillProgress(resolved.backfillProgress),
    evaluateGraph: async (backfill) => {
      const indexRaw = await storage.get('knowledge/_index.json')
      if (!indexRaw) throw new LiveEvaluationError('graph_input_missing', 'knowledge/_index.json is missing')
      const index = JSON.parse(indexRaw)
      const collections = []
      const evalNames = []
      for (const key of (await storage.list('collections/')).filter((key) => key.endsWith('/manifest.json'))) {
        try {
          const manifest = JSON.parse(await storage.get(key))
          if (manifest.kind === 'knowledge') {
            collections.push(manifest.name)
            if (manifest.evaluation === true) evalNames.push(manifest.name)
          }
        } catch { /* skip corrupt manifest */ }
      }
      collections.sort(); evalNames.sort()
      if (!collections.length) throw new LiveEvaluationError('graph_input_missing', 'no knowledge collections found')
      const graph = await materializeUnifiedKnowledgeGraph(storage, Object.values(index.documents ?? {}), { collections, now: new Date() })
      const trainingCollections = collections.filter((name) => !evalNames.includes(name))
      const engineerCollections = resolveEngineerEvaluationCollections(collections, evalNames)
      const engineerReport = await evaluateGraphQuality(storage, { collections: engineerCollections, heldOutCollections: [EVAL_COLLECTION] })
      const allReport = await evaluateGraphQuality(storage, { collections: trainingCollections, heldOutCollections: evalNames })
      return {
        at: new Date().toISOString(),
        backfill: {
          completed: backfill.completed, failed: backfill.failed, total: backfill.total,
          ...(backfill.finishedAt ? { finishedAt: backfill.finishedAt } : {}), errors: backfill.errors ?? [],
        },
        snapshot: {
          snapshot_id: graph.snapshot_id, ...(graph.previous_snapshot_id ? { previous_snapshot_id: graph.previous_snapshot_id } : {}),
          generated_at: graph.generated_at, collections: graph.collections, summary: graph.summary,
        },
        graph_quality: {
          engineer_knowledge: {
            snapshotId: engineerReport.snapshotId, graphDigest: engineerReport.graphDigest, collections: engineerReport.collections,
            heldOutCollections: engineerReport.heldOutCollections, metrics: engineerReport.metrics, components: engineerReport.components,
            score: engineerReport.score, identity: engineerReport.identity,
          },
          all_training: {
            snapshotId: allReport.snapshotId, graphDigest: allReport.graphDigest, collections: allReport.collections,
            heldOutCollections: allReport.heldOutCollections, metrics: allReport.metrics, components: allReport.components,
            score: allReport.score, identity: allReport.identity,
          },
        },
      }
    },
    evaluateRecall: async (graphEvidence, repeatIndex = 0) => {
      if (!(await health(`${gateway}/health`)) || !(await health(engineHealth))) {
        throw new LiveEvaluationError('serving_unavailable', `inference/vLLM serving stack is not running at ${gateway} and ${engine}; start it separately (this command never starts serving or the GPU)`)
      }
      const graph = await readStoredKnowledgeGraph(storage, 'graph/unified/current.json')
      if (!graph) throw new LiveEvaluationError('graph_not_materialized', 'graph/unified/current.json is missing after materialization')
      if (graphEvidence?.snapshot?.snapshot_id && graph.snapshot_id !== graphEvidence.snapshot.snapshot_id) {
        throw new LiveEvaluationError('stale_snapshot', `current snapshot ${graph.snapshot_id} differs from evaluated snapshot ${graphEvidence.snapshot.snapshot_id}`)
      }
      const adapterIndex = JSON.parse(await storage.get('adapters/_index.json'))
      const version = adapterIndex?.adapters?.[EVAL_ADAPTER]?.latest
      if (!version) throw new LiveEvaluationError('model_missing', `no live version for ${EVAL_ADAPTER} in adapters/_index.json`)
      const evalManifest = JSON.parse(await storage.get(`collections/${EVAL_COLLECTION}/manifest.json`))
      const members = Array.isArray(evalManifest.members) ? evalManifest.members.map(String).sort() : []
      if (!members.length) throw new LiveEvaluationError('held_out_missing', `${EVAL_COLLECTION} has no members`)
      const tests = await generateRecallTests(storage, {
        documents: members, variants: RECALL_VARIANTS, graphCollections: [EVAL_COLLECTION],
        maxTestsPerDoc: 2, minChunkChars: 200, maxSectionChars: 2400,
      })
      if (!tests.length) throw new LiveEvaluationError('unmeasured_arm', `no recall tests generated for ${EVAL_COLLECTION}`)
      const modelId = `${EVAL_ADAPTER}@${String(version).padStart(6, '0')}`
      const warm = await fetch(`${gateway}/v1/chat/completions`, {
        method: 'POST', headers: { Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, temperature: 0 }),
      })
      if (warm.status === 404) throw new LiveEvaluationError('model_unavailable', `gateway cannot resolve ${modelId}: ${(await warm.text()).slice(0, 200)}`)
      if (warm.status !== 200) throw new LiveEvaluationError('benchmark_unreachable', `warm-up failed (${warm.status}): ${(await warm.text()).slice(0, 200)}`)
      const result = await runRecallBenchmark(tests, {
        gatewayUrl: gateway, authToken, adapterId: EVAL_ADAPTER, modelId,
        completionsUrl: engine, maxTokens: 1200, temperature: 0.1, heldOutCollections: [EVAL_COLLECTION],
      })
      result.testSetDigest = createHash('sha256').update(tests.map((test) => `${test.id}\n${test.prompt}\n${test.expectedOutput}`).join('\n')).digest('hex')
      result.graphSnapshotId = result.graphSnapshotId || graph.snapshot_id
      await storage.put(`benchmarks/${EVAL_ADAPTER}/${result.id}.json`, JSON.stringify(result, null, 2))
      return {
        repeatIndex: repeatIndex + 1,
        at: new Date().toISOString(), adapter: EVAL_ADAPTER, version, modelId, gateway, engine,
        snapshotId: graph.snapshot_id, snapshotGeneratedAt: graph.generated_at,
        testSetDigest: result.testSetDigest, reviewer: result.reviewer, heldOutCollections: result.heldOutCollections,
        totalTests: result.totalTests, meanFidelity: result.meanFidelity, meanCoverage: result.meanCoverage,
        meanHallucinationRate: result.meanHallucinationRate, completionProbeCount: result.completionProbeCount,
        scoresByVariant: result.scoresByVariant, scoresByCategory: result.scoresByCategory,
        resultId: result.id, resultKey: `benchmarks/${EVAL_ADAPTER}/${result.id}.json`,
        variants: [...new Set(tests.map((test) => test.variant))], representations: [...new Set(tests.map((test) => test.representation))],
        testCount: tests.length,
      }
    },
    writeJson: async (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify(value, null, 2) + '\n') },
    validate: async (graphPath, recallPath) => invokeValidator(resolved.validator, graphPath, recallPath),
  }

  try {
    const result = await runLiveEvaluation(resolved, deps)
    if (result.validation.stdout) process.stdout.write(result.validation.stdout)
    return 0
  } catch (error) {
    if (error?.code) console.error(`[${error.code}] ${error.message}`)
    else console.error(`error: ${error?.message ?? error}`)
    if (error?.code === 'evidence_validation_failed' && error.details?.stderr) process.stderr.write(error.details.stderr)
    return 1
  } finally {
    await storage?.close?.()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main()
}
