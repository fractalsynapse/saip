/** Phase 4/5 incremental materialization optimization (#506). */
import { describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { MemoryStorage } from '@saip/shared'
import { extractDocumentGraph } from '../src/lib/structure-extractor.js'
import { materializeUnifiedKnowledgeGraph } from '../src/lib/unified-graph-store.js'
import type { GraphDocumentEntry } from '../src/lib/collection-graph.js'

const DOCLANG = `<doclang version="0.11">
  <heading>Guide</heading>
  <text>Long guide body with <href uri="./other.md">Other</href>.</text>
</doclang>`

const entriesFor = (docs: Array<{ id: string; source: string; ext?: string }>): GraphDocumentEntry[] => docs.map((doc) => ({
  id: doc.id, source: doc.source, ext: doc.ext ?? (doc.source.endsWith('.md') ? '.md' : '.ts'), hash: `h-${doc.id}`, collections: ['g'], assets: [],
}))

async function putCode(storage: MemoryStorage, id: string, source: string, text: string, options: { parserVersion?: string } = {}) {
  const structure = extractDocumentGraph(text, '.ts')
  if (options.parserVersion) structure.parser_version = options.parserVersion
  await storage.put(`knowledge/${id}/manifest.json`, JSON.stringify({ id, source, ext: '.ts', hash: `h-${id}`, assets: [] }))
  await storage.put(`knowledge/${id}/structure.json`, JSON.stringify(structure))
}

async function putDoclang(storage: MemoryStorage, id: string, source: string, text: string) {
  const sha = createHash('sha256').update(text).digest('hex')
  await storage.put(`knowledge/${id}/manifest.json`, JSON.stringify({
    id, source, ext: '.md', hash: `h-${id}`, assets: [], doclang_key: `knowledge/${id}/doclang.dclg.xml`, doclang_version: '0.11', doclang_sha256: sha,
  }))
  await storage.put(`knowledge/${id}/doclang.dclg.xml`, text)
}

const collect = () => {
  const events: Array<{ adapter: string; documentId: string }> = []
  return { events, onAdapter: (event: { adapter: string; documentId: string }) => events.push(event) }
}

describe('incremental unified graph adapter reuse (#506)', () => {
  it('skips both adapters for unchanged documents while validating stored DocLang against the manifest', async () => {
    const storage = new MemoryStorage()
    await putCode(storage, 'a', 'src/a.ts', 'export function a() { return 1 }\n')
    await putCode(storage, 'b', 'src/b.ts', 'export function b() { return 2 }\n')
    await putDoclang(storage, 'd', 'docs/d.md', DOCLANG)
    const entries = entriesFor([{ id: 'a', source: 'src/a.ts' }, { id: 'b', source: 'src/b.ts' }, { id: 'd', source: 'docs/d.md' }])
    const firstEvents = collect()
    const first = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z'), onAdapter: firstEvents.onAdapter } as any)
    expect(firstEvents.events.map((event) => `${event.adapter}:${event.documentId}`).sort()).toEqual(['code-ast:a', 'code-ast:b', 'doclang:d'])
    const getSpy = vi.spyOn(storage, 'get')
    const secondEvents = collect()
    const second = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-02T00:00:00Z'), onAdapter: secondEvents.onAdapter } as any)
    expect(secondEvents.events).toEqual([])
    expect(getSpy.mock.calls.some(([key]) => String(key).endsWith('/doclang.dclg.xml'))).toBe(true)
    expect(second.snapshot_id).toBe(first.snapshot_id)
    expect(second.observations.map((observation) => [observation.document_id, observation.observed_at])).toEqual(
      first.observations.map((observation) => [observation.document_id, observation.observed_at]),
    )
    getSpy.mockRestore()
  })

  it('re-adapts only added, changed, removed and parser-version-changed documents', async () => {
    const storage = new MemoryStorage()
    await putCode(storage, 'a', 'src/a.ts', 'export function a() { return 1 }\n')
    await putCode(storage, 'b', 'src/b.ts', 'export function b() { return 2 }\n')
    const ab = entriesFor([{ id: 'a', source: 'src/a.ts' }, { id: 'b', source: 'src/b.ts' }])
    await materializeUnifiedKnowledgeGraph(storage, ab, { now: new Date('2026-01-01T00:00:00Z') })

    await putCode(storage, 'c', 'src/c.ts', 'export function c() { return 3 }\n')
    const abc = entriesFor([{ id: 'a', source: 'src/a.ts' }, { id: 'b', source: 'src/b.ts' }, { id: 'c', source: 'src/c.ts' }])
    const added = collect()
    await materializeUnifiedKnowledgeGraph(storage, abc, { now: new Date('2026-01-02T00:00:00Z'), onAdapter: added.onAdapter } as any)
    expect(added.events.map((event) => `${event.adapter}:${event.documentId}`)).toEqual(['code-ast:c'])

    await putCode(storage, 'b', 'src/b.ts', 'export function b2() { return 22 }\n')
    const changed = collect()
    await materializeUnifiedKnowledgeGraph(storage, abc, { now: new Date('2026-01-03T00:00:00Z'), onAdapter: changed.onAdapter } as any)
    expect(changed.events.map((event) => `${event.adapter}:${event.documentId}`)).toEqual(['code-ast:b'])

    await putCode(storage, 'b', 'src/b.ts', 'export function b2() { return 22 }\n', { parserVersion: 'tree-sitter-test@9.9.9' })
    const parserChanged = collect()
    await materializeUnifiedKnowledgeGraph(storage, abc, { now: new Date('2026-01-04T00:00:00Z'), onAdapter: parserChanged.onAdapter } as any)
    expect(parserChanged.events.map((event) => `${event.adapter}:${event.documentId}`)).toEqual(['code-ast:b'])

    const removed = collect()
    const afterRemoval = await materializeUnifiedKnowledgeGraph(storage, ab, { now: new Date('2026-01-05T00:00:00Z'), onAdapter: removed.onAdapter } as any)
    expect(removed.events).toEqual([])
    expect(afterRemoval.tombstones).toEqual(expect.arrayContaining([
      expect.objectContaining({ entity_type: 'document', document_id: 'c', reason: 'document_removed' }),
      expect.objectContaining({ entity_type: 'observation', document_id: 'c', reason: 'observation_removed' }),
    ]))
  })

  it('re-adapts a changed DocLang document when its manifest fingerprint changes', async () => {
    const storage = new MemoryStorage()
    await putDoclang(storage, 'd', 'docs/d.md', DOCLANG)
    const entries = entriesFor([{ id: 'd', source: 'docs/d.md' }])
    await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    const changedText = DOCLANG.replace('Long guide body', 'Changed guide body')
    await putDoclang(storage, 'd', 'docs/d.md', changedText)
    const events = collect()
    const changed = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-02T00:00:00Z'), onAdapter: events.onAdapter } as any)
    expect(events.events.map((event) => `${event.adapter}:${event.documentId}`)).toEqual(['doclang:d'])
    expect(changed.observations[0].content_hash).toBe(createHash('sha256').update(changedText).digest('hex'))
  })

  it('produces a byte-identical graph to the forced full re-adaptation path', async () => {
    const storage = new MemoryStorage()
    await putCode(storage, 'a', 'src/a.ts', "import { b } from './b.js'\nexport function a() { return b() }\n")
    await putCode(storage, 'b', 'src/b.ts', 'export function b() { return 2 }\n')
    await putDoclang(storage, 'd', 'docs/d.md', DOCLANG)
    await putCode(storage, 'e', 'src/e.ts', 'export function e() { return 5 }\n')
    const eSha = createHash('sha256').update(DOCLANG).digest('hex')
    await storage.put('knowledge/e/manifest.json', JSON.stringify({ id: 'e', source: 'src/e.ts', ext: '.ts', hash: 'h-e', assets: [], doclang_key: 'knowledge/e/doclang.dclg.xml', doclang_version: '0.11', doclang_sha256: eSha }))
    await storage.put('knowledge/e/doclang.dclg.xml', DOCLANG)
    const entries = entriesFor([{ id: 'a', source: 'src/a.ts' }, { id: 'b', source: 'src/b.ts' }, { id: 'd', source: 'docs/d.md' }, { id: 'e', source: 'src/e.ts' }])
    await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    await putCode(storage, 'b', 'src/b.ts', 'export function b2() { return 22 }\n')
    await putCode(storage, 'c', 'src/c.ts', 'export function c() { return 3 }\n')
    const nextEntries = entriesFor([{ id: 'a', source: 'src/a.ts' }, { id: 'b', source: 'src/b.ts' }, { id: 'c', source: 'src/c.ts' }, { id: 'd', source: 'docs/d.md' }, { id: 'e', source: 'src/e.ts' }])
    const prior = await storage.get('graph/unified/current.json')
    const now = new Date('2026-01-02T00:00:00Z')
    const incremental = await materializeUnifiedKnowledgeGraph(storage, nextEntries, { now, snapshot: false })
    await storage.put('graph/unified/current.json', prior!)
    const full = await materializeUnifiedKnowledgeGraph(storage, nextEntries, { now, snapshot: false, reuse: false } as any)
    expect(JSON.stringify(incremental)).toBe(JSON.stringify(full))
  })
  it('re-adapts a changed DocLang artifact under an unchanged manifest hash and matches forced full adaptation', async () => {
    const storage = new MemoryStorage()
    await putDoclang(storage, 'd', 'docs/d.md', DOCLANG)
    const entries = entriesFor([{ id: 'd', source: 'docs/d.md' }])
    await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    const prior = await storage.get('graph/unified/current.json')
    const changedText = DOCLANG.replace('Long guide body', 'Changed guide body')
    await storage.put('knowledge/d/doclang.dclg.xml', changedText)
    const events = collect()
    const now = new Date('2026-01-02T00:00:00Z')
    const incremental = await materializeUnifiedKnowledgeGraph(storage, entries, { now, snapshot: false, onAdapter: events.onAdapter } as any)
    expect(events.events.map((event) => `${event.adapter}:${event.documentId}`)).toEqual(['doclang:d'])
    expect(incremental.observations[0].content_hash).toBe(createHash('sha256').update(changedText).digest('hex'))
    await storage.put('graph/unified/current.json', prior!)
    const full = await materializeUnifiedKnowledgeGraph(storage, entries, { now, snapshot: false, reuse: false } as any)
    expect(JSON.stringify(incremental)).toBe(JSON.stringify(full))
  })

  it('re-adapts when manifest doclang_sha256/version disagree with an unchanged artifact and matches forced full adaptation', async () => {
    const storage = new MemoryStorage()
    await putDoclang(storage, 'd', 'docs/d.md', DOCLANG)
    const entries = entriesFor([{ id: 'd', source: 'docs/d.md' }])
    await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    const prior = await storage.get('graph/unified/current.json')
    const manifest = JSON.parse((await storage.get('knowledge/d/manifest.json'))!)
    manifest.doclang_sha256 = 'f'.repeat(64)
    manifest.doclang_version = '9.9'
    await storage.put('knowledge/d/manifest.json', JSON.stringify(manifest))
    const events = collect()
    const now = new Date('2026-01-02T00:00:00Z')
    const incremental = await materializeUnifiedKnowledgeGraph(storage, entries, { now, snapshot: false, onAdapter: events.onAdapter } as any)
    expect(events.events.map((event) => `${event.adapter}:${event.documentId}`)).toEqual(['doclang:d'])
    await storage.put('graph/unified/current.json', prior!)
    const full = await materializeUnifiedKnowledgeGraph(storage, entries, { now, snapshot: false, reuse: false } as any)
    expect(JSON.stringify(incremental)).toBe(JSON.stringify(full))
  })

})
