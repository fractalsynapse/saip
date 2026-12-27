import { describe, expect, it } from 'vitest'
import { applyGraphTableProjection, type KnowledgeGraph } from '../src/index.js'

function compactGraph(): KnowledgeGraph {
  const observationIds = ['obs:doc1:doclang']
  const table = {
    id: 'node:doc1:table-abc',
    type: 'table' as const,
    title: 'Table 1',
    doc_id: 'doc1',
    source: 'docs/doc1.pdf',
    char_range: [10, 80] as [number, number],
    parent: 'node:doc1:heading-1',
    children: [],
    attributes: {
      rows: 2, columns: 2, projection: 'compact',
      table_data: {
        rows: [
          { char_range: [10, 30] as [number, number], cells: [
            { marker: 'ched', text: 'A', char_range: [10, 18] as [number, number] },
            { marker: 'ched', text: 'B', char_range: [18, 30] as [number, number] },
          ] },
          { char_range: [30, 60] as [number, number], cells: [
            { marker: 'fcel', text: '1', char_range: [30, 40] as [number, number] },
            { marker: 'fcel', text: '2', char_range: [40, 60] as [number, number] },
          ] },
        ],
      },
    },
    observation_ids: observationIds,
  }
  return {
    version: '3.0', id_scheme: 'stable-v3', kind: 'unified', collections: ['train'],
    generated_at: '2026-01-01T00:00:00.000Z', snapshot_id: 'snap:compact', summary: {
      collections: 1, documents: 1, observations: 1, doclang_observations: 1, ast_observations: 0,
      nodes: 1, edges: 0, assets: 0, diagnostics: 0,
    },
    nodes: [table], edges: [], observations: [], diagnostics: [], pending_links: [], re_resolved_links: [], tombstones: [],
  }
}

describe('consumer-driven table projection (#559)', () => {
  it('returns compact graphs untouched and expands rows/cells only in memory', () => {
    const compact = compactGraph()
    expect(applyGraphTableProjection(compact, 'compact')).toBe(compact)
    const expanded = applyGraphTableProjection(compact, 'expanded')
    expect(expanded).not.toBe(compact)
    expect(compact.nodes).toHaveLength(1)
    expect(compact.nodes[0]?.attributes?.table_data).toBeDefined()
    expect(expanded.nodes.some((node) => node.type === 'table' && node.attributes?.table_data !== undefined)).toBe(false)

    const table = expanded.nodes.find((node) => node.type === 'table')!
    expect(table.children).toHaveLength(2)
    expect(table.attributes?.projection).toBe('expanded')
    const rows = expanded.nodes.filter((node) => node.type === 'table_row')
    const cells = expanded.nodes.filter((node) => node.type === 'table_cell')
    expect(rows).toHaveLength(2)
    expect(cells).toHaveLength(4)
    expect(rows.map((row) => row.id)).toEqual(table.children)
    expect(rows.every((row) => row.parent === table.id && row.observation_ids[0] === 'obs:doc1:doclang')).toBe(true)
    expect(cells.every((cell) => rows.some((row) => row.id === cell.parent))).toBe(true)
    expect(cells.find((cell) => cell.attributes?.text === '2')).toMatchObject({
      attributes: { marker: 'fcel', row: 1, column: 1, header: false },
      char_range: [40, 60],
    })

    const contains = expanded.edges.filter((edge) => edge.type === 'contains')
    expect(contains).toHaveLength(6)
    const tableEdges = contains.filter((edge) => edge.from === table.id)
    const cellEdges = contains.filter((edge) => rows.some((row) => row.id === edge.from))
    expect(tableEdges.map((edge) => edge.to).sort()).toEqual(rows.map((row) => row.id).sort())
    expect(cellEdges).toHaveLength(4)
    expect(expanded.summary).toMatchObject({ nodes: 7, edges: 6 })
  })

  it('supports traversal and export of the expanded view without mutating storage state', () => {
    const compact = compactGraph()
    const before = JSON.stringify(compact)
    const expanded = applyGraphTableProjection(compact, 'expanded')
    const nodeMap = new Map(expanded.nodes.map((node) => [node.id, node]))
    const table = expanded.nodes.find((node) => node.type === 'table')!
    const traversed = (table.children ?? []).map((rowId) => {
      const row = nodeMap.get(rowId)!
      return (row.children ?? []).map((cellId) => nodeMap.get(cellId)?.attributes?.text)
    })
    expect(traversed).toEqual([['A', 'B'], ['1', '2']])

    const exported = JSON.parse(JSON.stringify(expanded)) as KnowledgeGraph
    expect(exported.nodes.some((node) => node.type === 'table_cell')).toBe(true)
    expect(exported.edges.some((edge) => edge.type === 'contains' && edge.to.startsWith('node:doc1:table_cell-'))).toBe(true)
    expect(JSON.stringify(compact)).toBe(before)
    expect(applyGraphTableProjection(expanded, 'expanded')).toBe(expanded)
  })

  it('leaves tables without retained compact data unchanged', () => {
    const compact = compactGraph()
    const table = compact.nodes[0]!
    const withoutData = { ...compact, nodes: [{ ...table, attributes: { rows: 2, columns: 2 } }] }
    expect(applyGraphTableProjection(withoutData, 'expanded')).toBe(withoutData)
  })
})
