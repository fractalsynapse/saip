import { describe, expect, it } from 'vitest'
import { gitSourceStaleIds, legacyDocumentIds, referencedAssetKeys } from '../src/lib/knowledge-reconcile.js'

describe('knowledge reconciliation rules (#525)', () => {
  it('identifies documents that belong to no declared collection as legacy', () => {
    const entries = [
      { id: 'legacy', source: 'old/file.ts', collections: [] },
      { id: 'unknown', source: 'old/other.ts', collections: ['removed-collection'] },
      { id: 'live', source: 'repo/file.ts', collections: ['fractalsynapse-projects'] },
    ]
    expect(legacyDocumentIds(entries, ['fractalsynapse-projects'])).toEqual(['legacy', 'unknown'])
  })

  it('retires removed and superseded git paths but keeps old copy when replacement failed', () => {
    const entries = [
      { id: 'removed', source: 'proj-0/deleted.ts', hash: 'sha256:old' },
      { id: 'old', source: 'proj-0/changed.ts', hash: 'sha256:old' },
      { id: 'new', source: 'proj-0/changed.ts', hash: 'sha256:new' },
      { id: 'failed-old', source: 'proj-0/failed.ts', hash: 'sha256:old' },
      { id: 'other-source', source: 'proj-1/changed.ts', hash: 'sha256:old' },
    ]
    const stale = gitSourceStaleIds(entries, 'proj', 0, [
      { source: 'proj-0/changed.ts', hash: 'sha256:new' },
      { source: 'proj-0/failed.ts', hash: 'sha256:new' },
      { source: 'proj-1/other.ts', hash: 'sha256:x' },
    ])
    expect(stale).toEqual(['old', 'removed'])
  })
})

describe('asset references', () => {
  it('keeps manifest, structure and processed-text references', () => {
    expect([...referencedAssetKeys(
      { assets: [{ key: 'figure-1.png' }] },
      { nodes: [{ type: 'asset', asset_key: 'figure-2.png' }] },
      '![x](assets/figure-3.png) and ![y](assets/figure-4%20name.png)',
    )].sort()).toEqual(['figure-1.png', 'figure-2.png', 'figure-3.png', 'figure-4 name.png'])
  })
})
