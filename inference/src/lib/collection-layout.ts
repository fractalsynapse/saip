import type { CollectionDefinition } from '@saip/shared'

export interface CollectionSourceRef {
  collection: string
  index: number
  type: string
}

export interface CollectionSourceMapping {
  from: CollectionSourceRef
  to: CollectionSourceRef | null
}

export interface CollectionCollectionMapping {
  from: string
  to: string | null
}

export interface CollectionLayoutPlan {
  operation: string
  /** New definitions for every knowledge collection (including unchanged ones). */
  knowledgeCollections: CollectionDefinition[]
  /** Changed old collection names -> new names (omit unchanged collections). */
  collections: CollectionCollectionMapping[]
  /** Every old source belonging to a changed collection -> its new location, or null when removed. */
  sources: CollectionSourceMapping[]
  /** New collection names whose manifests and graphs should be rebuilt. */
  affectedCollections: string[]
}

export interface CollectionLayoutReport {
  operation: string
  documents: { updated: number; deleted: number; unchanged: number }
  sources: { moved: number; removed: number; states_migrated: number }
  collections: { affected: string[]; removed: string[] }
  parse_jobs: { moved: number; removed: number }
  rejections: { updated: number }
  cleanup: { legacy_removed: number; orphan_assets_removed: number; orphan_objects_removed: number }
}
