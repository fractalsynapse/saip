/**
 * Continuous-improvement tuning knobs (#376):
 * - boost_docs: per-document oversampling from weak-spot analysis
 * - code_weight: code-vs-prose sampling ratio
 * - structure-aware chunking: chunks split at heading boundaries from structure.json
 *
 * The reassembly invariant stays intact at weight 1 (no params); weights only duplicate,
 * never mutate — every emitted row is still a byte-exact slice of the source.
 */
import { describe, it, expect } from 'vitest'
import { Context } from 'cordis'
import { MemoryStorage, type LearningJobRecord } from '@saip/shared'

const job = (params: Record<string, unknown>): LearningJobRecord => ({
  id: 'train-boost-001', caller: 'adrian', adapter: 'ml-engineer', strategy: 'knowledge_embedding',
  data_scopes: ['documents'], data_ids: [], params, inherited: { strategy: true, data_scopes: true },
  status: 'queued', history: [], created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
} as LearningJobRecord)

const md = `# Rebase\n\nTo rebase onto staging, run \`git fetch && git rebase origin/staging\`.\n\n## Undoing\n\nUse \`git rebase --abort\` mid-conflict to return to the pre-rebase state.\n`
const py = `def resolve_conflict(path):\n    """Read both sides."""\n    return open(path).read()\n`

async function corpus() {
  const storage = new MemoryStorage()
  const put = async (doc: string, ext: string, text: string, sourceType: string) => {
    await storage.put(`knowledge/${doc}/source${ext}`, text)
    await storage.put(`knowledge/${doc}/processed.md`, text)
    await storage.put(`knowledge/${doc}/manifest.json`, JSON.stringify({
      id: doc, source: `f${ext}`, source_type: sourceType, ext,
      processed_key: `knowledge/${doc}/processed.md`, size_bytes: text.length,
      hash: 'sha256:x', created_at: '2026-01-01T00:00:00Z',
    }))
  }
  await put('doc-a', '.md', md, 'document')
  await put('doc-b', '.py', py, 'repository')
  await storage.put('knowledge/_index.json', JSON.stringify({
    documents: { 'doc-a': { id: 'doc-a' }, 'doc-b': { id: 'doc-b' } },
  }))
  return storage
}

async function plugin() {
  const { KnowledgeEmbeddingService } = await import('../src/plugins/strategy-knowledge-embedding.js')
  const ctx = new Context()
  await ctx.plugin(KnowledgeEmbeddingService as never)
  return (ctx as any).knowledgeEmbedding
}

const rowsFor = async (params: Record<string, unknown>) => {
  const ke = await plugin()
  return ke.build({ storage: await corpus(), job: job(params) })
}

describe('boost_docs (#376 continuous improvement)', () => {
  it('no params: each document appears exactly once per chunk (invariant preserved)', async () => {
    const rows = await rowsFor({})
    const aRows = rows.filter((r: any) => r.provenance?.doc_id === 'doc-a')
    const bRows = rows.filter((r: any) => r.provenance?.doc_id === 'doc-b')
    expect(aRows.map((r: any) => r.content).join('')).toBe(md)
    expect(bRows.map((r: any) => r.content).join('')).toBe(py)
  })

  it('boost_docs multiplies a document row count', async () => {
    const base = await rowsFor({})
    const boosted = await rowsFor({ boost_docs: { 'doc-b': 3 } })
    const baseB = base.filter((r: any) => r.provenance?.doc_id === 'doc-b').length
    const boostB = boosted.filter((r: any) => r.provenance?.doc_id === 'doc-b').length
    expect(boostB).toBe(baseB * 3)
    // The other document is untouched.
    const baseA = base.filter((r: any) => r.provenance?.doc_id === 'doc-a').length
    const boostA = boosted.filter((r: any) => r.provenance?.doc_id === 'doc-a').length
    expect(boostA).toBe(baseA)
  })

  it('code_weight raises code rows but never prose rows', async () => {
    const base = await rowsFor({})
    const coded = await rowsFor({ code_weight: 2 })
    const baseA = base.filter((r: any) => r.provenance?.doc_id === 'doc-a').length
    const baseB = base.filter((r: any) => r.provenance?.doc_id === 'doc-b').length
    const newA = coded.filter((r: any) => r.provenance?.doc_id === 'doc-a').length
    const newB = coded.filter((r: any) => r.provenance?.doc_id === 'doc-b').length
    expect(newB).toBe(baseB * 2)
    expect(newA).toBe(baseA)
  })

  it('boost_docs beats code_weight when higher, max wins', async () => {
    const rows = await rowsFor({ code_weight: 2, boost_docs: { 'doc-b': 4 } })
    const base = await rowsFor({})
    const baseB = base.filter((r: any) => r.provenance?.doc_id === 'doc-b').length
    const got = rows.filter((r: any) => r.provenance?.doc_id === 'doc-b').length
    expect(got).toBe(baseB * 4)
  })
})

