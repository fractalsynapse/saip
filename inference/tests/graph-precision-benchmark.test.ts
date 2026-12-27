/** Deterministic labeled graph precision benchmark (#563). */
import { describe, expect, it } from 'vitest'
import { buildGraphPrecisionBenchmark, scoreGraphPrecisionBenchmark, type PrecisionGraph } from '../src/lib/graph-precision-benchmark.js'

function node(id: string, type: string, source: string, extra: Record<string, unknown> = {}) {
  return { id, type, source, doc_id: id.split(':')[1], title: extra.title ?? id, ...extra }
}

function edge(id: string, type: string, from: string, to: string, extra: Record<string, unknown> = {}) {
  return { id, type, from, to, resolution: 'resolved', rule: `${type}-rule`, ...extra }
}

function sampleGraph(): PrecisionGraph {
  const nodes = [
    node('ref:ts', 'reference', 'src/use.ts'),
    node('ref:js', 'reference', 'src/use.js'),
    node('ref:py', 'reference', 'py/use.py'),
    node('ref:ex', 'reference', 'lib/use.ex'),
    node('ref:rs', 'reference', 'src/use.rs'),
    node('ref:pdf', 'reference', 'papers/a.pdf'),
    node('doc:ts', 'document', 'src/target.ts', { title: 'src/target.ts' }),
    node('doc:js', 'document', 'src/target.js', { title: 'src/target.js' }),
    node('sym:ts:run', 'function', 'src/target.ts', { title: 'run' }),
    node('sym:js:run', 'function', 'src/target.js', { title: 'other' }),
    node('sym:ts:Type', 'class', 'src/target.ts', { title: 'Type' }),
    node('sym:js:Type', 'function', 'src/target.js', { title: 'Type' }),
    node('sym:extends', 'class', 'src/base.ts', { title: 'Base' }),
    node('npm:pkg', 'external', 'npm:pkg', { title: 'pkg' }),
    node('bad:external', 'external', 'legacy', { title: 'legacy' }),
    node('arxiv:2401.1', 'external', 'arxiv:2401.1', { title: 'arxiv:2401.1' }),
    node('doi:10.1/x', 'external', 'doi:10.1/x', { title: 'doi:10.1/x' }),
    node('formula:1', 'formula', 'papers/a.pdf', { title: 'x', attributes: { label: '3.1' } }),
    node('formula:2', 'formula', 'papers/a.pdf', { title: 'y', attributes: { label: '9.9' } }),
  ]
  const edges = [
    edge('e1', 'imports', 'ref:ts', 'npm:pkg', { rule: 'external-ts-package', resolution: 'external', target: 'pkg' }),
    edge('e2', 'imports', 'ref:js', 'bad:external', { rule: 'external-ts-package', resolution: 'external', target: 'legacy' }),
    edge('e3', 'imports', 'ref:py', 'doc:ts', { rule: 'python-package', target: 'target' }),
    edge('e4', 'calls', 'ref:ts', 'sym:ts:run', { target: 'run', symbol: 'run', rule: 'call-local' }),
    edge('e5', 'calls', 'ref:js', 'doc:js', { target: 'run', rule: 'call-member' }),
    edge('e6', 'calls', 'ref:ts', 'doc:ts', { target: 'run', rule: 'call-local' }),
    edge('e7', 'references', 'ref:ts', 'sym:ts:Type', { target: 'Type', symbol: 'Type', rule: 'type-local' }),
    edge('e8', 'references', 'ref:py', 'sym:js:Type', { target: 'Type', symbol: 'Type', rule: 'type-import-binding' }),
    edge('e9', 'extends', 'ref:ts', 'sym:extends', { target: 'Base', symbol: 'Base', rule: 'type-import-binding' }),
    edge('e10', 'implements', 'ref:js', 'doc:js', { target: 'Iface', rule: 'type-local' }),
    edge('e11', 'cites', 'ref:pdf', 'arxiv:2401.1', { rule: 'citation-arxiv', resolution: 'external', target: 'arxiv:2401.1' }),
    edge('e12', 'cites', 'ref:pdf', 'doi:10.1/x', { rule: 'citation-arxiv', resolution: 'external', target: 'doi:10.1/x' }),
    edge('e13', 'references', 'ref:pdf', 'formula:1', { rule: 'equation-label', target: 'formula:1', symbol: '3.1' }),
    edge('e14', 'references', 'ref:pdf', 'formula:2', { rule: 'equation-label', target: 'formula:2', symbol: '3.1' }),
  ]
  const pending_links = Array.from({ length: 10 }, (_, index) => ({
    id: `pending:${index}`, source_node: 'ref:ts', document_id: 'ts', source: 'src/use.ts',
    link: { kind: 'call', target: `missing${index}` }, code: 'call_target_not_found', rule: 'call-member', resolution: 'unresolved',
  }))
  return { snapshot_id: 'snap:test', generated_at: '2026-12-27T00:00:00Z', nodes, edges, pending_links }
}

