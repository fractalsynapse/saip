/** Phase 4 return-type, namespace/re-export and Python/Elixir/Rust member resolution (#563). */
import { describe, expect, it } from 'vitest'
import { MemoryStorage, type KnowledgeGraph } from '@saip/shared'
import { extractDocumentGraph } from '../src/lib/structure-extractor.js'
import { materializeUnifiedKnowledgeGraph } from '../src/lib/unified-graph-store.js'
import type { GraphDocumentEntry } from '../src/lib/collection-graph.js'

async function putCode(storage: MemoryStorage, id: string, source: string, text: string): Promise<GraphDocumentEntry> {
  const ext = source.slice(source.lastIndexOf('.'))
  await storage.put(`knowledge/${id}/manifest.json`, JSON.stringify({ id, source, ext, hash: `h-${id}`, assets: [] }))
  await storage.put(`knowledge/${id}/structure.json`, JSON.stringify(extractDocumentGraph(text, ext)))
  return { id, source, ext, hash: `h-${id}`, collections: ['g'], assets: [] }
}

function symbolNode(graph: KnowledgeGraph, docId: string, name: string, type?: string) {
  return graph.nodes.find((node) => node.doc_id === docId && node.title === name && !['document', 'reference', 'external'].includes(node.type) && (!type || node.type === type))
}

function hasCallEdge(graph: KnowledgeGraph, source: string, targetName: string, targetNode: string, rule?: string) {
  return graph.edges.some((edge) => edge.type === 'calls' && edge.source === source && edge.to === targetNode &&
    (edge.symbol === targetName || edge.target === targetName) && (!rule || edge.rule === rule))
}

function noUnresolvedSemanticEdges(graph: KnowledgeGraph) {
  for (const edge of graph.edges) {
    if (!['imports', 'calls', 'references', 'extends', 'implements', 'cites'].includes(edge.type)) continue
    if (edge.rule === undefined && edge.resolution === 'declared') continue
    expect(['resolved', 'external'], `published semantic edge ${edge.id}`).toContain(edge.resolution)
  }
}

