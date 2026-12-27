/** Phase 3 high-precision DocLang semantics: citations, equations and structured tables (#555). */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { MemoryStorage, applyGraphTableProjection, type KnowledgeGraph } from '@saip/shared'
import { materializeUnifiedKnowledgeGraph } from '../src/lib/unified-graph-store.js'
import { canonicalExternalIdentity } from '../src/lib/graph-identity.js'
import type { GraphDocumentEntry } from '../src/lib/collection-graph.js'

const fixture = (name: string): string => readFileSync(fileURLToPath(new URL(`./fixtures/doclang/${name}`, import.meta.url)), 'utf8')

async function materializeOnStorage(
  storage: MemoryStorage, id: string, name: string, options: { tableProjection?: 'compact' | 'expanded' } = {},
): Promise<KnowledgeGraph> {
  const source = `fixtures/${name}`
  const ext = '.xml'
  await storage.put(`knowledge/${id}/manifest.json`, JSON.stringify({
    id, source, ext, hash: `h-${id}`, assets: [], doclang_key: `knowledge/${id}/doclang.dclg.xml`,
  }))
  await storage.put(`knowledge/${id}/doclang.dclg.xml`, fixture(name))
  return materializeUnifiedKnowledgeGraph(storage, [{ id, source, ext, hash: `h-${id}`, collections: ['g'], assets: [] }], {
    now: new Date('2026-01-01T00:00:00Z'), ...options,
  })
}

async function materializeFixture(
  id: string, name: string, options: { tableProjection?: 'compact' | 'expanded' } = {},
): Promise<KnowledgeGraph> {
  return materializeOnStorage(new MemoryStorage(), id, name, options)
}

function noGatedEdges(graph: KnowledgeGraph) {
  for (const edge of graph.edges) {
    if (edge.type === 'contains' || edge.type === 'asset') continue
    if (edge.resolution === 'declared' && edge.rule === undefined) continue
    expect(['resolved', 'external'], `published semantic edge ${edge.id} has ${edge.resolution}`).toContain(edge.resolution)
  }
  for (const node of graph.nodes) {
    if (node.type === 'external') expect(node.id.startsWith('external:')).toBe(false)
  }
}

