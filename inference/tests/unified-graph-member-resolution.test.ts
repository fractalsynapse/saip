/** Phase 2 type-aware receiver/member resolution (#549). */
import { describe, expect, it } from 'vitest'
import { MemoryStorage, type KnowledgeGraph } from '@saip/shared'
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

function symbolNode(graph: KnowledgeGraph, docId: string, name: string, type?: string) {
  return graph.nodes.find((node) => node.doc_id === docId && node.title === name && !['document', 'reference', 'external'].includes(node.type) && (!type || node.type === type))
}

function callEdge(graph: KnowledgeGraph, source: string, target: string, to: string) {
  return graph.edges.find((edge) => edge.type === 'calls' && edge.source === source && edge.target === target && edge.to === to)
}

describe('Phase 2 type-aware member resolution', () => {
  it('resolves exported value members, class static/instance members and typed parameters', async () => {
    const storage = new MemoryStorage()
    const entries = [
      await putCode(storage, 'renderer', 'src/renderer.ts', 'export interface Renderer { render(block: string): string }\n'),
      await putCode(storage, 'plain', 'src/plain.ts', "import type { Renderer } from './renderer.js'\nexport const plainRenderer: Renderer = { render(block: string): string { return block } }\n"),
      await putCode(storage, 'suite', 'src/suite.ts', "export class Suite { static import(data: string): Suite { return new Suite() } label(data: string): string { return data } }\n"),
      await putCode(storage, 'use', 'src/use.ts', "import { plainRenderer } from './plain.js'\nimport { Suite } from './suite.js'\nimport type { Renderer } from './renderer.js'\nexport function use(renderer: Renderer, suite: Suite) {\n  const s = new Suite()\n  return plainRenderer.render('x') + renderer.render('y') + Suite.import('z') + suite.label(s.label('q'))\n}\n"),
    ]
    const graph = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    noGatedEdges(graph)
    const plainRender = symbolNode(graph, 'plain', 'render')
    const ifaceRender = symbolNode(graph, 'renderer', 'render')
    const suiteImport = symbolNode(graph, 'suite', 'import')
    const suiteLabel = symbolNode(graph, 'suite', 'label')
    expect([plainRender, ifaceRender, suiteImport, suiteLabel].every(Boolean)).toBe(true)
    expect(callEdge(graph, 'src/use.ts', 'render', plainRender!.id)).toMatchObject({ resolution: 'resolved', rule: 'call-qualified-binding', symbol: 'render' })
    expect(callEdge(graph, 'src/use.ts', 'render', ifaceRender!.id)).toMatchObject({ resolution: 'resolved', rule: 'call-variable-type', symbol: 'render' })
    expect(callEdge(graph, 'src/use.ts', 'import', suiteImport!.id)).toMatchObject({ resolution: 'resolved', rule: 'call-qualified-binding', symbol: 'import' })
    expect(callEdge(graph, 'src/use.ts', 'label', suiteLabel!.id)).toMatchObject({ resolution: 'resolved', rule: 'call-variable-type', symbol: 'label' })
    expect(graph.diagnostics.filter((diagnostic) => diagnostic.source === 'src/use.ts' && diagnostic.link?.kind === 'call')).toEqual([])
  })

  it('resolves re-exported classes/interfaces, inheritance and property member chains', async () => {
    const storage = new MemoryStorage()
    const entries = [
      await putCode(storage, 'base', 'src/base.ts', 'export class Base { baseMethod(x: string): string { return x } }\n'),
      await putCode(storage, 'iface', 'src/iface.ts', 'export interface Root { rootMethod(): string }\nexport interface Child extends Root { childMethod(): string }\n'),
      await putCode(storage, 'impl', 'src/impl.ts', "import { Base } from './base.js'\nexport class Sub extends Base { subMethod(): string { return 's' } }\n"),
      await putCode(storage, 'barrel', 'src/barrel.ts', "export { Sub } from './impl.js'\nexport { Base } from './base.js'\nexport * from './iface.js'\n"),
      await putCode(storage, 'holder', 'src/holder.ts', "import { Sub, Child } from './barrel.js'\nexport class Holder {\n  sub: Sub\n  child: Child\n  constructor(sub: Sub, child: Child) { this.sub = sub; this.child = child }\n  use() { return this.sub.baseMethod('x') + this.child.rootMethod() + this.sub.subMethod() }\n}\n"),
    ]
    const graph = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    noGatedEdges(graph)
    const baseMethod = symbolNode(graph, 'base', 'baseMethod')
    const childMethod = symbolNode(graph, 'impl', 'subMethod')
    const rootMethod = symbolNode(graph, 'iface', 'rootMethod')
    expect([baseMethod, childMethod, rootMethod].every(Boolean)).toBe(true)
    expect(callEdge(graph, 'src/holder.ts', 'baseMethod', baseMethod!.id)).toMatchObject({ resolution: 'resolved', rule: 'call-local-qualified' })
    expect(callEdge(graph, 'src/holder.ts', 'rootMethod', rootMethod!.id)).toMatchObject({ resolution: 'resolved', rule: 'call-local-qualified' })
    expect(callEdge(graph, 'src/holder.ts', 'subMethod', childMethod!.id)).toMatchObject({ resolution: 'resolved', rule: 'call-local-qualified' })
    expect(graph.diagnostics.filter((diagnostic) => diagnostic.source === 'src/holder.ts' && diagnostic.link?.kind === 'call')).toEqual([])
  })

  it('keeps ambiguous, missing and untyped member accesses on the diagnostic/pending path', async () => {
    const storage = new MemoryStorage()
    const entries = [
      await putCode(storage, 'i1', 'src/i1.ts', 'export interface IOne { run(): string }\n'),
      await putCode(storage, 'i2', 'src/i2.ts', 'export interface ITwo { run(): string }\n'),
      await putCode(storage, 'both', 'src/both.ts', "import { IOne } from './i1.js'\nimport { ITwo } from './i2.js'\nexport interface Both extends IOne, ITwo {}\n"),
      await putCode(storage, 'bad', 'src/bad.ts', "import { Both } from './both.js'\nexport function calls(b: Both, unknown) {\n  return b.run() + b.missing('x') + [1].map((x) => x) + unknown.work()\n}\n"),
    ]
    const graph = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    noGatedEdges(graph)
    expect(graph.edges.some((edge) => edge.type === 'calls' && edge.source === 'src/bad.ts' && (edge.target === 'map' || edge.target === 'work'))).toBe(false)
    expect(graph.diagnostics.some((diagnostic) => diagnostic.document_id === 'bad' && diagnostic.link?.kind === 'call' && diagnostic.link?.target === 'map' && diagnostic.rule === 'call-member' && diagnostic.resolution === 'unresolved')).toBe(true)
    expect(graph.diagnostics.some((diagnostic) => diagnostic.document_id === 'bad' && diagnostic.link?.kind === 'call' && diagnostic.link?.target === 'work' && diagnostic.rule === 'call-member' && diagnostic.resolution === 'unresolved')).toBe(true)
    const missing = graph.diagnostics.find((diagnostic) => diagnostic.document_id === 'bad' && diagnostic.link?.kind === 'call' && diagnostic.link?.target === 'missing')
    expect(missing).toMatchObject({ code: 'call_target_not_found', resolution: 'unresolved', rule: 'call-variable-type' })
    expect(missing?.source_node).toBeTruthy()
    expect(missing?.char_range).toBeTruthy()
    const ambiguous = graph.diagnostics.find((diagnostic) => diagnostic.document_id === 'bad' && diagnostic.link?.kind === 'call' && diagnostic.link?.target === 'run')
    expect(ambiguous).toMatchObject({ code: 'ambiguous_call_target', resolution: 'ambiguous', rule: 'call-variable-type' })
    expect(ambiguous?.candidates).toEqual(expect.arrayContaining(['src/i1.ts', 'src/i2.ts']))
    expect(graph.pending_links?.filter((pending) => pending.document_id === 'bad' && pending.link.kind === 'call').length).toBeGreaterThanOrEqual(4)
  })

  it('does not let interface member signatures collide with receiverless call fallback', async () => {
    const storage = new MemoryStorage()
    const entries = [
      await putCode(storage, 'iface', 'src/iface.ts', 'export interface Port { runRepair(): Promise<void> }\n'),
      await putCode(storage, 'repair', 'src/repair.ts', 'export function runRepair() { return 1 }\n'),
      await putCode(storage, 'use', 'src/use.ts', "export function outer() { function nested() { return 2 } return nested() + runRepair() }\n"),
    ]
    const graph = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    noGatedEdges(graph)
    const runRepair = symbolNode(graph, 'repair', 'runRepair')
    const nested = symbolNode(graph, 'use', 'nested')
    expect([runRepair, nested].every(Boolean)).toBe(true)
    expect(callEdge(graph, 'src/use.ts', 'runRepair', runRepair!.id)).toMatchObject({ resolution: 'resolved', rule: 'call-symbol' })
    expect(callEdge(graph, 'src/use.ts', 'nested', nested!.id)).toMatchObject({ resolution: 'resolved', rule: 'call-local' })
    expect(graph.diagnostics.filter((diagnostic) => diagnostic.link?.kind === 'call' && diagnostic.link?.target === 'runRepair')).toEqual([])
  })

  it('resolves Python imported-module members and still gates built-in member calls', async () => {
    const storage = new MemoryStorage()
    const entries = [
      await putCode(storage, 'target', 'py/target.py', 'class Worker:\n    def compute(self, x):\n        return x\n'),
      await putCode(storage, 'use', 'py/use.py', 'import target\n\ndef run(worker):\n    return worker.compute(1) + str(1).split(",")\n'),
    ]
    const graph = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    noGatedEdges(graph)
    const compute = symbolNode(graph, 'target', 'compute')
    expect(compute).toBeDefined()
    expect(callEdge(graph, 'py/use.py', 'compute', compute!.id)).toMatchObject({ resolution: 'resolved', rule: 'call-member-imported' })
    expect(graph.edges.some((edge) => edge.type === 'calls' && edge.source === 'py/use.py' && edge.target === 'split')).toBe(false)
    expect(graph.diagnostics.some((diagnostic) => diagnostic.document_id === 'use' && diagnostic.link?.kind === 'call' && diagnostic.link?.target === 'split' && diagnostic.resolution === 'unresolved')).toBe(true)
  })
})
