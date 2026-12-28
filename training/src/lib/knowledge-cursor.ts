/**
 * Durable knowledge data cursor and deterministic replay window (#579).
 *
 * Warm-started knowledge cycles used to re-export the same dataset prefix from the fixed base, so
 * each 500-step increment re-consumed the first rows instead of accumulating learning. A cursor is
 * keyed by the committed parent version and the collection snapshot it was computed against. It
 * records how many chunks of each document have been trained, and the next cycle selects unseen or
 * changed chunks plus a deterministic replay window from fully-seen documents.
 *
 * The accepted cursor lives in adapter lineage (manifest/index cursor_key). The proposal is
 * carried on the job record and dataset manifest; a deferred/unmeasured candidate leaves the
 * accepted parent's cursor untouched because parent resolution reads the committed profile's leg.
 */
import { createHash } from 'node:crypto'
import {
  adapterModelName, adapterVersionDir, knowledgeCollectionInputDigest,
  readCollectionInputSnapshot, type KnowledgeCursor, type KnowledgeCursorBounds,
  type KnowledgeCursorCollection, type KnowledgeCursorSeen,
  type KnowledgeCursorWindow, type StorageProvider,
} from '@saip/shared'

export type KnowledgeCursorErrorCode = 'cursor_missing' | 'cursor_stale' | 'cursor_incompatible'

