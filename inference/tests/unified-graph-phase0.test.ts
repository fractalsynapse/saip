/** Phase 0 high-precision semantics: gated unresolved/ambiguous links, canonical externals and diagnostics. */
import { describe, expect, it } from 'vitest'
import { MemoryStorage, type KnowledgeGraph } from '@saip/shared'
import { extractDocumentGraph } from '../src/lib/structure-extractor.js'
import { materializeUnifiedKnowledgeGraph } from '../src/lib/unified-graph-store.js'
import { canonicalExternalIdentity } from '../src/lib/graph-identity.js'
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

async function putDocLang(storage: MemoryStorage, id: string, source: string, doclang: string): Promise<GraphDocumentEntry> {
  const ext = extensionOf(source)
  await storage.put(`knowledge/${id}/manifest.json`, JSON.stringify({
    id, source, ext, hash: `h-${id}`, assets: [], doclang_key: `knowledge/${id}/doclang.dclg.xml`,
  }))
  await storage.put(`knowledge/${id}/doclang.dclg.xml`, doclang)
  return { id, source, ext, hash: `h-${id}`, collections: ['g'], assets: [] }
}

function noGatedEdges(graph: KnowledgeGraph) {
  for (const edge of graph.edges) {
    if (edge.type === 'contains' || edge.type === 'asset') continue
    if (edge.resolution === 'declared' && edge.rule === undefined) continue
    expect(['resolved', 'external'], `published semantic edge ${edge.id} has ${edge.resolution}`).toContain(edge.resolution)
  }
  for (const node of graph.nodes) {
    if (node.type === 'external') expect(node.id.startsWith('external:')).toBe(false)
  }
}

