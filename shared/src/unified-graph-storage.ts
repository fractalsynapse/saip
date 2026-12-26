/**
 * Storage helpers for the unified knowledge graph (#525).
 *
 * A fully parsed repository can exceed V8's maximum JSON string length when the whole graph is
 * serialized at once. Small graphs keep the historical single-object JSON layout; larger graphs are
 * written as a small manifest plus chunk objects for each top-level array. Readers reassemble the
 * same {@link KnowledgeGraph} shape transparently.
 */
import { createHash } from 'node:crypto'
import type { KnowledgeGraph } from './knowledge-graph.js'
import type { StorageProvider } from './storage.js'

export const SHARDED_GRAPH_FORMAT = 'saip-sharded-knowledge-graph-v1'
export const SHARDED_GRAPH_ELEMENT_THRESHOLD = 10_000
export const SHARDED_GRAPH_CHUNK_SIZE = 5_000

const SHARD_SECTIONS = ['nodes', 'edges', 'observations', 'diagnostics', 'pending_links', 're_resolved_links', 'tombstones'] as const
type ShardSection = typeof SHARD_SECTIONS[number]

interface ShardSectionInfo {
  count: number
  chunks: string[]
}

interface ShardedGraphManifest {
  format: typeof SHARDED_GRAPH_FORMAT
  metadata: Record<string, unknown>
  sections: Partial<Record<ShardSection, ShardSectionInfo>>
}

const TIMESTAMP_FIELDS = new Set(['generated_at', 'snapshot_id', 'previous_snapshot_id', 'observed_at', 'first_seen_at', 'last_attempt_at', 'resolved_at', 'retired_at'])

/** Deterministic content digest computed incrementally so large graphs never need one huge JSON string. */
export function unifiedGraphContentDigest(graph: KnowledgeGraph): string {
  const hash = createHash('sha256')
  const replacer = (key: string, value: unknown) => TIMESTAMP_FIELDS.has(key) ? undefined : value
  for (const key of Object.keys(graph).sort()) {
    if (TIMESTAMP_FIELDS.has(key)) continue
    const value = (graph as unknown as Record<string, unknown>)[key]
    if (value === undefined) continue
    hash.update(key)
    hash.update(':')
    if (Array.isArray(value)) {
      hash.update('[')
      for (const item of value) {
        hash.update(JSON.stringify(item, replacer))
        hash.update(',')
      }
      hash.update(']')
    } else {
      hash.update(JSON.stringify(value, replacer))
    }
    hash.update('\n')
  }
  return hash.digest('hex')
}

function isShardedManifest(value: unknown): value is ShardedGraphManifest {
  return Boolean(value && typeof value === 'object' && (value as any).format === SHARDED_GRAPH_FORMAT && (value as any).metadata && (value as any).sections)
}

/** Persist a graph at `key`, sharding when the element count exceeds the single-string threshold. */
export async function writeStoredKnowledgeGraph(
  storage: StorageProvider,
  key: string,
  graph: KnowledgeGraph,
): Promise<{ sharded: boolean; chunks: string[] }> {
  const total = graph.nodes.length + graph.edges.length + graph.observations.length + graph.diagnostics.length
    + (graph.pending_links?.length ?? 0) + (graph.re_resolved_links?.length ?? 0) + (graph.tombstones?.length ?? 0)
  if (total <= SHARDED_GRAPH_ELEMENT_THRESHOLD) {
    await storage.put(key, JSON.stringify(graph))
    return { sharded: false, chunks: [] }
  }
  const previousRaw = await storage.get(key)
  let previousChunks: string[] = []
  try {
    const previous = previousRaw ? JSON.parse(previousRaw) : undefined
    if (isShardedManifest(previous)) previousChunks = Object.values(previous.sections).flatMap((section) => section?.chunks ?? [])
  } catch { /* an unreadable previous manifest cannot name safe chunks to retain */ }
  const metadata: Record<string, unknown> = { ...graph }
  for (const section of SHARD_SECTIONS) delete metadata[section]
  const prefix = `${key.replace(/\.json$/i, '')}.chunks`
  const sections: Partial<Record<ShardSection, ShardSectionInfo>> = {}
  const newChunks: string[] = []
  for (const section of SHARD_SECTIONS) {
    const items = (graph as unknown as Record<string, unknown>)[section]
    if (!Array.isArray(items)) continue
    const chunks: string[] = []
    for (let start = 0; start < items.length; start += SHARDED_GRAPH_CHUNK_SIZE) {
      const chunkKey = `${prefix}/${section}-${String(start).padStart(6, '0')}.json`
      await storage.put(chunkKey, JSON.stringify({ section, start, items: items.slice(start, start + SHARDED_GRAPH_CHUNK_SIZE) }))
      chunks.push(chunkKey)
      newChunks.push(chunkKey)
    }
    sections[section] = { count: items.length, chunks }
  }
  const manifest: ShardedGraphManifest = { format: SHARDED_GRAPH_FORMAT, metadata, sections }
  await storage.put(key, JSON.stringify(manifest))
  const keep = new Set(newChunks)
  for (const old of previousChunks) if (!keep.has(old)) await storage.delete(old)
  return { sharded: true, chunks: newChunks }
}

/** Read either the historical single-object graph or a sharded manifest, returning the same shape. */
export async function readStoredKnowledgeGraph(storage: StorageProvider, key: string): Promise<KnowledgeGraph | undefined> {
  const raw = await storage.get(key)
  if (raw === undefined) return undefined
  const parsed = JSON.parse(raw) as KnowledgeGraph | ShardedGraphManifest
  if (!isShardedManifest(parsed)) return parsed as KnowledgeGraph
  const graph: Record<string, unknown> = { ...parsed.metadata }
  for (const section of SHARD_SECTIONS) {
    const info = parsed.sections[section]
    if (!info) continue
    const loaded: unknown[] = []
    for (const chunkKey of info.chunks) {
      const chunkRaw = await storage.get(chunkKey)
      if (chunkRaw === undefined) throw new Error(`unified graph chunk is missing: ${chunkKey}`)
      const chunk = JSON.parse(chunkRaw) as { items?: unknown[] }
      if (!Array.isArray(chunk.items)) throw new Error(`unified graph chunk is malformed: ${chunkKey}`)
      loaded.push(...chunk.items)
    }
    if (loaded.length !== info.count) throw new Error(`unified graph chunk count mismatch for ${section}: expected ${info.count}, got ${loaded.length}`)
    graph[section] = loaded
  }
  return graph as unknown as KnowledgeGraph
}
