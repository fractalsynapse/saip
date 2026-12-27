/**
 * Hermetic in-process rebuild and invariant checks for the semantic benchmark
 * CI regression (#571). No live storage or captured graph projection is used:
 * committed source/DocLang documents are adapted with the caller's current
 * tree-sitter/DocLang adapters and resolved in-process.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { scoreGraphSemanticBenchmark } from './graph-semantic-benchmark.mjs'

export const CORPUS_SCHEMA = 'saip.graph-semantic-regression-corpus.v1'
export const CANONICAL_EXTERNAL_SCHEMES = ['npm', 'python', 'arxiv', 'doi', 'url']
export const isCanonicalExternalIdentity = (id) => new RegExp(`^(?:${CANONICAL_EXTERNAL_SCHEMES.join('|')}):`).test(String(id ?? ''))

export const EXPECTED_SEMANTIC = {
  published: {
    total: 252,
    correct_retained: 245,
    incorrect_retained: 0,
    corrected_by_rescore: 5,
    corrected_withheld: 2,
    corrected_total: 7,
    changed_target: 0,
    gated_or_missing: 0,
    withheld_ids: ['P4-204', 'P4-209'],
    semantic_precision: { correct: 250, incorrect: 0, published_total: 250, rate: 1 },
  },
  gated: {
    total: 80,
    audited_missed_target: 26,
    fixed: 26,
    still_missed: 0,
    incorrect_resolution: 0,
    audited_gated_correct: 54,
    still_gated: 53,
    now_resolved: 1,
    now_resolved_ids: ['G4-041'],
    fixed_ids: [
      'G4-006', 'G4-012', 'G4-019', 'G4-042', 'G4-043', 'G4-044', 'G4-045', 'G4-047',
      'G4-048', 'G4-049', 'G4-050', 'G4-051', 'G4-052', 'G4-054', 'G4-055', 'G4-056',
      'G4-057', 'G4-058', 'G4-059', 'G4-060', 'G4-063', 'G4-068', 'G4-069', 'G4-075',
      'G4-079', 'G4-080',
    ],
  },
}

export function loadSemanticCorpus(path) {
  const raw = readFileSync(path)
  const corpus = JSON.parse(raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw).toString('utf8') : raw.toString('utf8'))
  if (corpus?.schema !== CORPUS_SCHEMA) throw new Error(`unexpected corpus schema: ${corpus?.schema ?? '(missing)'}`)
  return corpus
}

/**
 * Rebuild a unified graph from the committed corpus with the supplied current
 * adapters/resolver. deps: { MemoryStorage, extractDocumentGraph, materializeUnifiedKnowledgeGraph }.
 */
export async function buildHermeticSemanticGraph(corpus, deps) {
  const { MemoryStorage, extractDocumentGraph, materializeUnifiedKnowledgeGraph } = deps
  if (!MemoryStorage || !extractDocumentGraph || !materializeUnifiedKnowledgeGraph) {
    throw new Error('buildHermeticSemanticGraph requires MemoryStorage, extractDocumentGraph and materializeUnifiedKnowledgeGraph')
  }
  const storage = new MemoryStorage()
  const entries = []
  for (const [id, doc] of Object.entries(corpus.documents ?? {})) {
    const content = doc.kind === 'doclang' ? doc.doclang : doc.text
    if (typeof content !== 'string') throw new Error(`corpus document ${id} has no ${doc.kind === 'doclang' ? 'DocLang XML' : 'source/text'}`)
    const hash = createHash('sha256').update(content).digest('hex')
    const manifest = { id, source: doc.source, ext: doc.ext, hash, assets: [] }
    if (doc.kind === 'code') {
      await storage.put(`knowledge/${id}/manifest.json`, JSON.stringify(manifest))
      await storage.put(`knowledge/${id}/processed.md`, content)
      const structure = extractDocumentGraph(content, doc.ext)
      await storage.put(`knowledge/${id}/structure.json`, JSON.stringify(structure))
    } else if (doc.kind === 'config') {
      manifest.processed_key = `knowledge/${id}/processed.md`
      await storage.put(`knowledge/${id}/manifest.json`, JSON.stringify(manifest))
      await storage.put(manifest.processed_key, content)
    } else if (doc.kind === 'doclang') {
      const key = `knowledge/${id}/doclang.dclg.xml`
      manifest.doclang_key = key
      manifest.doclang_sha256 = hash
      manifest.doclang_version = /<doclang\b[^>]*\bversion="([^"]+)"/i.exec(content)?.[1]
      await storage.put(`knowledge/${id}/manifest.json`, JSON.stringify(manifest))
      await storage.put(key, content)
    } else {
      throw new Error(`unknown corpus document kind for ${id}: ${doc.kind}`)
    }
    entries.push({ id, source: doc.source, ext: doc.ext, hash, collections: ['semantic-regression'], assets: [] })
  }
  const graph = await materializeUnifiedKnowledgeGraph(storage, entries, {
    now: new Date('2026-01-01T00:00:00.000Z'),
    snapshot: false,
  })
  return graph
}

