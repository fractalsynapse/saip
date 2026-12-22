/**
 * Runtime collection status shared by the inference Data API and the training profile-loop status
 * surface (#481). One definition prevents the two gateways from computing freshness or sync failures
 * differently from the same persisted source states.
 */
import type { CollectionDefinition, CollectionManifest } from './composition.js'
import { dirtyCollectionKey, type DirtyCollectionMarker } from './dirty.js'
import type { StorageProvider } from './storage.js'

export interface CollectionSourceRuntimeStatus {
  index: number
  type: string
  push_source?: true
  last_synced_at: string | null
  fetched: number
  ingested: number
  duplicates: number
  failed: number
  errors: number
}

export interface CollectionRuntimeStatus {
  collection: string
  kind: string
  evaluation: boolean
  count: number | null
  updated_at: string | null
  last_sync_at: string | null
  /** Most recent evidence of freshness: the last sync, the manifest update, or the dirty marker. */
  freshness_at: string | null
  freshness_seconds: number | null
  /** Failed source items reported by the last sync (errors + arxiv search errors + failed count). */
  sync_failures: number
  errors: number
  sources: CollectionSourceRuntimeStatus[]
  dirty: boolean
  dirty_at: string | null
  dirty_reason: string | null
  /** Snapshot id referenced by the dirty marker (#483). */
  dirty_snapshot_id: string | null
  /** Completed review batch id referenced by the dirty marker (#483). */
  dirty_batch_id: string | null
}

function freshnessSeconds(at: string | null | undefined, now: Date): number | null {
  if (!at) return null
  const time = Date.parse(at)
  if (!Number.isFinite(time)) return null
  return Math.max(0, Math.round((now.getTime() - time) / 1000))
}

async function readManifest(storage: StorageProvider, name: string): Promise<CollectionManifest | undefined> {
  const raw = await storage.get(`collections/${name}/manifest.json`)
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as CollectionManifest
    return parsed && typeof parsed === 'object' ? parsed : undefined
  } catch { return undefined }
}

async function readDirtyMarker(storage: StorageProvider, name: string): Promise<DirtyCollectionMarker | undefined> {
  const raw = await storage.get(dirtyCollectionKey(name))
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as Partial<DirtyCollectionMarker>
    if (typeof parsed.collection === 'string' && typeof parsed.kind === 'string' && typeof parsed.at === 'string') {
      return { collection: parsed.collection, kind: parsed.kind, reason: String(parsed.reason ?? 'unknown'), at: parsed.at }
    }
  } catch { /* a corrupt marker is not a freshness claim */ }
  return undefined
}

/**
 * Read the current runtime status for one declared collection. Knowledge collections derive it from
 * their manifest and per-source sync state; sessions/feedback collections are selectors, so their
 * freshness is the last dirty-marker time and they have no sync failures.
 */
export async function readCollectionRuntimeStatus(
  storage: StorageProvider,
  collection: CollectionDefinition,
  now: Date = new Date(),
): Promise<CollectionRuntimeStatus> {
  const marker = await readDirtyMarker(storage, collection.name)
  const dirty = {
    dirty: marker !== undefined,
    dirty_at: marker?.at ?? null,
    dirty_reason: marker?.reason ?? null,
    dirty_snapshot_id: marker?.snapshot_id ?? null,
    dirty_batch_id: marker?.batch_id ?? null,
  }
  if (collection.kind !== 'knowledge') {
    return {
      collection: collection.name,
      kind: collection.kind,
      evaluation: collection.evaluation === true,
      count: null,
      updated_at: null,
      last_sync_at: null,
      freshness_at: marker?.at ?? null,
      freshness_seconds: freshnessSeconds(marker?.at, now),
      sync_failures: 0,
      errors: 0,
      sources: [],
      ...dirty,
    }
  }

  const manifest = await readManifest(storage, collection.name)
  const sources: CollectionSourceRuntimeStatus[] = []
  let lastSyncAt: string | undefined
  let totalErrors = 0
  for (let index = 0; index < (collection.sources ?? []).length; index++) {
    const source = collection.sources![index]
    if (source.type === 'uploads') {
      sources.push({
        index, type: 'uploads', push_source: true, last_synced_at: null,
        fetched: 0, ingested: 0, duplicates: 0, failed: 0, errors: 0,
      })
      continue
    }
    const stateKey = `collections/${collection.name}/sources/${index}-${String(source.type)}.json`
    const raw = await storage.get(stateKey)
    let state: any
    try { state = raw ? JSON.parse(raw) : undefined } catch { state = undefined }
    const errors = Array.isArray(state?.errors) ? state.errors : []
    const searches = Array.isArray(state?.searches) ? state.searches : []
    const searchErrors = searches.reduce((sum: number, search: any) => sum + (Array.isArray(search?.errors) ? search.errors.length : 0), 0)
    const failed = typeof state?.failed === 'number' ? state.failed : 0
    const sourceErrors = errors.length + searchErrors
    totalErrors += sourceErrors + failed
    const syncedAt = typeof state?.last_synced_at === 'string' ? state.last_synced_at : undefined
    if (syncedAt && (!lastSyncAt || syncedAt > lastSyncAt)) lastSyncAt = syncedAt
    sources.push({
      index,
      type: String(source.type),
      last_synced_at: syncedAt ?? null,
      fetched: state?.fetched ?? 0,
      ingested: state?.ingested ?? 0,
      duplicates: state?.duplicates ?? 0,
      failed,
      errors: sourceErrors,
    })
  }
  const freshnessAt = lastSyncAt ?? manifest?.updated_at ?? null
  return {
    collection: collection.name,
    kind: collection.kind,
    evaluation: collection.evaluation === true,
    count: manifest?.count ?? 0,
    updated_at: manifest?.updated_at ?? null,
    last_sync_at: lastSyncAt ?? null,
    freshness_at: freshnessAt,
    freshness_seconds: freshnessSeconds(freshnessAt, now),
    sync_failures: totalErrors,
    errors: totalErrors,
    sources,
    ...dirty,
  }
}