describe('Phase 0 high-precision semantic gating', () => {
  it('uses canonical external identities instead of external:<hash> placeholders', async () => {
    expect(canonicalExternalIdentity('external-ts-package', 'react').id).toBe('npm:react')
    expect(canonicalExternalIdentity('external-python-package', 'requests').id).toBe('python:requests')
    expect(canonicalExternalIdentity('external-url', 'https://example.test/guide').id).toBe('url:https://example.test/guide')

    const storage = new MemoryStorage()
    const code = await putCode(storage, 'client', 'src/client.ts', "import React from 'react'\nexport const component = React\n")
    const md = await putDocLang(storage, 'readme', 'README.md', '<doclang version="0.11"><heading>Readme</heading><text><href uri="https://example.test/guide">Guide</href></text></doclang>')
    const graph = await materializeUnifiedKnowledgeGraph(storage, [code, md], { now: new Date('2026-01-01T00:00:00Z') })
    expect(graph.nodes.find((node) => node.id === 'npm:react')).toMatchObject({ type: 'external', title: 'react' })
    expect(graph.nodes.some((node) => node.id.startsWith('external:'))).toBe(false)
    expect(graph.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'imports', to: 'npm:react', resolution: 'external' }),
    ]))
    expect(graph.nodes.find((node) => node.id === 'url:https://example.test/guide')).toMatchObject({ type: 'external' })
    expect(graph.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'references', to: 'url:https://example.test/guide', resolution: 'external' }),
    ]))
    noGatedEdges(graph)
  })

  it('gates ctx.plugin and metrics.counter calls, keeping rule, reference node, location and pending link', async () => {
    const storage = new MemoryStorage()
    const doc = await putCode(storage, 'a', 'src/a.ts', "export function caller(ctx: unknown) {\n  ctx.plugin('x')\n  metrics.counter('y')\n}\n")
    const graph = await materializeUnifiedKnowledgeGraph(storage, [doc], { now: new Date('2026-01-01T00:00:00Z') })
    expect(graph.edges.some((edge) => edge.type === 'calls')).toBe(false)
    noGatedEdges(graph)

    for (const target of ['plugin', 'counter']) {
      const diagnostic = graph.diagnostics.find((item) => item.link?.target === target)
      expect(diagnostic, `diagnostic for ${target}`).toMatchObject({
        code: 'call_target_not_found', resolution: 'unresolved', document_id: 'a',
      })
      expect(diagnostic?.source_node).toMatch(/^node:a:/)
      expect(diagnostic?.rule).toMatch(/^call-/)
      expect(diagnostic?.char_range).toHaveLength(2)
      expect(graph.nodes.some((node) => node.id === diagnostic?.source_node)).toBe(true)
      const pending = graph.pending_links?.find((item) => item.link.target === target && item.link.kind === 'call')
      expect(pending).toMatchObject({
        document_id: 'a', source_node: diagnostic?.source_node, rule: diagnostic?.rule, resolution: 'unresolved',
        code: 'call_target_not_found',
      })
      expect(pending?.link.char_range).toEqual(diagnostic?.char_range)
    }
  })

  it('gates duplicate symbol names across packages as ambiguous diagnostics with candidates', async () => {
    const storage = new MemoryStorage()
    const p1 = await putCode(storage, 'p1', 'pkg1/index.ts', 'export function run() { return 1 }\n')
    const p2 = await putCode(storage, 'p2', 'pkg2/index.ts', 'export function run() { return 2 }\n')
    const a = await putCode(storage, 'a', 'src/a.ts', 'export function caller() { return run() }\n')
    const graph = await materializeUnifiedKnowledgeGraph(storage, [p1, p2, a], { now: new Date('2026-01-01T00:00:00Z') })
    expect(graph.edges.some((edge) => edge.type === 'calls')).toBe(false)
    noGatedEdges(graph)
    const diagnostic = graph.diagnostics.find((item) => item.link?.target === 'run')
    expect(diagnostic).toMatchObject({
      code: 'ambiguous_call_target', resolution: 'ambiguous', rule: 'call-symbol', document_id: 'a',
    })
    expect(diagnostic?.candidates).toEqual(expect.arrayContaining(['pkg1/index.ts', 'pkg2/index.ts']))
    expect(diagnostic?.source_node).toMatch(/^node:a:/)
    expect(diagnostic?.char_range).toHaveLength(2)
    const pending = graph.pending_links?.find((item) => item.link.target === 'run' && item.link.kind === 'call')
    expect(pending).toMatchObject({ resolution: 'ambiguous', source_node: diagnostic?.source_node, rule: 'call-symbol' })
    expect(pending?.candidates).toEqual(expect.arrayContaining(['pkg1/index.ts', 'pkg2/index.ts']))
  })

  it('gates calls through barrel re-exports and tsconfig path aliases when the exported target is missing', async () => {
    const storage = new MemoryStorage()
    const impl = await putCode(storage, 'impl', 'src/impl.ts', 'export function run() { return 1 }\n')
    const barrel = await putCode(storage, 'barrel', 'src/barrel.ts', "export { run } from './impl.js'\n")
    const a = await putCode(storage, 'a', 'src/a.ts', "import { missing } from './barrel.js'\nexport function caller() { return missing() }\n")
    const alias = await putCode(storage, 'alias', 'src/alias.ts', "import { missing as aliased } from '@app/lib/barrel.js'\nexport function aliasCaller() { return aliased() }\n")
    const tsconfigText = '{ "compilerOptions": { "baseUrl": ".", "paths": { "@app/lib/*": ["src/*"] } } }'
    await storage.put('knowledge/tsconfig/manifest.json', JSON.stringify({ id: 'tsconfig', source: 'tsconfig.json', ext: '.json', hash: 'h-tsconfig', assets: [], processed_key: 'knowledge/tsconfig/processed.md' }))
    await storage.put('knowledge/tsconfig/processed.md', tsconfigText)
    await storage.put('knowledge/tsconfig/structure.json', JSON.stringify(extractDocumentGraph(tsconfigText, '.json')))
    const tsconfig: GraphDocumentEntry = { id: 'tsconfig', source: 'tsconfig.json', ext: '.json', hash: 'h-tsconfig', collections: ['g'], assets: [] }
    const graph = await materializeUnifiedKnowledgeGraph(storage, [impl, barrel, a, alias, tsconfig], { now: new Date('2026-01-01T00:00:00Z') })
    noGatedEdges(graph)
    expect(graph.edges.some((edge) => edge.type === 'calls')).toBe(false)
    expect(graph.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'imports', to: 'doc:barrel', resolution: 'resolved', rule: 'ts-relative' }),
      expect.objectContaining({ type: 'imports', to: 'doc:barrel', resolution: 'resolved', rule: 'tsconfig-path', source: 'src/alias.ts' }),
    ]))

    for (const documentId of ['a', 'alias']) {
      const diagnostic = graph.diagnostics.find((item) => item.document_id === documentId && item.link?.kind === 'call')
      expect(diagnostic).toMatchObject({ resolution: 'unresolved', rule: 'call-import-binding', code: 'call_target_not_found' })
      expect(graph.pending_links?.some((item) => item.document_id === documentId && item.link.kind === 'call' && item.resolution === 'unresolved')).toBe(true)
      const importDiagnostic = graph.diagnostics.find((item) => item.document_id === documentId && item.link?.kind === 'import')
      expect(importDiagnostic).toMatchObject({ code: 'imported_symbol_not_found', resolution: 'unresolved' })
    }
  })

  it('resolves directory and anchored Markdown links and gates missing directory/anchor links', async () => {
    const storage = new MemoryStorage()
    const docsReadme = await putDocLang(storage, 'docs-readme', 'docs/README.md', '<doclang version="0.11"><heading>Docs</heading></doclang>')
    const guide = await putDocLang(storage, 'guide', 'docs/guide.md', '<doclang version="0.11"><heading>Guide</heading><text id="install">Install</text></doclang>')
    const readme = await putDocLang(storage, 'readme', 'README.md', `<doclang version="0.11">
      <heading>Readme</heading>
      <text><href uri="docs">Docs</href></text>
      <text><href uri="docs/guide.md#install">Guide</href></text>
      <text><href uri="docs/missing-dir">Missing docs</href></text>
      <text><href uri="#local">Local anchor</href></text>
    </doclang>`)
    const graph = await materializeUnifiedKnowledgeGraph(storage, [docsReadme, guide, readme], { now: new Date('2026-01-01T00:00:00Z') })
    noGatedEdges(graph)
    const refEdges = graph.edges.filter((edge) => edge.type === 'references')
    expect(refEdges).toEqual(expect.arrayContaining([
      expect.objectContaining({ to: 'doc:docs-readme', resolution: 'resolved' }),
      expect.objectContaining({ to: 'doc:guide', resolution: 'resolved' }),
    ]))
    expect(graph.edges.some((edge) => edge.type === 'references' && edge.to.startsWith('doc:missing'))).toBe(false)

    const missingDir = graph.diagnostics.find((item) => item.link?.target === 'docs/missing-dir')
    expect(missingDir).toMatchObject({ code: 'markdown_target_not_found', resolution: 'unresolved', rule: 'markdown-relative' })
    expect(missingDir?.source_node).toMatch(/^node:readme:/)
    expect(missingDir?.char_range).toHaveLength(2)
    expect(graph.pending_links?.some((item) => item.link.target === 'docs/missing-dir' && item.resolution === 'unresolved')).toBe(true)

    const anchor = graph.diagnostics.find((item) => item.link?.target === '#local')
    expect(anchor).toMatchObject({ code: 'missing_link_target', resolution: 'unresolved', rule: 'markdown-link' })
    expect(anchor?.source_node).toMatch(/^node:readme:/)
    expect(graph.pending_links?.some((item) => item.link.target === '#local' && item.resolution === 'unresolved')).toBe(true)
  })
})
