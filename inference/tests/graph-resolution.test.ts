/** Phase 2 graph resolution, stable identity and legacy rebuild coverage (#506). */
import { describe, expect, it } from 'vitest'
import { createResolver, resolveGraphLink, type ResolutionDocument } from '../src/lib/graph-resolution.js'
import { extractDocumentGraph, rebuildDocumentStructure } from '../src/lib/structure-extractor.js'
import { buildCollectionGraph } from '../src/lib/collection-graph.js'
import { MemoryStorage } from '@saip/shared'

const doc = (id: string, source: string, assets?: Array<{ key: string }>): ResolutionDocument => ({ id, source, ...(assets ? { assets } : {}) })

describe('language-aware resolution (#506)', () => {
  it('resolves TypeScript .js specifiers, barrels and re-exports to .ts/.tsx members', () => {
    const entries = [doc('a', 'proj/src/a.ts'), doc('b', 'proj/src/b.ts'), doc('barrel', 'proj/src/index.ts', [])]
    const lookup = createResolver(entries)
    expect(resolveGraphLink(entries[0], { kind: 'import', target: './b.js', syntax: 'import' }, lookup).document?.id).toBe('b')
    expect(resolveGraphLink(entries[0], { kind: 'import', target: './missing.js', syntax: 'import' }, lookup).diagnostic?.code).toBe('module_not_found')
    expect(resolveGraphLink(entries[0], { kind: 'import', target: '../src', syntax: 'export' }, lookup).document?.id).toBe('barrel')
    expect(resolveGraphLink(entries[0], { kind: 'import', target: 'react', syntax: 'import' }, lookup).status).toBe('external')
  })

  it('resolves Python relative and package imports and records missing modules', () => {
    const entries = [doc('main', 'proj/pkg/main.py'), doc('mod', 'proj/pkg/module.py'), doc('sub', 'proj/pkg/sub/__init__.py'), doc('pkgmod', 'proj/package/module.py')]
    const lookup = createResolver(entries)
    expect(resolveGraphLink(entries[0], { kind: 'import', target: '.module', syntax: 'import' }, lookup).document?.id).toBe('mod')
    expect(resolveGraphLink(entries[0], { kind: 'import', target: 'package.module', syntax: 'import' }, lookup).document?.id).toBe('pkgmod')
    expect(resolveGraphLink(entries[0], { kind: 'import', target: '.missing', syntax: 'import' }, lookup).diagnostic?.code).toBe('python_relative_not_found')
    expect(resolveGraphLink(entries[0], { kind: 'import', target: 'unknown.module', syntax: 'import' }, lookup).diagnostic?.code).toBe('python_module_not_found')
  })

  it('resolves Elixir aliases/use/import directives to lib modules', () => {
    const entries = [doc('mod', 'proj/lib/foo/bar.ex'), doc('app', 'proj/lib/app.ex')]
    const lookup = createResolver(entries)
    for (const syntax of ['alias', 'use', 'import', 'require']) {
      expect(resolveGraphLink(entries[1], { kind: 'import', target: 'Foo.Bar', syntax }, lookup).document?.id).toBe('mod')
    }
    expect(resolveGraphLink(entries[1], { kind: 'import', target: 'Foo.Missing', syntax: 'alias' }, lookup).diagnostic?.code).toBe('elixir_module_not_found')
  })

  it('resolves Rust crate/self/super modules and classifies std as external', () => {
    const entries = [doc('lib', 'proj/src/lib.rs'), doc('module', 'proj/src/module.rs'), doc('inner', 'proj/src/module/inner.rs')]
    const lookup = createResolver(entries)
    expect(resolveGraphLink(entries[0], { kind: 'import', target: 'crate::module::Thing', syntax: 'use' }, lookup).document?.id).toBe('module')
    expect(resolveGraphLink(entries[1], { kind: 'import', target: 'self::inner::x', syntax: 'use' }, lookup).document?.id).toBe('inner')
    expect(resolveGraphLink(entries[0], { kind: 'import', target: 'std::fmt::Display', syntax: 'use' }, lookup).status).toBe('external')
    expect(resolveGraphLink(entries[0], { kind: 'import', target: 'crate::missing', syntax: 'use' }, lookup).diagnostic?.code).toBe('rust_module_not_found')
  })

  it('resolves Bash source/dot targets and records missing sources', () => {
    const entries = [doc('run', 'proj/scripts/run.sh'), doc('lib', 'proj/scripts/lib.sh')]
    const lookup = createResolver(entries)
    expect(resolveGraphLink(entries[0], { kind: 'import', target: './lib.sh', syntax: 'source' }, lookup).document?.id).toBe('lib')
    expect(resolveGraphLink(entries[0], { kind: 'import', target: './missing.sh', syntax: 'source' }, lookup).diagnostic?.code).toBe('bash_source_not_found')
  })

  it('resolves root-relative Markdown links, stored assets and external URLs', () => {
    const entries = [doc('guide', 'proj/docs/guide.md', [{ key: 'fig.png' }]), doc('other', 'proj/docs/other.md'), doc('root', 'proj/reference/braces.md')]
    const lookup = createResolver(entries)
    expect(resolveGraphLink(entries[0], { kind: 'markdown', target: 'reference/braces.md' }, lookup).document?.id).toBe('root')
    expect(resolveGraphLink(entries[0], { kind: 'image', target: 'assets/fig.png' }, lookup).status).toBe('asset')
    expect(resolveGraphLink(entries[0], { kind: 'image', target: 'assets/missing.png' }, lookup).diagnostic?.code).toBe('asset_not_found')
    expect(resolveGraphLink(entries[0], { kind: 'markdown', target: 'https://example.test/docs' }, lookup).status).toBe('external')
    expect(resolveGraphLink(entries[0], { kind: 'markdown', target: 'nope/missing.md' }, lookup).diagnostic?.code).toBe('markdown_target_not_found')
  })
})

