#!/usr/bin/env node
/**
 * Re-score the committed 52-edge Phase 0 baseline against the current graph (#563).
 *
 * For each labeled sample:
 *   - the same published edge id present: retained (correct or incorrect);
 *   - a previously incorrect edge absent and a pending source diagnostic present: corrected_gated;
 *   - a previously incorrect edge absent and a new structurally valid published edge present: corrected_resolved;
 *   - a previously correct edge absent and a pending source diagnostic present: regressed gated;
 *   - a previously correct edge absent but another published target present: changed_target;
 *   - otherwise missing.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../inference/dist/lib/config.js'
import { storageProviderFor } from '../shared/dist/storage.js'
import { readStoredKnowledgeGraph } from '../shared/dist/unified-graph-storage.js'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const DEFAULT_BASELINE = 'docs/reports/2026-12-26-graph-precision-phase0-labeled-edges.json'
const DEFAULT_OUT = 'docs/reports/2026-12-27-graph-precision-phase4-baseline-comparison.json'
const SYMBOL_TYPES = new Set(['function', 'method', 'class', 'const', 'interface', 'type', 'enum', 'struct', 'module', 'macro', 'property'])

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
  const opts = { baseline: DEFAULT_BASELINE, out: DEFAULT_OUT, issue: 563, previousSnapshot: 'snap:2a7ff7997eaf8d1c', help: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const value = () => { const next = argv[++i]; if (next === undefined) throw new Error(`missing value for ${arg}`); return next }
    if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--baseline') opts.baseline = value()
    else if (arg.startsWith('--baseline=')) opts.baseline = arg.slice('--baseline='.length)
    else if (arg === '--out') opts.out = value()
    else if (arg.startsWith('--out=')) opts.out = arg.slice('--out='.length)
    else if (arg === '--issue') opts.issue = Number(value())
    else if (arg === '--previous-snapshot') opts.previousSnapshot = value()
    else if (arg.startsWith('--previous-snapshot=')) opts.previousSnapshot = arg.slice('--previous-snapshot='.length)
    else throw new Error(`unknown argument: ${arg}`)
  }
  return opts
}

function structurallyValid(edge, nodeMap) {
  const target = nodeMap.get(edge.to)
  if (!target) return false
  const name = String(edge.symbol ?? edge.target ?? '')
  if (edge.type === 'imports') {
    if (target.type === 'external') return /^(npm|python|url):/.test(`${target.id} ${target.source ?? ''}`)
    if (target.type === 'document') return Boolean(edge.rule && edge.rule !== 'generic-relative')
    return SYMBOL_TYPES.has(target.type ?? '') && target.title === name
  }
  if (edge.type === 'cites') return target.type === 'external'
  if (edge.type === 'references' && target.type === 'external') return /^(url|arxiv|doi):/.test(`${target.id} ${target.source ?? ''}`)
  if (edge.type === 'references' && target.type === 'document' && String(edge.rule ?? '').startsWith('markdown-')) return true
  if (edge.type === 'calls' || edge.type === 'references' || edge.type === 'extends' || edge.type === 'implements') {
    if (target.type === 'document') return false
    if (edge.type === 'references' && edge.rule === 'equation-label') return target.type === 'formula' && target.attributes?.label === edge.symbol
    return SYMBOL_TYPES.has(target.type ?? '') && target.title === name
  }
  return true
}

function rangesOverlap(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right)) return false
  return left[0] < right[1] && right[0] < left[1]
}

function sampleCandidates(sample, graph, sourceNodeId) {
  const nodes = []
  const direct = graph.nodes.find((node) => node.id === sourceNodeId)
  if (direct) nodes.push(direct)
  if (sample.source?.doc_id && Array.isArray(sample.source.char_range) && direct?.type !== 'document') {
    for (const node of graph.nodes) {
      if (node.doc_id !== sample.source.doc_id || node.type !== 'reference') continue
      if (!rangesOverlap(node.char_range, sample.source.char_range)) continue
      if (!nodes.some((candidate) => candidate.id === node.id)) nodes.push(node)
    }
  }
  const nodeIds = new Set(nodes.map((node) => node.id))
  return {
    nodes,
    edges: graph.edges.filter((edge) => nodeIds.has(edge.from) && edge.type === sample.edge.type && ['resolved', 'external'].includes(edge.resolution)),
    pending: (graph.pending_links ?? []).filter((pending) => pending.source_node && nodeIds.has(pending.source_node)),
    diagnostics: (graph.diagnostics ?? []).filter((diagnostic) => diagnostic.source_node && nodeIds.has(diagnostic.source_node) && ['unresolved', 'ambiguous'].includes(String(diagnostic.resolution))),
  }
}

async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv)
  if (opts.help) {
    console.log('Usage: node tools/rescore-graph-precision-baseline.mjs [--baseline <file>] [--out <file>] [--issue <n>] [--previous-snapshot <id>]')
    return 0
  }
  const env = readDotEnv(resolve(REPO, '.env'))
  const config = loadConfig(resolve(REPO, 'saip.yaml'))
  const storage = await storageProviderFor({ config, env })
  try {
    const baseline = JSON.parse(readFileSync(resolve(REPO, opts.baseline), 'utf8'))
    const graph = await readStoredKnowledgeGraph(storage, 'graph/unified/current.json')
    if (!graph) { console.error('graph_unavailable'); return 1 }
    const nodeMap = new Map(graph.nodes.map((node) => [node.id, node]))
    const edgeMap = new Map(graph.edges.map((edge) => [edge.id, edge]))
    const pendingBySource = new Map()
    for (const pending of graph.pending_links ?? []) {
      if (!pending.source_node) continue
      const list = pendingBySource.get(pending.source_node) ?? []
      list.push(pending)
      pendingBySource.set(pending.source_node, list)
    }
    const rows = []
    for (const sample of baseline.samples) {
      const sourceNodeId = sample.edge.from ?? sample.source?.node_id
      const exact = edgeMap.get(sample.edge.id)
      const candidate = sampleCandidates(sample, graph, sourceNodeId)
      const validReplacement = candidate.edges.find((edge) => structurallyValid(edge, nodeMap))
      const documentLevelCandidates = (() => {
        if (sample.source?.doc_id === undefined || sample.source?.node_type !== 'document') return []
        const docNode = graph.nodes.find((node) => node.id === sample.source.node_id) ?? graph.nodes.find((node) => node.id === `doc:${sample.source.doc_id}`)
        if (!docNode?.source) return []
        const targetGranularity = sample.target?.node_type
        return graph.edges.filter((edge) =>
          edge.type === sample.edge.type && edge.source === docNode.source &&
          ['resolved', 'external'].includes(edge.resolution) &&
          (targetGranularity === 'external' ? edge.resolution === 'external' : edge.resolution === 'resolved') &&
          structurallyValid(edge, nodeMap))
      })()
      let outcome
      let post = {}
      if (exact) {
        outcome = sample.label === 'correct' ? 'correct_retained' : 'incorrect_published'
        post = { edge_id: exact.id, rule: exact.rule, resolution: exact.resolution }
      } else if (sample.label === 'incorrect') {
        if (validReplacement) {
          outcome = 'corrected_resolved'
          post = { edge_id: validReplacement.id, rule: validReplacement.rule, resolution: validReplacement.resolution }
        } else if (candidate.pending.length || candidate.diagnostics.length) {
          const gate = candidate.pending[0] ?? candidate.diagnostics[0]
          outcome = 'corrected_gated'
          post = {
            rule: gate.rule, diagnostic: gate.code, resolution: gate.resolution,
            pending: candidate.pending.length > 0, source_node: gate.source_node,
          }
        } else {
          outcome = 'missing'
        }
      } else if (validReplacement || documentLevelCandidates.length) {
        outcome = 'correct_retained'
        const replacement = validReplacement ?? documentLevelCandidates[0]
        post = { edge_id: replacement.id, rule: replacement.rule, resolution: replacement.resolution, remapped: true }
      } else if (candidate.pending.length || candidate.diagnostics.length) {
        const gate = candidate.pending[0] ?? candidate.diagnostics[0]
        outcome = 'regressed_gated'
        post = {
          rule: gate.rule, diagnostic: gate.code, resolution: gate.resolution,
          pending: candidate.pending.length > 0, source_node: gate.source_node,
        }
      } else if (candidate.edges.length) {
        outcome = 'changed_target'
        post = { edges: candidate.edges.slice(0, 4).map((edge) => ({ id: edge.id, to: edge.to, rule: edge.rule, resolution: edge.resolution })) }
      } else {
        outcome = 'missing'
      }
      rows.push({ sample_id: sample.sample_id, cell: sample.cell, pre_label: sample.label, outcome, ...post })
    }
    const outcomes = {
      correct_retained: rows.filter((row) => row.outcome === 'correct_retained').length,
      corrected_resolved: rows.filter((row) => row.outcome === 'corrected_resolved').length,
      corrected_gated: rows.filter((row) => row.outcome === 'corrected_gated').length,
      regressions: rows.filter((row) => row.outcome === 'regressed_gated').length,
      incorrect_published: rows.filter((row) => row.outcome === 'incorrect_published').length,
      changed_target: rows.filter((row) => row.outcome === 'changed_target').length,
      missing: rows.filter((row) => row.outcome === 'missing').length,
    }
    const publishedCorrect = outcomes.correct_retained + outcomes.corrected_resolved
    const publishedTotal = publishedCorrect + outcomes.incorrect_published
    const report = {
      issue: opts.issue,
      snapshot_id: graph.snapshot_id,
      previous_snapshot_id: opts.previousSnapshot,
      baseline_snapshot_id: baseline.snapshot_id,
      baseline_precision: baseline.measurement ? { correct: baseline.measurement.correct ?? 45, total: baseline.measurement.total ?? 52, rate: baseline.measurement.precision ?? 45 / 52 } : { correct: 45, total: 52, rate: 45 / 52 },
      phase4_outcomes: outcomes,
      equivalent_published_precision: { correct: publishedCorrect, total: publishedTotal, rate: publishedTotal ? publishedCorrect / publishedTotal : 0 },
      corrected_resolved: rows.filter((row) => row.outcome === 'corrected_resolved'),
      corrected_gated: rows.filter((row) => row.outcome === 'corrected_gated'),
      regressions: rows.filter((row) => row.outcome === 'regressed_gated'),
      changed_targets: rows.filter((row) => row.outcome === 'changed_target'),
      rows,
      method: 'Exact old edge id retained when present. Because canonical external ids, parser node ids and document-level import projections changed across phases, a missing old edge is matched to the current source node (or overlapping reference node by document/char_range, or document-level semantic edges for old document sources) and scored structurally. Correct samples remain retained when a structurally valid equivalent published edge exists; missing incorrect edges become corrected_resolved when valid or corrected_gated when the source remains pending. This preserves the Phase 0 baseline sample rather than resampling it.',
    }
    writeFileSync(resolve(REPO, opts.out), `${JSON.stringify(report, null, 2)}\n`)
    console.log(JSON.stringify({ out: opts.out, outcomes, equivalent_published_precision: report.equivalent_published_precision, snapshot_id: report.snapshot_id }, null, 2))
    return 0
  } finally {
    await storage.close?.()
  }
}

main().then((code) => { process.exitCode = code }).catch((error) => { console.error(error?.stack ?? String(error)); process.exitCode = 1 })
