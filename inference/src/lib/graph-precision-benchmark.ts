/**
 * Deterministic labeled precision benchmark for the published semantic graph (#563).
 *
 * The sampler is intentionally independent of the resolver: it selects published
 * semantic edges, records their source/target metadata, and labels them with a
 * structural oracle (target kind, referenced name, canonical external scheme or
 * equation label). The artifact is reproducible from the same graph sample and seed.
 */
import { createHash } from 'node:crypto'

export type PrecisionRelation = 'imports' | 'calls' | 'type_references' | 'extends' | 'implements' | 'citations' | 'equation_references' | 'other'
export type PrecisionLabel = 'correct' | 'incorrect'
export type PrecisionLanguage = 'typescript' | 'javascript' | 'python' | 'elixir' | 'rust' | 'bash' | 'markdown' | 'pdf' | 'other'

export interface PrecisionGraphNode {
  id: string
  type?: string
  title?: string
  source?: string
  doc_id?: string
  attributes?: Record<string, unknown>
}

export interface PrecisionGraphEdge {
  id: string
  type?: string
  rule?: string
  resolution?: string
  confidence?: number
  from: string
  to: string
  source?: string
  target?: string
  symbol?: string
  observation_ids?: string[]
}

export interface PrecisionGraphDiagnostic {
  code?: string
  rule?: string
  resolution?: string
  source_node?: string
  document_id?: string
  source?: string
  link?: { kind?: string; target?: string; label?: string; names?: string[] }
}

export interface PrecisionGraphPendingLink extends PrecisionGraphDiagnostic {
  id?: string
  source_node?: string
}

export interface PrecisionGraph {
  snapshot_id?: string
  generated_at?: string
  nodes: PrecisionGraphNode[]
  edges: PrecisionGraphEdge[]
  diagnostics?: PrecisionGraphDiagnostic[]
  pending_links?: PrecisionGraphPendingLink[]
}

export interface PrecisionSample {
  sample_id: string
  cell: string
  relation: PrecisionRelation
  language: PrecisionLanguage
  label: PrecisionLabel
  target_granularity: 'symbol' | 'document' | 'external' | 'formula' | 'other'
  label_basis: string
  edge: Pick<PrecisionGraphEdge, 'id' | 'type' | 'rule' | 'resolution' | 'from' | 'to' | 'source' | 'target' | 'symbol'>
  source: { node_id: string; doc_id?: string; source?: string; node_type?: string; title?: string }
  target: { node_id: string; type?: string; doc_id?: string; source?: string; title?: string }
}

export interface PrecisionGatedSample {
  sample_id: string
  relation: PrecisionRelation
  language: PrecisionLanguage
  label: 'gated'
  rule?: string
  diagnostic?: string
  resolution?: string
  pending: true
  link?: { kind?: string; target?: string; label?: string; names?: string[] }
  source: { node_id?: string; doc_id?: string; source?: string }
}

export interface PrecisionBenchmarkArtifact {
  schema: 'saip.graph-precision-benchmark.v1'
  phase: string
  issue?: number
  snapshot_id?: string
  graph_generated_at?: string
  captured_at: string
  seed: string
  scope: string
  method: {
    selection: string
    hash: string
    duplicate_policy: string
    publication_filter: string
    relation_mapping: Record<string, string>
    language_mapping: string
    labels: string
    target_granularity: string
    limitations: string
  }
  quotas: Record<Exclude<PrecisionRelation, 'other'>, number>
  population: {
    published_semantic_edges: number
    gated_candidate_links: number
    by_relation: Record<string, number>
    by_cell: Record<string, number>
  }
  labels: {
    correct: number
    incorrect: number
    by_relation: Record<string, { sampled: number; correct: number; incorrect: number }>
    by_cell: Record<string, { sampled: number; correct: number; incorrect: number }>
  }
  samples: PrecisionSample[]
  gated_samples: PrecisionGatedSample[]
}

export interface BuildPrecisionBenchmarkOptions {
  seed?: string
  quotas?: Partial<Record<Exclude<PrecisionRelation, 'other'>, number>>
  gatedQuota?: number
  now?: Date
  issue?: number
  phase?: string
}

