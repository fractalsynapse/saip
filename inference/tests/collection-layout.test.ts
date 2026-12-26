import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse, stringify } from 'yaml'
import { MemoryStorage } from '../src/lib/backends.js'
import { bootAuthed } from './helpers/authed.js'

function testConfig(): string {
  const base = parse(readFileSync(new URL('../../saip.yaml', import.meta.url), 'utf8')) as Record<string, any>
  const dir = mkdtempSync(join(tmpdir(), 'saip-layout-'))
  const path = join(dir, 'saip.yaml')
  writeFileSync(path, stringify({
    ...base,
    extensions: ['@saip/knowledge-parsers'],
    users: [],
    collections: [
      {
        name: 'source-a', kind: 'knowledge', description: 'Source A',
        sources: [
          { type: 'git', url: 'https://example.test/a.git' },
          { type: 'arxiv', searches: [{ query: 'query-a', categories: ['cs.LG'], max_results: 20, full_text: true }] },
          { type: 'uploads' },
        ],
      },
      {
        name: 'source-b', kind: 'knowledge', description: 'Source B',
        sources: [{ type: 'arxiv', searches: [{ query: 'query-b', categories: ['cs.AI'], max_results: 5, full_text: true }] }],
      },
      { name: 'keep', kind: 'knowledge', description: 'Keep', sources: [{ type: 'uploads' }] },
      { name: 'eval', kind: 'knowledge', description: 'Eval', evaluation: true, sources: [{ type: 'uploads' }] },
    ],
  }))
  return path
}

function makeEntry(id: string, source: string, collections: string[], extra: Record<string, unknown> = {}): any {
  return {
    id, source, source_type: 'document', hash: `sha256:${id}`, size_bytes: 10,
    processed_by: 'markdown-processor', parser: 'markdown-processor', created_at: '2026-01-01T00:00:00.000Z',
    origin: 'source', collections, source_key: `knowledge/${id}/source.md`, processed_key: `knowledge/${id}/processed.md`,
    canonical_format: 'markdown', tags: [], ...extra,
  }
}

function job(collection: string, document_id: string, kind = 'doclang'): any {
  return {
    id: `parse:${collection}:${document_id}:${kind}`, collection, document_id, kind, target: 'pdf-docling-processor',
    source_hash: `sha256:${document_id}`, status: 'done', result: 'noop', reason: 'document_added', attempts: 1,
    created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
  }
}

