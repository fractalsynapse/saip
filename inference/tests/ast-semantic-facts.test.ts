/** Phase 7 AST semantic facts: calls and type references (#506). */
import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '@saip/shared'
import { extractCodeStructure } from '../src/lib/code-structure-extractor.js'
import { extractDocumentGraph } from '../src/lib/structure-extractor.js'
import { materializeUnifiedKnowledgeGraph } from '../src/lib/unified-graph-store.js'
import type { GraphDocumentEntry } from '../src/lib/collection-graph.js'

async function putCode(storage: MemoryStorage, id: string, source: string, text: string, ext = '.ts') {
  await storage.put(`knowledge/${id}/manifest.json`, JSON.stringify({ id, source, ext, hash: `h-${id}`, assets: [] }))
  await storage.put(`knowledge/${id}/structure.json`, JSON.stringify(extractDocumentGraph(text, ext)))
  return { id, source, ext, hash: `h-${id}`, collections: ['g'], assets: [] } as GraphDocumentEntry
}

describe('tree-sitter semantic facts (#506)', () => {
  it('extracts call and type references across supported grammars', () => {
    const ts = extractCodeStructure("import { Foo } from './foo.js'\ninterface Bar extends Foo { value: Baz }\nexport function run(x: Qup) { return helper(x).compute() }\n", '.ts')
    expect(ts.calls.map((call) => call.name).sort()).toEqual(['compute', 'helper'])
    expect(ts.types).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'Foo', relation: 'extends' }),
      expect.objectContaining({ name: 'Baz' }),
      expect.objectContaining({ name: 'Qup' }),
    ]))
    expect(ts.types.some((type) => type.name === 'Bar')).toBe(false)

    const python = extractCodeStructure('from mod import Foo, helper\nclass Bar(Foo):\n    def run(self, x: Qup):\n        return helper(x).compute()\n', '.py')
    expect(python.calls.map((call) => call.name).sort()).toEqual(['compute', 'helper'])
    expect(python.types).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'Foo', relation: 'extends' }), expect.objectContaining({ name: 'Qup' })]))

    const rust = extractCodeStructure('use foo::Foo;\nstruct Bar { value: Baz }\nimpl Foo for Bar { fn run(x: Qup) -> Foo { helper(x).compute() } }\n', '.rs')
    expect(rust.calls.map((call) => call.name).sort()).toEqual(['compute', 'helper'])
    expect(rust.types).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'Foo', relation: 'implements' }), expect.objectContaining({ name: 'Qup' })]))

    const elixir = extractCodeStructure('defmodule Bar do\n  @type t :: Foo.t()\n  @spec run(Qup.t()) :: Foo.t()\n  def run(x), do: helper(x).compute()\nend\n', '.ex')
    expect(elixir.calls.map((call) => call.name)).toEqual(expect.arrayContaining(['helper', 'compute']))
    expect(elixir.types.length).toBeGreaterThan(0)

    const bash = extractCodeStructure('run() { helper "$1"; }\nrun\n', '.sh')
    expect(bash.calls.map((call) => call.name)).toEqual(expect.arrayContaining(['helper', 'run']))
    expect(bash.types).toEqual([])
  })

  it('projects call and type references into structure reference nodes and links', () => {
    const graph = extractDocumentGraph("export function caller(): Shape { return run() }\n", '.ts')
    expect(graph.links).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'call', target: 'run' }),
      expect.objectContaining({ kind: 'type', target: 'Shape' }),
    ]))
    const runLink = graph.links!.find((link) => link.kind === 'call' && link.target === 'run')!
    const typeLink = graph.links!.find((link) => link.kind === 'type' && link.target === 'Shape')!
    expect(graph.nodes.find((node) => node.id === runLink.id)).toMatchObject({ type: 'reference', target: 'run' })
    expect(graph.nodes.find((node) => node.id === typeLink.id)).toMatchObject({ type: 'reference', target: 'Shape' })
  })
})