describe('graph v3 resolution integration (#506)', () => {
  it('builds symbol-level import edges and records missing-symbol diagnostics', async () => {
    const storage = new MemoryStorage()
    const put = async (id: string, source: string, text: string) => {
      await storage.put(`knowledge/${id}/structure.json`, JSON.stringify(extractDocumentGraph(text, source.endsWith('.ts') ? '.ts' : '.md')))
    }
    await put('a', 'proj/src/a.ts', "import { run, missing } from './b.js'\nexport function caller() { return run() }\n")
    await put('b', 'proj/src/b.ts', 'export function run() { return 1 }\n')
    const graph = await buildCollectionGraph(storage, 'proj', [
      { id: 'a', source: 'proj/src/a.ts', ext: '.ts', collections: ['proj'], assets: [] },
      { id: 'b', source: 'proj/src/b.ts', ext: '.ts', collections: ['proj'], assets: [] },
    ])
    expect(graph.version).toBe('3.0')
    expect(graph.id_scheme).toBe('stable-v3')
    expect(graph.edges.some((e) => e.from === 'doc:a' && e.to === 'doc:b' && e.type === 'imports')).toBe(true)
    expect(graph.edges.some((e) => e.from.startsWith('node:a:imp-') && e.to.startsWith('node:b:sym-') && e.type === 'imports' && e.symbol === 'run')).toBe(true)
    expect(graph.diagnostics.some((d) => d.code === 'imported_symbol_not_found' && d.link.target === './b.js')).toBe(true)
  })

  it('does not count stored asset links as unresolved and records missing-asset diagnostics', async () => {
    const storage = new MemoryStorage()
    await storage.put('knowledge/img/structure.json', JSON.stringify(extractDocumentGraph('# Guide\n\n![Fig](assets/fig.png)\n', '.md', { assets: [{ key: 'fig.png', mime: 'image/png' }] })))
    const graph = await buildCollectionGraph(storage, 'docs', [
      { id: 'img', source: 'proj/docs/guide.md', ext: '.md', collections: ['docs'], assets: [{ key: 'fig.png', mime: 'image/png' }] },
    ])
    expect(graph.summary).toMatchObject({ links: 1, unresolved_links: 0, external_links: 0 })
    expect(graph.documents.img.links[0].resolved).toMatch(/^node:img:asset-/)

    const storage2 = new MemoryStorage()
    await storage2.put('knowledge/img2/structure.json', JSON.stringify(extractDocumentGraph('# Guide\n\n![Fig](assets/missing.png)\n', '.md')))
    const graph2 = await buildCollectionGraph(storage2, 'docs', [
      { id: 'img2', source: 'proj/docs/guide.md', ext: '.md', collections: ['docs'], assets: [] },
    ])
    expect(graph2.summary.unresolved_links).toBe(1)
    expect(graph2.diagnostics[0]).toMatchObject({ code: 'asset_not_found', document_id: 'img2' })
  })

  it('records unresolved internal imports with named diagnostics rather than dropping them', async () => {
    const storage = new MemoryStorage()
    await storage.put('knowledge/app/structure.json', JSON.stringify(extractDocumentGraph("import { x } from './missing.js'\n", '.ts')))
    const graph = await buildCollectionGraph(storage, 'appcol', [
      { id: 'app', source: 'proj/src/app.ts', ext: '.ts', collections: ['appcol'], assets: [] },
    ])
    expect(graph.summary.unresolved_links).toBe(1)
    expect(graph.documents.app.links[0].resolution).toMatchObject({ status: 'unresolved', code: 'module_not_found' })
    expect(graph.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'module_not_found', document_id: 'app', rule: 'ts-relative' })]))
  })
})

