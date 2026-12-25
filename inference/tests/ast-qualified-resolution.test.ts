/** Module-qualified call/type resolution and binding-aware incremental reuse (#506). */
import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '@saip/shared'
import { extractDocumentGraph } from '../src/lib/structure-extractor.js'
import { materializeUnifiedKnowledgeGraph } from '../src/lib/unified-graph-store.js'
import type { GraphDocumentEntry } from '../src/lib/collection-graph.js'

interface Fixture {
  name: string
  ext: string
  typeTarget: string
  docs: Record<'a' | 'b' | 'c', { source: string; text: string }>
}

const FIXTURES: Fixture[] = [
  {
    name: 'TypeScript', ext: '.ts', typeTarget: 'Shape',
    docs: {
      a: { source: 'src/a.ts', text: "import * as mod from './b.js'\nimport { run as execute, Shape } from './b.js'\nexport function caller(x: mod.Shape): Shape { execute(); mod.run(); return x }\n" },
      b: { source: 'src/b.ts', text: 'export function run() { return 1 }\nexport interface Shape { value: number }\n' },
      c: { source: 'src/c.ts', text: 'export function run() { return 2 }\nexport interface Shape { value: string }\n' },
    },
  },
  {
    name: 'Python', ext: '.py', typeTarget: 'Shape',
    docs: {
      a: { source: 'src/a.py', text: 'import modb\nfrom modb import helper as do_helper, Shape\nclass LocalShape(Shape):\n    def caller(self, x: modb.Shape) -> Shape:\n        modb.run(x)\n        return do_helper(x)\n' },
      b: { source: 'modb.py', text: 'class Shape:\n    pass\n\ndef run(x):\n    return x\n\ndef helper(x):\n    return x\n' },
      c: { source: 'modc.py', text: 'class Shape:\n    pass\n\ndef run(x):\n    return x\n\ndef helper(x):\n    return x\n' },
    },
  },
  {
    name: 'Rust', ext: '.rs', typeTarget: 'Shape',
    docs: {
      a: { source: 'src/a.rs', text: 'use crate::b;\nuse crate::b::{run, Shape};\nfn caller(x: b::Shape) { run(); b::other(); }\n' },
      b: { source: 'src/b.rs', text: 'pub fn run() {}\npub fn other() {}\npub struct Shape { value: i32 }\n' },
      c: { source: 'src/c.rs', text: 'pub fn run() {}\npub fn other() {}\npub struct Shape { value: i64 }\n' },
    },
  },
  {
    name: 'Elixir', ext: '.ex', typeTarget: 't',
    docs: {
      a: { source: 'lib/foo/a.ex', text: 'defmodule Foo.A do\n  alias Foo.B\n  @spec caller(B.t()) :: B.t()\n  def caller(x), do: B.run(x)\nend\n' },
      b: { source: 'lib/foo/b.ex', text: 'defmodule Foo.B do\n  @type t :: integer()\n  def run(x), do: x\nend\n' },
      c: { source: 'lib/foo/c.ex', text: 'defmodule Foo.C do\n  @type t :: float()\n  def run(x), do: x\nend\n' },
    },
  },
  {
    name: 'TypeScript local variable receiver', ext: '.ts', typeTarget: 'Foo',
    docs: {
      a: { source: 'src/a.ts', text: "import { Foo } from './b.js'\nfunction make(): Foo { return new Foo() }\nconst x: Foo = make()\nexport function run() { return 0 }\nexport function caller() { x.run() }\n" },
      b: { source: 'src/b.ts', text: 'export class Foo { run() { return 1 } }\n' },
      c: { source: 'src/c.ts', text: 'export class Foo { run() { return 2 } }\n' },
    },
  },
  {
    name: 'Python local variable receiver', ext: '.py', typeTarget: 'Foo',
    docs: {
      a: { source: 'src/a.py', text: 'from modb import Foo\ndef make():\n    return None\nx: Foo = make()\ndef run():\n    return 0\ndef caller():\n    return x.run()\n' },
      b: { source: 'modb.py', text: 'class Foo:\n    def run(self):\n        return 1\n' },
      c: { source: 'modc.py', text: 'class Foo:\n    def run(self):\n        return 2\n' },
    },
  },
  {
    name: 'Rust local variable receiver', ext: '.rs', typeTarget: 'Foo',
    docs: {
      a: { source: 'src/a.rs', text: 'use crate::b::Foo;\nfn make() -> Foo { loop {} }\nfn run() {}\nfn caller() { let x: Foo = make(); x.run(); }\n' },
      b: { source: 'src/b.rs', text: 'pub struct Foo { value: i32 }\nimpl Foo { pub fn run(&self) -> i32 { self.value } }\n' },
      c: { source: 'src/c.rs', text: 'pub struct Foo { value: i64 }\nimpl Foo { pub fn run(&self) -> i64 { self.value } }\n' },
    },
  },
  {
    name: 'Elixir local variable receiver', ext: '.ex', typeTarget: 't',
    docs: {
      a: { source: 'lib/foo/a.ex', text: 'defmodule Foo.A do\n  alias Foo.B\n  @spec caller() :: B.t()\n  def run, do: 0\n  def caller do\n    x = %B{}\n    x.run()\n  end\nend\n' },
      b: { source: 'lib/foo/b.ex', text: 'defmodule Foo.B do\n  @type t :: integer()\n  def run, do: 1\nend\n' },
      c: { source: 'lib/foo/c.ex', text: 'defmodule Foo.C do\n  @type t :: float()\n  def run, do: 2\nend\n' },
    },
  },
]

