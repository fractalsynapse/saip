import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse, stringify } from 'yaml'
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

const ARXIV_LIMITED_FULLTEXT_COLLECTION_YAML = `
collections:
  - name: arxiv-knowledge
    kind: knowledge
    sources:
      - type: arxiv
        searches:
          - query: parameter-efficient fine-tuning
            categories: [cs.CL, cs.LG]
            max_results: 5
            max_file_bytes: 100
            full_text: true
`

const ARXIV_FULLTEXT_COLLECTION_YAML = `
collections:
  - name: arxiv-knowledge
    kind: knowledge
    sources:
      - type: arxiv
        searches:
          - query: parameter-efficient fine-tuning
            categories: [cs.CL, cs.LG]
            max_results: 5
            full_text: true
`

function configWithArxivCollection(yaml = ARXIV_COLLECTION_YAML): string {
  const dir = mkdtempSync(join(tmpdir(), 'saip-arxiv-sync-'))
  const path = join(dir, 'saip.yaml')
  const base = parse(readFileSync(tokenConfigPath(), 'utf8')) as Record<string, any>
  const extra = parse(yaml) as Record<string, any>
  writeFileSync(path, stringify({
    ...base,
    collections: [...(base.collections ?? []), ...(extra.collections ?? [])],
  }))
  return path
}