describe('structure-aware chunking (#376)', () => {
  it('chunks markdown at heading boundaries when structure.json exists', async () => {
    const storage = await corpus()
    const undoAt = md.indexOf('## Undoing')
    await storage.put('knowledge/doc-a/structure.json', JSON.stringify({
      version: '1.0', structured_by: 'heading-extractor@1.0.0',
      nodes: [
        { id: 'doc-root', type: 'document', char_range: [0, md.length], parent: null, children: ['h1', 'h2'] },
        { id: 'h1', type: 'heading', depth: 1, title: 'Rebase', char_range: [0, undoAt], parent: 'doc-root', children: [] },
        { id: 'h2', type: 'heading', depth: 2, title: 'Undoing', char_range: [undoAt, md.length], parent: 'doc-root', children: [] },
      ],
      edges: [],
    }))
    const { KnowledgeEmbeddingService } = await import('../src/plugins/strategy-knowledge-embedding.js')
    const ctx = new Context()
    await ctx.plugin(KnowledgeEmbeddingService as never)
    const ke = (ctx as any).knowledgeEmbedding

    // Budget where the two sections each fit but not combined → must split at the heading.
    const rows = await ke.build({ storage, job: job({ chunk_chars: 120 }) })
    const aRows = rows.filter((r: any) => r.provenance?.doc_id === 'doc-a')
    expect(aRows.length).toBe(2)
    expect(aRows[1].content.startsWith('## Undoing'), 'chunk boundary must land on the heading').toBe(true)
    expect(aRows.map((r: any) => r.content).join('')).toBe(md)
  })

  it('falls back to paragraph chunking without structure.json', async () => {
    const rows = await rowsFor({ chunk_chars: 120 })
    const aRows = rows.filter((r: any) => r.provenance?.doc_id === 'doc-a')
    expect(aRows.length).toBeGreaterThan(0)
    expect(aRows.map((r: any) => r.content).join('')).toBe(md)
  })
})

describe('ext derivation — weighting must work on real manifests (#230 class)', () => {
  it('code_weight applies when the manifest records ext', async () => {
    const storage = await corpus()
    // corpus() already writes ext — this pins the direct path.
    const { KnowledgeEmbeddingService } = await import('../src/plugins/strategy-knowledge-embedding.js')
    const ctx = new Context()
    await ctx.plugin(KnowledgeEmbeddingService as never)
    const rows = await (ctx as any).knowledgeEmbedding.build({ storage, job: job({ code_weight: 2 }) })
    const b = rows.filter((r: any) => r.provenance?.doc_id === 'doc-b').length
    expect(b).toBe(2)
  })

  it('code_weight STILL applies when ext is absent but source names a .py file', async () => {
    // The upload path (data-documents.ts) wrote NO ext field before this fix — every real
    // document in the bucket is like this. The strategy must derive the extension from
    // manifest.source, or weighted sampling is a declared knob that reads nothing (#230).
    const storage = await corpus()
    const m = JSON.parse((await storage.get('knowledge/doc-b/manifest.json'))!)
    delete m.ext
    await storage.put('knowledge/doc-b/manifest.json', JSON.stringify(m))
    const { KnowledgeEmbeddingService } = await import('../src/plugins/strategy-knowledge-embedding.js')
    const ctx = new Context()
    await ctx.plugin(KnowledgeEmbeddingService as never)
    const rows = await (ctx as any).knowledgeEmbedding.build({ storage, job: job({ code_weight: 2 }) })
    const b = rows.filter((r: any) => r.provenance?.doc_id === 'doc-b').length
    expect(b, 'ext was not derived from the source path — weighting silently no-opped').toBe(2)
  })
})
