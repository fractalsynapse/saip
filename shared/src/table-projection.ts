/**
 * Consumer-driven table projection (#559).
 *
 * Compact materialization retains enough per-cell data on the table node for a
 * consumer to reconstruct table_row/table_cell nodes and containment edges in
 * memory. The stored graph stays compact; expansion never mutates the stored
 * graph and is idempotent for tables that already have row children.
 */
import { createHash } from 'node:crypto'
import type { KnowledgeGraph, KnowledgeGraphEdge, KnowledgeGraphNode } from './knowledge-graph.js'

export type TableProjection = 'compact' | 'expanded'

export interface CompactTableCell {
  marker: string
  text: string
  char_range: [number, number]
}

export interface CompactTableRow {
  char_range: [number, number]
  cells: CompactTableCell[]
}

/** Compact data retained on a compact table node; `attributes.rows/columns` remain authoritative counts. */
export interface CompactTableData {
  rows: CompactTableRow[]
}

export function isTableProjection(value: unknown): value is TableProjection {
  return value === 'compact' || value === 'expanded'
}

function stableLocal(prefix: string, key: string): string {
  return `${prefix}-${createHash('sha256').update(key).digest('hex').slice(0, 16)}`
}

function stableEdgeIdFor(from: string, to: string, type: string): string {
  return stableLocal('edge', `${from}|${type}|${to}||`)
}

function tableLocalId(table: KnowledgeGraphNode): string {
  const prefix = `node:${table.doc_id}:`
  return table.id.startsWith(prefix) ? table.id.slice(prefix.length) : table.id
}

function cellAttributes(marker: string, row: number, column: number, text: string) {
  return {
    marker, row, column,
    header: marker === 'ched' || marker === 'rhed',
    ...(text ? { text } : {}),
    ...(marker === 'lcel' || marker === 'ucel' ? { continuation: true } : {}),
    ...(marker === 'ecel' ? { empty: true } : {}),
  }
}

/**
 * Return a graph view with compact tables expanded on demand. `compact`
 * returns the input untouched; `expanded` clones the graph arrays and table
 * nodes, appends deterministic row/cell nodes and contains edges, and removes
 * `table_data` from the projected table node (rows/cells now carry it).
 */
export function applyGraphTableProjection(graph: KnowledgeGraph, projection: TableProjection): KnowledgeGraph {
  if (projection !== 'expanded') return graph
  const nodes: KnowledgeGraphNode[] = [...graph.nodes]
  const edges: KnowledgeGraphEdge[] = [...graph.edges]
  const existingRowParents = new Set(
    graph.nodes.filter((node) => node.type === 'table_row' && typeof node.parent === 'string').map((node) => node.parent!),
  )
  let addedNodes = 0
  let addedEdges = 0

  for (let index = 0; index < graph.nodes.length; index += 1) {
    const table = graph.nodes[index]
    if (table.type !== 'table' || existingRowParents.has(table.id)) continue
    const data = table.attributes?.table_data as CompactTableData | undefined
    if (!data || !Array.isArray(data.rows) || data.rows.length === 0) continue

    const local = tableLocalId(table)
    const observationIds = [...(table.observation_ids ?? [])]
    const rowIds: string[] = []
    const projectedRows: KnowledgeGraphNode[] = []
    const projectedCells: KnowledgeGraphNode[] = []
    const projectedEdges: KnowledgeGraphEdge[] = []

    data.rows.forEach((rowInfo, rowIndex) => {
      const rowLocal = stableLocal('table_row', `table-row:${local}:${rowIndex}`)
      const rowId = `node:${table.doc_id}:${rowLocal}`
      rowIds.push(rowId)
      const cellIds: string[] = []
      const cellNodes: KnowledgeGraphNode[] = []
      rowInfo.cells.forEach((cellInfo, columnIndex) => {
        const cellLocal = stableLocal('table_cell', `table-cell:${local}:${rowIndex}:${columnIndex}:${cellInfo.marker}`)
        const cellId = `node:${table.doc_id}:${cellLocal}`
        cellIds.push(cellId)
        cellNodes.push({
          id: cellId,
          type: 'table_cell',
          title: cellInfo.text.slice(0, 160) || `${cellInfo.marker} r${rowIndex + 1}c${columnIndex + 1}`,
          doc_id: table.doc_id,
          source: table.source,
          ...(table.ext ? { ext: table.ext } : {}),
          char_range: cellInfo.char_range,
          parent: rowId,
          children: [],
          attributes: cellAttributes(cellInfo.marker, rowIndex, columnIndex, cellInfo.text),
          observation_ids: observationIds,
        })
        projectedEdges.push({
          id: stableEdgeIdFor(rowId, cellId, 'contains'),
          from: rowId, to: cellId, type: 'contains', source: table.source,
          observation_ids: observationIds,
        })
      })
      projectedRows.push({
        id: rowId,
        type: 'table_row',
        title: `Row ${rowIndex + 1}`,
        doc_id: table.doc_id,
        source: table.source,
        ...(table.ext ? { ext: table.ext } : {}),
        char_range: rowInfo.char_range,
        parent: table.id,
        children: cellIds,
        attributes: { row: rowIndex, columns: rowInfo.cells.length },
        observation_ids: observationIds,
      })
      projectedCells.push(...cellNodes)
      projectedEdges.push({
        id: stableEdgeIdFor(table.id, rowId, 'contains'),
        from: table.id, to: rowId, type: 'contains', source: table.source,
        observation_ids: observationIds,
      })
    })

    const attributes: Record<string, unknown> = { ...(table.attributes ?? {}), projection: 'expanded' }
    delete attributes.table_data
    nodes[index] = {
      ...table,
      children: [...(table.children ?? []), ...rowIds],
      attributes,
    }
    nodes.push(...projectedRows, ...projectedCells)
    edges.push(...projectedEdges)
    addedNodes += projectedRows.length + projectedCells.length
    addedEdges += projectedEdges.length
  }

  if (addedNodes === 0) return graph
  return {
    ...graph,
    nodes,
    edges,
    summary: { ...graph.summary, nodes: graph.summary.nodes + addedNodes, edges: graph.summary.edges + addedEdges },
  }
}
