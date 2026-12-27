/** Hermetic semantic benchmark CI regression and deliberate-regression meta-test (#571). */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { MemoryStorage, type KnowledgeGraph } from '@saip/shared'
import { extractDocumentGraph } from '../src/lib/structure-extractor.js'
import { materializeUnifiedKnowledgeGraph } from '../src/lib/unified-graph-store.js'
import {
  buildHermeticSemanticGraph,
  checkSemanticRegression,
  isCanonicalExternalIdentity,
  loadSemanticCorpus,
} from '../../tools/lib/hermetic-semantic-regression.mjs'

const BENCHMARK_PATH = join(import.meta.dirname, '..', '..', 'docs', 'reports', '2026-12-27-graph-precision-phase5-semantic-labeled-edges.json')
const CORPUS_PATH = join(import.meta.dirname, 'fixtures', 'graph-semantic-regression-corpus.json.gz')
const benchmark = JSON.parse(readFileSync(BENCHMARK_PATH, 'utf8'))
const corpus = loadSemanticCorpus(CORPUS_PATH)
let graph: KnowledgeGraph

beforeAll(async () => {
  graph = await buildHermeticSemanticGraph(corpus, { MemoryStorage, extractDocumentGraph, materializeUnifiedKnowledgeGraph })
}, 180_000)

function cloneGraph(): KnowledgeGraph {
  return structuredClone(graph)
}

function collectErrorCodes(check: { errors: Array<{ code: string }> }): string[] {
  return check.errors.map((error) => error.code)
}

describe('hermetic semantic benchmark CI regression', () => {
  it('rebuilds from committed source/DocLang documents and passes every semantic invariant', () => {
    const check = checkSemanticRegression({ benchmark, graph, corpus })
    expect(check.errors).toEqual([])
    expect(check.ok).toBe(true)
    expect(check.result.published).toMatchObject({
      correct_retained: 245, incorrect_retained: 0, corrected_total: 7, changed_target: 0, gated_or_missing: 0,
    })
    expect(check.result.published.semantic_precision).toMatchObject({ correct: 250, incorrect: 0, rate: 1 })
    expect(check.result.gated).toMatchObject({ fixed: 26, still_missed: 0, incorrect_resolution: 0, still_gated: 53, now_resolved: 1 })
    expect(check.result.gated.fixed_ids).toEqual(expect.arrayContaining(['G4-006', 'G4-012']))
    expect(check.result.gated.now_resolved_ids).toEqual(['G4-041'])
    expect(check.invariants.missing_source_documents).toEqual([])
    expect(check.invariants.source_documents).toBe(259)
    expect(check.invariants.unresolved_or_ambiguous_edges).toBe(0)
    expect(Object.keys(check.invariants.external_schemes).sort()).toEqual(['arxiv', 'doi', 'npm', 'url'])
    expect(isCanonicalExternalIdentity('python:requests')).toBe(true)
    expect(isCanonicalExternalIdentity('https://example.test/pkg')).toBe(false)
  }, 180_000)

  it('catches a deliberate resolver regression that retargets a recovered gated call', () => {
    const regressed = cloneGraph()
    const sample = benchmark.gated_samples.find((item: any) => item.sample_id === 'G4-012')
    const edges = regressed.edges.filter((edge) => edge.from === sample.source.node_id && edge.type === 'calls' && edge.symbol === 'table')
    expect(edges.length).toBeGreaterThan(0)
    const wrong = regressed.nodes.find((node) => node.type === 'method' && node.title === 'table' && node.doc_id !== 'doc-20261222-259')
    expect(wrong).toBeTruthy()
    for (const edge of edges) { edge.to = wrong!.id; edge.symbol = 'table' }
    const check = checkSemanticRegression({ benchmark, graph: regressed, corpus })
    expect(check.ok).toBe(false)
    expect(collectErrorCodes(check)).toContain('gated_incorrect_resolution')
  }, 60_000)

  it('catches a deliberate resolver regression plus missing-source, unresolved-edge and noncanonical-external invariants', () => {
    const regressed = cloneGraph()
    const sample = benchmark.samples.find((item: any) => item.semantic_label === 'correct' && item.relation === 'calls' && item.edge?.symbol && item.target?.doc_id)
    const sourcePrefix = `node:${sample.source.doc_id}:`
    const edges = regressed.edges.filter((edge) => edge.from.startsWith(sourcePrefix) && edge.type === 'calls'
      && ['resolved', 'external'].includes(edge.resolution)
      && (edge.symbol === sample.edge.symbol || edge.target === sample.edge.target))
    expect(edges.length).toBeGreaterThan(0)
    const wrong = regressed.nodes.find((node) => node.type === 'function' && node.doc_id && node.doc_id !== sample.target.doc_id)
    expect(wrong).toBeTruthy()
    for (const edge of edges) { edge.to = wrong!.id; edge.symbol = sample.edge.symbol }
    const missingDocId = benchmark.samples[0].source.doc_id
    regressed.nodes = regressed.nodes.filter((node) => node.id !== `doc:${missingDocId}`)
    const badEdge = regressed.edges.find((edge) => ['resolved', 'external'].includes(edge.resolution) && !edges.includes(edge))
    expect(badEdge).toBeTruthy()
    badEdge!.resolution = 'unresolved'
    const external = regressed.nodes.find((node) => node.type === 'external')
    expect(external).toBeTruthy()
    external!.id = `https://example.test/${external!.id}`
    expect(isCanonicalExternalIdentity(external!.id)).toBe(false)
    const check = checkSemanticRegression({ benchmark, graph: regressed, corpus })
    expect(check.ok).toBe(false)
    expect(collectErrorCodes(check)).toEqual(expect.arrayContaining([
      'published_changed_target',
      'labeled_source_document_missing',
      'unresolved_or_ambiguous_published_edge',
      'noncanonical_external_identity',
    ]))
  }, 60_000)
})
