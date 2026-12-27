#!/usr/bin/env node
/**
 * Re-score the independently audited semantic graph benchmark against the current
 * unified graph (#565). Unlike the structural Phase 4 oracle, this reports whether
 * each sampled edge still matches the semantic target and which audited missed
 * targets the current resolver recovered.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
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
    const nodeMap = new Map(graph.nodes.map((node) => [node.id, node]))
    const edgeType = { imports: 'imports', calls: 'calls', type_references: 'references', extends: 'extends', implements: 'implements', citations: 'cites', equation_references: 'references', other: 'cites' }
    const docOfNode = (id) => /^node:(doc-[^:]+):/.exec(id)?.[1]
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
    const pendingByNode = new Map()
    for (const pending of graph.pending_links ?? []) {
      if (!pendingByNode.has(pending.source_node)) pendingByNode.set(pending.source_node, [])
      pendingByNode.get(pending.source_node).push(pending)
    }
    const edgesByNode = new Map()
    for (const edge of graph.edges) {
      if (!['resolved', 'external'].includes(edge.resolution)) continue
      if (!edgesByNode.has(edge.from)) edgesByNode.set(edge.from, [])
      edgesByNode.get(edge.from).push(edge)
    }
    const targetDoc = (edge) => nodeMap.get(edge.to)?.doc_id ?? docOfNode(edge.to)
    const targetTitle = (edge) => nodeMap.get(edge.to)?.title
    const externalHint = (hint) => /(?:npm|python|arxiv|doi|url):[^\s)]+/.exec(hint ?? '')?.[0]
    const docHints = (hint) => [...new Set(hint?.match(/doc-\d{8}-\d+/g) ?? [])]
    const STOP = new Set(['doc', 'node', 'sym', 'structure', 'member', 'owner', 'export', 'function', 'interface', 'parse', 'error', 'from', 're', 'other', 'listed', 'exports', 'target', 'candidate', 'source', 'true', 'false', 'line'])
    const nameHints = (hint) => {
      const names = new Set((hint ?? '').match(/[A-Za-z_$][\w$]*/g) ?? [])
      for (const name of [...names]) {
        if (STOP.has(name) || /^(?:doc|sym|node|line|structure)$/i.test(name) || /^\d+$/.test(name)) names.delete(name)
        else if (/^[a-z]{1,3}$/.test(name)) names.delete(name)
      }
      if (/\bdefault export\b/i.test(hint ?? '')) names.add('default')
      return names
    }
    const matchesTarget = (edge, sample) => {
      const target = sample.target
      if (!target) return false
      if (target.type === 'external' || !target.doc_id) return edge.to === target.node_id
      const node = nodeMap.get(edge.to)
      return (node?.doc_id === target.doc_id || targetDoc(edge) === target.doc_id) && (target.title === undefined || node?.title === target.title)
    }
    const edgesForPublished = (sample) => {
      const type = edgeType[sample.relation]
      return (edgesFromDoc.get(sample.source.doc_id) ?? []).filter((edge) => !type || edge.type === type)
    }
    const matchesHint = (edge, hint) => {
      if (!hint) return false
      if (edge.to === hint) return true
      if (hint.startsWith('url:') && edge.to.startsWith('url:')) {
        const normalizeUrl = (value) => value.toLowerCase().replace(/\/+$/, '')
        return normalizeUrl(edge.to) === normalizeUrl(hint)
      }
      return false
    }
    const matchesHintOrTitle = (edge, sample) => {
      const hint = externalHint(sample.audit?.correct_target_hint)
      if (matchesHint(edge, hint)) return true
      if (hint && sample.target?.doc_id && targetTitle(edge) === sample.target.title) return true
      return false
    }
    const published = { correct_retained: 0, incorrect_retained: 0, corrected_by_rescore: 0, corrected_withheld: 0, corrected_total: 0, changed_target: 0, gated_or_missing: 0, changed_ids: [], missing_ids: [], incorrect_ids: [], withheld_ids: [] }
    for (const sample of benchmark.samples) {
      const edges = edgesForPublished(sample)
      const expected = edges.find((edge) => matchesTarget(edge, sample))
      if (sample.semantic_label === 'correct') {
        if (expected) published.correct_retained += 1
        else {
          const changed = edges.find((edge) => edge.symbol && edge.symbol === sample.edge.symbol) ?? edges.find((edge) => edge.to === sample.edge.to)
          if (changed) { published.changed_target += 1; published.changed_ids.push({ audit_id: sample.sample_id, from: sample.target.node_id, to: changed.to, title: targetTitle(changed) }) }
          else { published.gated_or_missing += 1; published.missing_ids.push(sample.sample_id) }
        }
      } else {
        const oldNode = sample.source?.node_id
        const oldNodeEdges = oldNode ? (edgesByNode.get(oldNode) ?? []) : []
        const oldNodeExists = Boolean(oldNode && (nodeMap.has(oldNode) || oldNodeEdges.length || (pendingByNode.get(oldNode)?.length ?? 0)))
        const retainedWrong = oldNodeExists && oldNodeEdges.some((edge) => matchesTarget(edge, sample))
        if (retainedWrong) { published.incorrect_retained += 1; published.incorrect_ids.push(sample.sample_id) }
        else {
          const hint = externalHint(sample.audit?.correct_target_hint)
          const corrected = edges.find((edge) => matchesHint(edge, hint))
          if (corrected) published.corrected_by_rescore += 1
          else { published.corrected_withheld += 1; published.withheld_ids.push(sample.sample_id) }
        }
      }
    }
    published.corrected_total = published.corrected_by_rescore + published.corrected_withheld
    const fixed = []
    const stillMissed = []
    const incorrectResolution = []
    for (const sample of benchmark.gated_samples.filter((item) => item.semantic_label === 'missed_target')) {
      const type = edgeType[sample.relation]
      const candidates = (edgesFromDoc.get(sample.source.doc_id) ?? []).filter((edge) => !type || edge.type === type)
      const hint = sample.audit?.expected_target_hint ?? ''
      const external = externalHint(hint)
      const docs = docHints(hint)
      const names = nameHints(hint)
      const matches = (edge) => {
        if (external && matchesHint(edge, external)) return true
        if (!docs.length) return false
        if (/\bre-?export\b/i.test(hint) && names.has(targetTitle(edge) ?? '')) return true
        if (!docs.includes(targetDoc(edge) ?? '')) return false
        if (!names.size) return true
        return names.has(targetTitle(edge) ?? '')
      }
      const oldNode = sample.source.node_id
      const nodeEdges = (edgesByNode.get(oldNode) ?? []).filter((edge) => !type || edge.type === type)
      const expectedNode = nodeEdges.find(matches)
      const nodeStillPending = (pendingByNode.get(oldNode) ?? []).length > 0
      const expectedAnywhere = expectedNode ?? (nodeStillPending ? undefined : candidates.find(matches))
      if (expectedAnywhere) fixed.push({ audit_id: sample.sample_id, relation: sample.relation, to: expectedAnywhere.to, title: targetTitle(expectedAnywhere), hint })
      else if (nodeStillPending) stillMissed.push({ audit_id: sample.sample_id, relation: sample.relation, defect_category: sample.audit?.defect_category, hint, outcome: 'still_pending' })
      else {
        const linkTarget = sample.link?.target
        const wrong = nodeEdges.find((edge) => edge.symbol && edge.symbol === linkTarget) ?? candidates.find((edge) => edge.symbol && edge.symbol === linkTarget)
        if (wrong) incorrectResolution.push({ audit_id: sample.sample_id, relation: sample.relation, to: wrong.to, title: targetTitle(wrong), hint })
        else stillMissed.push({ audit_id: sample.sample_id, relation: sample.relation, defect_category: sample.audit?.defect_category, hint, outcome: 'unresolved' })
      }
    }
    let stillGated = 0;
    let nowResolved = 0
    for (const sample of benchmark.gated_samples.filter((item) => item.semantic_label === 'gated_correct')) {
      const target = sample.link?.target
      const pending = (pendingFromDoc.get(sample.source.doc_id) ?? []).some((entry) => entry.target === target)
      if (pending) stillGated += 1
      else {
        const type = edgeType[sample.relation]
        const resolved = (edgesFromDoc.get(sample.source.doc_id) ?? []).some((edge) => (!type || edge.type === type) && (!target || edge.target === target || edge.symbol === target || targetTitle(edge) === target))
        if (resolved) nowResolved += 1
        else stillGated += 1
      }
    }
    const result = {
      schema: 'saip.graph-precision-semantic-rescore.v1',
      phase: 'phase5',
      issue: opts.issue,
      benchmark: opts.benchmark,
      benchmark_reviewed_snapshot_id: benchmark.reviewed_snapshot_id,
      snapshot_id: graph.snapshot_id,
      published: {
        total: benchmark.samples.length,
        correct_retained: published.correct_retained,
        incorrect_retained: published.incorrect_retained,
        corrected_by_rescore: published.corrected_by_rescore,
        corrected_withheld: published.corrected_withheld,
        corrected_total: published.corrected_total,
        changed_target: published.changed_target,
        gated_or_missing: published.gated_or_missing,
        semantic_precision: (() => {
          const correct = published.correct_retained + published.corrected_by_rescore
          const incorrect = published.incorrect_retained + published.changed_target
          return {
            basis: 'Currently published sampled edges after this rescore; correctly withheld identifier-missing targets are not counted as published.',
            correct,
            incorrect,
            published_total: correct + incorrect,
            rate: Number((correct / Math.max(1, correct + incorrect)).toFixed(6)),
            audited_total: benchmark.samples.length,
            correct_retained: published.correct_retained,
            corrected_by_rescore: published.corrected_by_rescore,
            correctly_withheld: published.corrected_withheld,
            withheld: published.corrected_withheld,
          }
        })(),
        retained_precision_on_resolved: Number((published.correct_retained / Math.max(1, published.correct_retained + published.incorrect_retained + published.changed_target)).toFixed(6)),
        changed_ids: published.changed_ids,
        missing_ids: published.missing_ids,
        incorrect_ids: published.incorrect_ids,
        withheld_ids: published.withheld_ids,
      },
      gated: {
        total: benchmark.gated_samples.length,
        audited_missed_target: benchmark.gated_samples.filter((item) => item.semantic_label === 'missed_target').length,
        fixed: fixed.length,
        still_missed: stillMissed.length,
        incorrect_resolution: incorrectResolution.length,
        audited_gated_correct: benchmark.gated_samples.filter((item) => item.semantic_label === 'gated_correct').length,
        still_gated: stillGated,
        now_resolved: nowResolved,
        target_recovery_rate: Number((fixed.length / Math.max(1, benchmark.gated_samples.filter((item) => item.semantic_label === 'missed_target').length)).toFixed(6)),
        fixed_ids: fixed.map((item) => item.audit_id),
        still_missed_ids: stillMissed.map((item) => item.audit_id),
        incorrect_resolution_ids: incorrectResolution.map((item) => item.audit_id),
      },
      fixed,
      still_missed: stillMissed,
      incorrect_resolution: incorrectResolution,
    }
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
