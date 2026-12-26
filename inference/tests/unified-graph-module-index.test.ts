/** Phase 1 module/export index: workspace packages, tsconfig aliases and barrel chains (#547). */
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

async function putConfig(storage: MemoryStorage, id: string, source: string, text: string): Promise<GraphDocumentEntry> {
  const ext = extensionOf(source)
  await storage.put(`knowledge/${id}/manifest.json`, JSON.stringify({
    id, source, ext, hash: `h-${id}`, assets: [], processed_key: `knowledge/${id}/processed.md`,
  }))
  await storage.put(`knowledge/${id}/processed.md`, text)
  return { id, source, ext, hash: `h-${id}`, collections: ['g'], assets: [] }
}

function noGatedEdges(graph: KnowledgeGraph) {
  for (const edge of graph.edges) {
    if (edge.type === 'contains' || edge.type === 'asset') continue
    if (edge.resolution === 'declared' && edge.rule === undefined) continue
    expect(['resolved', 'external'], `published semantic edge ${edge.id} has ${edge.resolution}`).toContain(edge.resolution)
  }
}

function symbolNode(graph: KnowledgeGraph, docId: string, name: string) {
  return graph.nodes.find((node) => node.doc_id === docId && node.title === name && !['document', 'reference', 'external'].includes(node.type))
}

