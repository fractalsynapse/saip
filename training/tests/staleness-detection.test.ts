/**
 * Staleness detection tests (#376 Phase 5b).
 *
 * Flags libraries where documents exceed their domain's typical revision cadence.
 */
import { describe, it, expect } from 'vitest'
import { detectStaleness, type LibraryStalenessConfig } from '../src/lib/staleness-detection.js'

describe('detectStaleness', () => {
  it('flags documents older than the configured cadence', () => {
    const now = new Date('2026-12-06T00:00:00Z')
    const config: LibraryStalenessConfig = {
      libraryName: 'react-docs',
      maxAgeDays: 30,
      documentDates: [
        { id: 'doc-1', createdAt: '2026-11-01T00:00:00Z' }, // 35 days old — stale
        { id: 'doc-2', createdAt: '2026-12-01T00:00:00Z' }, // 5 days old — fresh
      ],
    }

    const result = detectStaleness(config, now)
    expect(result.staleDocuments).toHaveLength(1)
    expect(result.staleDocuments[0].id).toBe('doc-1')
    expect(result.freshDocuments).toHaveLength(1)
    expect(result.freshDocuments[0].id).toBe('doc-2')
    expect(result.isStale).toBe(true)
  })

  it('reports not stale when all documents are within cadence', () => {
    const now = new Date('2026-12-06T00:00:00Z')
    const config: LibraryStalenessConfig = {
      libraryName: 'fresh-lib',
      maxAgeDays: 90,
      documentDates: [
        { id: 'doc-1', createdAt: '2026-10-01T00:00:00Z' }, // 66 days old
      ],
    }

    const result = detectStaleness(config, now)
    expect(result.isStale).toBe(false)
    expect(result.staleDocuments).toHaveLength(0)
  })

  it('handles empty library', () => {
    const result = detectStaleness({
      libraryName: 'empty',
      maxAgeDays: 30,
      documentDates: [],
    })
    expect(result.isStale).toBe(false)
    expect(result.stalePercentage).toBe(0)
  })

  it('calculates stale percentage correctly', () => {
    const now = new Date('2026-12-06T00:00:00Z')
    const result = detectStaleness({
      libraryName: 'mixed',
      maxAgeDays: 10,
      documentDates: [
        { id: 'old-1', createdAt: '2026-11-01T00:00:00Z' },
        { id: 'old-2', createdAt: '2026-11-02T00:00:00Z' },
        { id: 'new-1', createdAt: '2026-12-05T00:00:00Z' },
        { id: 'new-2', createdAt: '2026-12-04T00:00:00Z' },
      ],
    }, now)

    expect(result.stalePercentage).toBe(50)
    expect(result.staleDocuments).toHaveLength(2)
    expect(result.freshDocuments).toHaveLength(2)
  })
})
