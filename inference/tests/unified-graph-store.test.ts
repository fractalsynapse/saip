/** Phase 4 incremental, temporal unified-graph materialization (#506). */
import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '@saip/shared'
import { extractDocumentGraph } from '../src/lib/structure-extractor.js'
import {
  listUnifiedGraphSnapshots, materializeUnifiedKnowledgeGraph, readUnifiedGraphSnapshot,
  readUnifiedKnowledgeGraph, UNIFIED_GRAPH_CURRENT_KEY,
} from '../src/lib/unified-graph-store.js'
import type { GraphDocumentEntry } from '../src/lib/collection-graph.js'

const entriesFor = (docs: Array<{ id: string; source: string }>): GraphDocumentEntry[] => docs.map((doc) => ({ id: doc.id, source: doc.source, ext: '.ts', hash: `h-${doc.id}`, collections: ['g'], assets: [] }))

async function putCode(storage: MemoryStorage, id: string, source: string, text: string, options: { parserVersion?: string } = {}) {
  const structure = extractDocumentGraph(text, '.ts')
  if (options.parserVersion) structure.parser_version = options.parserVersion
  await storage.put(`knowledge/${id}/manifest.json`, JSON.stringify({ id, source, ext: '.ts', hash: `h-${id}`, assets: [] }))
  await storage.put(`knowledge/${id}/structure.json`, JSON.stringify(structure))
}

