/** Audit coverage for remaining #506 acceptance items: comments, confidence/resolution status, metrics. */
import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '@saip/shared'
import { extractCodeStructure } from '../src/lib/code-structure-extractor.js'
import { extractDocumentGraph } from '../src/lib/structure-extractor.js'
import { materializeUnifiedKnowledgeGraph, unifiedGraphQualityMetrics } from '../src/lib/unified-graph-store.js'
import type { GraphDocumentEntry } from '../src/lib/collection-graph.js'

describe('AST comments and graph confidence/resolution status (#506)', () => {
  it('extracts normalized comments for every supported language and persists them in structure.json', () => {
    const samples: Array<[string, string, string, string]> = [
      ['.ts', '// line\n/** doc */\nfunction a() {}\n', '// line', 'line'],
      ['.py', '# hi\nx = 1\n', '# hi', 'line'],
      ['.ex', '# hi\ndefmodule A do\nend\n', '# hi', 'line'],
      ['.rs', '/// doc\nfn a() {}\n/* block */\n', '/// doc', 'doc'],
      ['.sh', '# hi\nrun() { :; }\n', '# hi', 'line'],
    ]
    for (const [ext, source, text, kind] of samples) {
      const result = extractCodeStructure(source, ext)
      expect(result.comments).toEqual(expect.arrayContaining([expect.objectContaining({ text, kind })]))
      const graph = extractDocumentGraph(source, ext)
      expect(graph.comments).toEqual(expect.arrayContaining([expect.objectContaining({ text, kind })]))
    }
  })

  it('records declared, resolved and unresolved confidence/resolution status on graph nodes and edges', async () => {
    const storage = new MemoryStorage()
    const entries: GraphDocumentEntry[] = []
    const aText = "import { run } from './b.js'\nexport function caller() { run(); missing() }\n"
    for (const [id, source, text] of [['a', 'src/a.ts', aText], ['b', 'src/b.ts', 'export function run() { return 1 }\n']] as const) {
      await storage.put(`knowledge/${id}/manifest.json`, JSON.stringify({ id, source, ext: '.ts', hash: `h-${id}`, assets: [] }))
      await storage.put(`knowledge/${id}/structure.json`, JSON.stringify(extractDocumentGraph(text, '.ts')))
      entries.push({ id, source, ext: '.ts', hash: `h-${id}`, collections: ['g'], assets: [] })
    }
    const graph = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    expect(graph.nodes.every((node) => node.confidence === 1)).toBe(true)
    const contains = graph.edges.find((edge) => edge.type === 'contains')!
    expect(contains).toMatchObject({ confidence: 1, resolution: 'declared' })
    const resolvedImport = graph.edges.find((edge) => edge.type === 'imports' && edge.to === 'doc:b')!
    expect(resolvedImport.resolution).toBe('resolved')
    expect(resolvedImport.confidence).toBe(1)
    const resolvedCall = graph.edges.find((edge) => edge.type === 'calls' && edge.symbol === 'run')!
    expect(resolvedCall.resolution).toBe('resolved')
    expect(resolvedCall.confidence).toBe(1)
    expect(graph.edges.some((edge) => edge.type === 'calls' && edge.target === 'missing')).toBe(false)
    const unresolved = graph.diagnostics.find((diagnostic) => diagnostic.link?.target === 'missing')
    expect(unresolved).toMatchObject({ code: 'call_target_not_found', resolution: 'unresolved', rule: 'call-symbol' })
    expect(unresolved?.source_node).toMatch(/^node:a:/)
    expect(graph.pending_links?.some((link) => link.link.target === 'missing' && link.resolution === 'unresolved')).toBe(true)
    expect(unifiedGraphQualityMetrics(graph)).toMatchObject({ parse_success_rate: 1, pending_links: 1, unresolved_links: 1 })
    expect(unifiedGraphQualityMetrics(graph).resolution_rate).toBeGreaterThan(0)
  })
})
