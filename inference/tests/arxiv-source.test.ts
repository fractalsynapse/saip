/**
 * Arxiv search ingestion source tests (#376 Phase 2b).
 *
 * Tests the arxiv API integration for searching and downloading papers.
 * Uses mocked HTTP responses to avoid hitting the real API in tests.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { arxivSource, type ArxivConfig, parseArxivAtom } from '../src/lib/ingestion-sources.js'

/** Sample Atom XML response from arxiv API (abbreviated). */
const SAMPLE_ATOM_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/2401.12345v1</id>
    <title>Attention Is All You Need: A Revisit</title>
    <summary>We revisit the transformer architecture and propose improvements.</summary>
    <author><name>Alice Smith</name></author>
    <author><name>Bob Jones</name></author>
    <category term="cs.CL" />
    <link href="http://arxiv.org/pdf/2401.12345v1" title="pdf" />
    <published>2024-01-15T00:00:00Z</published>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2401.67890v2</id>
    <title>Efficient Fine-Tuning of Large Language Models</title>
    <summary>We present a new method for parameter-efficient fine-tuning.</summary>
    <author><name>Carol White</name></author>
    <category term="cs.LG" />
    <category term="cs.CL" />
    <link href="http://arxiv.org/pdf/2401.67890v2" title="pdf" />
    <published>2024-01-20T00:00:00Z</published>
  </entry>