describe('incremental unified knowledge-graph materialization (#506)', () => {
  it('materializes observations with content hash and parser version, and re-resolves pending links when a target arrives', async () => {
    const storage = new MemoryStorage()
    await putCode(storage, 'a', 'src/a.ts', "import { run } from './b.js'\nexport function caller() { return run() }\n")
    const first = await materializeUnifiedKnowledgeGraph(storage, entriesFor([{ id: 'a', source: 'src/a.ts' }]), { now: new Date('2026-01-01T00:00:00Z') })
    const firstSnapshot = first.snapshot_id
    expect(firstSnapshot).toMatch(/^snap:/)
    expect(await storage.get(UNIFIED_GRAPH_CURRENT_KEY)).toContain(firstSnapshot!)
    expect(first.summary).toMatchObject({ documents: 1, ast_observations: 1 })
    const observation = first.observations[0]
    expect(observation.content_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(observation.parser_version).toContain('tree-sitter')
    expect(observation.observed_at).toBe('2026-01-01T00:00:00.000Z')
    expect(first.pending_links).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'module_not_found', document_id: 'a' }),
      expect.objectContaining({ code: 'call_target_not_found', document_id: 'a' }),
    ]))
    expect(first.edges.some((edge) => edge.to === 'doc:b')).toBe(false)

    await putCode(storage, 'b', 'src/b.ts', 'export function run() { return 1 }\n')
    const second = await materializeUnifiedKnowledgeGraph(storage, entriesFor([{ id: 'a', source: 'src/a.ts' }, { id: 'b', source: 'src/b.ts' }]), { now: new Date('2026-01-02T00:00:00Z') })
    expect(second.pending_links).toHaveLength(0)
    expect(second.re_resolved_links).toEqual(expect.arrayContaining([
      expect.objectContaining({ document_id: 'a', code: 'module_not_found', resolved_to: expect.stringMatching(/^(?:doc:b|node:b:sym-)/) }),
      expect.objectContaining({ document_id: 'a', code: 'call_target_not_found', resolved_to: expect.stringMatching(/^(?:doc:b|node:b:)/) }),
    ]))
    expect(second.edges.some((edge) => edge.type === 'imports' && edge.to === 'doc:b')).toBe(true)
    expect(second.diagnostics.some((diagnostic) => diagnostic.code === 'module_not_found')).toBe(false)
    expect(second.previous_snapshot_id).toBe(firstSnapshot)
    expect(second.snapshot_id).not.toBe(firstSnapshot)
    // Unchanged observation keeps its original timestamp; the old snapshot is immutable.
    expect(second.observations.find((o) => o.document_id === 'a')?.observed_at).toBe('2026-01-01T00:00:00.000Z')
    const prior = await readUnifiedGraphSnapshot(storage, firstSnapshot!)
    expect(prior?.pending_links).toHaveLength(2)
    expect(prior?.pending_links.map((link) => link.code).sort()).toEqual(['call_target_not_found', 'module_not_found'])
    expect(prior?.nodes.some((node) => node.id === 'doc:b')).toBe(false)
    expect((await listUnifiedGraphSnapshots(storage)).map((snapshot) => snapshot.id)).toEqual(expect.arrayContaining([firstSnapshot, second.snapshot_id]))
  })

  it('reuses unchanged observations and snapshots when content is unchanged', async () => {
    const storage = new MemoryStorage()
    await putCode(storage, 'a', 'src/a.ts', 'export function run() { return 1 }\n')
    const entries = entriesFor([{ id: 'a', source: 'src/a.ts' }])
    const first = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    const second = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-03T00:00:00Z') })
    expect(second.snapshot_id).toBe(first.snapshot_id)
    expect(second.observations[0].observed_at).toBe(first.observations[0].observed_at)
    expect(second.tombstones).toHaveLength(0)
    expect((await listUnifiedGraphSnapshots(storage)).filter((snapshot) => snapshot.id === first.snapshot_id)).toHaveLength(1)
  })

  it('retires removed symbols and documents as tombstones', async () => {
    const storage = new MemoryStorage()
    await putCode(storage, 'a', 'src/a.ts', 'export function caller() { return 1 }\n')
    await putCode(storage, 'b', 'src/b.ts', 'export function run() { return 1 }\n')
    const entries = entriesFor([{ id: 'a', source: 'src/a.ts' }, { id: 'b', source: 'src/b.ts' }])
    const first = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    const oldRun = first.nodes.find((node) => node.type === 'function' && node.title === 'run')!
    await putCode(storage, 'b', 'src/b.ts', 'export function replacement() { return 2 }\n')
    const changed = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-02T00:00:00Z') })
    expect(changed.nodes.some((node) => node.id === oldRun.id)).toBe(false)
    expect(changed.tombstones).toEqual(expect.arrayContaining([
      expect.objectContaining({ entity_type: 'symbol', entity_id: oldRun.id, reason: 'symbol_removed', document_id: 'b' }),
      expect.objectContaining({ entity_type: 'observation', document_id: 'b', reason: 'observation_replaced' }),
    ]))
    expect(changed.nodes.some((node) => node.type === 'function' && node.title === 'replacement')).toBe(true)

    const removed = await materializeUnifiedKnowledgeGraph(storage, entriesFor([{ id: 'a', source: 'src/a.ts' }]), { now: new Date('2026-01-03T00:00:00Z') })
    expect(removed.nodes.some((node) => node.id === 'doc:b')).toBe(false)
    expect(removed.tombstones).toEqual(expect.arrayContaining([
      expect.objectContaining({ entity_type: 'document', entity_id: 'doc:b', document_id: 'b', reason: 'document_removed' }),
      expect.objectContaining({ entity_type: 'observation', document_id: 'b', reason: 'observation_removed' }),
      expect.objectContaining({ entity_type: 'symbol', document_id: 'b', reason: 'symbol_removed' }),
    ]))
  })

  it('retires an observation when its parser version changes', async () => {
    const storage = new MemoryStorage()
    await putCode(storage, 'a', 'src/a.ts', 'export function run() { return 1 }\n')
    const entries = entriesFor([{ id: 'a', source: 'src/a.ts' }])
    const first = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    await putCode(storage, 'a', 'src/a.ts', 'export function run() { return 1 }\n', { parserVersion: 'tree-sitter-test@9.9.9' })
    const updated = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-02T00:00:00Z') })
    expect(updated.observations[0].parser_version).toBe('tree-sitter-test@9.9.9')
    expect(updated.observations[0].id).not.toBe(first.observations[0].id)
    expect(updated.tombstones).toEqual(expect.arrayContaining([expect.objectContaining({ entity_type: 'observation', reason: 'observation_replaced', document_id: 'a' })]))
  })
})
