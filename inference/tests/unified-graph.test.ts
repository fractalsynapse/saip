/** Phase 3 unified DocLang + AST graph coverage (#506). */
import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '@saip/shared'
import { adaptDocLang } from '../src/lib/doclang-graph.js'
import { adaptAstGraph } from '../src/lib/ast-graph.js'
import { buildUnifiedKnowledgeGraph } from '../src/lib/unified-graph.js'
import { extractDocumentGraph } from '../src/lib/structure-extractor.js'
import type { KnowledgeGraph } from '@saip/shared'

const allowedNodeTypes = new Set(['document', 'heading', 'paragraph', 'code', 'table', 'table_row', 'table_cell', 'formula', 'figure', 'page', 'asset', 'reference', 'external', 'function', 'class', 'method', 'interface', 'type', 'struct', 'enum', 'const', 'macro', 'module'])
const allowedEdgeTypes = new Set(['contains', 'references', 'imports', 'asset', 'cites', 'previous', 'next', 'defines', 'calls', 'implements', 'extends', 'documents'])

const DOCLANG = `<doclang version="0.11">
  <heading>Top</heading>
  <text>Intro with <href uri="./other.md">Other</href> and <formula>x^2</formula>.</text>
  <heading level="2">Section</heading>
  <table>
    <caption>Table 1</caption>
    <ched/>A<ched/>B<nl/><fcel/>1<fcel/>2<nl/>
  </table>
  <picture><label value="natural_image"/></picture>
  <formula>E = mc^2</formula>
</doclang>`

const code = "import { run } from './other.js'\nexport function run() { return 1 }\n"

async function putDoc(storage: MemoryStorage, id: string, input: {
  source: string
  collections: string[]
  doclang?: string
  structure?: unknown
  ext?: string
  assets?: Array<{ key: string; caption?: string; mime?: string }>
}) {
  const manifest = {
    id, source: input.source, ...(input.ext ? { ext: input.ext } : {}), hash: `h-${id}`,
    assets: input.assets ?? [], ...(input.doclang ? { doclang_key: `knowledge/${id}/doclang.dclg.xml` } : {}),
  }
  await storage.put(`knowledge/${id}/manifest.json`, JSON.stringify(manifest))
  if (input.doclang) await storage.put(`knowledge/${id}/doclang.dclg.xml`, input.doclang)
  if (input.structure) await storage.put(`knowledge/${id}/structure.json`, JSON.stringify(input.structure))
}

function assertSchema(graph: KnowledgeGraph) {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]))
  const observations = new Set(graph.observations.map((o) => o.id))
  for (const node of graph.nodes) {
    expect(allowedNodeTypes.has(node.type), `unknown node type ${node.type}`).toBe(true)
    expect(node.id).toBeTruthy(); expect(node.doc_id).toBeTypeOf('string'); expect(node.source).toBeTypeOf('string')
    expect(Array.isArray(node.observation_ids)).toBe(true); expect(node.observation_ids.length).toBeGreaterThan(0)
    for (const id of node.observation_ids) expect(observations.has(id), `unknown node observation ${id}`).toBe(true)
  }
  for (const edge of graph.edges) {
    expect(allowedEdgeTypes.has(edge.type), `unknown edge type ${edge.type}`).toBe(true)
    expect(nodes.has(edge.from), `edge from missing node ${edge.from}`).toBe(true)
    expect(nodes.has(edge.to), `edge to missing node ${edge.to}`).toBe(true)
    expect(edge.observation_ids.length).toBeGreaterThan(0)
    for (const id of edge.observation_ids) expect(observations.has(id), `unknown edge observation ${id}`).toBe(true)
  }
  for (const observation of graph.observations) {
    for (const id of observation.node_ids) expect(nodes.has(id), `observation node missing ${id}`).toBe(true)
    for (const id of observation.edge_ids) expect(graph.edges.some((edge) => edge.id === id), `observation edge missing ${id}`).toBe(true)
  }
  for (const diagnostic of graph.diagnostics) expect(observations.has(diagnostic.observation_id)).toBe(true)
}

describe('DocLang adapter coverage (#506)', () => {
  it('projects headings, paragraphs, tables, formulas, figures, assets and hrefs', () => {
    const result = adaptDocLang({ id: 'd', source: 'docs/guide.md', ext: '.md' }, DOCLANG, [{ key: 'fig.png', caption: 'Figure 1: Diagram', mime: 'image/png' }])
    const types = new Set(result.nodes.map((node) => node.type))
    expect([...types]).toEqual(expect.arrayContaining(['document', 'heading', 'paragraph', 'table', 'formula', 'figure', 'asset', 'reference']))
    const top = result.nodes.find((node) => node.type === 'heading' && node.title === 'Top')!
    const section = result.nodes.find((node) => node.type === 'heading' && node.title === 'Section')!
    expect(section.parent).toBe(top.id)
    expect(result.nodes.find((node) => node.type === 'table')).toMatchObject({ title: 'Table 1', attributes: { rows: 2, columns: 2, caption: 'Table 1' } })
    expect(result.nodes.find((node) => node.type === 'formula' && node.attributes?.formula === 'E = mc^2')).toBeTruthy()
    expect(result.nodes.find((node) => node.type === 'figure')).toMatchObject({ asset_key: 'fig.png', attributes: { picture_index: 0, caption: 'Figure 1: Diagram' } })
    expect(result.nodes.find((node) => node.type === 'asset')).toMatchObject({ asset_key: 'fig.png' })
    expect(result.nodes.find((node) => node.type === 'reference')).toMatchObject({ target: './other.md', title: 'Other' })
    expect(result.links.some((link) => link.kind === 'markdown' && link.target === './other.md')).toBe(true)
    expect(result.edges.some((edge) => edge.type === 'asset')).toBe(true)
  })
})