export interface PrecisionBenchmarkScoreRow {
  sample_id: string
  cell: string
  pre_label: PrecisionLabel | 'gated'
  post_label?: PrecisionLabel | 'gated'
  outcome: 'correct_retained' | 'incorrect_retained' | 'corrected_resolved' | 'corrected_gated' | 'regressed' | 'gated' | 'missing' | 'changed_target'
  post_rule?: string
  post_resolution?: string
  diagnostic?: string
  pending?: boolean
}

export interface PrecisionBenchmarkScore {
  snapshot_id?: string
  previous_snapshot_id?: string
  baseline_snapshot_id?: string
  pre_correct: number
  pre_total: number
  pre_precision: number
  outcomes: {
    correct_retained: number
    corrected_resolved: number
    corrected_gated: number
    regressions: number
    incorrect_published: number
    gated: number
    missing: number
    changed_target: number
  }
  equivalent_published: { correct: number; total: number; rate: number }
  rows: PrecisionBenchmarkScoreRow[]
}

const RELATION_ORDER: Array<Exclude<PrecisionRelation, 'other'>> = [
  'imports', 'calls', 'type_references', 'extends', 'implements', 'citations', 'equation_references',
]
const DEFAULT_QUOTAS: Record<Exclude<PrecisionRelation, 'other'>, number> = {
  imports: 44,
  calls: 64,
  type_references: 44,
  extends: 14,
  implements: 22,
  citations: 40,
  equation_references: 24,
}
const DEFAULT_SEED = 'saip-graph-precision-2026-12-27'
const DEFAULT_GATED_QUOTA = 80
const SYMBOL_TYPES = new Set(['function', 'method', 'class', 'const', 'interface', 'type', 'enum', 'struct', 'module', 'macro', 'property'])
const TYPE_TYPES = new Set(['class', 'interface', 'type', 'enum', 'struct'])
const HERITAGE_TYPES = new Set(['class', 'interface', 'type', 'struct'])
const CANONICAL_EXTERNAL = /^(npm|python|arxiv|doi|url):/

function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function languageForSource(source: string | undefined): PrecisionLanguage {
  const ext = /\.([a-z0-9]+)$/i.exec(String(source ?? ''))?.[1]?.toLowerCase()
  if (!ext) return 'other'
  if (['ts', 'tsx', 'mts', 'cts'].includes(ext)) return 'typescript'
  if (['js', 'jsx', 'mjs', 'cjs'].includes(ext)) return 'javascript'
  if (ext === 'py' || ext === 'pyi') return 'python'
  if (ext === 'ex' || ext === 'exs') return 'elixir'
  if (ext === 'rs') return 'rust'
  if (ext === 'sh' || ext === 'bash') return 'bash'
  if (ext === 'md' || ext === 'mdx') return 'markdown'
  if (ext === 'pdf') return 'pdf'
  return 'other'
}

function relationForEdge(edge: PrecisionGraphEdge, nodeMap: Map<string, PrecisionGraphNode>): Exclude<PrecisionRelation, 'other'> | undefined {
  if (edge.type === 'imports') return 'imports'
  if (edge.type === 'calls') return 'calls'
  if (edge.type === 'cites') return 'citations'
  if (edge.type === 'extends') return 'extends'
  if (edge.type === 'implements') return 'implements'
  if (edge.type === 'references') {
    if (edge.rule === 'equation-label') return 'equation_references'
    if (String(edge.rule ?? '').startsWith('type-')) return 'type_references'
    return undefined
  }
  const target = nodeMap.get(edge.to)
  if (target && edge.type === 'references') return 'type_references'
  return undefined
}

function targetGranularity(target: PrecisionGraphNode | undefined): PrecisionSample['target_granularity'] {
  if (!target) return 'other'
  if (target.type === 'document') return 'document'
  if (target.type === 'external') return 'external'
  if (target.type === 'formula') return 'formula'
  if (SYMBOL_TYPES.has(target.type ?? '')) return 'symbol'
  return 'other'
}

function canonicalExternal(target: PrecisionGraphNode): string | undefined {
  const values = [target.id, target.source ?? '', target.title ?? '', typeof target.attributes?.external_scheme === 'string' ? target.attributes.external_scheme : '']
  for (const value of values) {
    if (CANONICAL_EXTERNAL.test(value)) return value
  }
  return undefined
}