export class KnowledgeCursorError extends Error {
  constructor(message: string, readonly code: KnowledgeCursorErrorCode) {
    super(message)
    this.name = 'KnowledgeCursorError'
  }
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

export interface KnowledgeCursorDocumentInput {
  id: string
  fingerprint: string
  chunks: Array<{ content: string; index: number }>
  sampleWeight: number
  /** Optional bounded diversity metadata for Phase 5 balanced selection. */
  collection?: string
  format?: string
  sourceType?: string
  graphCovered?: boolean
}

export interface KnowledgeCursorSelection {
  documentId: string
  chunkIndex: number
  role: 'new' | 'replay'
}

export interface KnowledgeCursorPlan {
  selected: KnowledgeCursorSelection[]
  cursor: KnowledgeCursor
  bootstrap: boolean
  baseline: KnowledgeCursor | null
}

/** Stable fingerprint of the training-relevant document state (index metadata + manifest hash). */
export function knowledgeDocumentFingerprint(
  id: string,
  indexEntry?: Record<string, unknown> | null,
  manifest?: Record<string, unknown> | null,
): string {
  const pick = (key: string): unknown => indexEntry?.[key] ?? manifest?.[key] ?? null
  return sha256(JSON.stringify({
    id,
    hash: pick('hash'),
    processed_by: pick('processed_by'),
    processed_key: pick('processed_key'),
    source_revision: pick('source_revision'),
  }))
}

export function knowledgeCursorKey(adapter: string, parentId: string, collectionDigest: string): string {
  const version = /^.+@(\d+)$/.exec(parentId)?.[1]
  if (!version) throw new KnowledgeCursorError(`cursor_compatible parent id "${parentId}" is not <adapter>@<version>`, 'cursor_incompatible')
  const owner = adapterModelName(adapter, Number(version))
  return `adapters/${adapter}/cursors/${owner}/${collectionDigest}.json`
}

export function combinedCollectionDigest(collections: KnowledgeCursorCollection[]): string {
  return sha256(JSON.stringify(collections
    .map((c) => ({ name: c.name, digest: c.digest }))
    .sort((a, b) => a.name.localeCompare(b.name))))
}

/** Current collection snapshot identity for each resolved knowledge collection. */
export async function currentKnowledgeCollectionSnapshots(
  storage: StorageProvider,
  names: string[],
): Promise<KnowledgeCursorCollection[]> {
  const sorted = [...new Set(names)].sort()
  const out: KnowledgeCursorCollection[] = []
  for (const name of sorted) {
    const snapshot = await readCollectionInputSnapshot(storage, name)
    if (snapshot) {
      out.push({
        name, digest: snapshot.digest, ...(snapshot.id ? { snapshot_id: snapshot.id } : {}),
        ...(snapshot.updated_at ? { updated_at: snapshot.updated_at } : {}),
      })
    } else {
      out.push({ name, digest: await knowledgeCollectionInputDigest(storage, name) })
    }
  }
  return out
}

/** Read the accepted cursor for a committed knowledge leg, if its manifest names one. */
export async function loadAcceptedKnowledgeCursor(args: {
  storage: StorageProvider
  adapter: string
  parentId: string
}): Promise<{ cursor: KnowledgeCursor | null; cursorKey: string | null; bootstrap: boolean }> {
  const match = /^(.+)@(\d+)$/.exec(args.parentId)
  if (!match || match[1] !== args.adapter) {
    throw new KnowledgeCursorError(
      `cursor is incompatible with ${args.adapter}: parent "${args.parentId}" does not name ${args.adapter}@<version>`,
      'cursor_incompatible',
    )
  }
  const version = Number(match[2])
  const manifestKey = `adapters/${args.adapter}/${adapterVersionDir(version)}/manifest.json`
  const manifestRaw = await args.storage.get(manifestKey)
  if (!manifestRaw) {
    throw new KnowledgeCursorError(`cursor is missing: accepted parent manifest ${manifestKey} is absent`, 'cursor_missing')
  }
  let manifest: { cursor_key?: unknown }
  try { manifest = JSON.parse(manifestRaw) } catch {
    throw new KnowledgeCursorError(`cursor is missing: accepted parent manifest ${manifestKey} is not valid JSON`, 'cursor_missing')
  }
  const cursorKey = typeof manifest.cursor_key === 'string' && manifest.cursor_key.length > 0 ? manifest.cursor_key : null
  if (!cursorKey) return { cursor: null, cursorKey: null, bootstrap: true }
  const raw = await args.storage.get(cursorKey)
  if (raw === undefined) {
    throw new KnowledgeCursorError(`cursor is missing: ${cursorKey} is referenced by ${manifestKey} but absent`, 'cursor_missing')
  }
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch {
    throw new KnowledgeCursorError(`cursor is missing: ${cursorKey} is not valid JSON`, 'cursor_missing')
  }
  if (!isKnowledgeCursor(parsed)) {
    throw new KnowledgeCursorError(`cursor is missing required schema fields at ${cursorKey}`, 'cursor_missing')
  }
  return { cursor: parsed, cursorKey, bootstrap: false }
}

function isKnowledgeCursor(value: unknown): value is KnowledgeCursor {
  if (!value || typeof value !== 'object') return false
  const c = value as Partial<KnowledgeCursor>
  return c.schema_version === 1 && typeof c.adapter === 'string' && typeof c.collection_digest === 'string'
    && Array.isArray(c.collections) && c.seen !== null && typeof c.seen === 'object'
    && c.window !== null && typeof c.window === 'object' && typeof c.replay_round === 'number'
}

function emptyBounds(): KnowledgeCursorBounds {
  return { from_document: null, to_document: null, from_chunk: null, to_chunk: null }
}

function boundsOf(selected: Array<{ documentId: string; chunkIndex: number }>): KnowledgeCursorBounds {
  if (!selected.length) return emptyBounds()
  return {
    from_document: selected[0].documentId,
    to_document: selected[selected.length - 1].documentId,
    from_chunk: selected[0].chunkIndex,
    to_chunk: selected[selected.length - 1].chunkIndex,
  }
}

function hashInt(text: string): number {
  return parseInt(sha256(text).slice(0, 8), 16) >>> 0
}

/**
 * Validate a cursor against the committed parent, current collection set, snapshot and document
 * fingerprints. A changed collection snapshot is allowed (its unseen/changed docs become the new
 * window); the same snapshot with drifted document content/chunking is stale.
 */
export function validateKnowledgeCursor(args: {
  cursor: KnowledgeCursor
  adapter: string
  parentId: string
  collections: KnowledgeCursorCollection[]
  documents: KnowledgeCursorDocumentInput[]
  nowCollections?: KnowledgeCursorCollection[]
}): void {
  const { cursor, adapter, parentId, collections, documents } = args
  if (cursor.schema_version !== 1) {
    throw new KnowledgeCursorError(`cursor schema_version ${String(cursor.schema_version)} is not supported`, 'cursor_incompatible')
  }
  if (cursor.adapter !== adapter) {
    throw new KnowledgeCursorError(`cursor belongs to adapter "${cursor.adapter}", not "${adapter}"`, 'cursor_incompatible')
  }
  if (cursor.parent !== parentId) {
    throw new KnowledgeCursorError(`cursor is keyed to parent "${String(cursor.parent)}", not the committed parent "${parentId}"`, 'cursor_incompatible')
  }
  const cursorNames = cursor.collections.map((c) => c.name).sort()
  const currentNames = collections.map((c) => c.name).sort()
  if (JSON.stringify(cursorNames) !== JSON.stringify(currentNames)) {
    throw new KnowledgeCursorError(
      `cursor collections ${JSON.stringify(cursorNames)} do not match the configured collections ${JSON.stringify(currentNames)}`,
      'cursor_incompatible',
    )
  }
  const currentDigest = combinedCollectionDigest(collections)
  if (combinedCollectionDigest(cursor.collections) !== cursor.collection_digest) {
    throw new KnowledgeCursorError('cursor collection_digest does not match its recorded collection snapshots', 'cursor_stale')
  }
  // A registry rollback that moves a collection snapshot backwards cannot resume safely.
  for (const old of cursor.collections) {
    const current = collections.find((c) => c.name === old.name)
    if (old.updated_at && current?.updated_at && current.updated_at < old.updated_at) {
      throw new KnowledgeCursorError(
        `cursor collection snapshot for "${old.name}" is newer (${old.updated_at}) than the current snapshot (${current.updated_at})`,
        'cursor_stale',
      )
    }
  }
  const byId = new Map(documents.map((d) => [d.id, d]))
  for (const [id, seen] of Object.entries(cursor.seen)) {
    const doc = byId.get(id)
    const snapshotUnchanged = currentDigest === cursor.collection_digest
    if (!doc) {
      if (snapshotUnchanged) {
        throw new KnowledgeCursorError(`cursor seen document "${id}" is missing from the unchanged collection snapshot`, 'cursor_stale')
      }
      continue
    }
    if (seen.hash === doc.fingerprint && seen.chunk_total !== doc.chunks.length) {
      throw new KnowledgeCursorError(
        `cursor seen document "${id}" recorded ${seen.chunk_total} chunks but the current chunker produced ${doc.chunks.length}`,
        'cursor_stale',
      )
    }
    if (snapshotUnchanged && seen.hash !== doc.fingerprint) {
      throw new KnowledgeCursorError(`cursor seen document "${id}" content changed without a new collection snapshot`, 'cursor_stale')
    }
    if (seen.next_chunk > seen.chunk_total || seen.next_chunk > doc.chunks.length) {
      throw new KnowledgeCursorError(`cursor progress for "${id}" (${seen.next_chunk} chunks) exceeds the document chunk count`, 'cursor_stale')
    }
  }
}

function sortReplayDocs(docs: KnowledgeCursorDocumentInput[], adapter: string, parentId: string, digest: string, round: number): KnowledgeCursorDocumentInput[] {
  return [...docs].sort((a, b) => {
    const ha = sha256(`${adapter}|${parentId}|${digest}|${round}|${a.id}`)
    const hb = sha256(`${adapter}|${parentId}|${digest}|${round}|${b.id}`)
    return ha.localeCompare(hb)
  })
}

/**
 * Deterministic new/changed + replay window. New/changed chunks are consumed in document-id order
 * (partially-trained documents resume at next_chunk); replay is a seeded window over fully-seen
 * documents. Nothing is committed here — the returned cursor is a proposal for the job.
 */
/**
 * Deterministic balanced document order: bucket by collection/format/source/graph coverage, shuffle
 * buckets and members by hash(seed), then round-robin across buckets. No ambient randomness; the
 * same seed and corpus always produce the same order, and diversity is a property of the order.
 */
export function balancedKnowledgeDocumentOrder<T extends { id: string; collection?: string; format?: string; sourceType?: string; graphCovered?: boolean }>(
  documents: T[], seed: string,
): T[] {
  const score = (text: string): string => sha256(`${seed}|${text}`)
  const buckets = new Map<string, T[]>()
  for (const doc of documents) {
    const key = `${doc.collection ?? 'unknown'}|${doc.format ?? 'unknown'}|${doc.sourceType ?? 'unknown'}|${doc.graphCovered === false ? 'no-graph' : 'graph'}`
    const list = buckets.get(key) ?? []
    list.push(doc); buckets.set(key, list)
  }
  const orderedBuckets = [...buckets.entries()].sort(([a], [b]) => score(a).localeCompare(score(b))).map(([, list]) => list.sort((a, b) => score(a.id).localeCompare(score(b.id))))
  const out: T[] = []
  for (let round = 0; ; round++) {
    let added = false
    for (const bucket of orderedBuckets) {
      const item = bucket[round]
      if (item) { out.push(item); added = true }
    }
    if (!added) break
  }
  return out
}

export function planKnowledgeCursorWindow(args: {
  adapter: string
  parentId: string
  collections: KnowledgeCursorCollection[]
  documents: KnowledgeCursorDocumentInput[]
  baseline: KnowledgeCursor | null
  rowBudget?: number
  replayFraction?: number
  maxChunksPerDocument?: number
  seed?: string
}): KnowledgeCursorPlan {
  const { adapter, parentId, collections, baseline } = args
  const maxChunksPerDocument = Math.max(1, Math.floor(args.maxChunksPerDocument ?? 4))
  const selectionSeed = args.seed ?? `${adapter}|${parentId}|${baseline?.collection_digest ?? ''}|${baseline?.replay_round ?? 0}`
  const documents = [...args.documents].filter((d) => d.chunks.length > 0).sort((a, b) => a.id.localeCompare(b.id))
  const collectionDigest = combinedCollectionDigest(collections)
  if (baseline) {
    validateKnowledgeCursor({ cursor: baseline, adapter, parentId, collections, documents })
  }
  const rowBudget = args.rowBudget !== undefined && Number.isFinite(args.rowBudget) && args.rowBudget > 0
    ? Math.floor(args.rowBudget)
    : null
  const replayRequested = Math.min(0.9, Math.max(0, args.replayFraction ?? 0.25))
  const byId = new Map(documents.map((d) => [d.id, d]))

  interface NewChunk { doc: KnowledgeCursorDocumentInput; start: number; chunks: Array<{ index: number; weight: number }> }
  const newDocs: NewChunk[] = []
  const replayDocs: KnowledgeCursorDocumentInput[] = []
  let newRowsAvailable = 0
  let replayRowsAvailable = 0

  for (const doc of documents) {
    const seen = baseline?.seen[doc.id]
    const weight = Math.max(1, Math.floor(doc.sampleWeight || 1))
    if (!seen) {
      newDocs.push({ doc, start: 0, chunks: doc.chunks.map((c) => ({ index: c.index, weight })) })
      newRowsAvailable += doc.chunks.length * weight
      continue
    }
    const sameIdentity = seen.hash === doc.fingerprint && seen.chunk_total === doc.chunks.length
    const start = sameIdentity ? seen.next_chunk : 0
    if (start < doc.chunks.length) {
      const chunks = doc.chunks.slice(start).map((c) => ({ index: c.index, weight }))
      newDocs.push({ doc, start, chunks })
      newRowsAvailable += chunks.length * weight
    } else {
      replayDocs.push(doc)
      replayRowsAvailable += doc.chunks.length * weight
    }
  }

  const balancedNewDocs = balancedKnowledgeDocumentOrder(newDocs.map((entry) => ({ ...entry, id: entry.doc.id, collection: entry.doc.collection, format: entry.doc.format, sourceType: entry.doc.sourceType, graphCovered: entry.doc.graphCovered })), selectionSeed)
  const orderedNew = balancedNewDocs.map((entry) => newDocs.find((candidate) => candidate.doc.id === entry.id)!).filter(Boolean)
  const replayCandidates = sortReplayDocs(replayDocs, adapter, parentId, baseline?.collection_digest ?? collectionDigest, baseline?.replay_round ?? 0)
  const hasReplay = replayCandidates.length > 0 && replayRowsAvailable > 0

  let newBudget: number | null
  let replayTarget: number | null
  if (rowBudget === null) {
    newBudget = null
    replayTarget = hasReplay && newRowsAvailable > 0
      ? Math.floor(newRowsAvailable * replayRequested / Math.max(0.01, 1 - replayRequested))
      : 0
  } else {
    const reserve = hasReplay ? Math.min(replayRowsAvailable, Math.floor(rowBudget * replayRequested)) : 0
    newBudget = rowBudget - reserve
    replayTarget = hasReplay ? rowBudget - reserve : 0
  }

  const selected: KnowledgeCursorSelection[] = []
  const newSelectedByDoc = new Map<string, { start: number; count: number }>()
  let selectedNewRows = 0
  let newFull = false
  // Phase 5: round-robin over the balanced document order, one chunk per document per round, up to
  // maxChunksPerDocument. Each selected document still advances by a contiguous prefix, so cursor
  // progress remains monotone; stopping at the budget leaves later documents untouched.
  outer: for (let round = 0; round < maxChunksPerDocument; round++) {
    if (newFull) break
    for (const entry of orderedNew) {
      const chunk = entry.chunks[round]
      if (!chunk) continue
      if (newBudget !== null && selectedNewRows + chunk.weight > newBudget) { newFull = true; break outer }
      selected.push({ documentId: entry.doc.id, chunkIndex: chunk.index, role: 'new' })
      const prior = newSelectedByDoc.get(entry.doc.id)
      newSelectedByDoc.set(entry.doc.id, { start: entry.start, count: (prior?.count ?? 0) + 1 })
      selectedNewRows += chunk.weight
    }
  }

  let selectedReplayRows = 0
  if (hasReplay) {
    const remaining = rowBudget === null ? (replayTarget ?? 0) : Math.max(0, rowBudget - selectedNewRows)
    const orderedReplay = balancedKnowledgeDocumentOrder(replayCandidates.map((doc) => ({ ...doc, collection: doc.collection, format: doc.format, sourceType: doc.sourceType, graphCovered: doc.graphCovered })), `${selectionSeed}|replay`)
    outerReplay: for (let round = 0; round < maxChunksPerDocument; round++) {
      for (const doc of orderedReplay) {
        const weight = Math.max(1, Math.floor(doc.sampleWeight || 1))
        if (round >= doc.chunks.length) continue
        const start = hashInt(`${adapter}|${parentId}|${baseline?.collection_digest ?? collectionDigest}|${baseline?.replay_round ?? 0}|${doc.id}`) % doc.chunks.length
        const chunk = doc.chunks[(start + round) % doc.chunks.length]
        if (selectedReplayRows + weight > remaining) break outerReplay
        selected.push({ documentId: doc.id, chunkIndex: chunk.index, role: 'replay' })
        selectedReplayRows += weight
      }
    }
  }

  const selectedRows = selectedNewRows + selectedReplayRows
  const newBounds = boundsOf(selected.filter((s) => s.role === 'new'))
  const replayBounds = boundsOf(selected.filter((s) => s.role === 'replay'))
  const window: KnowledgeCursorWindow = {
    row_budget: rowBudget,
    selected_rows: selectedRows,
    selected_chunks: selected.length,
    new_rows: selectedNewRows,
    replay_rows: selectedReplayRows,
    new_rows_available: newRowsAvailable,
    replay_rows_available: replayRowsAvailable,
    replay_fraction: selectedRows > 0 ? selectedReplayRows / selectedRows : 0,
    replay_fraction_requested: replayRequested,
    new_row_coverage: newRowsAvailable > 0 ? selectedNewRows / newRowsAvailable : 0,
    new_bounds: newBounds,
    replay_bounds: replayBounds,
    selection_policy: 'balanced-diversity-v1',
    selection_seed: selectionSeed,
    max_chunks_per_document: maxChunksPerDocument,
    collection_coverage: Object.fromEntries((() => { const m = new Map<string, number>(); for (const s of selected) { const doc = byId.get(s.documentId); const k = doc?.collection ?? 'unknown'; m.set(k, (m.get(k) ?? 0) + 1) } return [...m.entries()] })()),
    format_coverage: Object.fromEntries((() => { const m = new Map<string, number>(); for (const s of selected) { const doc = byId.get(s.documentId); const k = doc?.format ?? 'unknown'; m.set(k, (m.get(k) ?? 0) + 1) } return [...m.entries()] })()),
    graph_coverage: {
      covered_documents: documents.filter((d) => d.graphCovered !== false).length,
      uncovered_documents: documents.filter((d) => d.graphCovered === false).length,
      uncovered_ids: documents.filter((d) => d.graphCovered === false).map((d) => d.id).slice(0, 50),
    },
    per_document_chunks: Object.fromEntries([...newSelectedByDoc.entries()].map(([id, info]) => [id, info.count])),
  }

  const nextSeen: Record<string, KnowledgeCursorSeen> = {}
  for (const doc of documents) {
    const old = baseline?.seen[doc.id]
    const sameIdentity = old && old.hash === doc.fingerprint && old.chunk_total === doc.chunks.length
    const picked = newSelectedByDoc.get(doc.id)
    if (picked) {
      nextSeen[doc.id] = {
        hash: doc.fingerprint,
        next_chunk: picked.start + picked.count,
        chunk_total: doc.chunks.length,
      }
    } else if (sameIdentity) {
      nextSeen[doc.id] = { ...old! }
    }
  }

  const cursor: KnowledgeCursor = {
    schema_version: 1,
    adapter,
    parent: null,
    trained_with_parent: parentId,
    collections,
    collection_digest: collectionDigest,
    seen: nextSeen,
    replay_round: (baseline?.replay_round ?? 0) + 1,
    window,
  }
  return { selected, cursor, bootstrap: baseline === null, baseline }
}

/** Whether two cursor windows describe the same selection (used by resume/rollback checks). */
export function sameKnowledgeCursorWindow(a: KnowledgeCursor, b: KnowledgeCursor): boolean {
  return sha256(JSON.stringify({ seen: a.seen, window: a.window, round: a.replay_round }))
    === sha256(JSON.stringify({ seen: b.seen, window: b.window, round: b.replay_round }))
}

