import { describe, it, expect } from 'vitest'
import { MemoryStorage } from '../src/storage.js'
import {
  DIRTY_COLLECTIONS_PREFIX,
  clearDirtyCollection,
  dirtyCollectionKey,
  listDirtyCollections,
  markCollectionDirty,
} from '../src/dirty.js'

describe('durable dirty-input markers (#422)', () => {
  it('marks, lists and clears collection markers', async () => {
    const storage = new MemoryStorage()
    await markCollectionDirty(storage, { collection: 'knowledge', kind: 'knowledge', reason: 'collection_sync', at: '2026-01-01T00:00:00Z' })
    await markCollectionDirty(storage, { collection: 'feedback', kind: 'feedback', reason: 'feedback_stored' })
    expect(await storage.get(dirtyCollectionKey('knowledge'))).toContain('collection_sync')
    const listed = await listDirtyCollections(storage)
    expect(listed.map((marker) => marker.collection)).toEqual(['feedback', 'knowledge'])
    expect(listed.find((marker) => marker.collection === 'knowledge')).toMatchObject({ kind: 'knowledge', reason: 'collection_sync', at: '2026-01-01T00:00:00Z' })
    expect((await storage.list(DIRTY_COLLECTIONS_PREFIX)).length).toBe(2)
    await clearDirtyCollection(storage, 'knowledge')
    expect((await listDirtyCollections(storage)).map((marker) => marker.collection)).toEqual(['feedback'])
  })

  it('rewrites one marker per collection and ignores corrupt markers', async () => {
    const storage = new MemoryStorage()
    await markCollectionDirty(storage, { collection: 'sessions', kind: 'sessions', reason: 'session_stored', at: '2026-01-01T00:00:00Z' })
    await markCollectionDirty(storage, { collection: 'sessions', kind: 'sessions', reason: 'feedback_stored', at: '2026-01-02T00:00:00Z' })
    await storage.put(`${DIRTY_COLLECTIONS_PREFIX}broken.json`, '{not-json')
    const listed = await listDirtyCollections(storage)
    expect(listed).toEqual([{ collection: 'sessions', kind: 'sessions', reason: 'feedback_stored', at: '2026-01-02T00:00:00Z' }])
  })

  it('carries snapshot and review-batch references through the durable marker (#483)', async () => {
    const storage = new MemoryStorage()
    await markCollectionDirty(storage, {
      collection: 'feedback', kind: 'feedback', reason: 'review_batch', batch_id: 'rb-1', snapshot_id: 'cs-1',
      at: '2026-01-01T00:00:00Z',
    })
    expect(await listDirtyCollections(storage)).toEqual([{
      collection: 'feedback', kind: 'feedback', reason: 'review_batch', at: '2026-01-01T00:00:00Z', batch_id: 'rb-1', snapshot_id: 'cs-1',
    }])
  })
})