function labelEdge(edge: PrecisionGraphEdge, relation: Exclude<PrecisionRelation, 'other'>, nodeMap: Map<string, PrecisionGraphNode>): { label: PrecisionLabel; basis: string; target: PrecisionGraphNode | undefined } {
  const target = nodeMap.get(edge.to)
  if (!target) return { label: 'incorrect', basis: 'target node is absent from the snapshot', target }
  const expectedName = String(edge.symbol ?? edge.target ?? '')
  if (relation === 'imports') {
    if (target.type === 'external') {
      const canonical = canonicalExternal(target)
      return canonical
        ? { label: 'correct', basis: `canonical external ${canonical}`, target }
        : { label: 'incorrect', basis: 'external import has no canonical npm:/python:/url: identity', target }
    }
    if (target.type === 'document') {
      const knownRule = Boolean(edge.rule && edge.rule !== 'generic-relative')
      return {
        label: knownRule ? 'correct' : 'incorrect',
        basis: knownRule ? `document import resolved by ${edge.rule}` : 'import resolved to a document without a resolution rule',
        target,
      }
    }
    if (SYMBOL_TYPES.has(target.type ?? '')) {
      return expectedName && target.title === expectedName
        ? { label: 'correct', basis: `imported symbol ${expectedName} matches target title`, target }
        : { label: 'incorrect', basis: `imported symbol ${expectedName || '(empty)'} does not match target title ${target.title ?? '(none)'}`, target }
    }
    return { label: 'incorrect', basis: `import target has unexpected kind ${target.type ?? '(none)'}`, target }
  }
  if (relation === 'citations') {
    if (target.type !== 'external') return { label: 'incorrect', basis: 'citation target is not external', target }
    const canonical = canonicalExternal(target)
    const expectedScheme = edge.rule === 'citation-arxiv' ? 'arxiv:' : edge.rule === 'citation-doi' ? 'doi:' : edge.rule === 'citation-url' ? 'url:' : undefined
    if (!canonical) return { label: 'incorrect', basis: 'citation target has no canonical external scheme', target }
    if (expectedScheme && !canonical.startsWith(expectedScheme)) {
      return { label: 'incorrect', basis: `citation rule ${edge.rule} expected ${expectedScheme}, found ${canonical}`, target }
    }
    return { label: 'correct', basis: `canonical citation external ${canonical}`, target }
  }
  if (relation === 'equation_references') {
    const label = typeof target.attributes?.label === 'string' ? target.attributes.label : undefined
    if (target.type !== 'formula') return { label: 'incorrect', basis: 'equation reference target is not a formula', target }
    if (!label || label !== String(edge.symbol ?? '')) {
      return { label: 'incorrect', basis: `equation label ${edge.symbol ?? '(none)'} does not match formula label ${label ?? '(none)'}`, target }
    }
    return { label: 'correct', basis: `formula label ${label} matches reference`, target }
  }
  if (relation === 'type_references') {
    if (target.type === 'document') return { label: 'incorrect', basis: 'type reference resolved only to a document', target }
    if (!TYPE_TYPES.has(target.type ?? '')) return { label: 'incorrect', basis: `type target has unexpected kind ${target.type ?? '(none)'}`, target }
    return expectedName && target.title === expectedName
      ? { label: 'correct', basis: `type symbol ${expectedName} matches target title`, target }
      : { label: 'incorrect', basis: `type symbol ${expectedName || '(empty)'} does not match target title ${target.title ?? '(none)'}`, target }
  }
  if (relation === 'extends' || relation === 'implements') {
    if (target.type === 'document') return { label: 'incorrect', basis: `${relation} target resolved only to a document`, target }
    if (!HERITAGE_TYPES.has(target.type ?? '')) return { label: 'incorrect', basis: `${relation} target has unexpected kind ${target.type ?? '(none)'}`, target }
    return expectedName && target.title === expectedName
      ? { label: 'correct', basis: `${relation} target ${expectedName} matches target title`, target }
      : { label: 'incorrect', basis: `${relation} target ${expectedName || '(empty)'} does not match target title ${target.title ?? '(none)'}`, target }
  }
  if (relation === 'calls') {
    if (target.type === 'external') {
      const canonical = canonicalExternal(target)
      return canonical
        ? { label: 'correct', basis: `canonical external call ${canonical}`, target }
        : { label: 'incorrect', basis: 'external call has no canonical external identity', target }
    }
    if (target.type === 'document') return { label: 'incorrect', basis: 'call resolved only to a document, not a symbol', target }
    if (!SYMBOL_TYPES.has(target.type ?? '')) return { label: 'incorrect', basis: `call target has unexpected kind ${target.type ?? '(none)'}`, target }
    return expectedName && target.title === expectedName
      ? { label: 'correct', basis: `call symbol ${expectedName} matches target title`, target }
      : { label: 'incorrect', basis: `call symbol ${expectedName || '(empty)'} does not match target title ${target.title ?? '(none)'}`, target }
  }
  return { label: 'incorrect', basis: 'unclassified relation', target }
}

