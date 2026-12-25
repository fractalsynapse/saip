import { describe, it, expect } from 'vitest'
import { MemoryStorage } from '@saip/shared'
import { extractDocumentGraph } from '../src/lib/structure-extractor.js'
import { buildCollectionGraph } from '../src/lib/collection-graph.js'
import { docxProcessor } from '../src/lib/doc-processors.js'
import { readFileSync } from 'node:fs'

describe('document structure graphs with assets and links (#487)', () => {
  it('emits code symbols and import reference nodes for module files', () => {
    const code = `import { readFile } from './fs.js'\nexport function run() {\n  return readFile('x')\n}\n`
    const graph = extractDocumentGraph(code, '.mjs')
    expect(graph.structured_by).toContain('code-structure-extractor')
    expect(graph.nodes.map((n) => n.type)).toEqual(expect.arrayContaining(['document', 'function', 'reference']))
    expect(graph.edges.some((e) => e.type === 'imports')).toBe(true)
    expect(graph.links).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'import', target: './fs.js' })]))
  })

  it('records markdown images and links with positions and asset nodes', () => {
    const md = '# Guide\n\n![Diagram](docs/diagram.png)\n\nSee [other](../other.md).\n'
    const graph = extractDocumentGraph(md, '.md', { assets: [{ key: 'diagram.png', mime: 'image/png', alt: 'Diagram' }] })
    expect(graph.nodes.some((n) => n.type === 'asset' && n.asset_key === 'diagram.png')).toBe(true)
    expect(graph.links?.some((l) => l.kind === 'image' && l.target === 'docs/diagram.png')).toBe(true)
    expect(graph.links?.some((l) => l.kind === 'markdown' && l.target === '../other.md')).toBe(true)
    const asset = graph.nodes.find((n) => n.type === 'asset')!
    expect(asset.char_range[1]).toBeGreaterThan(asset.char_range[0])
  })

  it('preserves embedded images from DOCX as assets with graph links', async () => {
    const docx = await docxProcessor.process(readFileSync(new URL('./fixtures/sample-image.docx', import.meta.url)), { sourceType: 'repository', ext: '.docx', source: 'manual.docx' })
    expect(docx.assets).toHaveLength(1)
    expect(docx.assets![0].mime).toBe('image/png')
    expect(docx.intermediate).toContain('assets/image-1.png')
  })

  it('joins document graphs into a collection index with resolved cross-document links and assets', async () => {
    const storage = new MemoryStorage()
    const write = async (id: string, source: string, structure: unknown) => {
      await storage.put(`knowledge/${id}/structure.json`, JSON.stringify(structure))
    }
    await write('doc-a', 'proj-0/src/a.ts', {
      version: '2.0', structured_by: 'code-structure-extractor@1.0.0',
      nodes: [
        { id: 'doc-root', type: 'document', char_range: [0, 50], parent: null, children: ['sym-1', 'imp-1'] },
        { id: 'sym-1', type: 'function', title: 'run', char_range: [0, 40], parent: 'doc-root', children: [] },
        { id: 'imp-1', type: 'reference', title: './b', target: './b', char_range: [0, 10], parent: 'doc-root', children: [] },
      ],
      edges: [{ from: 'doc-root', to: 'sym-1', type: 'contains' }],
      links: [{ kind: 'import', target: './b' }],
    })
    await write('doc-b', 'proj-0/src/b.ts', {
      version: '2.0', structured_by: 'code-structure-extractor@1.0.0',
      nodes: [{ id: 'doc-root', type: 'document', char_range: [0, 10], parent: null, children: ['asset-1'] },
        { id: 'asset-1', type: 'asset', title: 'diagram.png', asset_key: 'diagram.png', char_range: [0, 5], parent: 'doc-root', children: [] }],
      edges: [{ from: 'doc-root', to: 'asset-1', type: 'asset' }],
      links: [{ kind: 'markdown', target: 'https://example.test/docs' }],
    })
    const graph = await buildCollectionGraph(storage, 'projects', [
      { id: 'doc-a', source: 'proj-0/src/a.ts', ext: '.ts', hash: 'h1', collections: ['projects'], assets: [] },
      { id: 'doc-b', source: 'proj-0/src/b.ts', ext: '.ts', hash: 'h2', collections: ['projects'], assets: [{ key: 'diagram.png', mime: 'image/png' }] },
    ])
    expect(graph.summary).toMatchObject({ documents: 2, assets: 1, links: 2, unresolved_links: 0, external_links: 1, diagnostics: 0 })
    expect(graph.nodes.some((n) => n.id === 'node:doc-b:asset-1' && n.asset_key === 'diagram.png')).toBe(true)
    expect(graph.edges.some((e) => e.from === 'doc:doc-a' && e.to === 'doc:doc-b' && e.type === 'imports')).toBe(true)
    expect(graph.edges.some((e) => e.type === 'references' && e.to.startsWith('external:'))).toBe(true)
    expect(graph.documents['doc-a'].links[0].resolved).toBe('doc:doc-b')
  })

  it('stores AST parser identity, diagnostics and Elixir/Bash code structure (#506)', () => {
    const elixir = extractDocumentGraph('defmodule Foo do\n  def run(x), do: x\nend\n', '.ex')
    expect(elixir.structured_by).toContain('tree-sitter')
    expect(elixir.parser_version).toContain('tree-sitter')
    expect(elixir.diagnostics?.has_error).toBe(false)
    expect(elixir.nodes.some((n) => n.type === 'module' && n.title === 'Foo')).toBe(true)
    expect(elixir.nodes.some((n) => n.type === 'function' && n.title === 'run')).toBe(true)
    const bash = extractDocumentGraph('source ./lib.sh\nhello() { echo hi; }\n', '.sh')
    expect(bash.nodes.some((n) => n.type === 'function' && n.title === 'hello')).toBe(true)
    expect(bash.links?.some((l) => l.kind === 'import' && l.target === './lib.sh')).toBe(true)
  })
})
