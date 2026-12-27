/** Phase 7 resolver and parse-recovery regressions (#569). */
import { describe, expect, it } from 'vitest'
import { MemoryStorage, type KnowledgeGraph } from '@saip/shared'
import { extractCodeStructure } from '../src/lib/code-structure-extractor.js'
import { extractDocumentGraph } from '../src/lib/structure-extractor.js'
import { materializeUnifiedKnowledgeGraph } from '../src/lib/unified-graph-store.js'
import type { GraphDocumentEntry } from '../src/lib/collection-graph.js'

function extensionOf(source: string): string {
  return source.slice(source.lastIndexOf('.'))
}

async function putCode(storage: MemoryStorage, id: string, source: string, text: string): Promise<GraphDocumentEntry> {
  const ext = extensionOf(source)
  await storage.put(`knowledge/${id}/manifest.json`, JSON.stringify({ id, source, ext, hash: `h-${id}`, assets: [] }))
  await storage.put(`knowledge/${id}/structure.json`, JSON.stringify(extractDocumentGraph(text, ext)))
  return { id, source, ext, hash: `h-${id}`, collections: ['g'], assets: [] }
}

function noGatedEdges(graph: KnowledgeGraph) {
  for (const edge of graph.edges) {
    if (edge.type === 'contains' || edge.type === 'asset') continue
    if (edge.resolution === 'declared' && edge.rule === undefined) continue
    expect(['resolved', 'external'], `published semantic edge ${edge.id} has ${edge.resolution}`).toContain(edge.resolution)
  }
}

function callEdge(graph: KnowledgeGraph, source: string, target: string) {
  return graph.edges.find((edge) => edge.type === 'calls' && edge.source === source && edge.target === target)
}

describe('Phase 7 callable-member receiver returns and overloads', () => {
  it('resolves q.drainAll through a local harness() returning an object whose property is an interface-returning call', async () => {
    const storage = new MemoryStorage()
    const entries = [
      await putCode(storage, 'queue', 'src/queue.ts', [
        'export interface EnrichQueue {',
        '  start: () => void',
        '  drainAll: (limit?: number) => { started: boolean; alreadyRunning: boolean }',
        '}',
        'export function createEnrichQueue(): EnrichQueue { return { start: () => undefined, drainAll: () => ({ started: true, alreadyRunning: false }) } }',
      ].join('\n')),
      await putCode(storage, 'use', 'src/use.test.ts', [
        "import { createEnrichQueue } from './queue.js'",
        'function harness() {',
        '  const calls: string[] = []',
        '  return { q: createEnrichQueue(), calls }',
        '}',
        'export function run() {',
        '  const { q } = harness()',
        '  return q.drainAll()',
        '}',
      ].join('\n')),
    ]
    const graph = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    noGatedEdges(graph)
    const drainAll = graph.nodes.find((node) => node.doc_id === 'queue' && node.title === 'drainAll' && node.type === 'method')
    expect(drainAll).toBeTruthy()
    const edge = graph.edges.find((candidate) => candidate.type === 'calls' && candidate.source === 'src/use.test.ts' && candidate.target === 'drainAll' && candidate.symbol === 'drainAll')
    expect(edge).toMatchObject({ resolution: 'resolved', to: drainAll!.id, rule: 'call-variable-return-type' })
    expect(graph.diagnostics.filter((diagnostic) => diagnostic.source === 'src/use.test.ts' && diagnostic.link?.kind === 'call' && diagnostic.link?.target === 'drainAll')).toEqual([])
  })

  it('treats interface method overload signatures as one callable member target', async () => {
    const storage = new MemoryStorage()
    const entries = [
      await putCode(storage, 'store', 'src/store.ts', [
        'export interface DomainLike {',
        '  table(name: string): string',
        '  table(name: string, opts: number): string',
        '}',
      ].join('\n')),
      await putCode(storage, 'index', 'src/index.ts', [
        'export interface LocalPaper {',
        '  title: string',
        '  abstract?: string',
        '}',
        'export function use(domain: import(\'./store.ts\').DomainLike) {',
        "  return domain.table('chapters')",
        '}',
      ].join('\n')),
    ]
    const graph = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    noGatedEdges(graph)
    expect(graph.diagnostics.filter((diagnostic) => diagnostic.document_id === 'index' && diagnostic.code === 'ast_syntax_error')).toEqual([])
    const tables = graph.nodes.filter((node) => node.doc_id === 'store' && node.title === 'table' && node.type === 'method')
    expect(tables.length).toBeGreaterThanOrEqual(2)
    const edge = callEdge(graph, 'src/index.ts', 'table')
    expect(edge).toMatchObject({ resolution: 'resolved', rule: 'call-variable-type', to: tables[0].id })
    expect(graph.pending_links?.some((pending) => pending.source === 'src/index.ts' && pending.target === 'table')).not.toBe(true)
  })
})

describe('Phase 7 residual ast_syntax_error recovery', () => {
  it('parses reserved-word interface properties without hiding the surrounding interface members', () => {
    const source = [
      'export interface Paper {',
      '  title: string',
      '  abstract?: string',
      '  sections: string[]',
      '}',
      'export interface ArxivPaper {',
      '  id: string',
      '  abstract: string',
      '  authors: string[]',
      '}',
    ].join('\n')
    const result = extractCodeStructure(source, '.ts')
    expect(result.diagnostics).toMatchObject({ has_error: false, error_nodes: 0 })
    expect(result.symbols.map((symbol) => symbol.name)).toEqual(expect.arrayContaining(['Paper', 'ArxivPaper']))
    expect(result.members.filter((member) => member.name === 'abstract').length).toBe(2)
    expect(result.members.map((member) => member.name)).toEqual(expect.arrayContaining(['title', 'sections', 'authors']))
  })

  it('parses shell-style # header comments in JavaScript and keeps declarations', () => {
    const source = [
      '#!/usr/bin/env node',
      '# Probe header written with shell comments.',
      '# Second header line.',
      'export function measure() { return 1 }',
      'export const value = measure()',
    ].join('\n')
    const result = extractCodeStructure(source, '.mjs')
    expect(result.diagnostics).toMatchObject({ has_error: false, error_nodes: 0 })
    expect(result.symbols.map((symbol) => symbol.name)).toEqual(expect.arrayContaining(['measure', 'value']))
  })

  it('parses shell test redirection without hiding shell functions', () => {
    const source = [
      '#!/usr/bin/env bash',
      'need_key() {',
      '  if [ -z "${KEY:-}" ] && [ ! -f /marker 2>/dev/null ]; then',
      '    echo missing >&2',
      '    exit 1',
      '  fi',
      '}',
      'need_key',
    ].join('\n')
    const result = extractCodeStructure(source, '.sh')
    expect(result.diagnostics).toMatchObject({ has_error: false, error_nodes: 0 })
    expect(result.symbols.map((symbol) => symbol.name)).toContain('need_key')
  })
})