function allocateAcrossLanguages(groups: Map<string, PrecisionGraphEdge[]>, quota: number): Map<string, number> {
  const languages = [...groups.keys()].sort()
  const allocations = new Map<string, number>()
  let remaining = quota
  for (const language of languages) {
    if (remaining <= 0) break
    allocations.set(language, 1)
    remaining -= 1
  }
  const totalPopulation = languages.reduce((sum, language) => sum + (groups.get(language)?.length ?? 0), 0)
  while (remaining > 0) {
    let bestLanguage: string | undefined
    let bestScore = -1
    for (const language of languages) {
      const population = groups.get(language)?.length ?? 0
      const allocated = allocations.get(language) ?? 0
      if (allocated >= population) continue
      const score = population / (allocated + 1)
      if (score > bestScore || (score === bestScore && (bestLanguage === undefined || language < bestLanguage))) {
        bestScore = score
        bestLanguage = language
      }
    }
    if (!bestLanguage) break
    allocations.set(bestLanguage, (allocations.get(bestLanguage) ?? 0) + 1)
    remaining -= 1
  }
  if (remaining > 0 && totalPopulation > 0) {
    for (const language of languages) {
      const capacity = (groups.get(language)?.length ?? 0) - (allocations.get(language) ?? 0)
      if (remaining <= 0) break
      if (capacity <= 0) continue
      const add = Math.min(capacity, remaining)
      allocations.set(language, (allocations.get(language) ?? 0) + add)
      remaining -= add
    }
  }
  return allocations
}

function selectSamples(
  population: PrecisionGraphEdge[],
  relation: Exclude<PrecisionRelation, 'other'>,
  quota: number,
  seed: string,
  nodeMap: Map<string, PrecisionGraphNode>,
): PrecisionSample[] {
  const groups = new Map<string, PrecisionGraphEdge[]>()
  for (const edge of population) {
    const language = languageForSource(nodeMap.get(edge.from)?.source ?? edge.source)
    const group = groups.get(language) ?? []
    group.push(edge)
    groups.set(language, group)
  }
  for (const group of groups.values()) {
    group.sort((left, right) => {
      const leftHash = sha(`${seed}|${relation}|${left.id}`)
      const rightHash = sha(`${seed}|${relation}|${right.id}`)
      return leftHash.localeCompare(rightHash) || left.id.localeCompare(right.id)
    })
  }
  const allocations = allocateAcrossLanguages(groups, quota)
  const selected: PrecisionSample[] = []
  for (const language of [...groups.keys()].sort()) {
    const group = groups.get(language) ?? []
    const count = Math.min(allocations.get(language) ?? 0, group.length)
    for (const edge of group.slice(0, count)) {
      const labelled = labelEdge(edge, relation, nodeMap)
      const sourceNode = nodeMap.get(edge.from)
      selected.push({
        sample_id: '',
        cell: `${relation}|${language}`,
        relation,
        language: language as PrecisionLanguage,
        label: labelled.label,
        target_granularity: targetGranularity(labelled.target),
        label_basis: labelled.basis,
        edge: {
          id: edge.id, ...(edge.type ? { type: edge.type } : {}), ...(edge.rule ? { rule: edge.rule } : {}),
          ...(edge.resolution ? { resolution: edge.resolution } : {}),
          from: edge.from, to: edge.to,
          ...(edge.source ? { source: edge.source } : {}),
          ...(edge.target !== undefined ? { target: edge.target } : {}),
          ...(edge.symbol !== undefined ? { symbol: edge.symbol } : {}),
        },
        source: {
          node_id: edge.from, ...(sourceNode?.doc_id ? { doc_id: sourceNode.doc_id } : {}),
          ...(sourceNode?.source ? { source: sourceNode.source } : {}),
          ...(sourceNode?.type ? { node_type: sourceNode.type } : {}),
          ...(sourceNode?.title ? { title: sourceNode.title } : {}),
        },
        target: {
          node_id: edge.to, ...(labelled.target?.type ? { type: labelled.target.type } : {}),
          ...(labelled.target?.doc_id ? { doc_id: labelled.target.doc_id } : {}),
          ...(labelled.target?.source ? { source: labelled.target.source } : {}),
          ...(labelled.target?.title ? { title: labelled.target.title } : {}),
        },
      })
    }
  }
  return selected
}

