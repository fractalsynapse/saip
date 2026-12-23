import { describe, it, expect } from 'vitest'
import { MemoryStorage } from '../src/storage.js'
import {
  collectionInputSnapshotKey,
  knowledgeCollectionInputDigest,
  readCollectionInputSnapshot,
  updateCollectionInputSnapshot,
} from '../src/input-snapshots.js'

describe('durable collection input snapshots (#483)', () => {
  it('ignores manifest updated_at changes and changes when members/content change', async () => {
    const storage = new MemoryStorage()
    const write = async (manifest: unknown, docs: unknown) => {
      await storage.put('collections/knowledge/manifest.json', JSON.stringify(manifest))
      await storage.put('knowledge/_index.json', JSON.stringify({ documents: docs }))
    }
    await write({ name: 'knowledge', kind: 'knowledge', members: ['d1'], count: 1, updated_at: '2026-01-01T00:00:00Z' }, {
      d1: { id: 'd1', hash: 'h1', processed_key: 'knowledge/d1/processed.md' },
    })
    const first = await knowledgeCollectionInputDigest(storage, 'knowledge')
    await write({ name: 'knowledge', kind: 'knowledge', members: ['d1'], count: 1, updated_at: '2026-02-01T00:00:00Z' }, {
      d1: { id: 'd1', hash: 'h1', processed_key: 'knowledge/d1/processed.md' },
    })
    expect(await knowledgeCollectionInputDigest(storage, 'knowledge')).toBe(first)
    await write({ name: 'knowledge', kind: 'knowledge', members: ['d1', 'd2'], count: 2, updated_at: '2026-02-01T00:00:00Z' }, {
      d1: { id: 'd1', hash: 'h1', processed_key: 'knowledge/d1/processed.md' },
      d2: { id: 'd2', hash: 'h2', processed_key: 'knowledge/d2/processed.md' },
    })
    expect(await knowledgeCollectionInputDigest(storage, 'knowledge')).not.toBe(first)

    await write({ name: 'knowledge', kind: 'knowledge', members: ['d1'], count: 1, updated_at: '2026-03-01T00:00:00Z' }, {
      d1: { id: 'd1', hash: 'h1', processed_by: 'pdf-docling-processor+docling-markdown-formatter', processed_key: 'knowledge/d1/processed.md' },
    })
    expect(await knowledgeCollectionInputDigest(storage, 'knowledge')).not.toBe(first)
  })

  it('writes a new snapshot only when a content digest changes and persists batch metadata', async () => {
    const storage = new MemoryStorage()
    const a = await updateCollectionInputSnapshot(storage, { collection: 'knowledge', kind: 'knowledge', reason: 'collection_sync', digest: 'digest-a' })
    expect(a.changed).toBe(true)
    const b = await updateCollectionInputSnapshot(storage, { collection: 'knowledge', kind: 'knowledge', reason: 'collection_sync', digest: 'digest-a' })
    expect(b.changed).toBe(false)
    expect(b.snapshot.id).toBe(a.snapshot.id)
    const c = await updateCollectionInputSnapshot(storage, { collection: 'knowledge', kind: 'knowledge', reason: 'collection_sync', digest: 'digest-b' })
    expect(c.changed).toBe(true)
    expect(await readCollectionInputSnapshot(storage, 'knowledge')).toMatchObject({ digest: 'digest-b', id: c.snapshot.id })
    const batch = await updateCollectionInputSnapshot(storage, {
      collection: 'feedback', kind: 'feedback', reason: 'review_batch', event_id: 'rb-1', batch_id: 'rb-1',
    })
    expect(batch.snapshot).toMatchObject({ batch_id: 'rb-1', reason: 'review_batch' })
    expect(await storage.get(collectionInputSnapshotKey('feedback'))).toContain('rb-1')
  })

  it('changes the digest when a document switches to or from PDF.js fallback provenance', async () => {
    const storage = new MemoryStorage()
    const write = async (fallback: unknown) => {
      await storage.put('collections/knowledge/manifest.json', JSON.stringify({
        name: 'knowledge', kind: 'knowledge', members: ['d1'], count: 1, updated_at: '2026-01-01T00:00:00Z',
      }))
      await storage.put('knowledge/_index.json', JSON.stringify({ documents: {
        d1: {
          id: 'd1', hash: 'h1', processed_by: 'pdf-processor', processed_key: 'knowledge/d1/processed.md',
          ...(fallback ? { fallback } : {}),
        },
      } }))
    }
    const fallback = {
      used: true, reason: 'docling_task_failed', parser: 'pdf-processor', formatter: 'pdfjs-page-text',
      docling_task_id: 'task-1', docling_error: { code: 'docling_task_failed', message: 'failed' },
    }
    await write(undefined)
    const plain = await knowledgeCollectionInputDigest(storage, 'knowledge')
    await write(fallback)
    const fallbackDigest = await knowledgeCollectionInputDigest(storage, 'knowledge')
    expect(fallbackDigest).not.toBe(plain)
    await write({ ...fallback, reason: 'docling_timeout', docling_task_id: 'task-2' })
    expect(await knowledgeCollectionInputDigest(storage, 'knowledge')).not.toBe(fallbackDigest)
  })
})
