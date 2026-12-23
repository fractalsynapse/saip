/**
 * Durable collection input snapshots (#483, delivery item 9 cadence).
 *
 * The profile orchestrator used to resolve full collection histories on every trigger just to ask
 * "did the inputs change?". The inference gateway now writes one small snapshot per collection when
 * a sync, document store, session store, human feedback store or completed review batch changes its
 * inputs. The orchestrator reads that snapshot (and the job-store index hint) instead of scanning
 * history; legacy collections without a snapshot keep the old resolution path.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { CollectionDefinition } from './composition.js'
import type { StorageProvider } from './storage.js'

export interface CollectionInputSnapshot {
  /** Snapshot id referenced by durable dirty markers. */
  id: string
  collection: string
  kind: string
  /** Stable digest of the training-relevant collection input state. */
  digest: string
  updated_at: string
  reason: string
  /** Present when the snapshot was written for a completed review batch. */
  batch_id?: string
}

export interface CollectionInputSnapshotUpdate {
  collection: string
  kind: string
  reason: string
  /** Content digest for collections whose content can be hashed cheaply (knowledge). */
  digest?: string
  /** Event identity for collections updated incrementally (sessions/feedback). */
  event_id?: string
  batch_id?: string
  now?: Date
}

export interface CollectionInputSnapshotResult {
  snapshot: CollectionInputSnapshot
  changed: boolean
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

export function collectionInputSnapshotKey(name: string): string {
  return `collections/${name}/input-snapshot.json`
}

function newSnapshotId(): string {
  return `cs-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
}

export async function readCollectionInputSnapshot(
  storage: StorageProvider,
  name: string,
): Promise<CollectionInputSnapshot | undefined> {
  const raw = await storage.get(collectionInputSnapshotKey(name))
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as Partial<CollectionInputSnapshot>
    if (typeof parsed.id === 'string' && typeof parsed.digest === 'string' && typeof parsed.collection === 'string') {
      return parsed as CollectionInputSnapshot
    }
  } catch { /* corrupt snapshot is treated as absent; the legacy resolver can rebuild */ }
  return undefined
}

/**
 * Stable content digest for a knowledge collection. Manifest `updated_at` is deliberately excluded:
 * it changes on every manifest rewrite even when membership/content did not, and including it made
 * an unchanged sync look dirty. Member hashes/processed keys/source revisions come from the single
 * knowledge index object.
 */
export async function knowledgeCollectionInputDigest(storage: StorageProvider, name: string): Promise<string> {
  let members: string[] = []
  try {
    const raw = await storage.get(`collections/${name}/manifest.json`)
    const manifest = raw ? JSON.parse(raw) as { members?: unknown } : undefined
    if (Array.isArray(manifest?.members)) members = manifest.members.filter((id): id is string => typeof id === 'string').sort()
  } catch { members = [] }
  let docs: Record<string, any> = {}
  try {
    const raw = await storage.get('knowledge/_index.json')
    const index = raw ? JSON.parse(raw) as { documents?: Record<string, any> } : undefined
    docs = index?.documents ?? {}
  } catch { docs = {} }
  return sha256(JSON.stringify({
    kind: 'knowledge',
    members: members.map((id) => {
      const doc = docs[id]
      return {
        id,
        hash: typeof doc?.hash === 'string' ? doc.hash : null,
        processed_by: typeof doc?.processed_by === 'string' ? doc.processed_by : null,
        processed_key: typeof doc?.processed_key === 'string' ? doc.processed_key : null,
        source_revision: typeof doc?.source_revision === 'string' ? doc.source_revision : null,
        fallback: doc?.fallback?.used === true
          ? {
              used: true,
              reason: typeof doc.fallback.reason === 'string' ? doc.fallback.reason : null,
              parser: typeof doc.fallback.parser === 'string' ? doc.fallback.parser : null,
              formatter: typeof doc.fallback.formatter === 'string' ? doc.fallback.formatter : null,
              docling_task_id: typeof doc.fallback.docling_task_id === 'string' ? doc.fallback.docling_task_id : null,
              docling_error_code: typeof doc.fallback.docling_error?.code === 'string' ? doc.fallback.docling_error.code : null,
            }
          : null,
      }
    }),
  }))
}

/**
 * Write a new input snapshot when the collection's training-relevant state changed. Knowledge
 * callers pass a content digest so an unchanged sync/rewrite returns `changed:false`; selector
 * collections use a durable event chain (previous digest + event/batch id) so each stored record or
 * completed review batch is one cheap O(1) read/write.
 */
export async function updateCollectionInputSnapshot(
  storage: StorageProvider,
  update: CollectionInputSnapshotUpdate,
): Promise<CollectionInputSnapshotResult> {
  const previous = await readCollectionInputSnapshot(storage, update.collection)
  const digest = update.digest ?? sha256(JSON.stringify({
    collection: update.collection,
    kind: update.kind,
    previous: previous?.digest ?? null,
    reason: update.reason,
    event_id: update.event_id ?? null,
    batch_id: update.batch_id ?? null,
  }))
  if (previous && previous.digest === digest && previous.collection === update.collection) {
    return { snapshot: previous, changed: false }
  }
  const now = update.now ?? new Date()
  const snapshot: CollectionInputSnapshot = {
    id: newSnapshotId(),
    collection: update.collection,
    kind: update.kind,
    digest,
    updated_at: now.toISOString(),
    reason: update.reason,
    ...(update.batch_id ? { batch_id: update.batch_id } : {}),
  }
  await storage.put(collectionInputSnapshotKey(update.collection), JSON.stringify(snapshot, null, 2))
  return { snapshot, changed: true }
}

export type SnapshotCollectionDefinition = Pick<CollectionDefinition, 'name' | 'kind'>