</feed>`

describe('parseArxivAtom — XML parsing', () => {
  it('extracts paper metadata from Atom XML', () => {
    const papers = parseArxivAtom(SAMPLE_ATOM_XML)
    expect(papers).toHaveLength(2)

    expect(papers[0].id).toBe('2401.12345v1')
    expect(papers[0].title).toBe('Attention Is All You Need: A Revisit')
    expect(papers[0].authors).toEqual(['Alice Smith', 'Bob Jones'])
    expect(papers[0].categories).toContain('cs.CL')
    expect(papers[0].pdfUrl).toBe('http://arxiv.org/pdf/2401.12345v1')
    expect(papers[0].abstract).toContain('transformer')
  })

  it('handles multiple categories per paper', () => {
    const papers = parseArxivAtom(SAMPLE_ATOM_XML)
    expect(papers[1].categories).toEqual(['cs.LG', 'cs.CL'])
  })

  it('returns empty array for empty or invalid XML', () => {
    expect(parseArxivAtom('')).toHaveLength(0)
    expect(parseArxivAtom('<feed></feed>')).toHaveLength(0)
    expect(parseArxivAtom('not xml at all')).toHaveLength(0)
  })
})

describe('arxivSource — interface', () => {
  it('has correct name and type', () => {
    expect(arxivSource.name).toBe('arxiv-search')
    expect(arxivSource.type).toBe('pull')
    expect(typeof arxivSource.poll).toBe('function')
  })
})

describe('arxivSource — poll with mocked fetch', () => {
  let originalFetch: typeof globalThis.fetch

  beforeEach(() => {
    originalFetch = globalThis.fetch
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('searches arxiv and produces DocumentBatch with paper metadata', async () => {
    // Mock fetch to return our sample XML
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      text: async () => SAMPLE_ATOM_XML,
    }) as any

    const config: ArxivConfig = {
      query: 'transformer attention',
      maxResults: 10,
      name: 'ml-papers',
    }
    const batch = await arxivSource.poll!(config)

    expect(batch.source).toBe('ml-papers')
    expect(batch.timestamp).toBeDefined()
    expect(batch.documents).toHaveLength(2)

    // Each document should have paper metadata as tags
    for (const doc of batch.documents) {
      expect(doc.source_type).toBe('document')
      expect(doc.tags).toContain('arxiv/ml-papers')
      expect(doc.content).toBeInstanceOf(Uint8Array)
    }

    // First paper's content should be the abstract (since we can't download PDFs in tests)
    const firstDoc = batch.documents[0]
    const text = new TextDecoder().decode(firstDoc.content)
    expect(text).toContain('transformer')
    expect(text).toContain('Attention Is All You Need')
    expect(text).toContain('Alice Smith')
    expect(firstDoc.source).toMatch(/\.md$/)
  })

  it('constructs correct arxiv API URL from config', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      text: async () => '<feed xmlns="http://www.w3.org/2005/Atom"></feed>',
    }) as any
    globalThis.fetch = mockFetch

    await arxivSource.poll!({
      query: 'machine learning',
      category: 'cs.LG',
      maxResults: 5,
      name: 'test',
    })

    expect(mockFetch).toHaveBeenCalledTimes(1)
    const url = mockFetch.mock.calls[0][0] as string
    expect(url).toContain('export.arxiv.org/api/query')
    expect(url).toContain('search_query=')
    expect(url).toContain('cat:cs.LG')
    expect(url).toContain('max_results=5')
  })

  it('throws on HTTP error from arxiv API', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
    }) as any

    await expect(
      arxivSource.poll!({ query: 'test', name: 'fail' }),
    ).rejects.toThrow(/503/)
  })

  it('reports the newest publication and supports category lists and date bounds', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      text: async () => SAMPLE_ATOM_XML,
    }) as any
    globalThis.fetch = mockFetch
    const batch = await arxivSource.poll!({
      query: 'parameter-efficient fine-tuning',
      categories: ['cs.CL', 'cs.LG'],
      fromDate: '2024-01-01T00:00:00Z',
      toDate: '2024-01-31T23:59:00Z',
      maxResults: 5,
      name: 'test',
    })
    expect(batch.latestPublished).toBe('2024-01-20T00:00:00Z')
    const url = mockFetch.mock.calls[0][0] as string
    expect(url).toContain('cat:cs.CL')
    expect(url).toContain('cat:cs.LG')
    expect(url).toContain('submittedDate')
    expect(url).toContain('202401010000')
    expect(url).toContain('202401312359')
  })

  it('fetches full-text PDFs when full_text is configured', async () => {
    const pdf = readFileSync(new URL('./fixtures/sample.pdf', import.meta.url))
    const asArrayBuffer = () => pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength)
    const mockFetch = vi.fn()
      .mockResolvedValueOnce({ ok: true, text: async () => SAMPLE_ATOM_XML })
      .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => asArrayBuffer() })
      .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => asArrayBuffer() })
    globalThis.fetch = mockFetch as any

    const batch = await arxivSource.poll!({
      query: 'transformer attention',
      name: 'full-papers',
      fullText: true,
      pdfRequestDelayMs: 0,
    })

    expect(batch.documents).toHaveLength(2)
    for (const doc of batch.documents) {
      expect(doc.source).toMatch(/\.pdf$/)
      expect(doc.tags).toContain('fulltext:pdf')
      expect(doc.revision).toMatch(/^2401\./)
      expect(Buffer.from(doc.content).equals(pdf)).toBe(true)
    }
    expect(mockFetch.mock.calls[1][0]).toBe('http://arxiv.org/pdf/2401.12345v1')
    expect(mockFetch.mock.calls[2][0]).toBe('http://arxiv.org/pdf/2401.67890v2')
    expect(batch.errors).toBeUndefined()
  })

  it('records a failed PDF download and falls back to the abstract', async () => {
    const pdf = readFileSync(new URL('./fixtures/sample.pdf', import.meta.url))
    const asArrayBuffer = () => pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength)
    const mockFetch = vi.fn()
      .mockResolvedValueOnce({ ok: true, text: async () => SAMPLE_ATOM_XML })
      .mockResolvedValueOnce({ ok: false, status: 503, statusText: 'Service Unavailable' })
      .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => asArrayBuffer() })
    globalThis.fetch = mockFetch as any

    const batch = await arxivSource.poll!({
      query: 'transformer attention',
      name: 'full-papers',
      fullText: true,
      pdfRequestDelayMs: 0,
    })

    expect(batch.documents).toHaveLength(2)
    expect(batch.documents[0].source).toMatch(/\.md$/)
    expect(batch.documents[0].tags).toContain('fulltext:abstract-fallback')
    expect(batch.documents[0].revision).toBe('2401.12345v1')
    expect(new TextDecoder().decode(batch.documents[0].content)).toContain('Attention Is All You Need')
    expect(batch.documents[1].source).toMatch(/\.pdf$/)
    expect(batch.errors?.[0]).toMatchObject({
      code: 'pdf_fetch_failed',
      source: 'full-papers/2401.12345v1.pdf',
    })
  })

  it('records an oversized PDF download as pdf_too_large and falls back to the abstract', async () => {
    const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(200)])
    const mockFetch = vi.fn()
      .mockResolvedValueOnce({ ok: true, text: async () => SAMPLE_ATOM_XML })
      .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength) })
      .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength) })
    globalThis.fetch = mockFetch as any

    const batch = await arxivSource.poll!({
      query: 'transformer attention',
      name: 'full-papers',
      fullText: true,
      pdfRequestDelayMs: 0,
      maxFileSize: 100,
    })

    expect(batch.documents).toHaveLength(2)
    expect(batch.documents.every((doc) => doc.source.endsWith('.md'))).toBe(true)
    expect(batch.documents.every((doc) => doc.tags.includes('fulltext:abstract-fallback'))).toBe(true)
    expect(batch.errors).toHaveLength(2)
    expect(batch.errors?.[0]).toMatchObject({ code: 'pdf_too_large', source: 'full-papers/2401.12345v1.pdf' })
    expect(batch.rejected).toHaveLength(2)
    for (const rejected of batch.rejected ?? []) {
      expect(rejected.source).toMatch(/\.pdf$/)
      expect(rejected.tags).toContain('fulltext:pdf')
      expect(rejected.error.code).toBe('pdf_too_large')
      expect(Buffer.from(rejected.content).equals(pdf)).toBe(true)
    }
  })
})
