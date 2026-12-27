#!/usr/bin/env node
/**
 * Build or re-score the deterministic labeled graph precision benchmark (#563).
 *
 * Usage:
 *   node tools/build-graph-precision-benchmark.mjs --out docs/reports/2026-12-27-graph-precision-phase4-labeled-edges.json
 *   node tools/build-graph-precision-benchmark.mjs --score docs/reports/...json --out docs/reports/...-rescore.json
 *
 * Reads the live unified graph only; it never rebuilds or mutates the graph.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadConfig } from '../inference/dist/lib/config.js'
import { storageProviderFor } from '../shared/dist/storage.js'
import { readStoredKnowledgeGraph } from '../shared/dist/unified-graph-storage.js'
import { buildGraphPrecisionBenchmark, scoreGraphPrecisionBenchmark } from '../inference/dist/lib/graph-precision-benchmark.js'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const DEFAULT_OUT = 'docs/reports/2026-12-27-graph-precision-phase4-labeled-edges.json'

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

function parseArgs(argv) {
  const opts = { out: DEFAULT_OUT, seed: undefined, gatedQuota: undefined, capturedAt: undefined, issue: 563, score: undefined, help: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const value = () => {
      const next = argv[++i]
      if (next === undefined) throw new Error(`missing value for ${arg}`)
      return next
    }
    if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--out') opts.out = value()
    else if (arg.startsWith('--out=')) opts.out = arg.slice('--out='.length)
    else if (arg === '--seed') opts.seed = value()
    else if (arg.startsWith('--seed=')) opts.seed = arg.slice('--seed='.length)
    else if (arg === '--gated-quota') opts.gatedQuota = Number(value())
    else if (arg.startsWith('--gated-quota=')) opts.gatedQuota = Number(arg.slice('--gated-quota='.length))
    else if (arg === '--captured-at') opts.capturedAt = value()
    else if (arg === '--issue') opts.issue = Number(value())
    else if (arg === '--score') opts.score = value()
    else if (arg.startsWith('--score=')) opts.score = arg.slice('--score='.length)
    else throw new Error(`unknown argument: ${arg}`)
  }
  return opts
}

async function main(argv = process.argv.slice(2)) {
  let opts
  try { opts = parseArgs(argv) } catch (error) { console.error(`error: ${error.message}`); return 2 }
  if (opts.help) {
    console.log('Usage: node tools/build-graph-precision-benchmark.mjs [--out <file>] [--seed <seed>] [--gated-quota <n>] [--captured-at <iso>] [--score <artifact>]')
    console.log('Builds a deterministic sample and structural labels from the current unified graph; never mutates the graph.')
    return 0
  }
  const env = readDotEnv(resolve(REPO, '.env'))
  let config
  try { config = loadConfig(resolve(REPO, 'saip.yaml')) } catch (error) { console.error(`config_unavailable: ${error.message}`); return 1 }
  const storage = await storageProviderFor({ config, env })
  try {
    const graph = await readStoredKnowledgeGraph(storage, 'graph/unified/current.json')
    if (!graph) { console.error('graph_unavailable: graph/unified/current.json is missing'); return 1 }
    let artifact
    if (opts.score) {
      const prior = JSON.parse(readFileSync(resolve(REPO, opts.score), 'utf8'))
      artifact = scoreGraphPrecisionBenchmark(prior, graph)
    } else {
      artifact = buildGraphPrecisionBenchmark(graph, {
        ...(opts.seed ? { seed: opts.seed } : {}),
        ...(opts.gatedQuota !== undefined ? { gatedQuota: opts.gatedQuota } : {}),
        ...(opts.capturedAt ? { now: new Date(opts.capturedAt) } : {}),
        issue: opts.issue,
      })
    }
    const outPath = resolve(REPO, opts.out)
    writeFileSync(outPath, `${JSON.stringify(artifact, null, 2)}\n`)
    const summary = opts.score
      ? { out: opts.out, outcomes: artifact.outcomes, equivalent_published: artifact.equivalent_published }
      : { out: opts.out, samples: artifact.samples.length, gated_samples: artifact.gated_samples.length, labels: { correct: artifact.labels.correct, incorrect: artifact.labels.incorrect }, snapshot_id: artifact.snapshot_id }
    console.log(JSON.stringify(summary, null, 2))
    return 0
  } finally {
    await storage.close?.()
  }
}

main().then((code) => { process.exitCode = code }).catch((error) => {
  console.error(error?.stack ?? String(error))
  process.exitCode = 1
})
