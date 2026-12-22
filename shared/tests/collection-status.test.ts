import { describe, it, expect } from 'vitest'
import { MemoryStorage } from '../src/storage.js'
import { markCollectionDirty } from '../src/dirty.js'
import { readCollectionRuntimeStatus } from '../src/collection-status.js'

describe('collection runtime status (#481)', () => {
  const now = new Date('2026-01-01T02:00:00Z')
  const collection = {
    name: 'knowledge', kind: 'knowledge' as const,
    sources: [{ type: 'uploads' as const }, { type: 'git' as const, repo: 'x/y' }],
  }

  it('derives freshness and sync failures from the manifest and persisted source state', async () => {
    const storage = new MemoryStorage()
    await storage.put('collections/knowledge/manifest.json', JSON.stringify({
      name: 'knowledge', kind: 'knowledge', evaluation: false, members: ['d1', 'd2'], count: 2, updated_at: '2026-01-01T00:30:00Z',
    }))
    await storage.put('collections/knowledge/sources/1-git.json', JSON.stringify({
      index: 1, type: 'git', last_synced_at: '2026-01-01T01:00:00Z', fetched: 3, ingested: 2, duplicates: 1,
      failed: 2, errors: [{ code: 'bad_repo', message: 'x' }],
    }))
    await markCollectionDirty(storage, { collection: 'knowledge', kind: 'knowledge', reason: 'collection_sync', at: '2026-01-01T01:05:00Z' })
    const status = await readCollectionRuntimeStatus(storage, collection, now)
    expect(status).toMatchObject({
      collection: 'knowledge', kind: 'knowledge', count: 2, last_sync_at: '2026-01-01T01:00:00Z',
      freshness_at: '2026-01-01T01:00:00Z', freshness_seconds: 3600, sync_failures: 3, errors: 3,
      dirty: true, dirty_reason: 'collection_sync',
    })
    expect(status.sources).toEqual([
      { index: 0, type: 'uploads', push_source: true, last_synced_at: null, fetched: 0, ingested: 0, duplicates: 0, failed: 0, errors: 0 },
      { index: 1, type: 'git', last_synced_at: '2026-01-01T01:00:00Z', fetched: 3, ingested: 2, duplicates: 1, failed: 2, errors: 1 },
    ])
  })

  it('uses the dirty marker as freshness for selector collections', async () => {
    const storage = new MemoryStorage()
    await markCollectionDirty(storage, { collection: 'sessions', kind: 'sessions', reason: 'session_stored', at: '2026-01-01T01:30:00Z' })
    const status = await readCollectionRuntimeStatus(storage, { name: 'sessions', kind: 'sessions' }, now)
    expect(status).toMatchObject({
      collection: 'sessions', kind: 'sessions', count: null, last_sync_at: null, freshness_at: '2026-01-01T01:30:00Z',
      freshness_seconds: 1800, sync_failures: 0, sources: [], dirty: true, dirty_at: '2026-01-01T01:30:00Z',
    })
  })
})
