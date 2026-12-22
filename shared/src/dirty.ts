/**
 * Durable dirty-input markers (#422).
 *
 * Inference owns collection membership, session imports and review feedback; training owns
 * profile orchestration. They meet in the storage bucket, not in memory: a successful collection
 * sync, a newly stored session or a completed review writes one marker per affected collection,
 * and the training orchestrator reacts to the marker prefix on its next tick instead of polling
 * whole histories. A marker is keyed by collection name so repeated writes collapse to the latest
 * reason; clearing happens only after the profile run that consumed it finishes.
 */
import type { StorageProvider } from './storage.js'

export const DIRTY_COLLECTIONS_PREFIX = 'dirty/collections/'

export interface DirtyCollectionMarker {
  collection: string
  kind: string
  reason: string
  at: string
  /** Durable collection input snapshot this signal produced (#483). */
  snapshot_id?: string
  /** Completed review batch that produced this signal (#483). */
  batch_id?: string
}

export function dirtyCollectionKey(collection: string): string {
  return `${DIRTY_COLLECTIONS_PREFIX}${collection}.json`
}

export async function markCollectionDirty(
  storage: StorageProvider,
  marker: Omit<DirtyCollectionMarker, 'at'> & { at?: string },
): Promise<DirtyCollectionMarker> {
  const record: DirtyCollectionMarker = {
    collection: marker.collection,
    kind: marker.kind,
    reason: marker.reason,
    at: marker.at ?? new Date().toISOString(),
    ...(marker.snapshot_id ? { snapshot_id: marker.snapshot_id } : {}),
    ...(marker.batch_id ? { batch_id: marker.batch_id } : {}),
  }
  await storage.put(dirtyCollectionKey(marker.collection), JSON.stringify(record, null, 2))
  return record
}

export async function listDirtyCollections(storage: StorageProvider): Promise<DirtyCollectionMarker[]> {
  const keys = (await storage.list(DIRTY_COLLECTIONS_PREFIX)).filter((key) => key.endsWith('.json'))
  const markers: DirtyCollectionMarker[] = []
  for (const key of keys) {
    const raw = await storage.get(key)
    if (!raw) continue
    try {
      const parsed = JSON.parse(raw) as Partial<DirtyCollectionMarker>
      if (typeof parsed.collection === 'string' && typeof parsed.kind === 'string' && typeof parsed.at === 'string') {
        markers.push({
          collection: parsed.collection,
          kind: parsed.kind,
          reason: String(parsed.reason ?? 'unknown'),
          at: parsed.at,
          ...(typeof parsed.snapshot_id === 'string' ? { snapshot_id: parsed.snapshot_id } : {}),
          ...(typeof parsed.batch_id === 'string' ? { batch_id: parsed.batch_id } : {}),
        })
      }
    } catch {
      // A corrupt marker cannot identify its collection; leave it for an operator to inspect
      // rather than guessing which profile to run.
    }
  }
  return markers.sort((a, b) => a.collection.localeCompare(b.collection))
}

export async function clearDirtyCollection(storage: StorageProvider, collection: string): Promise<void> {
  await storage.delete(dirtyCollectionKey(collection))
}