describe('Phase 1 module/export index', () => {
  it('resolves internal workspace packages and their exported barrel targets', async () => {
    const storage = new MemoryStorage()
    const entries: GraphDocumentEntry[] = [
      await putConfig(storage, 'root-package', 'proj/package.json', '{"name":"mono","private":true}'),
      await putConfig(storage, 'shared-package', 'proj/packages/shared/package.json', '{"name":"@acme/shared","exports":{".":"./dist/index.js","./extra":"./dist/extra.js"},"main":"dist/index.js"}'),
      await putCode(storage, 'shared-index', 'proj/packages/shared/src/index.ts', "export * from './impl.js'\n"),
      await putCode(storage, 'shared-impl', 'proj/packages/shared/src/impl.ts', 'export function run() { return 1 }\n'),
      await putCode(storage, 'shared-extra', 'proj/packages/shared/src/extra.ts', 'export function extra() { return 2 }\n'),
      await putCode(storage, 'a', 'proj/src/a.ts', "import { run } from '@acme/shared'\nexport function caller() { return run() }\n"),
      await putCode(storage, 'b', 'proj/src/b.ts', "import { extra } from '@acme/shared/extra'\nexport function callerExtra() { return extra() }\n"),
    ]
    const graph = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    noGatedEdges(graph)
    expect(graph.nodes.some((node) => node.id === 'npm:@acme/shared')).toBe(false)

    const run = symbolNode(graph, 'shared-impl', 'run')
    const extra = symbolNode(graph, 'shared-extra', 'extra')
    expect(run).toBeDefined()
    expect(extra).toBeDefined()
    expect(graph.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'imports', source: 'proj/src/a.ts', to: 'doc:shared-index', rule: 'workspace-package', resolution: 'resolved' }),
      expect.objectContaining({ type: 'imports', source: 'proj/src/a.ts', to: run!.id, symbol: 'run', rule: 'workspace-package', resolution: 'resolved' }),
      expect.objectContaining({ type: 'calls', source: 'proj/src/a.ts', to: run!.id, symbol: 'run', rule: 'call-import-binding', resolution: 'resolved' }),
      expect.objectContaining({ type: 'imports', source: 'proj/src/b.ts', to: 'doc:shared-extra', rule: 'workspace-package', resolution: 'resolved' }),
      expect.objectContaining({ type: 'imports', source: 'proj/src/b.ts', to: extra!.id, symbol: 'extra', rule: 'workspace-package', resolution: 'resolved' }),
    ]))
    expect(graph.diagnostics.filter((diagnostic) => diagnostic.source === 'proj/src/a.ts' || diagnostic.source === 'proj/src/b.ts')).toEqual([])
  })

  it('resolves tsconfig path aliases, baseUrl imports and barrel alias/star re-export chains', async () => {
    const storage = new MemoryStorage()
    const entries: GraphDocumentEntry[] = [
      await putConfig(storage, 'tsconfig', 'proj/tsconfig.json', JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@app/*': ['src/*'] } } })),
      await putCode(storage, 'barrel1', 'proj/src/lib/barrel1.ts', "export * from './barrel2.js'\n"),
      await putCode(storage, 'barrel2', 'proj/src/lib/barrel2.ts', "export { run as execute } from './impl.js'\n"),
      await putCode(storage, 'impl', 'proj/src/lib/impl.ts', 'export function run() { return 1 }\n'),
      await putCode(storage, 'alias', 'proj/src/alias.ts', "import { execute } from '@app/lib/barrel1.js'\nexport function aliasCaller() { return execute() }\n"),
      await putCode(storage, 'base', 'proj/src/base.ts', "import { run } from 'src/lib/impl.js'\nexport function baseCaller() { return run() }\n"),
    ]
    const graph = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    noGatedEdges(graph)
    const run = symbolNode(graph, 'impl', 'run')!
    expect(run).toBeDefined()
    expect(graph.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'imports', source: 'proj/src/alias.ts', to: 'doc:barrel1', rule: 'tsconfig-path', resolution: 'resolved' }),
      expect.objectContaining({ type: 'imports', source: 'proj/src/alias.ts', to: run.id, symbol: 'execute', rule: 'tsconfig-path', resolution: 'resolved' }),
      expect.objectContaining({ type: 'calls', source: 'proj/src/alias.ts', to: run.id, symbol: 'run', rule: 'call-import-binding', resolution: 'resolved' }),
      expect.objectContaining({ type: 'imports', source: 'proj/src/base.ts', to: 'doc:impl', rule: 'tsconfig-base-url', resolution: 'resolved' }),
      expect.objectContaining({ type: 'calls', source: 'proj/src/base.ts', to: run.id, symbol: 'run', rule: 'call-import-binding', resolution: 'resolved' }),
    ]))
    expect(graph.diagnostics.some((diagnostic) => diagnostic.source === 'proj/src/alias.ts' || diagnostic.source === 'proj/src/base.ts')).toBe(false)
  })

  it('keeps missing tsconfig alias targets and ambiguous/cyclic barrel exports on the diagnostic path', async () => {
    const storage = new MemoryStorage()
    const entries: GraphDocumentEntry[] = [
      await putConfig(storage, 'tsconfig', 'proj/tsconfig.json', JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@app/*': ['src/*'] } } })),
      await putCode(storage, 'missing-alias', 'proj/src/missing-use.ts', "import { run } from '@app/missing.js'\nexport function caller() { return run() }\n"),
      await putCode(storage, 'one', 'proj/src/one.ts', 'export function run() { return 1 }\n'),
      await putCode(storage, 'two', 'proj/src/two.ts', 'export function run() { return 2 }\n'),
      await putCode(storage, 'ambiguous-barrel', 'proj/src/ambiguous.ts', "export * from './one.js'\nexport * from './two.js'\n"),
      await putCode(storage, 'ambiguous-use', 'proj/src/ambiguous-use.ts', "import { run } from './ambiguous.js'\nexport function caller() { return run() }\n"),
      await putCode(storage, 'cycle-a', 'proj/src/cycle-a.ts', "export * from './cycle-b.js'\n"),
      await putCode(storage, 'cycle-b', 'proj/src/cycle-b.ts', "export * from './cycle-a.js'\n"),
      await putCode(storage, 'cycle-use', 'proj/src/cycle-use.ts', "import { run } from './cycle-a.js'\nexport function caller() { return run() }\n"),
    ]
    const graph = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    noGatedEdges(graph)
    expect(graph.nodes.some((node) => node.type === 'external' && (node.id.includes('@app/') || node.target?.startsWith('@app/')))).toBe(false)

    const missingDiagnostic = graph.diagnostics.find((diagnostic) => diagnostic.document_id === 'missing-alias' && diagnostic.link?.target === '@app/missing.js')
    expect(missingDiagnostic).toMatchObject({ code: 'module_not_found', resolution: 'unresolved', rule: 'tsconfig-path' })
    expect(missingDiagnostic?.candidates?.length).toBeGreaterThan(0)
    expect(graph.edges.some((edge) => edge.type === 'imports' && edge.source === 'proj/src/missing-use.ts' && edge.to.startsWith('npm:'))).toBe(false)
    expect(graph.pending_links?.some((pending) => pending.document_id === 'missing-alias' && pending.link.target === '@app/missing.js')).toBe(true)

    const ambiguousDiagnostic = graph.diagnostics.find((diagnostic) => diagnostic.document_id === 'ambiguous-use' && diagnostic.link?.kind === 'import')
    expect(ambiguousDiagnostic).toMatchObject({ code: 'ambiguous_export_target', resolution: 'ambiguous', rule: 'ts-relative' })
    expect(ambiguousDiagnostic?.candidates).toEqual(expect.arrayContaining(['proj/src/one.ts', 'proj/src/two.ts']))
    expect(graph.edges.some((edge) => edge.type === 'calls' && edge.source === 'proj/src/ambiguous-use.ts')).toBe(false)
    expect(graph.diagnostics.find((diagnostic) => diagnostic.document_id === 'ambiguous-use' && diagnostic.link?.kind === 'call')).toMatchObject({ code: 'ambiguous_call_target', resolution: 'ambiguous' })

    const cycleDiagnostic = graph.diagnostics.find((diagnostic) => diagnostic.document_id === 'cycle-use' && diagnostic.link?.kind === 'import')
    expect(cycleDiagnostic).toMatchObject({ code: 'cyclic_reexport', resolution: 'unresolved', rule: 'ts-relative' })
    expect(graph.edges.some((edge) => edge.type === 'calls' && edge.source === 'proj/src/cycle-use.ts')).toBe(false)
  })
})