describe('Phase 4 return-type and module member resolution', () => {
  it('propagates function and method return types through chained calls', async () => {
    const storage = new MemoryStorage()
    const entries = [
      await putCode(storage, 'target', 'src/target.ts', [
        'export class Result { ok(): boolean { return true } }',
        'export class Client { run(): Result { return new Result() } }',
        'export function makeClient(): Client { return new Client() }',
      ].join('\n')),
      await putCode(storage, 'use', 'src/use.ts', [
        "import { makeClient } from './target.js'",
        'export function caller() { makeClient().run().ok() }',
      ].join('\n')),
    ]
    const graph = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    noUnresolvedSemanticEdges(graph)
    const run = symbolNode(graph, 'target', 'run')
    const ok = symbolNode(graph, 'target', 'ok')
    expect(run).toBeDefined()
    expect(ok).toBeDefined()
    expect(hasCallEdge(graph, 'src/use.ts', 'run', run!.id, 'call-return-type')).toBe(true)
    expect(hasCallEdge(graph, 'src/use.ts', 'ok', ok!.id, 'call-member-return')).toBe(true)
    expect(graph.pending_links.filter((link) => link.document_id === 'use' && link.link.kind === 'call')).toEqual([])
  })

  it('resolves imported namespaces and namespace re-exports through member chains', async () => {
    const storage = new MemoryStorage()
    const entries = [
      await putCode(storage, 'inner', 'src/inner.ts', [
        'export class Result { ok(): boolean { return true } }',
        'export class Client { run(): Result { return new Result() } }',
        'export function makeClient(): Client { return new Client() }',
      ].join('\n')),
      await putCode(storage, 'barrel', 'src/barrel.ts', [
        "export { makeClient, Client } from './inner.js'",
        "export * as ns from './inner.js'",
      ].join('\n')),
      await putCode(storage, 'use', 'src/use.ts', [
        "import { makeClient as build, ns } from './barrel.js'",
        "import * as mod from './barrel.js'",
        'export function caller() { build().run(); ns.makeClient().run(); mod.makeClient().run(); new ns.Client().run() }',
      ].join('\n')),
    ]
    const graph = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    noUnresolvedSemanticEdges(graph)
    const run = symbolNode(graph, 'inner', 'run')
    expect(run).toBeDefined()
    expect(hasCallEdge(graph, 'src/use.ts', 'run', run!.id)).toBe(true)
    expect(graph.edges.filter((edge) => edge.type === 'calls' && edge.source === 'src/use.ts' && edge.symbol === 'run' && edge.to === run!.id).length).toBe(4)
    expect(graph.pending_links.filter((link) => link.document_id === 'use')).toEqual([])
  })

  it('resolves Python module members, typed receivers and return-type chains', async () => {
    const storage = new MemoryStorage()
    const entries = [
      await putCode(storage, 'target', 'py/target.py', [
        'class Result:',
        '    def ok(self) -> bool:',
        '        return True',
        '',
        'class Client:',
        '    def run(self) -> Result:',
        '        return Result()',
        '',
        'def make_client() -> Client:',
        '    return Client()',
      ].join('\n')),
      await putCode(storage, 'use', 'py/use.py', [
        'import target',
        'from target import Client',
        'def caller(worker: Client):',
        '    worker.run()',
        '    target.make_client().run()',
        '    target.Client().run()',
        '    Client().run()',
      ].join('\n')),
    ]
    const graph = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    noUnresolvedSemanticEdges(graph)
    const run = symbolNode(graph, 'target', 'run')
    expect(run).toBeDefined()
    expect(graph.pending_links.filter((link) => link.document_id === 'use')).toEqual([])
    expect(graph.edges.filter((edge) => edge.type === 'calls' && edge.source === 'py/use.py' && edge.symbol === 'run' && edge.to === run!.id).length).toBe(4)
    expect(graph.edges.some((edge) => edge.type === 'calls' && edge.source === 'py/use.py' && edge.symbol === 'make_client' && edge.rule === 'call-module-member')).toBe(true)
    expect(graph.edges.some((edge) => edge.type === 'calls' && edge.source === 'py/use.py' && edge.symbol === 'run' && edge.rule === 'call-return-type')).toBe(true)
  })

  it('resolves Elixir module aliases and fully qualified module members', async () => {
    const storage = new MemoryStorage()
    const entries = [
      await putCode(storage, 'a', 'lib/a.ex', 'defmodule Foo.A do\n  alias Foo.B\n  def caller do\n    B.run(1)\n    Foo.B.run(2)\n  end\nend\n'),
      await putCode(storage, 'b', 'lib/foo/b.ex', 'defmodule Foo.B do\n  def run(x), do: x\nend\n'),
    ]
    const graph = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    noUnresolvedSemanticEdges(graph)
    const run = symbolNode(graph, 'b', 'run')
    expect(run).toBeDefined()
    expect(graph.pending_links.filter((link) => link.document_id === 'a')).toEqual([])
    expect(graph.edges.filter((edge) => edge.type === 'calls' && edge.source === 'lib/a.ex' && edge.symbol === 'run' && edge.to === run!.id).length).toBe(2)
  })

  it('resolves Rust associated functions, methods and module-qualified members', async () => {
    const storage = new MemoryStorage()
    const entries = [
      await putCode(storage, 'a', 'src/a.rs', 'use crate::b::Client;\nfn caller() { Client::new().run(); crate::b::Client::new().run(); }\n'),
      await putCode(storage, 'b', 'src/b.rs', [
        'pub struct Client { value: i32 }',
        'impl Client {',
        '    pub fn new() -> Self { Client { value: 0 } }',
        '    pub fn run(&self) -> i32 { self.value }',
        '}',
      ].join('\n')),
    ]
    const graph = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    noUnresolvedSemanticEdges(graph)
    const newFn = symbolNode(graph, 'b', 'new')
    const run = symbolNode(graph, 'b', 'run')
    expect(newFn).toBeDefined()
    expect(run).toBeDefined()
    expect(graph.pending_links.filter((link) => link.document_id === 'a')).toEqual([])
    expect(hasCallEdge(graph, 'src/a.rs', 'new', newFn!.id)).toBe(true)
    expect(graph.edges.filter((edge) => edge.type === 'calls' && edge.source === 'src/a.rs' && edge.symbol === 'run' && edge.to === run!.id).length).toBe(2)
  })

  it('keeps unresolved member calls gated and canonical externals intact', async () => {
    const storage = new MemoryStorage()
    const entries = [
      await putCode(storage, 'target', 'src/target.ts', 'export class Client { run(): number { return 1 } }\n'),
      await putCode(storage, 'use', 'src/use.ts', [
        "import { readFileSync } from 'node:fs'",
        "import { Client } from './target.js'",
        'export function caller(unknown: { missing(): void }) { unknown.missing(); readFileSync("x"); new Client().run() }',
      ].join('\n')),
    ]
    const graph = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    expect(graph.edges.some((edge) => edge.type === 'calls' && edge.source === 'src/use.ts' && edge.symbol === 'missing')).toBe(false)
    expect(graph.diagnostics.some((diagnostic) => diagnostic.document_id === 'use' && diagnostic.link?.kind === 'call' && diagnostic.link?.target === 'missing' && diagnostic.resolution === 'unresolved')).toBe(true)
    const importExternal = graph.edges.find((edge) => edge.type === 'imports' && edge.source === 'src/use.ts' && edge.target === 'node:fs')
    expect(importExternal).toBeDefined()
    expect(importExternal!.to).toMatch(/^(npm:|python:|url:)/)
    const externalNode = graph.nodes.find((node) => node.id === importExternal!.to)
    expect(externalNode?.attributes?.external_scheme).toBe('npm')
  })
})