function relationForGatedLink(link: PrecisionGraphPendingLink): PrecisionRelation {
  if (link.link?.kind === 'call') return 'calls'
  if (link.link?.kind === 'type') return 'type_references'
  if (link.link?.kind === 'import') return 'imports'
  return 'other'
}

function selectGatedSamples(graph: PrecisionGraph, seed: string, quota: number): PrecisionGatedSample[] {
  const pending = graph.pending_links ?? []
  const groups = new Map<PrecisionRelation, PrecisionGraphPendingLink[]>()
  for (const link of pending) {
    const relation = relationForGatedLink(link)
    const group = groups.get(relation) ?? []
    group.push(link)
    groups.set(relation, group)
  }
  const relationOrder: PrecisionRelation[] = ['calls', 'type_references', 'imports', 'other']
  const selected: PrecisionGatedSample[] = []
  const perRelation = Math.max(1, Math.floor(quota / Math.max(1, relationOrder.filter((relation) => (groups.get(relation)?.length ?? 0) > 0).length)))
  for (const relation of relationOrder) {
    const group = groups.get(relation) ?? []
    group.sort((left, right) => {
      const leftId = left.id ?? `${left.source_node ?? left.document_id}|${left.link?.target ?? ''}|${left.code ?? ''}`
      const rightId = right.id ?? `${right.source_node ?? right.document_id}|${right.link?.target ?? ''}|${right.code ?? ''}`
      return sha(`${seed}|gated|${relation}|${leftId}`).localeCompare(sha(`${seed}|gated|${relation}|${rightId}`)) || leftId.localeCompare(rightId)
    })
    for (const item of group.slice(0, Math.min(perRelation, Math.max(0, quota - selected.length)))) {
      selected.push({
        sample_id: '',
        relation,
        language: languageForSource(item.source),
        label: 'gated',
        ...(item.rule ? { rule: item.rule } : {}),
        ...(item.code ? { diagnostic: item.code } : {}),
        ...(item.resolution ? { resolution: item.resolution } : {}),
        pending: true,
        ...(item.link ? { link: { ...(item.link.kind ? { kind: item.link.kind } : {}), ...(item.link.target ? { target: item.link.target } : {}), ...(item.link.label ? { label: item.link.label } : {}), ...(item.link.names ? { names: item.link.names } : {}) } } : {}),
        source: {
          ...(item.source_node ? { node_id: item.source_node } : {}),
          ...(item.document_id ? { doc_id: item.document_id } : {}),
          ...(item.source ? { source: item.source } : {}),
        },
      })
    }
  }
  return selected.slice(0, quota)
}

function countBy<T>(items: T[], key: (item: T) => string): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const item of items) {
    const value = key(item)
    counts[value] = (counts[value] ?? 0) + 1
  }
  return Object.fromEntries(Object.entries(counts).sort(([left], [right]) => left.localeCompare(right)))
}

