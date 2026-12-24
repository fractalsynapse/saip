/**
 * Docling conversion metrics (#502): gateway-side counters/histogram label conversion
 * outcomes and input bytes by format, and are exposed through the bearer-guarded
 * Prometheus endpoint when the provider is enabled.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { bootAuthed } from './helpers/authed.js'

const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch })
const json = (body: unknown) => new Response(JSON.stringify(body), {
  status: 200, headers: { 'content-type': 'application/json' },
})

describe('Docling conversion metrics (#502)', () => {
  it('emits conversion count, duration and input bytes by format and status', async () => {
    const docx = readFileSync(new URL('./fixtures/sample.docx', import.meta.url))
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(json({ task_id: 'metric-docx', task_status: 'pending' }))
      .mockResolvedValueOnce(json({ task_id: 'metric-docx', task_status: 'success' }))
      .mockResolvedValueOnce(json({
        document: { md_content: '# Metric\n\nSuccessful conversion.', json_content: { texts: [] }, doclang_content: '<doclang version="0.11"><text>Metric</text></doclang>' },
        status: 'success',
      })) as any
    const { app } = await bootAuthed({
      env: {
        SAIP_MONITORING_PROVIDER: 'prometheus',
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
    const upload = await app.request('/v1/data/documents?multipart=1', { method: 'POST', body: form })
    expect(upload.status).toBe(201)
    const metrics = await (await app.request('/metrics')).text()
    expect(metrics).toContain('saip_docling_conversions_total{format="docx",status="success"} 1')
    expect(metrics).toContain('saip_docling_input_bytes_total{format="docx",status="success"}')
    expect(metrics).toContain('saip_docling_conversion_duration_seconds_count{format="docx",status="success"} 1')
    expect(metrics).toContain('saip_docling_conversion_duration_seconds_bucket{format="docx",status="success",le="+Inf"} 1')
  })

  it('labels failed Docling conversions and retains input bytes metrics', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError('fetch failed')) as any
    const { app } = await bootAuthed({
      env: {
        SAIP_MONITORING_PROVIDER: 'prometheus',
        SAIP_DOCLING_BASE_URL: 'http://docling.test:5001',
        SAIP_DOCLING_TIMEOUT_MS: '2000',
        SAIP_DOCLING_POLL_MS: '1',
      },
    })
    const form = new FormData()
    form.append('source', 'failed.pdf')
    form.append('source_type', 'document')
    form.append('collection', 'engineer-knowledge')
    form.append('file', new Blob([new TextEncoder().encode('%PDF-1.7 fake')], { type: 'application/pdf' }), 'failed.pdf')
    const upload = await app.request('/v1/data/documents?multipart=1', { method: 'POST', body: form })
    expect(upload.status).toBe(422)
    const metrics = await (await app.request('/metrics')).text()
    expect(metrics).toContain('saip_docling_conversions_total{format="pdf",status="failed"} 1')
    expect(metrics).toContain('saip_docling_input_bytes_total{format="pdf",status="failed"} 13')
    expect(metrics).toContain('saip_docling_conversion_duration_seconds_count{format="pdf",status="failed"} 1')
  })
})
