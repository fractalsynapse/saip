/** Phase 5 export-fact completeness: exported values, defaults and local re-exports (#565). */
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

describe('Phase 5 export facts', () => {
  it('resolves imported exported const values and types them as symbols', async () => {
    const storage = new MemoryStorage()
    const entries = [
      await putCode(storage, 'target', 'src/target.ts', "export const TOKEN = 'token'\nexport const LIMIT = 12\n"),
      await putCode(storage, 'use', 'src/use.ts', "import { TOKEN, LIMIT } from './target.js'\nexport const combined = `${TOKEN}:${LIMIT}`\n"),
    ]
    const graph = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    noGatedEdges(graph)
    const token = symbolNode(graph, 'target', 'TOKEN')
    const limit = symbolNode(graph, 'target', 'LIMIT')
    expect(token).toBeDefined()
    expect(limit).toBeDefined()
    expect(graph.edges.some((edge) => edge.type === 'imports' && edge.source === 'src/use.ts' && edge.to === token!.id && edge.symbol === 'TOKEN')).toBe(true)
    expect(graph.edges.some((edge) => edge.type === 'imports' && edge.source === 'src/use.ts' && edge.to === limit!.id && edge.symbol === 'LIMIT')).toBe(true)
    expect(graph.pending_links.filter((link) => link.document_id === 'use')).toEqual([])
  })

  it('resolves default exported values and named default functions', async () => {
    const storage = new MemoryStorage()
    const entries = [
      await putCode(storage, 'plugin', 'src/plugin.ts', "export default { name: 'plugin' }\n"),
      await putCode(storage, 'func', 'src/func.ts', 'export default function run() { return 1 }\n'),
      await putCode(storage, 'use', 'src/use.ts', "import plugin from './plugin.js'\nimport run from './func.js'\nexport function caller() { return [plugin, run()] }\n"),
      await putCode(storage, 'object', 'src/object.ts', "import plugin from './plugin.js'\nexport const wrapped = plugin\n"),
    ]
    const graph = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    noGatedEdges(graph)
    const run = symbolNode(graph, 'func', 'run')
    const defaultSymbol = symbolNode(graph, 'plugin', 'default')
    expect(run).toBeDefined()
    expect(defaultSymbol).toBeDefined()
    expect(graph.edges.some((edge) => edge.type === 'imports' && edge.source === 'src/use.ts' && edge.to === defaultSymbol!.id)).toBe(true)
    expect(graph.edges.some((edge) => edge.type === 'calls' && edge.source === 'src/use.ts' && edge.to === run!.id && edge.symbol === 'run')).toBe(true)
    expect(graph.pending_links.filter((link) => ['use', 'object'].includes(link.document_id))).toEqual([])
  })

  it('parses and resolves TypeScript import-type annotations without losing exports', async () => {
    const storage = new MemoryStorage()
    const entries = [
      await putCode(storage, 'target', 'src/target.ts', [
        'export interface RegistryLike { get(key: string): string }',
        "export function resolveStoreRoot(cwd: string): string { return cwd }",
      ].join('\n')),
      await putCode(storage, 'use', 'src/use.ts', [
        "import { resolveStoreRoot } from './target.js'",
        "export function caller(current: import('./target.ts').RegistryLike | undefined) {",
        '  return resolveStoreRoot(current?.get("key") ?? "none")',
        '}',
      ].join('\n')),
    ]
    const graph = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    noGatedEdges(graph)
    const resolve = symbolNode(graph, 'target', 'resolveStoreRoot')
    const get = symbolNode(graph, 'target', 'get')
    expect(resolve).toBeDefined()
    expect(get).toBeDefined()
    expect(graph.edges.some((edge) => edge.type === 'calls' && edge.source === 'src/use.ts' && edge.to === resolve!.id)).toBe(true)
    expect(graph.edges.some((edge) => edge.type === 'calls' && edge.source === 'src/use.ts' && edge.to === get!.id)).toBe(true)
    expect(graph.diagnostics.some((diagnostic) => diagnostic.document_id === 'use' && diagnostic.code === 'ast_syntax_error')).toBe(false)
    expect(graph.pending_links.filter((link) => link.document_id === 'use')).toEqual([])
  })

  it('resolves local re-exports of imported named and default bindings', async () => {
    const storage = new MemoryStorage()
    const entries = [
      await putCode(storage, 'target', 'src/target.ts', "export const TOKEN = 'x'\nexport default function run() { return 1 }\n"),
      await putCode(storage, 'barrel', 'src/barrel.ts', "import { TOKEN } from './target.js'\nimport run from './target.js'\nexport { TOKEN, run }\n"),
      await putCode(storage, 'use', 'src/use.ts', "import { TOKEN, run } from './barrel.js'\nexport function caller() { return [TOKEN, run()] }\n"),
    ]
    const graph = await materializeUnifiedKnowledgeGraph(storage, entries, { now: new Date('2026-01-01T00:00:00Z') })
    noGatedEdges(graph)
    const token = symbolNode(graph, 'target', 'TOKEN')
    const run = symbolNode(graph, 'target', 'run')
    expect(token).toBeDefined()
    expect(run).toBeDefined()
    expect(graph.edges.some((edge) => edge.type === 'imports' && edge.source === 'src/use.ts' && edge.to === token!.id && edge.symbol === 'TOKEN')).toBe(true)
    expect(graph.edges.some((edge) => edge.type === 'calls' && edge.source === 'src/use.ts' && edge.to === run!.id)).toBe(true)
    expect(graph.pending_links.filter((link) => link.document_id === 'use')).toEqual([])
  })
})