describe('AST adapter on the unified schema (#506)', () => {
  it('projects symbols, imports, references and assets into the shared node/edge contract', () => {
    const structure = extractDocumentGraph(code, '.ts')
    const result = adaptAstGraph({ id: 'a', source: 'src/a.ts', ext: '.ts' }, structure)
    expect(result.nodes.find((node) => node.type === 'document')?.id).toBe('doc:a')
    expect(result.nodes.some((node) => node.type === 'function' && node.title === 'run')).toBe(true)
    expect(result.nodes.some((node) => node.type === 'reference' && node.target === './other.js')).toBe(true)
    expect(result.edges.some((edge) => edge.type === 'imports')).toBe(true)
    expect(result.links[0]).toMatchObject({ kind: 'import', target: './other.js', names: ['run'], syntax: 'import' })
  })
})

describe('merged cross-collection unified graph (#506)', () => {
  it('merges DocLang and AST nodes with per-observation provenance and resolves across collections', async () => {
    const storage = new MemoryStorage()
    const astStructure = extractDocumentGraph(code, '.ts')
    astStructure.nodes.push({ id: 'asset-1', type: 'asset', title: 'Figure 1: Diagram', asset_key: 'fig.png', char_range: [0, 1], parent: 'doc-root', children: [] })
    astStructure.edges.push({ from: 'doc-root', to: 'asset-1', type: 'asset' })
    await putDoc(storage, 'a', { source: 'colA/a.ts', collections: ['colA'], doclang: DOCLANG, ext: '.ts', structure: astStructure, assets: [{ key: 'fig.png', caption: 'Figure 1: Diagram' }] })
    await putDoc(storage, 'b', { source: 'colA/other.md', collections: ['colA', 'colB'], ext: '.md', doclang: '<doclang version="0.11"><heading>Other</heading><text>Other body.</text></doclang>' })
    const entries = [
      { id: 'a', source: 'colA/a.ts', ext: '.ts', hash: 'h-a', collections: ['colA'], assets: [{ key: 'fig.png', mime: 'image/png', caption: 'Figure 1: Diagram' }] },
      { id: 'b', source: 'colA/other.md', ext: '.md', hash: 'h-b', collections: ['colA', 'colB'], assets: [] },
    ]
    const graph = await buildUnifiedKnowledgeGraph(storage, entries, { collections: ['colA', 'colB'], now: new Date('2026-01-01T00:00:00Z') })
    assertSchema(graph)
    expect(graph.summary).toMatchObject({ collections: 2, documents: 2, doclang_observations: 3, ast_observations: 1 })
    const docNode = graph.nodes.find((node) => node.id === 'doc:a')!
    expect(docNode.observation_ids).toHaveLength(2)
    expect(graph.observations.filter((o) => o.document_id === 'a').map((o) => o.adapter).sort()).toEqual(['code-ast', 'doclang'])
    // The document node and stored asset node are asserted by both adapters.
    const asset = graph.nodes.find((node) => node.type === 'asset' && node.asset_key === 'fig.png')!
    expect(asset.observation_ids).toHaveLength(2)
    expect(asset.observation_ids).toEqual(docNode.observation_ids)
    // Link from the DocLang href resolves to the other collection's document.
    expect(graph.edges.some((edge) => edge.from.endsWith(':ref-') || edge.from === 'doc:b')).toBe(true)
    expect(graph.edges.some((edge) => edge.type === 'references' && edge.to === 'doc:b')).toBe(true)
    // Cross-collection doc b carries observations for both memberships.
    expect(graph.observations.filter((o) => o.document_id === 'b').map((o) => o.collection)).toEqual(['colA', 'colB'])
    // Same graph from reversed input order is deterministic.
    const again = await buildUnifiedKnowledgeGraph(storage, [...entries].reverse(), { collections: ['colA', 'colB'], now: new Date('2026-01-01T00:00:00Z') })
    expect(JSON.stringify(again)).toBe(JSON.stringify(graph))
  })

  it('records named resolution diagnostics without external placeholder edges for unresolved DocLang hrefs and AST imports', async () => {
    const storage = new MemoryStorage()
    await putDoc(storage, 'a', { source: 'colA/a.ts', collections: ['colA'], doclang: DOCLANG, ext: '.ts', structure: extractDocumentGraph("import { x } from './missing.js'\n", '.ts') })
    const graph = await buildUnifiedKnowledgeGraph(storage, [
      { id: 'a', source: 'colA/a.ts', ext: '.ts', hash: 'h-a', collections: ['colA'], assets: [] },
    ], { collections: ['colA'], now: new Date('2026-01-01T00:00:00Z') })
    assertSchema(graph)
    expect(graph.diagnostics.some((d) => d.code === 'module_not_found' && d.adapter === 'code-ast')).toBe(true)
    expect(graph.diagnostics.some((d) => d.code === 'markdown_target_not_found' && d.adapter === 'doclang')).toBe(true)
    expect(graph.nodes.some((node) => node.type === 'external' && node.target === './other.md')).toBe(false)
    expect(graph.edges.some((edge) => edge.to.startsWith('external:'))).toBe(false)
    expect(graph.diagnostics.find((diagnostic) => diagnostic.link?.target === './other.md')).toMatchObject({
      code: 'markdown_target_not_found', resolution: 'unresolved', rule: 'markdown-relative',
    })
    expect(graph.diagnostics.find((diagnostic) => diagnostic.link?.target === './missing.js')).toMatchObject({
      code: 'module_not_found', resolution: 'unresolved', rule: 'ts-relative',
    })
  })
})