describe('deterministic labeled graph precision benchmark', () => {
  it('samples deterministically, excludes duplicate document projections and labels structural outcomes', () => {
    const graph = sampleGraph()
    const options = { seed: 'test-seed', now: new Date('2026-12-27T05:00:00Z'), gatedQuota: 5, quotas: { imports: 3, calls: 4, type_references: 2, extends: 1, implements: 1, citations: 2, equation_references: 2 } }
    const first = buildGraphPrecisionBenchmark(graph, options)
    const reversed = buildGraphPrecisionBenchmark({ ...graph, edges: [...graph.edges].reverse() }, options)
    expect(first.samples).toEqual(reversed.samples)
    expect(first.gated_samples).toEqual(reversed.gated_samples)
    expect(first.samples.length).toBe(13)
    expect(first.samples.map((sample) => sample.relation)).toEqual(expect.arrayContaining(['imports', 'calls', 'type_references', 'extends', 'implements', 'citations', 'equation_references']))
    expect(first.samples.every((sample) => ['correct', 'incorrect'].includes(sample.label))).toBe(true)
    expect(first.samples.some((sample) => sample.label === 'correct')).toBe(true)
    expect(first.samples.some((sample) => sample.label === 'incorrect')).toBe(true)
    expect(first.samples.some((sample) => sample.edge.id === 'e6')).toBe(false)
    const byId = new Map(first.samples.map((sample) => [sample.edge.id, sample]))
    expect(byId.get('e1')?.label).toBe('correct')
    expect(byId.get('e2')?.label).toBe('incorrect')
    expect(byId.get('e13')?.label).toBe('correct')
    expect(byId.get('e14')?.label).toBe('incorrect')
    expect(first.gated_samples).toHaveLength(5)
    expect(first.gated_samples.every((sample) => sample.label === 'gated' && sample.pending)).toBe(true)
    expect(first.labels.correct + first.labels.incorrect).toBe(first.samples.length)
  })

  it('produces at least 200 samples across all relation/language strata at default quotas', () => {
    const nodes = [] as PrecisionGraph['nodes']
    const edges = [] as PrecisionGraph['edges']
    const languages = [
      { code: 'ts', source: 'src/a.ts' }, { code: 'js', source: 'src/a.js' }, { code: 'py', source: 'py/a.py' },
      { code: 'ex', source: 'lib/a.ex' }, { code: 'rs', source: 'src/a.rs' }, { code: 'pdf', source: 'papers/a.pdf' },
    ]
    for (const language of languages) {
      nodes.push(node(`ref:${language.code}`, 'reference', language.source))
      nodes.push(node(`doc:${language.code}`, 'document', language.source, { title: language.source }))
    }
    let index = 0
    const add = (type: string, from: string, to: string, extra: Record<string, unknown> = {}) => {
      edges.push(edge(`bulk-${++index}`, type, from, to, { target: 'run', symbol: 'run', ...extra }))
    }
    for (let i = 0; i < 60; i++) {
      for (const language of languages.slice(0, 4)) {
        const target = `sym:${language.code}:${i}`
        nodes.push(node(target, 'function', language.source, { title: 'run' }))
        add('calls', `ref:${language.code}`, target, { rule: 'call-local' })
      }
    }
    for (const language of languages.slice(0, 4)) {
      for (let i = 0; i < 25; i++) {
        const target = `doc:${language.code}`
        add('imports', `ref:${language.code}`, target, { rule: language.code === 'py' ? 'python-package' : 'ts-relative' })
      }
    }
    for (const language of languages.slice(0, 4)) {
      for (let i = 0; i < 25; i++) {
        const target = `type:${language.code}:${i}`
        nodes.push(node(target, 'class', language.source, { title: 'run' }))
        add('references', `ref:${language.code}`, target, { rule: 'type-local' })
      }
    }
    for (let i = 0; i < 30; i++) {
      const target = `base:${i}`
      nodes.push(node(target, 'class', 'src/base.ts', { title: 'run' }))
      add('extends', 'ref:ts', target, { rule: 'type-local' })
      add('implements', 'ref:ts', target, { rule: 'type-local' })
    }
    for (let i = 0; i < 60; i++) {
      const target = `arxiv:2401.${i}`
      nodes.push(node(target, 'external', `arxiv:2401.${i}`))
      add('cites', 'ref:pdf', target, { rule: 'citation-arxiv', resolution: 'external', target: `arxiv:2401.${i}`, symbol: undefined })
    }
    for (let i = 0; i < 40; i++) {
      const target = `formula:${i}`
      nodes.push(node(target, 'formula', 'papers/a.pdf', { title: 'x', attributes: { label: `${i}` } }))
      add('references', 'ref:pdf', target, { rule: 'equation-label', target, symbol: String(i) })
    }
    const artifact = buildGraphPrecisionBenchmark({ snapshot_id: 'snap:bulk', nodes, edges }, { seed: 'bulk-seed', now: new Date('2026-12-27T05:00:00Z') })
    expect(artifact.samples.length).toBeGreaterThanOrEqual(200)
    expect(artifact.samples.length).toBe(252)
    const relations = new Set(artifact.samples.map((sample) => sample.relation))
    expect([...relations].sort()).toEqual(['calls', 'citations', 'equation_references', 'extends', 'implements', 'imports', 'type_references'])
    expect(new Set(artifact.samples.map((sample) => sample.language))).toEqual(expect.objectContaining(new Set(['typescript', 'javascript', 'python', 'elixir'])))
    expect(artifact.samples.every((sample) => sample.cell === `${sample.relation}|${sample.language}`)).toBe(true)
  })

  it('scores retained, corrected and gated outcomes against a newer snapshot', () => {
    const graph = sampleGraph()
    const artifact = buildGraphPrecisionBenchmark(graph, {
      seed: 'score-seed', now: new Date('2026-12-27T05:00:00Z'), gatedQuota: 1,
      quotas: { imports: 3, calls: 4, type_references: 2, extends: 1, implements: 1, citations: 2, equation_references: 2 },
    })
    const updated: PrecisionGraph = {
      ...graph,
      snapshot_id: 'snap:new',
      edges: graph.edges.filter((item) => item.id !== 'e2'),
      pending_links: [...(graph.pending_links ?? []), { source_node: 'ref:js', link: { kind: 'import', target: 'legacy' }, code: 'module_not_found', rule: 'external-ts-package', resolution: 'unresolved' }],
    }
    const score = scoreGraphPrecisionBenchmark(artifact, updated)
    expect(score.previous_snapshot_id).toBe('snap:test')
    expect(score.snapshot_id).toBe('snap:new')
    expect(score.outcomes.corrected_gated).toBeGreaterThanOrEqual(1)
    const row = score.rows.find((item) => item.sample_id === artifact.samples.find((sample) => sample.edge.id === 'e2')?.sample_id)
    expect(row?.outcome).toBe('corrected_gated')
    expect(score.equivalent_published.total).toBeGreaterThan(0)
  })
})
