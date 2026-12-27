/** Phase 6 DocLang reference-list, surname, line-broken identifier and missing-identifier regressions (#567). */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { MemoryStorage, type KnowledgeGraph } from '@saip/shared'
import { materializeUnifiedKnowledgeGraph } from '../src/lib/unified-graph-store.js'

const fixture = (name: string): string => readFileSync(fileURLToPath(new URL(`./fixtures/doclang/${name}`, import.meta.url)), 'utf8')

async function materializeFixture(name = 'phase6-reference-extraction.xml'): Promise<KnowledgeGraph> {
  const storage = new MemoryStorage()
  const source = `fixtures/${name}`
  await storage.put('knowledge/refs/manifest.json', JSON.stringify({
    id: 'refs', source, ext: '.xml', hash: 'h-refs', assets: [], doclang_key: 'knowledge/refs/doclang.dclg.xml',
  }))
  await storage.put('knowledge/refs/doclang.dclg.xml', fixture(name))
  return materializeUnifiedKnowledgeGraph(storage, [{ id: 'refs', source, ext: '.xml', hash: 'h-refs', collections: ['g'], assets: [] }], {
    now: new Date('2026-01-01T00:00:00Z'),
  })
}

function noGatedEdges(graph: KnowledgeGraph) {
  for (const edge of graph.edges) {
    if (edge.type === 'contains' || edge.type === 'asset') continue
    if (edge.resolution === 'declared' && edge.rule === undefined) continue
    expect(['resolved', 'external'], `published semantic edge ${edge.id} has ${edge.resolution}`).toContain(edge.resolution)
  }
}

describe('Phase 6 DocLang reference extraction', () => {
  it('splits ordered reference lists, preserves labels, merges page continuations and canonicalizes identifiers', async () => {
    const graph = await materializeFixture()
    noGatedEdges(graph)
    const entries = graph.nodes.filter((node) => node.type === 'reference' && node.attributes?.role === 'reference-entry')
    const labels = entries.map((node) => String(node.attributes?.label ?? '')).sort((a, b) => Number(a) - Number(b))
    expect(labels).toEqual(['1', '2', '3', '4', '34', '54'])

    const entry2 = entries.find((node) => node.attributes?.label === '2')!
    expect(entry2.attributes?.text).toContain('tuguese coast using satellite-derived predictors')
    expect(entry2.attributes?.identifiers).toEqual(['doi:10.5061/dryad.q573n5tvq'])

    const cites = graph.edges.filter((edge) => edge.type === 'cites' && edge.resolution === 'external')
    expect(cites).toEqual(expect.arrayContaining([
      expect.objectContaining({ to: 'url:https://proceedings.neurips.cc/paper_files/paper/2020/file/abc-Paper.pdf' }),
      expect.objectContaining({ to: 'doi:10.5061/dryad.q573n5tvq' }),
      expect.objectContaining({ to: 'doi:10.1371/journal.pcbi.1011036' }),
      expect.objectContaining({ to: 'arxiv:2504.05866' }),
      expect.objectContaining({ to: 'arxiv:2503.15847' }),
    ]))
    // The journal URL repeats the reference's DOI; the DOI is the canonical identity, not a second ambiguous target.
    expect(graph.nodes.some((node) => node.id === 'url:https://journals.plos.org/ploscombiol/article?id=10.1371/journal.pcbi.1011036')).toBe(false)
    expect(cites.some((edge) => String(edge.to).includes('ploscombiol'))).toBe(false)
  })

  it('matches full-name first authors by surname and leaves identifier-missing references gated', async () => {
    const graph = await materializeFixture()
    const cites = graph.edges.filter((edge) => edge.type === 'cites' && edge.resolution === 'external')
    expect(cites).toEqual(expect.arrayContaining([
      expect.objectContaining({ to: 'url:https://proceedings.neurips.cc/paper_files/paper/2020/file/abc-Paper.pdf' }),
      expect.objectContaining({ to: 'arxiv:2504.05866' }),
      expect.objectContaining({ to: 'arxiv:2503.15847' }),
    ]))
    const missing = graph.diagnostics.filter((diagnostic) => diagnostic.code === 'citation_identifier_missing')
    expect(missing.length).toBeGreaterThan(0)
    expect(missing.every((diagnostic) => diagnostic.resolution === 'unresolved')).toBe(true)
    const entry4 = graph.nodes.find((node) => node.attributes?.role === 'reference-entry' && node.attributes?.label === '4')!
    expect(graph.edges.some((edge) => edge.from === entry4.id && edge.type === 'cites')).toBe(false)
    expect((graph.pending_links ?? []).some((pending) => pending.code === 'citation_identifier_missing')).toBe(true)
  })

  it('keeps unlabelled bullet references separate from following unlabelled text references', async () => {
    const graph = await materializeFixture('phase6-unlabelled-references.xml')
    noGatedEdges(graph)
    const entries = graph.nodes.filter((node) => node.type === 'reference' && node.attributes?.role === 'reference-entry')
    expect(entries).toHaveLength(4)
    expect(new Set(entries.map((node) => (node.attributes?.identifiers as string[] | undefined)?.[0]))).toEqual(new Set([
      'doi:10.1029/2025ms005140',
      'arxiv:2404.14416',
      'arxiv:2101.07950',
      'doi:10.1029/2006wr005308',
    ]))
    expect(graph.edges.filter((edge) => edge.type === 'cites' && edge.resolution === 'external')).toHaveLength(4)
  })
})
