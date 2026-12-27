#!/usr/bin/env node
/**
 * Hermetic CI semantic-graph regression gate (#571).
 *
 * Rebuilds the unified graph in-process from committed source/DocLang corpus
 * fixtures with the current built adapters and resolver, rescores the committed
 * semantic labeled set and enforces every CI invariant.
 *
 * Usage:
 *   node tools/run-hermetic-semantic-regression.mjs [--corpus <file.json.gz>] [--benchmark <file>] [--out <file>]
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { MemoryStorage } from '../shared/dist/storage.js'
import { extractDocumentGraph } from '../inference/dist/lib/structure-extractor.js'
import { materializeUnifiedKnowledgeGraph } from '../inference/dist/lib/unified-graph-store.js'
import { loadSemanticCorpus, buildHermeticSemanticGraph, checkSemanticRegression } from './lib/hermetic-semantic-regression.mjs'

const DEFAULT_CORPUS = 'inference/tests/fixtures/graph-semantic-regression-corpus.json.gz'
const DEFAULT_BENCHMARK = 'docs/reports/2026-12-27-graph-precision-phase5-semantic-labeled-edges.json'
const opts = { corpus: DEFAULT_CORPUS, benchmark: DEFAULT_BENCHMARK, out: undefined, help: false }
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i]
  const value = () => process.argv[++i]
  if (arg === '--corpus') opts.corpus = value()
  else if (arg.startsWith('--corpus=')) opts.corpus = arg.slice('--corpus='.length)
  else if (arg === '--benchmark') opts.benchmark = value()
  else if (arg.startsWith('--benchmark=')) opts.benchmark = arg.slice('--benchmark='.length)
  else if (arg === '--out') opts.out = value()
  else if (arg.startsWith('--out=')) opts.out = arg.slice('--out='.length)
  else if (arg === '--help' || arg === '-h') opts.help = true
  else throw new Error(`unknown argument: ${arg}`)
}
if (opts.help) {
  console.log('Usage: node tools/run-hermetic-semantic-regression.mjs [--corpus <file.json.gz>] [--benchmark <file>] [--out <file>]')
  process.exit(0)
}
try {
  const benchmark = JSON.parse(readFileSync(opts.benchmark, 'utf8'))
  const corpus = loadSemanticCorpus(opts.corpus)
  const graph = await buildHermeticSemanticGraph(corpus, { MemoryStorage, extractDocumentGraph, materializeUnifiedKnowledgeGraph })
  const check = checkSemanticRegression({ benchmark, graph, corpus })
  const summary = {
    ok: check.ok,
    snapshot_id: graph.snapshot_id,
    graph: {
      nodes: graph.nodes.length,
      edges: graph.edges.length,
      pending_links: graph.pending_links?.length ?? 0,
      diagnostics: graph.diagnostics?.length ?? 0,
    },
    errors: check.errors,
    invariants: check.invariants,
    published: check.result.published,
    gated: check.result.gated,
  }
  if (opts.out) writeFileSync(opts.out, JSON.stringify(summary, null, 2) + '\n')
  console.log(JSON.stringify(summary, null, 2))
  if (!check.ok) {
    console.error(`semantic_regression: failed (${check.errors.map((error) => error.code).join(', ')})`)
    process.exitCode = 1
  } else {
    console.error('semantic_regression: ok (hermetic rebuild, 0 incorrect published, 0 missed targets, 0 incorrect resolutions)')
  }
} catch (error) {
  console.error(`error: ${error?.message ?? error}`)
  process.exitCode = 1
}