/** Build a deterministic labeled benchmark from one graph snapshot. */
export function buildGraphPrecisionBenchmark(graph: PrecisionGraph, options: BuildPrecisionBenchmarkOptions = {}): PrecisionBenchmarkArtifact {
  const seed = options.seed ?? DEFAULT_SEED
  const quotas = { ...DEFAULT_QUOTAS, ...options.quotas }
  const gatedQuota = options.gatedQuota ?? DEFAULT_GATED_QUOTA
  const nodeMap = new Map(graph.nodes.map((node) => [node.id, node]))
  const semanticPopulation: Array<{ edge: PrecisionGraphEdge; relation: Exclude<PrecisionRelation, 'other'>; language: PrecisionLanguage }> = []
  const excludedDocumentDuplicates: string[] = []
  const edgeIndex = new Set(graph.edges.map((edge) => edge.id))
  const indexedEdges = graph.edges
  for (const edge of graph.edges) {
    const relation = relationForEdge(edge, nodeMap)
    if (!relation) continue
    if (!['resolved', 'external'].includes(String(edge.resolution ?? ''))) continue
    const target = nodeMap.get(edge.to)
    if (target?.type === 'document' && ['calls', 'references', 'extends', 'implements'].includes(edge.type ?? '')) {
      const duplicate = indexedEdges.some((other) => other.id !== edge.id && other.from === edge.from && other.type === edge.type &&
        other.target === edge.target && nodeMap.get(other.to)?.type !== 'document')
      if (duplicate) {
        excludedDocumentDuplicates.push(edge.id)
        continue
      }
    }
    if (!edgeIndex.has(edge.id)) continue
    semanticPopulation.push({ edge, relation, language: languageForSource(nodeMap.get(edge.from)?.source ?? edge.source) })
  }
  semanticPopulation.sort((left, right) => {
    const relationOrderIndex = RELATION_ORDER.indexOf(left.relation) - RELATION_ORDER.indexOf(right.relation)
    if (relationOrderIndex !== 0) return relationOrderIndex
    const languageOrder = left.language.localeCompare(right.language)
    return languageOrder !== 0 ? languageOrder : left.edge.id.localeCompare(right.edge.id)
  })

  const samples: PrecisionSample[] = []
  for (const relation of RELATION_ORDER) {
    const edges = semanticPopulation.filter((item) => item.relation === relation).map((item) => item.edge)
    if (!edges.length) continue
    samples.push(...selectSamples(edges, relation, quotas[relation], seed, nodeMap))
  }
  samples.sort((left, right) => {
    const relationOrder = RELATION_ORDER.indexOf(left.relation as Exclude<PrecisionRelation, 'other'>) - RELATION_ORDER.indexOf(right.relation as Exclude<PrecisionRelation, 'other'>)
    if (relationOrder !== 0) return relationOrder
    if (left.language !== right.language) return left.language.localeCompare(right.language)
    return left.edge.id.localeCompare(right.edge.id)
  })
  samples.forEach((sample, index) => { sample.sample_id = `P4-${String(index + 1).padStart(3, '0')}` })

  const gatedSamples = selectGatedSamples(graph, seed, gatedQuota)
  gatedSamples.forEach((sample, index) => { sample.sample_id = `G4-${String(index + 1).padStart(3, '0')}` })

  const byRelationPopulation = countBy(semanticPopulation, (item) => item.relation)
  const byCellPopulation = countBy(semanticPopulation, (item) => `${item.relation}|${item.language}`)
  const labelByRelation: Record<string, { sampled: number; correct: number; incorrect: number }> = {}
  const labelByCell: Record<string, { sampled: number; correct: number; incorrect: number }> = {}
  for (const sample of samples) {
    const relation = labelByRelation[sample.relation] ??= { sampled: 0, correct: 0, incorrect: 0 }
    relation.sampled += 1
    relation[sample.label] += 1
    const cell = labelByCell[sample.cell] ??= { sampled: 0, correct: 0, incorrect: 0 }
    cell.sampled += 1
    cell[sample.label] += 1
  }

  return {
    schema: 'saip.graph-precision-benchmark.v1',
    phase: options.phase ?? 'phase4',
    ...(options.issue !== undefined ? { issue: options.issue } : {}),
    ...(graph.snapshot_id ? { snapshot_id: graph.snapshot_id } : {}),
    ...(graph.generated_at ? { graph_generated_at: graph.generated_at } : {}),
    captured_at: (options.now ?? new Date()).toISOString(),
    seed,
    scope: 'Published semantic edges with resolution resolved or external: imports, calls, type references, extends/implements, citations and equation references. Declared structural/contains edges are excluded.',
    method: {
      selection: 'Population is ordered by relation, language and edge id; within each relation×language stratum edges are ordered by sha256(seed|relation|edge.id), then sampled using deterministic proportional allocation with one sample per non-empty language stratum where quota allows.',
      hash: 'sha256(seed|relation|edge.id)',
      duplicate_policy: 'A document-target calls/references/extends/implements edge is excluded when the same source link also has a non-document symbol target for the same type and link target.',
      publication_filter: 'Only semantic edge types in scope with resolution resolved or external are eligible; pending/unresolved/ambiguous links are recorded separately as gated samples.',
      relation_mapping: {
        imports: 'edge.type = imports',
        calls: 'edge.type = calls',
        type_references: 'edge.type = references and rule starts with type-',
        extends: 'edge.type = extends',
        implements: 'edge.type = implements',
        citations: 'edge.type = cites',
        equation_references: "edge.type = references and rule = equation-label",
      },
      language_mapping: 'Source document extension: ts/tsx/mts/cts -> typescript; js/jsx/mjs/cjs -> javascript; py/pyi -> python; ex/exs -> elixir; rs -> rust; sh/bash -> bash; md/mdx -> markdown; pdf -> pdf; else other.',
      labels: 'Structural oracle: target exists; imported/called/type/heritage target has the expected kind and title; citations use canonical arxiv:/doi:/url: identities; equation references match formula attributes.label; imports use canonical npm:/python:/url: identities or a resolved document/known symbol.',
      target_granularity: 'document, external, formula, symbol or other; calls/types/extends/implements resolving only to a document are labeled incorrect.',
      limitations: 'Labels are structural and deterministic, not a human semantic review. A target with the right name/kind may still be semantically wrong; wrong or gated categories are investigated in the accompanying report. The sample measures published-edge precision, while gated samples track recall pressure separately.',
    },
    quotas,
    population: {
      published_semantic_edges: semanticPopulation.length,
      gated_candidate_links: graph.pending_links?.length ?? 0,
      by_relation: byRelationPopulation,
      by_cell: byCellPopulation,
    },
    labels: {
      correct: samples.filter((sample) => sample.label === 'correct').length,
      incorrect: samples.filter((sample) => sample.label === 'incorrect').length,
      by_relation: labelByRelation,
      by_cell: labelByCell,
    },
    samples,
    gated_samples: gatedSamples,
  }
}