describe('Phase 3 DocLang citations, equations and tables (#555)', () => {
  it('resolves uniquely matched real DocLang citations and gates unmatched/missing-identifier ones', async () => {
    expect(canonicalExternalIdentity('citation-arxiv', 'arxiv:2111.11615')).toEqual({ id: 'arxiv:2111.11615', scheme: 'arxiv' })
    expect(canonicalExternalIdentity('citation-doi', 'doi:10.5194/acp-19-3515-2019')).toEqual({ id: 'doi:10.5194/acp-19-3515-2019', scheme: 'doi' })

    const graph = await materializeFixture('cites', 'phase3-citations.xml')
    noGatedEdges(graph)
    expect(graph.observations.find((observation) => observation.adapter === 'doclang')?.parser_version).toContain('+phase6b')
    expect(graph.nodes.some((node) => node.type === 'reference' && node.attributes?.role === 'reference-entry')).toBe(true)
    expect(graph.nodes.some((node) => node.type === 'reference' && node.attributes?.role === 'citation-occurrence')).toBe(true)

    const cited = graph.edges.filter((edge) => edge.type === 'cites')
    expect(cited.length).toBeGreaterThan(0)
    expect(cited.every((edge) => edge.resolution === 'external' && edge.rule?.startsWith('citation-'))).toBe(true)
    expect(cited).toEqual(expect.arrayContaining([
      expect.objectContaining({ resolution: 'external', rule: 'citation-doi', to: 'doi:10.5194/acp-19-3515-2019' }),
      expect.objectContaining({ resolution: 'external', rule: 'citation-doi', to: 'doi:10.1029/2002jd003186' }),
    ]))
    expect(graph.nodes.some((node) => node.id === 'doi:10.5194/acp-19-3515-2019' && node.type === 'external')).toBe(true)

    const unmatched = graph.diagnostics.filter((diagnostic) => diagnostic.code === 'citation_unmatched')
    expect(unmatched.length).toBeGreaterThan(0)
    expect(unmatched.every((diagnostic) => diagnostic.resolution === 'unresolved' && diagnostic.link?.kind === 'citation')).toBe(true)
    const missing = graph.diagnostics.filter((diagnostic) => diagnostic.code === 'citation_identifier_missing')
    expect(missing.length).toBeGreaterThan(0)
    expect(missing.every((diagnostic) => diagnostic.resolution === 'unresolved')).toBe(true)
    const pendingCodes = new Set((graph.pending_links ?? []).map((pending) => pending.code))
    expect(pendingCodes.has('citation_unmatched')).toBe(true)
    expect(pendingCodes.has('citation_identifier_missing')).toBe(true)
    for (const diagnostic of [...unmatched, ...missing]) {
      expect(graph.edges.some((edge) => edge.from === diagnostic.source_node && edge.target === diagnostic.link?.target)).toBe(false)
    }
  })

  it('gates ambiguous citations without publishing any semantic edge', async () => {
    const xml = `<doclang version="0.11">
      <text>Prior work (Smith, 2020) uses two identifiers.</text>
      <heading level="2">References</heading>
      <text>Smith, A.: Two identifiers for one work. 2020 https://doi.org/10.1000/one https://example.test/paper</text>
    </doclang>`
    const storage = new MemoryStorage()
    await storage.put('knowledge/amb/manifest.json', JSON.stringify({ id: 'amb', source: 'amb.md', ext: '.md', hash: 'h-amb', assets: [], doclang_key: 'knowledge/amb/doclang.dclg.xml' }))
    await storage.put('knowledge/amb/doclang.dclg.xml', xml)
    const graph = await materializeUnifiedKnowledgeGraph(storage, [{ id: 'amb', source: 'amb.md', ext: '.md', hash: 'h-amb', collections: ['g'], assets: [] }], { now: new Date('2026-01-01T00:00:00Z') })
    noGatedEdges(graph)
    expect(graph.edges.some((edge) => edge.type === 'cites')).toBe(false)
    const ambiguous = graph.diagnostics.filter((diagnostic) => diagnostic.code === 'ambiguous_citation')
    expect(ambiguous.length).toBeGreaterThan(0)
    expect(ambiguous.every((diagnostic) => diagnostic.resolution === 'ambiguous' && (diagnostic.candidates?.length ?? 0) > 1)).toBe(true)
    expect((graph.pending_links ?? []).some((pending) => pending.resolution === 'ambiguous' && pending.code === 'ambiguous_citation')).toBe(true)
  })

  it('distinguishes labelled display equations from inline math and gates unmatched labels', async () => {
    const graph = await materializeFixture('eq', 'phase3-equations.xml')
    noGatedEdges(graph)
    const labelled = graph.nodes.find((node) => node.type === 'formula' && node.attributes?.label === '1')
    expect(labelled).toMatchObject({ attributes: { display: true, inline: false, labelled: true } })
    expect(graph.nodes.some((node) => node.type === 'formula' && node.attributes?.display === false && node.attributes?.inline === true)).toBe(true)
    expect(graph.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'references', to: labelled!.id, resolution: 'resolved', rule: 'equation-label' }),
    ]))
    const missing = graph.diagnostics.find((diagnostic) => diagnostic.code === 'equation_label_not_found')
    expect(missing).toMatchObject({ resolution: 'unresolved', link: { kind: 'equation' } })
    expect(graph.edges.some((edge) => edge.type === 'references' && edge.target?.startsWith('equation:'))).toBe(false)
    expect((graph.pending_links ?? []).some((pending) => pending.code === 'equation_label_not_found')).toBe(true)
  })

  it('resolves unique numeric citations and gates unmatched or duplicate reference numbers', async () => {
    const graph = await materializeFixture('numeric', 'phase3b-numeric-citations.xml')
    noGatedEdges(graph)
    expect(graph.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'cites', to: 'arxiv:2603.09868', resolution: 'external', rule: 'citation-arxiv' }),
    ]))
    expect(graph.edges.filter((edge) => edge.type === 'cites' && edge.to === 'arxiv:2603.09868').length).toBeGreaterThanOrEqual(2)
    const ambiguous = graph.diagnostics.filter((diagnostic) => diagnostic.code === 'ambiguous_citation' && diagnostic.link?.label === '[47]')
    expect(ambiguous.length).toBeGreaterThan(0)
    for (const diagnostic of ambiguous) {
      expect(diagnostic.resolution).toBe('ambiguous')
      expect(diagnostic.candidates).toHaveLength(2)
      expect(new Set(diagnostic.candidates).size).toBe(2)
      expect(graph.edges.some((edge) => edge.from === diagnostic.source_node && edge.type === 'cites')).toBe(false)
    }
    const unmatched = graph.diagnostics.find((diagnostic) => diagnostic.code === 'citation_unmatched' && diagnostic.link?.label === '[31]')
    expect(unmatched).toMatchObject({ resolution: 'unresolved', link: { kind: 'citation', target: '[31]' } })
    expect(graph.edges.some((edge) => edge.from === unmatched?.source_node && edge.type === 'cites')).toBe(false)
    expect((graph.pending_links ?? []).some((pending) => pending.code === 'ambiguous_citation' && pending.resolution === 'ambiguous')).toBe(true)
    expect((graph.pending_links ?? []).some((pending) => pending.code === 'citation_unmatched' && pending.resolution === 'unresolved')).toBe(true)
  })

  it('extracts canonical DOI/arXiv targets from real reference URL and identifier variants', async () => {
    const graph = await materializeFixture('identifiers', 'phase3b-identifier-variants.xml')
    noGatedEdges(graph)
    const expected = [
      'doi:10.1109/lgrs.2009.2023605',
      'doi:10.1016/s1365-1609(97)00281-5',
      'arxiv:1612.03716',
      'arxiv:1604.01685',
      'arxiv:2010.11929',
      'arxiv:2102.12086',
      'arxiv:hep-th/0504110',
    ]
    const ids = graph.nodes.filter((node) => node.type === 'external').map((node) => node.id)
    expect(ids).toEqual(expect.arrayContaining(expected))
    const cited = graph.edges.filter((edge) => edge.type === 'cites' && edge.resolution === 'external')
    expect(cited).toEqual(expect.arrayContaining(expected.map((to) => expect.objectContaining({ to }))))
    expect(graph.nodes.some((node) => node.id.startsWith('external:'))).toBe(false)
  })

  it('defaults tables to compact attributes+summary and materializes rows/cells only when expanded is requested', async () => {
    const compact = await materializeFixture('tables', 'phase3-tables.xml')
    noGatedEdges(compact)
    expect(compact.nodes.some((node) => node.type === 'table_row' || node.type === 'table_cell')).toBe(false)
    const compactTables = compact.nodes.filter((node) => node.type === 'table')
    expect(compactTables.length).toBe(2)
    for (const table of compactTables) {
      expect(table.attributes?.projection).toBe('compact')
      expect(table.attributes?.rows).toBeGreaterThan(0)
      expect(table.attributes?.columns).toBeGreaterThan(0)
      expect(table.attributes?.summary).toMatchObject({ rows: table.attributes?.rows, columns: table.attributes?.columns })
      expect(table.attributes?.summary?.markers).toEqual(expect.arrayContaining(['ched', 'fcel']))
      expect(table.attributes?.summary?.cell_count).toBeGreaterThan(0)
      const data = table.attributes?.table_data as { rows?: Array<{ cells?: Array<{ marker?: string; text?: string }> }> } | undefined
      expect(data?.rows).toHaveLength(table.attributes?.rows)
      expect(data?.rows?.[0]?.cells?.some((cell) => cell.marker === 'ched' && typeof cell.text === 'string')).toBe(true)
      expect(data?.rows?.flatMap((row) => row.cells ?? []).length).toBe(table.attributes?.summary?.cell_count)
    }

    const expanded = await materializeFixture('tables', 'phase3-tables.xml', { tableProjection: 'expanded' })
    noGatedEdges(expanded)
    const tables = expanded.nodes.filter((node) => node.type === 'table')
    const rows = expanded.nodes.filter((node) => node.type === 'table_row')
    const cells = expanded.nodes.filter((node) => node.type === 'table_cell')
    expect(tables.length).toBe(2)
    expect(rows.length).toBe(29)
    expect(cells.length).toBe(196)
    expect(cells.some((cell) => cell.attributes?.marker === 'ched' && cell.attributes?.header === true)).toBe(true)
    expect(cells.some((cell) => cell.attributes?.marker === 'lcel' && cell.attributes?.continuation === true)).toBe(true)
    expect(cells.some((cell) => cell.attributes?.marker === 'srow')).toBe(true)
    const rowIds = new Set(rows.map((row) => row.id))
    for (const row of rows) expect(tables.some((table) => table.children?.includes(row.id))).toBe(true)
    for (const cell of cells) {
      expect(rowIds.has(cell.parent ?? '')).toBe(true)
      expect(cell.attributes?.row).toBeTypeOf('number')
      expect(cell.attributes?.column).toBeTypeOf('number')
    }
    for (const table of tables) {
      expect(table.attributes?.projection).toBe('expanded')
      expect(table.attributes?.rows).toBeGreaterThan(0)
      expect(table.attributes?.columns).toBeGreaterThan(0)
      expect(table.attributes?.summary?.cell_count).toBeGreaterThan(0)
      expect(table.attributes?.table_data).toBeUndefined()
    }

    const compactObservation = compact.observations.find((observation) => observation.adapter === 'doclang')
    const expandedObservation = expanded.observations.find((observation) => observation.adapter === 'doclang')
    expect(compactObservation?.fingerprint).toBeTruthy()
    expect(compactObservation?.fingerprint).not.toBe(expandedObservation?.fingerprint)
    const repeatedCompact = await materializeFixture('tables', 'phase3-tables.xml')
    expect(repeatedCompact.observations.find((observation) => observation.adapter === 'doclang')?.fingerprint).toBe(compactObservation?.fingerprint)

    // A consumer can materialize the same expanded view from compact storage without changing the stored graph.
    const projected = applyGraphTableProjection(compact, 'expanded')
    expect(projected).not.toBe(compact)
    expect(compact.nodes.some((node) => node.type === 'table_row' || node.type === 'table_cell')).toBe(false)
    const projectedRows = projected.nodes.filter((node) => node.type === 'table_row').map((node) => node.id).sort()
    const projectedCells = projected.nodes.filter((node) => node.type === 'table_cell').map((node) => node.id).sort()
    expect(projectedRows).toEqual(rows.map((row) => row.id).sort())
    expect(projectedCells).toEqual(cells.map((cell) => cell.id).sort())
    expect(projected.nodes.some((node) => node.type === 'table' && node.attributes?.table_data !== undefined)).toBe(false)
    expect(applyGraphTableProjection(projected, 'expanded')).toBe(projected)
  })

  it('lets a consumer switch projection modes on the same storage and drop expanded row/cell nodes', async () => {
    const storage = new MemoryStorage()
    const expanded = await materializeOnStorage(storage, 'switch', 'phase3-tables.xml', { tableProjection: 'expanded' })
    expect(expanded.nodes.some((node) => node.type === 'table_cell')).toBe(true)
    const compact = await materializeOnStorage(storage, 'switch', 'phase3-tables.xml', { tableProjection: 'compact' })
    expect(compact.nodes.some((node) => node.type === 'table_row' || node.type === 'table_cell')).toBe(false)
    expect(compact.nodes.filter((node) => node.type === 'table').every((table) => table.attributes?.projection === 'compact')).toBe(true)
    noGatedEdges(compact)
  })
})
