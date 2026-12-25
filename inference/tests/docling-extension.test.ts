/**
 * The shipped extension root loads the Docling parser; when deployment env selects Docling, its
 * higher priority must be the sole PDF parser through the real Data API route.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { bootAuthed } from './helpers/authed.js'

const originalFetch = globalThis.fetch

afterEach(() => { globalThis.fetch = originalFetch })

const json = (body: unknown) => new Response(JSON.stringify(body), {
  status: 200, headers: { 'content-type': 'application/json' },
})

describe('Docling V2 parser through the loaded extension (#489)', () => {
  it('routes a PDF upload through pdf-docling when deployment env selects it', async () => {
    const pdf = readFileSync(new URL('./fixtures/sample.pdf', import.meta.url))
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({ task_id: 'docling-task', task_status: 'pending' }))
      .mockResolvedValueOnce(json({ task_id: 'docling-task', task_status: 'success' }))
      .mockResolvedValueOnce(json({
        document: {
          md_content: '# Docling title\n\n## Methods\n\nA real section.\n',
          doclang_content: '<doclang version="0.11"><text>Docling title</text></doclang>',
        },
        status: 'success',
      }))
    globalThis.fetch = fetchMock as any

    const { app, storage } = await bootAuthed({
      env: {
        SAIP_DOCLING_BASE_URL: 'http://docling.test:5001',
        SAIP_DOCLING_POLL_MS: '1',
        SAIP_DOCLING_TIMEOUT_MS: '2000',
      },
    })
    const form = new FormData()
    form.append('source', 'paper.pdf')
    form.append('source_type', 'document')
    form.append('collection', 'engineer-knowledge')
    form.append('file', new Blob([pdf], { type: 'application/pdf' }), 'paper.pdf')
    const res = await app.request('/v1/data/documents?multipart=1', { method: 'POST', body: form })
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.processed_by).toBe('pdf-docling-processor+docling-markdown-formatter')
    const processed = await storage.get(`knowledge/${body.id}/processed.md`)
    expect(processed).toContain('# Docling title')
    expect(processed).toContain('## Methods')
    expect(processed).not.toContain('# Page')
    expect(String(fetchMock.mock.calls[0][0])).toBe('http://docling.test:5001/v1/convert/file/async')
  })

  it('keeps plain text and logs on the local plain-text parser when Docling is configured', async () => {
    const fetchMock = vi.fn()
    globalThis.fetch = fetchMock as any
    const { app, storage } = await bootAuthed({
      env: { SAIP_DOCLING_BASE_URL: 'http://docling.test:5001' },
    })
    for (const [name, language] of [['notes.txt', 'txt'], ['notes.text', 'text'], ['server.log', 'log']] as const) {
      const form = new FormData()
      form.append('source', name)
      form.append('source_type', 'document')
      form.append('collection', 'engineer-knowledge')
      form.append('file', new Blob([`plain text sample from ${name}\n`], { type: 'text/plain' }), name)
      const res = await app.request('/v1/data/documents?multipart=1', { method: 'POST', body: form })
      expect(res.status).toBe(201)
      const body = await res.json()
      expect(body.processed_by).toBe('plain-text-processor')
      const processed = await storage.get(`knowledge/${body.id}/processed.md`)
      expect(processed).toContain(`# language: ${language}`)
      expect(processed).toContain(`plain text sample from ${name}`)
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('takes precedence for a configured non-PDF Docling format (DOCX)', async () => {
    const docx = readFileSync(new URL('./fixtures/sample.docx', import.meta.url))
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({ task_id: 'docling-docx', task_status: 'pending' }))
      .mockResolvedValueOnce(json({ task_id: 'docling-docx', task_status: 'success' }))
      .mockResolvedValueOnce(json({
        document: { md_content: '# Docling DOCX\n\nA converted paragraph.', json_content: { texts: [] }, doclang_content: '<doclang version="0.11"><text>DOCX body</text></doclang>' },
        status: 'success',
      }))
    globalThis.fetch = fetchMock as any
    const { app, storage } = await bootAuthed({
      env: {
        SAIP_DOCLING_BASE_URL: 'http://docling.test:5001',
        SAIP_DOCLING_POLL_MS: '1',
        SAIP_DOCLING_TIMEOUT_MS: '2000',
      },
    })
    const form = new FormData()
    form.append('source', 'manual.docx')
    form.append('source_type', 'document')
    form.append('collection', 'engineer-knowledge')
    form.append('file', new Blob([docx]), 'manual.docx')
    const res = await app.request('/v1/data/documents?multipart=1', { method: 'POST', body: form })
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.processed_by).toBe('pdf-docling-processor+docling-markdown-formatter')
    expect(await storage.get(`knowledge/${body.id}/processed.md`)).toContain('A converted paragraph.')
    const sent = fetchMock.mock.calls[0][1].body as FormData
    expect(sent.get('from_formats')).toBe('docx')
  })
})