describe('collection layout migration (#543)', () => {
  it('removes a source, then merges the remaining collections without re-ingesting documents', async () => {
    const storage = new MemoryStorage()
    const { ctx } = await bootAuthed({ configPath: testConfig(), storage })
    const entries = [
      makeEntry('doc-a1', 'source-a-0/README.md', ['source-a'], { tags: ['github/source-a-0'] }),
      makeEntry('doc-a2', 'source-a-1/paper.pdf', ['source-a'], { tags: ['arxiv/source-a-1', 'fulltext:pdf'] }),
      makeEntry('doc-a3', 'uploads/book.md', ['source-a'], { origin: 'upload', tags: [] }),
      makeEntry('doc-b1', 'source-b-0/paper.pdf', ['source-b'], { tags: ['arxiv/source-b-0', 'fulltext:pdf'] }),
      makeEntry('doc-keep', 'keep.md', ['keep'], { origin: 'upload' }),
    ]
    await storage.put('knowledge/_index.json', JSON.stringify({ documents: Object.fromEntries(entries.map((entry) => [entry.id, entry])) }))
    for (const entry of entries) {
      await storage.put(`knowledge/${entry.id}/manifest.json`, JSON.stringify(entry))
      await storage.put(`knowledge/${entry.id}/processed.md`, `# ${entry.source}\n`)
    }
    await storage.put('collections/source-a/sources/0-git.json', JSON.stringify({ type: 'git', commit_sha: 'abc' }))
    await storage.put('collections/source-a/sources/1-arxiv.json', JSON.stringify({ searches: [{ cursor: { last_published: '2026-01-01T00:00:00Z' } }] }))
    await storage.put('collections/source-b/sources/0-arxiv.json', JSON.stringify({ searches: [{ cursor: { last_published: '2026-02-01T00:00:00Z' } }] }))
    await storage.put('parse/jobs/source-a/doc-a1/doclang.json', JSON.stringify(job('source-a', 'doc-a1')))
    await storage.put('parse/jobs/source-a/doc-a2/doclang.json', JSON.stringify(job('source-a', 'doc-a2')))
    await storage.put('parse/jobs/source-b/doc-b1/doclang.json', JSON.stringify(job('source-b', 'doc-b1')))
    await storage.put('knowledge/_rejected/rej1/manifest.json', JSON.stringify({
      hash: 'sha256:rej1', source: 'source-b-0/paper.pdf', source_type: 'document', ext: '.pdf', size_bytes: 10,
      tags: ['arxiv/source-b-0', 'fulltext:pdf'], collection: 'source-b', origin: 'source',
      error: { code: 'processing_failed', message: 'failed' }, bytes_retained: false, rejected_at: '2026-01-01T00:00:00.000Z',
    }))

    const knowledge = (documents: Record<string, any>) => Object.values(documents)
    const afterRemoval = await ctx.dataDocuments.applyCollectionLayout({
      operation: 'remove-source',
      knowledgeCollections: [
        {
          name: 'source-a', kind: 'knowledge', description: 'Source A',
          sources: [
            { type: 'arxiv', searches: [{ query: 'query-a', categories: ['cs.LG'], max_results: 20, full_text: true }] },
            { type: 'uploads' },
          ],
        },
        { name: 'source-b', kind: 'knowledge', description: 'Source B', sources: [{ type: 'arxiv', searches: [{ query: 'query-b', categories: ['cs.AI'], max_results: 5, full_text: true }] }] },
        { name: 'keep', kind: 'knowledge', description: 'Keep', sources: [{ type: 'uploads' }] },
        { name: 'eval', kind: 'knowledge', description: 'Eval', evaluation: true, sources: [{ type: 'uploads' }] },
      ],
      collections: [{ from: 'source-a', to: 'source-a' }],
      sources: [
        { from: { collection: 'source-a', index: 0, type: 'git' }, to: null },
        { from: { collection: 'source-a', index: 1, type: 'arxiv' }, to: { collection: 'source-a', index: 0, type: 'arxiv' } },
        { from: { collection: 'source-a', index: 2, type: 'uploads' }, to: { collection: 'source-a', index: 1, type: 'uploads' } },
      ],
      affectedCollections: ['source-a'],
    })
    expect(afterRemoval).toMatchObject({
      operation: 'remove-source',
      documents: { updated: 1, deleted: 1 },
      sources: { moved: 2, removed: 1, states_migrated: 1 },
    })
    const indexAfterRemoval = JSON.parse((await storage.get('knowledge/_index.json'))!)
    const docsAfterRemoval = knowledge(indexAfterRemoval.documents)
    expect(docsAfterRemoval.some((doc: any) => doc.id === 'doc-a1')).toBe(false)
    expect(docsAfterRemoval.find((doc: any) => doc.id === 'doc-a2')).toMatchObject({
      source: 'source-a-0/paper.pdf', tags: ['arxiv/source-a-0', 'fulltext:pdf'],
    })
    expect(await storage.get('knowledge/doc-a1/manifest.json')).toBeUndefined()
    expect(await storage.get('collections/source-a/sources/0-git.json')).toBeUndefined()
    expect(await storage.get('collections/source-a/sources/0-arxiv.json')).toContain('2026-01-01T00:00:00Z')
    expect(await storage.get('parse/jobs/source-a/doc-a1/doclang.json')).toBeUndefined()

    const afterMerge = await ctx.dataDocuments.applyCollectionLayout({
      operation: 'merge',
      knowledgeCollections: [
        {
          name: 'machine-learning', kind: 'knowledge', description: 'Merged',
          sources: [
            { type: 'arxiv', searches: [{ query: 'query-a', categories: ['cs.LG'], max_results: 20, full_text: true }] },
            { type: 'arxiv', searches: [{ query: 'query-b', categories: ['cs.AI'], max_results: 5, full_text: true }] },
            { type: 'uploads' },
          ],
        },
        { name: 'keep', kind: 'knowledge', description: 'Keep', sources: [{ type: 'uploads' }] },
        { name: 'eval', kind: 'knowledge', description: 'Eval', evaluation: true, sources: [{ type: 'uploads' }] },
      ],
      collections: [{ from: 'source-a', to: 'machine-learning' }, { from: 'source-b', to: 'machine-learning' }],
      sources: [
        { from: { collection: 'source-a', index: 0, type: 'arxiv' }, to: { collection: 'machine-learning', index: 0, type: 'arxiv' } },
        { from: { collection: 'source-a', index: 1, type: 'uploads' }, to: { collection: 'machine-learning', index: 2, type: 'uploads' } },
        { from: { collection: 'source-b', index: 0, type: 'arxiv' }, to: { collection: 'machine-learning', index: 1, type: 'arxiv' } },
      ],
      affectedCollections: ['machine-learning'],
    })
    expect(afterMerge).toMatchObject({
      operation: 'merge',
      documents: { updated: 3, deleted: 0 },
      sources: { moved: 3, removed: 0, states_migrated: 2 },
      parse_jobs: { moved: 2, removed: 0 },
    })
    const finalIndex = JSON.parse((await storage.get('knowledge/_index.json'))!)
    const docs = knowledge(finalIndex.documents)
    expect(docs.map((doc: any) => doc.id).sort()).toEqual(['doc-a2', 'doc-a3', 'doc-b1', 'doc-keep'])
    expect(docs.find((doc: any) => doc.id === 'doc-a2')).toMatchObject({
      source: 'machine-learning-0/paper.pdf', collections: ['machine-learning'], tags: ['arxiv/machine-learning-0', 'fulltext:pdf'],
    })
    expect(docs.find((doc: any) => doc.id === 'doc-a3')).toMatchObject({ collections: ['machine-learning'] })
    expect(docs.find((doc: any) => doc.id === 'doc-b1')).toMatchObject({
      source: 'machine-learning-1/paper.pdf', collections: ['machine-learning'], tags: ['arxiv/machine-learning-1', 'fulltext:pdf'],
    })
    expect(docs.find((doc: any) => doc.id === 'doc-keep')).toMatchObject({ collections: ['keep'] })
    expect(await storage.get('collections/machine-learning/sources/0-arxiv.json')).toContain('2026-01-01T00:00:00Z')
    expect(await storage.get('collections/machine-learning/sources/1-arxiv.json')).toContain('2026-02-01T00:00:00Z')
    expect(await storage.get('collections/source-a/manifest.json')).toBeUndefined()
    expect(await storage.get('collections/source-b/graph.json')).toBeUndefined()
    const manifest = JSON.parse((await storage.get('collections/machine-learning/manifest.json'))!)
    expect(manifest.count).toBe(3)
    const rejection = JSON.parse((await storage.get('knowledge/_rejected/rej1/manifest.json'))!)
    expect(rejection).toMatchObject({
      collection: 'machine-learning', source: 'machine-learning-1/paper.pdf', tags: ['arxiv/machine-learning-1', 'fulltext:pdf'],
    })
    const movedJob = JSON.parse((await storage.get('parse/jobs/machine-learning/doc-a2/doclang.json'))!)
    expect(movedJob.collection).toBe('machine-learning')
    expect(await storage.get('parse/jobs/source-a/doc-a2/doclang.json')).toBeUndefined()
    expect(await storage.get('parse/jobs/machine-learning/doc-b1/doclang.json')).toBeTruthy()
    expect(await storage.get('collections/machine-learning/graph.json')).toBeTruthy()

    await ctx.dispose?.()
  })
})
