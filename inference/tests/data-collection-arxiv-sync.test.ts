import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStorage } from '../src/lib/backends.js'
import { bootAuthed, tokenConfigPath } from './helpers/authed.js'

const ATOM_FIRST = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/2401.12345v1</id>
    <title>Paper One</title>
    <summary>First abstract.</summary>
    <author><name>Alice</name></author>
    <category term="cs.CL" />
    <link href="http://arxiv.org/pdf/2401.12345v1" title="pdf" />
    <published>2024-01-15T00:00:00Z</published>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2401.67890v2</id>
    <title>Paper Two</title>
    <summary>Second abstract.</summary>
    <author><name>Bob</name></author>
    <category term="cs.LG" />
    <link href="http://arxiv.org/pdf/2401.67890v2" title="pdf" />
    <published>2024-01-20T00:00:00Z</published>
  </entry>
</feed>`

const ATOM_SECOND = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/2402.00001v1</id>
    <title>Paper Three</title>
    <summary>Third abstract.</summary>
    <author><name>Carol</name></author>
    <category term="cs.LG" />
    <link href="http://arxiv.org/pdf/2402.00001v1" title="pdf" />
    <published>2024-02-01T00:00:00Z</published>
  </entry>
</feed>`

const ARXIV_COLLECTION_YAML = `
collections:
  - name: arxiv-knowledge
    kind: knowledge
    sources:
      - type: arxiv
        searches:
          - query: parameter-efficient fine-tuning
            categories: [cs.CL, cs.LG]
            max_results: 5
`

function configWithArxivCollection(): string {
  const dir = mkdtempSync(join(tmpdir(), 'saip-arxiv-sync-'))
  const path = join(dir, 'saip.yaml')
  writeFileSync(path, `${readFileSync(tokenConfigPath(), 'utf8')}\n${ARXIV_COLLECTION_YAML}`)
  return path
}

const atomResponse = (xml: string) => ({ ok: true, text: async () => xml })
const originalFetch = globalThis.fetch

beforeEach(() => {
  globalThis.fetch = originalFetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('arxiv collection sync', () => {
  it('ingests each saved search, persists a cursor and sends a date range on the next sync', async () => {
    const storage = new MemoryStorage()
    const { app } = await bootAuthed({ configPath: configWithArxivCollection(), storage })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(atomResponse(ATOM_FIRST))
      .mockResolvedValueOnce(atomResponse(ATOM_SECOND))
    globalThis.fetch = fetchMock as any

    const first = await app.request('/v1/data/collections/arxiv-knowledge/sync', { method: 'POST' })
    expect(first.status).toBe(200)
    const firstReport = await first.json()
    expect(firstReport).toMatchObject({ collection: 'arxiv-knowledge', ingested: 2, duplicates: 0, failed: 0 })
    expect(firstReport.sources[0]).toMatchObject({
      index: 0,
      type: 'arxiv',
      fetched: 2,
      ingested: 2,
      duplicates: 0,
    })
    expect(firstReport.sources[0].searches[0]).toMatchObject({
      query: 'parameter-efficient fine-tuning',
      categories: ['cs.CL', 'cs.LG'],
      max_results: 5,
      fetched: 2,
      ingested: 2,
      duplicates: 0,
      cursor: { last_published: '2024-01-20T00:00:00Z' },
    })
    const firstUrl = fetchMock.mock.calls[0][0] as string
    expect(firstUrl).toContain('cat:cs.CL')
    expect(firstUrl).toContain('cat:cs.LG')
    expect(firstUrl).not.toContain('submittedDate:[')
    expect(firstUrl).toContain('sortOrder=descending')

    const state = JSON.parse((await storage.get('collections/arxiv-knowledge/sources/0-arxiv.json'))!)
    expect(state.searches[0].cursor.last_published).toBe('2024-01-20T00:00:00Z')
    expect(JSON.parse((await storage.get('collections/arxiv-knowledge/manifest.json'))!).count).toBe(2)

    const second = await app.request('/v1/data/collections/arxiv-knowledge/sync', { method: 'POST' })
    expect(second.status).toBe(200)
    const secondReport = await second.json()
    expect(secondReport).toMatchObject({ ingested: 1, duplicates: 0, failed: 0 })
    expect(secondReport.sources[0].searches[0]).toMatchObject({
      from_date: '2024-01-20T00:00:00Z',
      fetched: 1,
      ingested: 1,
      cursor: { last_published: '2024-02-01T00:00:00Z' },
    })
    const secondUrl = fetchMock.mock.calls[1][0] as string
    expect(secondUrl).toContain('submittedDate:[')
    expect(secondUrl).toContain('202401200000')
    expect(secondUrl).toContain('sortOrder=ascending')

    const updated = JSON.parse((await storage.get('collections/arxiv-knowledge/sources/0-arxiv.json'))!)
    expect(updated.searches[0].cursor.last_published).toBe('2024-02-01T00:00:00Z')
    expect(JSON.parse((await storage.get('collections/arxiv-knowledge/manifest.json'))!).count).toBe(3)
    const documents = (await storage.list('knowledge/')).filter((k) => k.endsWith('/manifest.json'))
    expect(documents).toHaveLength(3)
  })
})
