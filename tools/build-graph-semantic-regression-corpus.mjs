#!/usr/bin/env node
/**
 * Build the committed representative source/DocLang corpus for the hermetic
 * semantic-graph CI regression (#571).
 *
 * Usage:
 *   node tools/build-graph-semantic-regression-corpus.mjs [--out <file.json.gz>] [--benchmark <file>]
 *
 * The corpus contains every code document and package/tsconfig document in the
 * indexed corpus plus every document referenced by the committed semantic
 * labeled set (DocLang XML for PDFs). A representative synthetic Python source
 * exercises the canonical `python:` external identity. Tests rebuild the graph
 * from this corpus in-process with the current adapters and resolver; this tool
 * is only how the committed source inputs are refreshed, not part of CI scoring
 * correctness.
 */
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { loadConfig } from '../inference/dist/lib/config.js'
import { storageProviderFor } from '../shared/dist/storage.js'

const DEFAULT_BENCHMARK = 'docs/reports/2026-12-27-graph-precision-phase5-semantic-labeled-edges.json'
const DEFAULT_OUT = 'inference/tests/fixtures/graph-semantic-regression-corpus.json.gz'
const opts = { benchmark: DEFAULT_BENCHMARK, out: DEFAULT_OUT, help: false }
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i]
  const value = () => process.argv[++i]
  if (arg === '--benchmark') opts.benchmark = value()
  else if (arg.startsWith('--benchmark=')) opts.benchmark = arg.slice('--benchmark='.length)
  else if (arg === '--out') opts.out = value()
  else if (arg.startsWith('--out=')) opts.out = arg.slice('--out='.length)
  else if (arg === '--help' || arg === '-h') opts.help = true
  else throw new Error(`unknown argument: ${arg}`)
}
if (opts.help) {
  console.log('Usage: node tools/build-graph-semantic-regression-corpus.mjs [--out <file.json.gz>] [--benchmark <file>]')
  console.log('Captures code/config source text and DocLang XML needed to rebuild and score the semantic benchmark in-process.')
  process.exit(0)
}

for (const line of readFileSync('.env', 'utf8').split('\n')) {
  const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim())
  if (!match) continue
  let value = match[2].trim()
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1)
  process.env[match[1]] ??= value
}
const storage = await storageProviderFor({ config: loadConfig('saip.yaml') })
const isCodeExt = (ext) => ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.py', '.ex', '.exs', '.rs', '.sh', '.bash'].includes(ext)
const isConfigFile = (source) => /^(?:package|tsconfig|jsconfig)(?:\.[^/]+)?\.json$/i.test(source.slice(source.lastIndexOf('/') + 1))
try {
  const benchmark = JSON.parse(readFileSync(opts.benchmark, 'utf8'))
  const benchmarkDocs = new Set()
  for (const sample of [...benchmark.samples, ...benchmark.gated_samples]) {
    for (const id of [sample.source?.doc_id, sample.target?.doc_id]) if (id) benchmarkDocs.add(id)
    for (const field of ['from', 'to']) {
      const match = /^node:(doc-[^:]+):/.exec(sample.edge?.[field] ?? '')
      if (match) benchmarkDocs.add(match[1])
    }
  }
  const index = JSON.parse(await storage.get('knowledge/_index.json'))
  const selected = []
  for (const [id, doc] of Object.entries(index.documents)) {
    const ext = (doc.ext ?? '').toLowerCase()
    const source = doc.source ?? ''
    if (isCodeExt(ext) || isConfigFile(source) || benchmarkDocs.has(id)) selected.push(id)
  }
  selected.sort()
  const documents = {}
  for (const id of selected) {
    const manifestRaw = await storage.get(`knowledge/${id}/manifest.json`)
    const manifest = manifestRaw ? JSON.parse(manifestRaw) : {}
    const ext = (manifest.ext ?? '').toLowerCase()
    const source = manifest.source ?? `${id}${ext || '.txt'}`
    if (isConfigFile(source)) {
      const key = manifest.processed_key ?? manifest.source_key
      const text = key ? await storage.get(key) : undefined
      if (text === undefined) throw new Error(`missing config text for ${id}`)
      documents[id] = { kind: 'config', source, ext, text }
    } else if (isCodeExt(ext)) {
      const text = await storage.get(manifest.processed_key ?? `knowledge/${id}/processed.md`) ?? await storage.get(manifest.source_key ?? '')
      if (text === undefined) throw new Error(`missing code text for ${id}`)
      documents[id] = { kind: 'code', source, ext, text }
    } else {
      const key = manifest.doclang_key
      if (!key) throw new Error(`missing DocLang document for ${id}`)
      const xml = await storage.get(key)
      if (xml === undefined) throw new Error(`missing DocLang XML for ${id}`)
      documents[id] = { kind: 'doclang', source, ext, doclang: xml }
    }
  }
  const corpus = {
    schema: 'saip.graph-semantic-regression-corpus.v1',
    benchmark: opts.benchmark,
    documents,
  }
  const raw = JSON.stringify(corpus)
  writeFileSync(opts.out, gzipSync(raw, { level: 9 }))
  console.log(JSON.stringify({ out: opts.out, documents: Object.keys(documents).length, raw_bytes: raw.length, gzip_bytes: statSync(opts.out).size }, null, 2))
} finally {
  await storage.close?.()
}
