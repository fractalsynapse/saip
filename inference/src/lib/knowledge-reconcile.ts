/**
 * Pure reconciliation rules for the knowledge index (#525).
 *
 * Sync is the source-of-truth boundary for imported collections: removed paths, superseded
 * versions, legacy uncollected documents and unreferenced assets are retired here rather than by
 * manual backfill scripts.
 */

export interface ReconcileIndexEntry {
  id: string
  source?: string
  hash?: string
  collections?: string[]
}

/** A document is legacy when it belongs to no collection that is still declared by the deployment. */
export function legacyDocumentIds(
  entries: ReconcileIndexEntry[],
  declaredCollections: Iterable<string>,
): string[] {
  const declared = new Set(declaredCollections)
  return entries
    .filter((entry) => !(entry.collections ?? []).some((name) => declared.has(name)))
    .map((entry) => entry.id)
    .sort()
}

/**
 * Decide which documents in a full git source snapshot are stale.
 *
 * - A path absent from the current snapshot is retired.
 * - A path whose stored hash differs from the current file is retired only when a current document
 *   for that path already exists. If the current file failed to ingest, the old document is retained
 *   so a transient parse failure cannot destroy the last good copy.
 */
export function gitSourceStaleIds(
  entries: ReconcileIndexEntry[],
  collection: string,
  sourceIndex: number,
  current: Array<{ source: string; hash: string }>,
): string[] {
  const prefix = `${collection}-${sourceIndex}/`
  const currentBySource = new Map(current.map((item) => [item.source, item.hash]))
  const presentSources = new Set(
    entries
      .filter((entry) => currentBySource.get(String(entry.source)) === entry.hash)
      .map((entry) => entry.source),
  )
  return entries
    .filter((entry) => {
      if (!String(entry.source ?? '').startsWith(prefix)) return false
      const currentHash = currentBySource.get(String(entry.source))
      if (currentHash === undefined) return true
      return entry.hash !== currentHash && presentSources.has(entry.source)
    })
    .map((entry) => entry.id)
    .sort()
}

/** Asset keys still referenced by the manifest, structure graph or processed text. */
export function referencedAssetKeys(
  manifest: { assets?: Array<{ key?: string }> },
  structure: { nodes?: Array<{ type?: string; asset_key?: string }> } | undefined,
  processed: string | undefined,
): Set<string> {
  const keys = new Set<string>()
  for (const asset of manifest.assets ?? []) if (asset?.key) keys.add(String(asset.key))
  for (const node of structure?.nodes ?? []) if (node?.type === 'asset' && node.asset_key) keys.add(String(node.asset_key))
  for (const match of (processed ?? '').matchAll(/assets\/([A-Za-z0-9._%-]+)/g)) {
    try { keys.add(decodeURIComponent(match[1])) } catch { keys.add(match[1]) }
  }
  return keys
}