/** Evaluate a previously committed benchmark artifact against a newer snapshot. */
export function scoreGraphPrecisionBenchmark(
  artifact: Pick<PrecisionBenchmarkArtifact, 'samples' | 'gated_samples' | 'snapshot_id'> | { samples: Array<{ sample_id: string; cell?: string; relation?: PrecisionRelation; label?: string; edge: { id: string; type?: string; rule?: string; from?: string; to?: string; target?: string; symbol?: string }; source?: { node_id?: string } }>; snapshot_id?: string },
  graph: PrecisionGraph,
): PrecisionBenchmarkScore {
  const nodeMap = new Map(graph.nodes.map((node) => [node.id, node]))
  const edgeMap = new Map(graph.edges.map((edge) => [edge.id, edge]))
  const pendingBySource = new Map<string, PrecisionGraphPendingLink[]>()
  for (const pending of graph.pending_links ?? []) {
    if (!pending.source_node) continue
    const list = pendingBySource.get(pending.source_node) ?? []
    list.push(pending)
    pendingBySource.set(pending.source_node, list)
  }
  const rows: PrecisionBenchmarkScoreRow[] = []
  let preCorrect = 0
  for (const sample of artifact.samples) {
    const preLabel = (sample.label ?? 'correct') as PrecisionLabel | 'gated'
    if (preLabel === 'correct') preCorrect += 1
    const sourceNodeId = sample.edge.from ?? sample.source?.node_id
    const current = edgeMap.get(sample.edge.id)
    let row: PrecisionBenchmarkScoreRow
    if (current) {
      const relation = relationForEdge(current, nodeMap)
      if (!relation) {
        row = { sample_id: sample.sample_id, cell: sample.cell ?? '', pre_label: preLabel, outcome: 'missing', post_rule: current.rule, post_resolution: current.resolution }
      } else {
        const labelled = labelEdge(current, relation, nodeMap)
        const outcome: PrecisionBenchmarkScoreRow['outcome'] = preLabel === 'correct'
          ? (labelled.label === 'correct' ? 'correct_retained' : 'regressed')
          : (labelled.label === 'correct' ? 'corrected_resolved' : 'incorrect_retained')
        row = {
          sample_id: sample.sample_id, cell: sample.cell ?? `${relation}|${languageForSource(nodeMap.get(current.from)?.source)}`,
          pre_label: preLabel, post_label: labelled.label, outcome,
          ...(current.rule ? { post_rule: current.rule } : {}), ...(current.resolution ? { post_resolution: current.resolution } : {}),
        }
      }
    } else {
      const candidates = graph.edges.filter((edge) => {
        if (sourceNodeId && edge.from !== sourceNodeId) return false
        const relation = relationForEdge(edge, nodeMap)
        if (!relation) return false
        if (sample.relation && relation !== sample.relation) return false
        if (!sample.edge.type || edge.type === sample.edge.type) return true
        return false
      })
      const matching = candidates.filter((edge) =>
        (sample.edge.target === undefined || edge.target === sample.edge.target) &&
        (sample.edge.symbol === undefined || edge.symbol === sample.edge.symbol))
      const chosen = matching[0] ?? candidates[0]
      if (chosen) {
        const relation = relationForEdge(chosen, nodeMap)!
        const labelled = labelEdge(chosen, relation, nodeMap)
        row = {
          sample_id: sample.sample_id, cell: sample.cell ?? `${relation}|${languageForSource(nodeMap.get(chosen.from)?.source)}`,
          pre_label: preLabel, post_label: labelled.label,
          outcome: preLabel === 'correct' ? (labelled.label === 'correct' ? 'correct_retained' : 'changed_target') : (labelled.label === 'correct' ? 'corrected_resolved' : 'changed_target'),
          ...(chosen.rule ? { post_rule: chosen.rule } : {}), ...(chosen.resolution ? { post_resolution: chosen.resolution } : {}),
        }
      } else {
        const pending = sourceNodeId ? pendingBySource.get(sourceNodeId) ?? [] : []
        if (pending.length) {
          const item = pending[0]
          row = {
            sample_id: sample.sample_id, cell: sample.cell ?? '', pre_label: preLabel, post_label: 'gated',
            outcome: preLabel === 'correct' ? 'regressed' : 'corrected_gated',
            ...(item.rule ? { post_rule: item.rule } : {}), ...(item.code ? { diagnostic: item.code } : {}),
            ...(item.resolution ? { post_resolution: item.resolution } : {}), pending: true,
          }
        } else {
          row = { sample_id: sample.sample_id, cell: sample.cell ?? '', pre_label: preLabel, outcome: 'missing' }
        }
      }
    }
    rows.push(row)
  }
  const outcomes = {
    correct_retained: rows.filter((row) => row.outcome === 'correct_retained').length,
    corrected_resolved: rows.filter((row) => row.outcome === 'corrected_resolved').length,
    corrected_gated: rows.filter((row) => row.outcome === 'corrected_gated').length,
    regressions: rows.filter((row) => row.outcome === 'regressed').length,
    incorrect_published: rows.filter((row) => row.outcome === 'incorrect_retained').length,
    gated: rows.filter((row) => row.outcome === 'gated').length,
    missing: rows.filter((row) => row.outcome === 'missing').length,
    changed_target: rows.filter((row) => row.outcome === 'changed_target').length,
  }
  const postPublishedCorrect = rows.filter((row) => row.outcome === 'correct_retained' || row.outcome === 'corrected_resolved').length
  const postPublishedTotal = rows.filter((row) => ['correct_retained', 'corrected_resolved', 'incorrect_retained', 'regressed'].includes(row.outcome)).length
  return {
    ...(graph.snapshot_id ? { snapshot_id: graph.snapshot_id } : {}),
    previous_snapshot_id: artifact.snapshot_id,
    baseline_snapshot_id: artifact.snapshot_id,
    pre_correct: preCorrect,
    pre_total: rows.length,
    pre_precision: rows.length ? preCorrect / rows.length : 0,
    outcomes,
    equivalent_published: { correct: postPublishedCorrect, total: postPublishedTotal, rate: postPublishedTotal ? postPublishedCorrect / postPublishedTotal : 0 },
    rows,
  }
}
