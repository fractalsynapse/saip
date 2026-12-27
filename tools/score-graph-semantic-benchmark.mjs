#!/usr/bin/env node
/**
 * Re-score the independently audited semantic graph benchmark against the current
 * unified graph (#565). Unlike the structural Phase 4 oracle, this reports whether
 * each sampled edge still matches the semantic target and which audited missed
 * targets the current resolver recovered.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { scoreGraphSemanticBenchmark } from './lib/graph-semantic-benchmark.mjs'
import { loadConfig } from '../inference/dist/lib/config.js'
import { storageProviderFor } from '../shared/dist/storage.js'
import { readStoredKnowledgeGraph } from '../shared/dist/unified-graph-storage.js'

const DEFAULT_BENCHMARK = 'docs/reports/2026-12-27-graph-precision-phase5-semantic-labeled-edges.json'
const DEFAULT_OUT = 'docs/reports/2026-12-27-graph-precision-phase5-semantic-rescore.json'
const opts = { benchmark: DEFAULT_BENCHMARK, out: DEFAULT_OUT, issue: 565, graph: undefined, ci: false, help: false }
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i]
  const value = () => process.argv[++i]
  if (arg === '--benchmark') opts.benchmark = value()
  else if (arg.startsWith('--benchmark=')) opts.benchmark = arg.slice('--benchmark='.length)
  else if (arg === '--out') opts.out = value()
  else if (arg.startsWith('--out=')) opts.out = arg.slice('--out='.length)
  else if (arg === '--issue') opts.issue = Number(value())
  else if (arg.startsWith('--issue=')) opts.issue = Number(arg.slice('--issue='.length))
  else if (arg === '--graph') opts.graph = value()
  else if (arg.startsWith('--graph=')) opts.graph = arg.slice('--graph='.length)
  else if (arg === '--ci') opts.ci = true
  else if (arg === '--help' || arg === '-h') opts.help = true
}
if (opts.help) {
  console.log('Usage: node tools/score-graph-semantic-benchmark.mjs [--benchmark <file>] [--out <file>] [--issue <n>] [--graph <file[.gz]>] [--ci]')
  console.log('Without --graph the tool reads the live unified graph from configured storage. --ci exits nonzero when the semantic benchmark regresses.')
  process.exit(0)
}
let storage
let graph
try {
  if (opts.graph) {
    const raw = readFileSync(opts.graph)
    graph = JSON.parse(raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw).toString('utf8') : raw.toString('utf8'))
  } else {
    for (const line of readFileSync('.env', 'utf8').split('\n')) {
      const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim())
      if (!match) continue
      let value = match[2].trim()
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1)
      process.env[match[1]] ??= value
    }
    storage = await storageProviderFor({ config: loadConfig('saip.yaml') })
    graph = await readStoredKnowledgeGraph(storage, 'graph/unified/current.json')
  }
  if (!graph) { console.error('graph_unavailable'); process.exitCode = 1 }
  else {
    const benchmark = JSON.parse(readFileSync(opts.benchmark, 'utf8'))
    const result = scoreGraphSemanticBenchmark(benchmark, graph, opts)
    writeFileSync(opts.out, JSON.stringify(result, null, 2) + '\n')
    console.log(JSON.stringify({ out: opts.out, published: result.published, gated: result.gated }, null, 2))
    if (opts.ci) {
      const failures = []
      if (result.published.incorrect_retained !== 0) failures.push(`incorrect_retained=${result.published.incorrect_retained}`)
      if (result.published.changed_target !== 0) failures.push(`changed_target=${result.published.changed_target}`)
      if (result.published.missing_ids.length) failures.push(`missing=${result.published.missing_ids.join(',')}`)
      if (result.gated.still_missed !== 0) failures.push(`still_missed=${result.gated.still_missed}`)
      if (result.gated.incorrect_resolution !== 0) failures.push(`incorrect_resolution=${result.gated.incorrect_resolution}`)
      if (result.published.correct_retained < 245) failures.push(`correct_retained=${result.published.correct_retained}<245`)
      if (result.gated.fixed < 26) failures.push(`fixed=${result.gated.fixed}<26`)
      if (failures.length) { console.error(`semantic_regression: ${failures.join(' ')}`); process.exitCode = 1 }
      else console.error('semantic_regression: ok (0 incorrect published, 0 missed targets, 0 incorrect resolutions)')
    }
  }
} finally {
  await storage?.close?.()
}