function benchmarkSourceDocs(benchmark) {
  return [...new Set([...benchmark.samples, ...benchmark.gated_samples]
    .map((sample) => sample.source?.doc_id)
    .filter(Boolean))].sort()
}

function gatedCorrectResolvedIds(benchmark, graph) {
  const docOfNode = (id) => /^node:(doc-[^:]+):/.exec(id)?.[1]
  const edgeType = { imports: 'imports', calls: 'calls', type_references: 'references', extends: 'extends', implements: 'implements', citations: 'cites', equation_references: 'references', other: 'cites' }
  const nodeMap = new Map(graph.nodes.map((node) => [node.id, node]))
  const edgesFromDoc = new Map()
  for (const edge of graph.edges) {
    if (!['resolved', 'external'].includes(edge.resolution)) continue
    const doc = docOfNode(edge.from)
    if (!doc) continue
    if (!edgesFromDoc.has(doc)) edgesFromDoc.set(doc, [])
    edgesFromDoc.get(doc).push(edge)
  }
  const pendingFromDoc = new Map()
  for (const pending of graph.pending_links ?? []) {
    const doc = docOfNode(pending.source_node)
    if (!doc) continue
    if (!pendingFromDoc.has(doc)) pendingFromDoc.set(doc, [])
    pendingFromDoc.get(doc).push(pending)
  }
  const targetTitle = (edge) => nodeMap.get(edge.to)?.title
  const resolvedIds = []
  for (const sample of benchmark.gated_samples.filter((item) => item.semantic_label === 'gated_correct')) {
    const target = sample.link?.target
    const pending = (pendingFromDoc.get(sample.source.doc_id) ?? []).some((entry) => entry.target === target)
    if (pending) continue
    const type = edgeType[sample.relation]
    const resolved = (edgesFromDoc.get(sample.source.doc_id) ?? []).some((edge) => (!type || edge.type === type)
      && (!target || edge.target === target || edge.symbol === target || targetTitle(edge) === target))
    if (resolved) resolvedIds.push(sample.sample_id)
  }
  return resolvedIds
}