const atomResponse = (xml: string) => ({ ok: true, text: async () => xml })
const doclingResponse = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
const doclingChain = () => [
  doclingResponse({ task_id: 'task-1', task_status: 'pending' }),
  doclingResponse({ task_id: 'task-1', task_status: 'success' }),
  doclingResponse({ document: { md_content: '# Paper\n\nHello Docling', json_content: { texts: [] }, doclang_content: '<doclang version="0.11"><text>Paper</text></doclang>' }, status: 'success' }),
]
const doclingEnv = { SAIP_DOCLING_BASE_URL: 'http://docling.test:5001', SAIP_DOCLING_TIMEOUT_MS: '2000', SAIP_DOCLING_POLL_MS: '1' }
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

  it('downloads full-text PDFs when a search enables full_text', async () => {
    const storage = new MemoryStorage()
    const { app } = await bootAuthed({ configPath: configWithArxivCollection(ARXIV_FULLTEXT_COLLECTION_YAML), storage, env: doclingEnv })
    const pdf = readFileSync(new URL('./fixtures/sample.pdf', import.meta.url))
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(atomResponse(ATOM_SECOND))
      .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength) })
    for (const response of doclingChain()) fetchMock.mockResolvedValueOnce(response)
    globalThis.fetch = fetchMock as any

    const res = await app.request('/v1/data/collections/arxiv-knowledge/sync', { method: 'POST' })
    expect(res.status).toBe(200)
    const report = await res.json()
    expect(report).toMatchObject({ collection: 'arxiv-knowledge', ingested: 1, duplicates: 0, failed: 0 })
    expect(report.sources[0].searches[0]).toMatchObject({
      query: 'parameter-efficient fine-tuning',
      full_text: true,
      fetched: 1,
      ingested: 1,
      cursor: { last_published: '2024-02-01T00:00:00Z' },
    })
    expect(fetchMock.mock.calls[1][0]).toBe('http://arxiv.org/pdf/2402.00001v1')

    const state = JSON.parse((await storage.get('collections/arxiv-knowledge/sources/0-arxiv.json'))!)
    expect(state.searches[0].full_text).toBe(true)
    const documents = (await storage.list('knowledge/')).filter((k) => k.endsWith('/manifest.json'))
    expect(documents).toHaveLength(1)
    const manifest = JSON.parse((await storage.get(documents[0]))!)
    expect(manifest).toMatchObject({
      ext: '.pdf',
      processed_by: 'pdf-docling-processor+docling-markdown-formatter',
      source_revision: '2402.00001v1',
    })
    expect(await storage.get(`knowledge/${manifest.id}/processed.md`)).toContain('Hello Docling')

    // A repeat sync must not re-download a PDF already represented in the collection.
    const secondFetch = vi.fn().mockResolvedValueOnce(atomResponse(ATOM_SECOND))
    globalThis.fetch = secondFetch as any
    const second = await app.request('/v1/data/collections/arxiv-knowledge/sync', { method: 'POST' })
    expect(second.status).toBe(200)
    const secondReport = await second.json()
    expect(secondReport).toMatchObject({ ingested: 0, duplicates: 1, failed: 0 })
    expect(secondReport.sources[0].searches[0]).toMatchObject({ fetched: 1, ingested: 0, duplicates: 1 })
    expect(secondFetch.mock.calls).toHaveLength(1)
  })

  it('retains an over-limit full-text PDF rejection for local repair with a rejection key', async () => {
    const storage = new MemoryStorage()
    const { app } = await bootAuthed({ configPath: configWithArxivCollection(ARXIV_LIMITED_FULLTEXT_COLLECTION_YAML), storage, env: doclingEnv })
    const pdf = readFileSync(new URL('./fixtures/sample.pdf', import.meta.url))
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(atomResponse(ATOM_SECOND))
      .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength) })
    for (const response of doclingChain()) fetchMock.mockResolvedValueOnce(response)
    globalThis.fetch = fetchMock as any

    const res = await app.request('/v1/data/collections/arxiv-knowledge/sync', { method: 'POST' })
    expect(res.status).toBe(200)
    const report = await res.json()
    expect(report).toMatchObject({ collection: 'arxiv-knowledge', ingested: 1, failed: 1 })
    expect(report.sources[0].searches[0].errors[0]).toMatchObject({
      code: 'pdf_too_large',
      source: 'arxiv-knowledge-0/2402.00001v1.pdf',
      rejection_key: expect.stringContaining('knowledge/_rejected/'),
    })
    const index = JSON.parse((await storage.get('knowledge/_index.json'))!)
    expect(Object.values(index.documents)).toHaveLength(1)
    expect(Object.values(index.documents)[0]).toMatchObject({ source: 'arxiv-knowledge-0/2402.00001v1.md', ext: '.md' })
    const keys = (await storage.list('knowledge/_rejected/')).filter((key) => key.endsWith('/manifest.json'))
    expect(keys).toHaveLength(1)
    const rejection = JSON.parse((await storage.get(keys[0]))!)
    expect(rejection).toMatchObject({
      source: 'arxiv-knowledge-0/2402.00001v1.pdf',
      collection: 'arxiv-knowledge',
      origin: 'source',
      bytes_retained: true,
      error: { code: 'pdf_too_large' },
    })
    expect(rejection.tags).toContain('fulltext:pdf')
    expect(Buffer.from(await storage.getBytes(rejection.source_key)!).equals(pdf)).toBe(true)

    for (const response of doclingChain()) fetchMock.mockResolvedValueOnce(response)
    const callsBeforeRepair = fetchMock.mock.calls.length
    const repair = await app.request('/v1/data/collections/arxiv-knowledge/repair', { method: 'POST' })
    expect(repair.status).toBe(200)
    const repairReport = await repair.json()
    expect(repairReport.rejected).toMatchObject({ repaired: 1, failed: 0 })
    expect(fetchMock.mock.calls.slice(callsBeforeRepair).every(([url]) => String(url).startsWith('http://docling.test:5001'))).toBe(true)
    const repairedIndex = JSON.parse((await storage.get('knowledge/_index.json'))!)
    const repairedDocs = Object.values(repairedIndex.documents) as any[]
    expect(repairedDocs).toHaveLength(1)
    expect(repairedDocs[0]).toMatchObject({
      source: 'arxiv-knowledge-0/2402.00001v1.pdf',
      ext: '.pdf',
      processed_by: 'pdf-docling-processor+docling-markdown-formatter',
    })
    expect(repairedDocs[0].tags).toContain('fulltext:pdf')
    expect(await storage.get('knowledge/_rejected/' + String(rejection.source_key).split('/')[2] + '/source.pdf')).toBeUndefined()
  })

  it('resets a saved search cursor when full_text changes', async () => {
    const storage = new MemoryStorage()
    const abstractConfig = configWithArxivCollection()
    const first = await bootAuthed({ configPath: abstractConfig, storage })
    globalThis.fetch = vi.fn().mockResolvedValueOnce(atomResponse(ATOM_SECOND)) as any
    const firstSync = await first.app.request('/v1/data/collections/arxiv-knowledge/sync', { method: 'POST' })
    expect(firstSync.status).toBe(200)
    const firstState = JSON.parse((await storage.get('collections/arxiv-knowledge/sources/0-arxiv.json'))!)
    expect(firstState.searches[0].cursor.last_published).toBe('2024-02-01T00:00:00Z')

    const pdf = readFileSync(new URL('./fixtures/sample.pdf', import.meta.url))
    const fullTextConfig = configWithArxivCollection(ARXIV_FULLTEXT_COLLECTION_YAML)
    const second = await bootAuthed({ configPath: fullTextConfig, storage, env: doclingEnv })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(atomResponse(ATOM_SECOND))
      .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength) })
    for (const response of doclingChain()) fetchMock.mockResolvedValueOnce(response)
    globalThis.fetch = fetchMock as any

    const secondSync = await second.app.request('/v1/data/collections/arxiv-knowledge/sync', { method: 'POST' })
    expect(secondSync.status).toBe(200)
    const report = await secondSync.json()
    expect(report.sources[0].searches[0]).toMatchObject({ full_text: true, ingested: 1, duplicates: 0 })
    const url = fetchMock.mock.calls[0][0] as string
    expect(url).not.toContain('submittedDate:[')
    expect(fetchMock.mock.calls[1][0]).toBe('http://arxiv.org/pdf/2402.00001v1')
    const state = JSON.parse((await storage.get('collections/arxiv-knowledge/sources/0-arxiv.json'))!)
    expect(state.searches[0].full_text).toBe(true)
  })
})
