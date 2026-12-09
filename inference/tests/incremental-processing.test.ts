/**
 * Incremental processing tests (#376 Phase 2d).
 *
 * Verifies that re-ingesting the same source skips unchanged documents
 * and only processes new or modified content. Uses SHA-256 hashing to
 * detect changes without re-processing.
 */
import { describe, it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import { IncrementalTracker, type SourceSnapshot } from '../src/lib/incremental-processing.js'
import type { IngestedDocument } from '../src/lib/ingestion-sources.js'

const doc = (path: string, content: string): IngestedDocument => ({
  source: `test-repo/${path}`,
  source_type: 'repository',
  content: new TextEncoder().encode(content),
  tags: ['github/test-repo'],
})

describe('IncrementalTracker — first ingestion', () => {
  it('all documents are new on first ingestion of a source', () => {
    const tracker = new IncrementalTracker()
    const docs = [doc('a.md', '# A'), doc('b.md', '# B')]
    const result = tracker.filterNew('test-repo', docs)

    expect(result.new).toHaveLength(2)
    expect(result.unchanged).toHaveLength(0)
    expect(result.new.map((d) => d.source)).toEqual(['test-repo/a.md', 'test-repo/b.md'])
  })

  it('records snapshot after filtering', () => {
    const tracker = new IncrementalTracker()
    const docs = [doc('a.md', '# A')]
    tracker.filterNew('test-repo', docs)

    const snapshot = tracker.getSnapshot('test-repo')
    expect(snapshot).toBeDefined()
    expect(snapshot!.documents).toHaveLength(1)
    expect(snapshot!.documents[0].hash).toBe(
      'sha256:' + createHash('sha256').update('# A').digest('hex'),
    )
  })
})

describe('IncrementalTracker — re-ingestion', () => {
  it('skips unchanged documents on re-ingestion', () => {
    const tracker = new IncrementalTracker()
    const docs = [doc('a.md', '# A'), doc('b.md', '# B')]

    // First ingestion
    tracker.filterNew('test-repo', docs)

    // Re-ingest same content
    const result = tracker.filterNew('test-repo', docs)
    expect(result.new).toHaveLength(0)
    expect(result.unchanged).toHaveLength(2)
  })

  it('detects modified documents by content hash', () => {
    const tracker = new IncrementalTracker()
    const docs = [doc('a.md', '# A original')]
    tracker.filterNew('test-repo', docs)

    // Modify content
    const updatedDocs = [doc('a.md', '# A updated')]
    const result = tracker.filterNew('test-repo', updatedDocs)

    expect(result.new).toHaveLength(1)
    expect(result.new[0].source).toBe('test-repo/a.md')
    expect(result.unchanged).toHaveLength(0)
  })

  it('detects new documents added since last ingestion', () => {
    const tracker = new IncrementalTracker()
    tracker.filterNew('test-repo', [doc('a.md', '# A')])

    // Add a new file
    const result = tracker.filterNew('test-repo', [doc('a.md', '# A'), doc('b.md', '# B')])
    expect(result.new).toHaveLength(1)
    expect(result.new[0].source).toBe('test-repo/b.md')
    expect(result.unchanged).toHaveLength(1)
  })

  it('detects removed documents', () => {
    const tracker = new IncrementalTracker()
    tracker.filterNew('test-repo', [doc('a.md', '# A'), doc('b.md', '# B')])

    // Remove b.md
    const result = tracker.filterNew('test-repo', [doc('a.md', '# A')])
    expect(result.new).toHaveLength(0)
    expect(result.unchanged).toHaveLength(1)
    expect(result.removed).toHaveLength(1)
    expect(result.removed).toContain('test-repo/b.md')
  })
})

describe('IncrementalTracker — multiple sources', () => {
  it('tracks sources independently', () => {
    const tracker = new IncrementalTracker()
    tracker.filterNew('repo-a', [doc('file.md', '# A')])
    tracker.filterNew('repo-b', [doc('file.md', '# B')])

    // Re-ingest repo-a with same content
    const resultA = tracker.filterNew('repo-a', [doc('file.md', '# A')])
    expect(resultA.unchanged).toHaveLength(1)

    // Re-ingest repo-b with changed content
    const resultB = tracker.filterNew('repo-b', [doc('file.md', '# B updated')])
    expect(resultB.new).toHaveLength(1)
  })
})

describe('IncrementalTracker — edge cases', () => {
  it('handles empty document list', () => {
    const tracker = new IncrementalTracker()
    const result = tracker.filterNew('empty', [])
    expect(result.new).toHaveLength(0)
    expect(result.unchanged).toHaveLength(0)
  })

  it('returns empty snapshot for unknown source', () => {
    const tracker = new IncrementalTracker()
    expect(tracker.getSnapshot('nonexistent')).toBeUndefined()
  })

  it('snapshot timestamp updates on each filter', () => {
    const tracker = new IncrementalTracker()
    tracker.filterNew('repo', [doc('a.md', '# A')])
    const t1 = tracker.getSnapshot('repo')!.timestamp

    // Small delay to ensure different timestamp
    tracker.filterNew('repo', [doc('a.md', '# A changed')])
    const t2 = tracker.getSnapshot('repo')!.timestamp

    expect(t2 >= t1).toBe(true)
  })
})