/** Rescore the committed labeled set against the rebuilt graph and enforce all CI invariants. */
export function checkSemanticRegression({ benchmark, graph, corpus, expected = EXPECTED_SEMANTIC }) {
  const errors = []
  const add = (code, message, details) => errors.push({ code, message, ...(details ? { details } : {}) })
  const result = scoreGraphSemanticBenchmark(benchmark, graph, { issue: 571, benchmark: 'hermetic-semantic-regression' })
  const sourceDocs = benchmarkSourceDocs(benchmark)
  const corpusDocs = new Set(Object.keys(corpus.documents ?? {}))
  const graphDocIds = new Set(graph.nodes.filter((node) => node.type === 'document' || node.id?.startsWith('doc:')).map((node) => node.id === 'doc' ? node.doc_id : node.id?.replace(/^doc:/, '')))
  const missingSourceDocs = sourceDocs.filter((id) => !corpusDocs.has(id))
  const missingGraphSourceDocs = sourceDocs.filter((id) => !graphDocIds.has(id))
  for (const id of [...new Set([...missingSourceDocs, ...missingGraphSourceDocs])]) {
    add('labeled_source_document_missing', `labeled source document ${id} is missing from the projection`, { document: id })
  }

  const pub = result.published
  const expPub = expected.published
  if (pub.incorrect_retained !== 0 || pub.incorrect_ids?.length || pub.semantic_precision?.incorrect !== 0) {
    add('published_incorrect_target', `published benchmark has ${pub.incorrect_retained} incorrect retained targets`, { incorrect_ids: pub.incorrect_ids })
  }
  if (pub.changed_target !== 0 || pub.changed_ids?.length) {
    add('published_changed_target', `published benchmark has ${pub.changed_target} changed targets`, { changed_ids: pub.changed_ids })
  }
  if (pub.correct_retained !== expPub.correct_retained || pub.missing_ids?.length || pub.gated_or_missing !== 0) {
    add('published_missing_target', `published benchmark retained ${pub.correct_retained}/${expPub.correct_retained} expected targets`, { missing_ids: pub.missing_ids, gated_or_missing: pub.gated_or_missing })
  }
  if (pub.corrected_by_rescore > expPub.corrected_by_rescore || pub.corrected_withheld < expPub.corrected_withheld) {
    add('published_newly_published_target', `a previously withheld/incorrect published target was newly published`, { corrected_by_rescore: pub.corrected_by_rescore, corrected_withheld: pub.corrected_withheld })
  }
  if (pub.corrected_by_rescore < expPub.corrected_by_rescore || pub.corrected_withheld > expPub.corrected_withheld || pub.corrected_total !== expPub.corrected_total) {
    add('published_missing_target', `published target disposition changed (corrected ${pub.corrected_by_rescore}/${pub.corrected_withheld})`, { corrected_ids: pub.withheld_ids })
  }
  if (JSON.stringify(pub.withheld_ids ?? []) !== JSON.stringify(expPub.withheld_ids)) {
    add('published_withheld_target_changed', 'identifier-missing withholdings changed', { withheld_ids: pub.withheld_ids, expected: expPub.withheld_ids })
  }
  if (pub.semantic_precision?.correct !== expPub.semantic_precision.correct || pub.semantic_precision?.rate !== 1 || pub.semantic_precision?.published_total !== expPub.semantic_precision.published_total) {
    add('published_precision_regressed', `published semantic precision regressed: ${JSON.stringify(pub.semantic_precision)}`)
  }

  const gated = result.gated
  const expGated = expected.gated
  const expectedFixed = [...expGated.fixed_ids].sort()
  const actualFixed = [...(gated.fixed_ids ?? [])].sort()
  if (gated.fixed !== expGated.fixed || gated.still_missed !== 0 || gated.still_missed_ids?.length
    || JSON.stringify(actualFixed) !== JSON.stringify(expectedFixed)) {
    add('gated_target_regressed', `gated targets not fully recovered (fixed ${gated.fixed}/${expGated.fixed}, still missed ${gated.still_missed})`, { fixed_ids: gated.fixed_ids, still_missed_ids: gated.still_missed_ids, expected_fixed_ids: expectedFixed })
  }
  if (gated.incorrect_resolution !== 0 || gated.incorrect_resolution_ids?.length) {
    add('gated_incorrect_resolution', `gated targets incorrectly resolved: ${gated.incorrect_resolution}`, { incorrect_resolution_ids: gated.incorrect_resolution_ids })
  }
  const nowResolvedIds = gatedCorrectResolvedIds(benchmark, graph)
  const newlyResolvedGated = nowResolvedIds.filter((id) => !expGated.now_resolved_ids.includes(id))
  const missingPreviouslyResolved = expGated.now_resolved_ids.filter((id) => !nowResolvedIds.includes(id))
  if (newlyResolvedGated.length) {
    add('gated_newly_published_target', `previously gated-correct samples newly resolved: ${newlyResolvedGated.join(', ')}`, { sample_ids: newlyResolvedGated })
  }
  if (missingPreviouslyResolved.length) {
    add('gated_target_regressed', `previously resolved gated-correct sample regressed: ${missingPreviouslyResolved.join(', ')}`, { sample_ids: missingPreviouslyResolved })
  }
  if (gated.still_gated !== expGated.still_gated || gated.now_resolved !== expGated.now_resolved) {
    add('gated_target_disposition_changed', `gated disposition changed (still_gated ${gated.still_gated}, now_resolved ${gated.now_resolved})`, { now_resolved_ids: nowResolvedIds })
  }

  const badEdges = graph.edges.filter((edge) => edge.resolution === 'unresolved' || edge.resolution === 'ambiguous')
  if (badEdges.length) {
    add('unresolved_or_ambiguous_published_edge', `${badEdges.length} unresolved/ambiguous edges were published`, { edge_ids: badEdges.slice(0, 10).map((edge) => edge.id) })
  }
  const invalidResolution = graph.edges.filter((edge) => !['resolved', 'external', 'declared'].includes(edge.resolution))
  if (invalidResolution.length) {
    add('invalid_published_edge_resolution', `${invalidResolution.length} edges have an unknown resolution`, { resolutions: [...new Set(invalidResolution.map((edge) => String(edge.resolution)))] })
  }

  const canonicalRe = new RegExp(`^(?:${CANONICAL_EXTERNAL_SCHEMES.join('|')}):`)
  const externalNodes = graph.nodes.filter((node) => node.type === 'external' || canonicalRe.test(node.id) || /^[a-z]+:https?:/.test(node.id))
  const badExternalNodes = graph.nodes.filter((node) => node.type === 'external' && !canonicalRe.test(node.id))
  const externalEdges = graph.edges.filter((edge) => edge.resolution === 'external')
  const badExternalEdges = externalEdges.filter((edge) => !canonicalRe.test(edge.to))
  if (badExternalNodes.length || badExternalEdges.length) {
    add('noncanonical_external_identity', 'external identity is not canonical (expected npm:/python:/arxiv:/doi:/url:)', {
      nodes: badExternalNodes.slice(0, 10).map((node) => node.id),
      edges: badExternalEdges.slice(0, 10).map((edge) => ({ id: edge.id, to: edge.to })),
    })
  }
  const externalSchemes = {}
  for (const node of externalNodes) {
    const match = /^([a-z]+):/.exec(node.id)
    if (match) externalSchemes[match[1]] = (externalSchemes[match[1]] ?? 0) + 1
  }
  for (const edge of externalEdges) {
    const match = /^([a-z]+):/.exec(edge.to)
    if (match && canonicalRe.test(edge.to) && !externalSchemes[match[1]]) externalSchemes[match[1]] = 1
  }
  return {
    ok: errors.length === 0,
    errors,
    result,
    invariants: {
      source_documents: sourceDocs.length,
      missing_source_documents: [...new Set([...missingSourceDocs, ...missingGraphSourceDocs])],
      published_edges: graph.edges.filter((edge) => edge.resolution === 'resolved' || edge.resolution === 'external').length,
      unresolved_or_ambiguous_edges: badEdges.length,
      external_schemes: externalSchemes,
      gated_correct_now_resolved_ids: nowResolvedIds,
      gated_fixed_ids: gated.fixed_ids,
    },
  }
}