describe('unified graph call/type resolution (#506)', () => {
  const A = "import { run } from './b.js'\nexport function caller(): Shape {\n  const value = run()\n  return { value: missingCall(value) }\n}\nexport const other: MissingType = null\n"
  const B = 'export function run() { return 1 }\nexport interface Shape { value: number }\n'

  it('resolves cross-document calls/types, names unresolved ones, and re-resolves them incrementally without re-adapting unchanged documents', async () => {
    const storage = new MemoryStorage()
    const firstEntries = [await putCode(storage, 'a', 'src/a.ts', A)]
    const first = await materializeUnifiedKnowledgeGraph(storage, firstEntries, { now: new Date('2026-01-01T00:00:00Z') })
    expect(first.pending_links.map((link) => link.code).sort()).toEqual(expect.arrayContaining(['call_target_not_found', 'type_target_not_found', 'module_not_found']))
    expect(first.edges.some((edge) => edge.type === 'calls' && edge.to === 'doc:b')).toBe(false)
    expect(first.edges.some((edge) => edge.type === 'references' && edge.target === 'Shape' && edge.to === 'doc:b')).toBe(false)

    const bEntry = await putCode(storage, 'b', 'src/b.ts', B)
    const events: Array<{ adapter: string; documentId: string }> = []
    const second = await materializeUnifiedKnowledgeGraph(storage, [...firstEntries, bEntry], {
      now: new Date('2026-01-02T00:00:00Z'), onAdapter: (event) => events.push(event),
    } as any)
    expect(events.map((event) => `${event.adapter}:${event.documentId}`)).toEqual(['code-ast:b'])
    expect(second.observations.find((obs) => obs.document_id === 'a')?.observed_at).toBe(first.observations.find((obs) => obs.document_id === 'a')?.observed_at)
    expect(second.re_resolved_links.map((link) => link.code).sort()).toEqual(expect.arrayContaining(['call_target_not_found', 'type_target_not_found', 'module_not_found']))

    // Document-level and symbol-level edges for both calls and type references.
    expect(second.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'calls', target: 'run', to: 'doc:b' }),
      expect.objectContaining({ type: 'calls', target: 'run', to: expect.stringMatching(/^node:b:/), symbol: 'run' }),
      expect.objectContaining({ type: 'references', target: 'Shape', to: 'doc:b' }),
      expect.objectContaining({ type: 'references', target: 'Shape', to: expect.stringMatching(/^node:b:/), symbol: 'Shape' }),
    ]))
    expect(second.pending_links.map((link) => link.code)).toEqual(expect.arrayContaining(['call_target_not_found', 'type_target_not_found']))
    expect(second.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'call_target_not_found', link: expect.objectContaining({ kind: 'call', target: 'missingCall' }) }),
      expect.objectContaining({ code: 'type_target_not_found', link: expect.objectContaining({ kind: 'type', target: 'MissingType' }) }),
    ]))
    // Reference node ids are stable across reruns.
    const stable = await materializeUnifiedKnowledgeGraph(storage, [...firstEntries, bEntry], { now: new Date('2026-01-03T00:00:00Z') })
    expect(stable.snapshot_id).toBe(second.snapshot_id)
    expect(stable.nodes.filter((node) => node.type === 'reference').map((node) => node.id).sort()).toEqual(second.nodes.filter((node) => node.type === 'reference').map((node) => node.id).sort())
  })

  it('tombstones target symbols and restores pending call/type links when the target is removed', async () => {
    const storage = new MemoryStorage()
    const aEntry = await putCode(storage, 'a', 'src/a.ts', A)
    const bEntry = await putCode(storage, 'b', 'src/b.ts', B)
    await materializeUnifiedKnowledgeGraph(storage, [aEntry, bEntry], { now: new Date('2026-01-01T00:00:00Z') })
    const removed = await materializeUnifiedKnowledgeGraph(storage, [aEntry], { now: new Date('2026-01-02T00:00:00Z') })
    expect(removed.tombstones).toEqual(expect.arrayContaining([
      expect.objectContaining({ entity_type: 'document', document_id: 'b', reason: 'document_removed' }),
      expect.objectContaining({ entity_type: 'symbol', document_id: 'b', title: 'run' }),
      expect.objectContaining({ entity_type: 'symbol', document_id: 'b', title: 'Shape' }),
    ]))
    expect(removed.edges.some((edge) => edge.type === 'calls' && edge.to === 'doc:b')).toBe(false)
    expect(removed.pending_links.map((link) => link.code)).toEqual(expect.arrayContaining(['call_target_not_found', 'type_target_not_found']))
  })

  it('reports ambiguous call targets by name when two documents define the same symbol', async () => {
    const storage = new MemoryStorage()
    const aEntry = await putCode(storage, 'a', 'src/a.ts', 'export function caller() { return shared() }\n')
    const bEntry = await putCode(storage, 'b', 'src/b.ts', 'export function shared() { return 1 }\n')
    const cEntry = await putCode(storage, 'c', 'src/c.ts', 'export function shared() { return 2 }\n')
    const graph = await materializeUnifiedKnowledgeGraph(storage, [aEntry, bEntry, cEntry], { now: new Date('2026-01-01T00:00:00Z') })
    expect(graph.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'ambiguous_call_target', candidates: ['src/b.ts', 'src/c.ts'] }),
    ]))
    expect(graph.pending_links.some((link) => link.code === 'ambiguous_call_target')).toBe(true)
  })
})