describe('stable ids and legacy rebuilds (#506)', () => {
  it('keeps symbol and import ids stable across re-parses and unrelated text changes', () => {
    const source = "import { run } from './b.js'\nexport function run() { return 1 }\n"
    const first = extractDocumentGraph(source, '.ts')
    const second = extractDocumentGraph(source, '.ts')
    const shifted = extractDocumentGraph(`// added comment\n\n${source}`, '.ts')
    const ids = (graph: ReturnType<typeof extractDocumentGraph>) => graph.nodes.filter((n) => n.type !== 'document').map((n) => n.id)
    expect(ids(second)).toEqual(ids(first))
    expect(ids(shifted)).toEqual(ids(first))
    expect(first.nodes.find((n) => n.title === 'run')?.id).toMatch(/^sym-/)
    expect(first.links?.[0].id).toMatch(/^imp-/)
  })

  it('rebuilds a legacy v2 code structure into stable v3 ids and maps legacy ids', () => {
    const processed = "import { run } from './b.js'\nexport function run() { return 1 }\n"
    const manifest = { id: 'legacy-code', source: 'proj/src/a.ts', assets: [] }
    const oldStructure = {
      version: '2.0', structured_by: 'code-structure-extractor@1.0.0',
      nodes: [
        { id: 'doc-root', type: 'document', char_range: [0, processed.length], parent: null, children: ['sym-1', 'imp-1'] },
        { id: 'sym-1', type: 'function', title: 'run', char_range: [35, 66], parent: 'doc-root', children: [] },
        { id: 'imp-1', type: 'reference', title: './b.js', target: './b.js', char_range: [0, 31], parent: 'doc-root', children: [] },
      ],
      edges: [],
      links: [{ kind: 'import', target: './b.js' }],
    }
    const rebuilt = rebuildDocumentStructure({ processed, manifest, oldStructure })
    expect(rebuilt.structure.version).toBe('3.0')
    expect(rebuilt.structure.id_scheme).toBe('stable-v3')
    const fn = rebuilt.structure.nodes.find((n) => n.title === 'run')
    const imp = rebuilt.structure.nodes.find((n) => n.target === './b.js')
    expect(fn?.id).toMatch(/^sym-/)
    expect(fn?.legacy_id).toBe('sym-1')
    expect(imp?.id).toMatch(/^imp-/)
    expect(imp?.legacy_id).toBe('imp-1')
    const again = rebuildDocumentStructure({ processed, manifest, oldStructure: rebuilt.structure })
    expect(again.structure.nodes.map((n) => n.id)).toEqual(rebuilt.structure.nodes.map((n) => n.id))
    expect(again.structure.links?.length).toBe(rebuilt.structure.links?.length)
    expect(again.structure.exports).toEqual(rebuilt.structure.exports)
  })
  it('indexes members by basename while preserving deterministic suffix ambiguity order', () => {
    const entries = [doc('a', 'proj/a/shared.py'), doc('b', 'proj/b/shared.py'), doc('c', 'proj/c/other.py')]
    const lookup = createResolver(entries)
    expect(lookup.byBasename.get('shared.py')?.map((entry) => entry.id)).toEqual(['a', 'b'])
    const outcome = resolveGraphLink(doc('caller', 'proj/caller.py'), { kind: 'import', target: 'shared', syntax: 'import' }, lookup)
    expect(outcome.status).toBe('ambiguous')
    expect(outcome.candidates).toEqual(['proj/a/shared.py', 'proj/b/shared.py'])
  })

  it('indexes symbols by name and preserves deterministic global fallback order', () => {
    const entries = [
      { ...doc('a', 'proj/a/callee1.ts'), symbols: [{ name: 'run', node_id: 'sym:a:run' }] },
      { ...doc('b', 'proj/b/callee2.ts'), symbols: [{ name: 'run', node_id: 'sym:b:run' }, { name: 'other', node_id: 'sym:b:other' }] },
    ]
    const lookup = createResolver(entries)
    expect(lookup.bySymbolName.get('run')?.map((item) => item.entry.id)).toEqual(['a', 'b'])
    const outcome = resolveGraphLink(doc('caller', 'proj/caller.ts'), { kind: 'call', target: 'run' }, lookup)
    expect(outcome.status).toBe('ambiguous')
    expect(outcome.candidates).toEqual(['proj/a/callee1.ts', 'proj/b/callee2.ts'])
  })

})