async function putDoc(storage: MemoryStorage, fixture: Fixture, id: 'a' | 'b' | 'c'): Promise<GraphDocumentEntry> {
  const doc = fixture.docs[id]
  const entry: GraphDocumentEntry = { id, source: doc.source, ext: fixture.ext, hash: `h-${id}`, collections: ['g'], assets: [] }
  await storage.put(`knowledge/${id}/manifest.json`, JSON.stringify({ id, source: doc.source, ext: fixture.ext, hash: `h-${id}`, assets: [] }))
  await storage.put(`knowledge/${id}/structure.json`, JSON.stringify(extractDocumentGraph(doc.text, fixture.ext)))
  return entry
}

const collect = () => {
  const events: Array<{ adapter: string; documentId: string }> = []
  return { events, onAdapter: (event: { adapter: string; documentId: string }) => events.push(event) }
}

describe('module-qualified call/type resolution (#506)', () => {
  for (const fixture of FIXTURES) {
    it(`${fixture.name}: imports/module aliases narrow calls and types, survive arrival/removal and stay byte-identical`, async () => {
      const storage = new MemoryStorage()
      const a = await putDoc(storage, fixture, 'a')
      const b = await putDoc(storage, fixture, 'b')
      const c = await putDoc(storage, fixture, 'c')
      const first = await materializeUnifiedKnowledgeGraph(storage, [a, c], { now: new Date('2026-01-01T00:00:00Z') })
      expect(first.pending_links.some((link) => link.document_id === 'a' && link.code === 'call_target_not_found')).toBe(true)
      expect(first.pending_links.some((link) => link.document_id === 'a' && link.code === 'type_target_not_found')).toBe(true)
      const prior = await storage.get('graph/unified/current.json')

      const events = collect()
      const now = new Date('2026-01-02T00:00:00Z')
      const incremental = await materializeUnifiedKnowledgeGraph(storage, [a, b, c], { now, snapshot: false, onAdapter: events.onAdapter } as any)
      expect(events.events.map((event) => `${event.adapter}:${event.documentId}`)).toEqual(['code-ast:b'])
      expect(JSON.stringify(incremental)).toBe(JSON.stringify(await (async () => {
        await storage.put('graph/unified/current.json', prior!)
        return materializeUnifiedKnowledgeGraph(storage, [a, b, c], { now, snapshot: false, reuse: false } as any)
      })()))
      const edges = incremental.edges.filter((edge) => edge.source === fixture.docs.a.source)
      expect(edges.some((edge) => edge.type === 'calls' && edge.to === 'doc:b')).toBe(true)
      expect(edges.some((edge) => edge.type === 'calls' && edge.to.startsWith('node:b:') && edge.symbol)).toBe(true)
      expect(edges.some((edge) => ['references', 'extends', 'implements'].includes(edge.type) && edge.target === fixture.typeTarget && edge.to === 'doc:b')).toBe(true)
      expect(edges.some((edge) => ['references', 'extends', 'implements'].includes(edge.type) && edge.to.startsWith('node:b:') && edge.symbol === fixture.typeTarget)).toBe(true)
      expect(edges.some((edge) => /(?:^|:)c(?::|$)/.test(edge.to) || edge.to === 'doc:c')).toBe(false)
      expect(edges.some((edge) => edge.type === 'calls' && edge.target === 'run' && (edge.to === 'doc:a' || edge.to.startsWith('node:a:')))).toBe(false)
      expect(incremental.pending_links.some((link) => link.document_id === 'a' && (link.code === 'call_target_not_found' || link.code === 'type_target_not_found'))).toBe(false)

      const removal = collect()
      const removed = await materializeUnifiedKnowledgeGraph(storage, [a, c], { now: new Date('2026-01-03T00:00:00Z'), onAdapter: removal.onAdapter } as any)
      expect(removal.events).toEqual([])
      expect(removed.tombstones).toEqual(expect.arrayContaining([expect.objectContaining({ entity_type: 'document', document_id: 'b', reason: 'document_removed' })]))
      expect(removed.pending_links.some((link) => link.document_id === 'a' && link.code === 'call_target_not_found')).toBe(true)
      expect(removed.pending_links.some((link) => link.document_id === 'a' && link.code === 'type_target_not_found')).toBe(true)
      expect(removed.re_resolved_links.some((link) => link.link.label !== undefined || link.link.kind === 'call' || link.link.kind === 'type')).toBe(true)
    })
  }

  it('prefers a local symbol over an imported binding with the same unqualified name', async () => {
    const storage = new MemoryStorage()
    const aText = "import { run as execute } from './b.js'\nexport function run() { return 1 }\nexport function caller() { run(); execute() }\n"
    const a: GraphDocumentEntry = { id: 'a', source: 'src/a.ts', ext: '.ts', hash: 'h-a', collections: ['g'], assets: [] }
    const b: GraphDocumentEntry = { id: 'b', source: 'src/b.ts', ext: '.ts', hash: 'h-b', collections: ['g'], assets: [] }
    for (const [entry, text] of [[a, aText], [b, 'export function run() { return 2 }\n']] as const) {
      await storage.put(`knowledge/${entry.id}/manifest.json`, JSON.stringify({ id: entry.id, source: entry.source, ext: '.ts', hash: entry.hash, assets: [] }))
      await storage.put(`knowledge/${entry.id}/structure.json`, JSON.stringify(extractDocumentGraph(text, '.ts')))
    }
    const graph = await materializeUnifiedKnowledgeGraph(storage, [a, b], { now: new Date('2026-01-01T00:00:00Z') })
    const callEdges = graph.edges.filter((edge) => edge.type === 'calls' && edge.source === a.source)
    expect(callEdges.some((edge) => edge.to === 'node:a:sym-' || edge.to.startsWith('node:a:') && edge.symbol === 'run')).toBe(true)
    expect(callEdges.some((edge) => edge.to === 'doc:b')).toBe(true)
    expect(callEdges.some((edge) => edge.symbol === 'execute')).toBe(false)
  })
})
