#!/usr/bin/env node
/**
 * Capture the minimal unified-graph projection needed by the semantic benchmark
 * as a committed CI regression fixture (#569).
 *
 * Usage:
 *   node tools/build-graph-semantic-regression-fixture.mjs [--graph <file[.gz]>] [--out <file.json.gz>]
 *
 * Without --graph it reads the live graph from configured storage. Run this after a graph
 * rebuild so CI rescores the committed labeled set against the rebuilt graph projection.
 */
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { gzipSync, gunzipSync } from 'node:zlib'
import { loadConfig } from '../inference/dist/lib/config.js'
import { storageProviderFor } from '../shared/dist/storage.js'
import { readStoredKnowledgeGraph } from '../shared/dist/unified-graph-storage.js'

const DEFAULT_BENCHMARK = 'docs/reports/2026-12-27-graph-precision-phase5-semantic-labeled-edges.json'
const DEFAULT_GRAPH = 'inference/tests/fixtures/graph-semantic-regression.json.gz'
const opts = { benchmark: DEFAULT_BENCHMARK, out: DEFAULT_GRAPH, graph: undefined, help: false }
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i]
  const value = () => process.argv[++i]
  if (arg === '--benchmark') opts.benchmark = value()
  else if (arg.startsWith('--benchmark=')) opts.benchmark = arg.slice('--benchmark='.length)
  else if (arg === '--out') opts.out = value()
  else if (arg.startsWith('--out=')) opts.out = arg.slice('--out='.length)
  else if (arg === '--graph') opts.graph = value()
  else if (arg.startsWith('--graph=')) opts.graph = arg.slice('--graph='.length)
  else if (arg === '--help' || arg === '-h') opts.help = true
  else throw new Error(`unknown argument: ${arg}`)
}
if (opts.help) {
  console.log('Usage: node tools/build-graph-semantic-regression-fixture.mjs [--graph <file[.gz]>] [--benchmark <file>] [--out <file.json.gz>]')
  console.log('Projects the unified graph to the semantic benchmark source docs and edge/pending evidence needed for scoring.')
  process.exit(0)
}

function readGraphFile(path) {
  const raw = readFileSync(path)
  return JSON.parse(raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw).toString('utf8') : raw.toString('utf8'))
}
const benchmark = JSON.parse(readFileSync(opts.benchmark, 'utf8'))
const sourceDocs = new Set()
for (const sample of [...benchmark.samples, ...benchmark.gated_samples]) {
  if (sample.source?.doc_id) sourceDocs.add(sample.source.doc_id)
}
const docOfNode = (id) => /^node:(doc-[^:]+):/.exec(id)?.[1]
let graph
let storage
try {
  if (opts.graph) graph = readGraphFile(opts.graph)
  else {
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
} finally {
  await storage?.close?.()
}
if (!graph) { console.error('graph_unavailable'); process.exit(1) }
const edgeTypes = new Set(['imports', 'calls', 'references', 'extends', 'implements', 'cites'])
const edges = (graph.edges ?? [])
  .filter((edge) => sourceDocs.has(docOfNode(edge.from)) && edgeTypes.has(edge.type) && ['resolved', 'external'].includes(edge.resolution))
  .map((edge) => ({
    from: edge.from, to: edge.to, type: edge.type,
    ...(edge.target !== undefined ? { target: edge.target } : {}),
    ...(edge.symbol !== undefined ? { symbol: edge.symbol } : {}),
    resolution: edge.resolution,
  }))
const pendingLinks = (graph.pending_links ?? [])
  .filter((pending) => sourceDocs.has(docOfNode(pending.source_node)))
  .map((pending) => ({
    source_node: pending.source_node,
    ...(pending.target !== undefined ? { target: pending.target } : {}),
  }))
const nodeIds = new Set()
for (const edge of edges) { nodeIds.add(edge.from); nodeIds.add(edge.to) }
for (const pending of pendingLinks) nodeIds.add(pending.source_node)
const nodes = (graph.nodes ?? [])
  .filter((node) => nodeIds.has(node.id))
  .map((node) => ({ id: node.id, doc_id: node.doc_id, title: node.title, type: node.type }))
const projection = {
  schema: 'saip.graph-semantic-regression-graph.v1',
  snapshot_id: graph.snapshot_id,
  benchmark: opts.benchmark,
  source_docs: [...sourceDocs].sort(),
  nodes,
  edges,
  pending_links: pendingLinks,
}
const raw = JSON.stringify(projection)
writeFileSync(opts.out, gzipSync(raw, { level: 9 }))
console.log(JSON.stringify({ out: opts.out, snapshot_id: projection.snapshot_id, source_docs: sourceDocs.size, nodes: nodes.length, edges: edges.length, pending_links: pendingLinks.length, raw_bytes: raw.length, gzip_bytes: statSync(opts.out).size }, null, 2))
