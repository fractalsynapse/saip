import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { bootAuthed } from './helpers/authed.js'

const originalFetch = globalThis.fetch
const pdf = readFileSync(new URL('./fixtures/sample.pdf', import.meta.url))

afterEach(() => { globalThis.fetch = originalFetch })

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
})

async function upload(env: Record<string, string>) {
  const booted = await bootAuthed({
    env: {
      SAIP_PDF_PARSER: 'auto',
      SAIP_DOCLING_BASE_URL: 'http://docling.test:5001',
      SAIP_DOCLING_POLL_MS: '1',
      SAIP_DOCLING_TIMEOUT_MS: '2000',
      ...env,
    },
  })
  const form = new FormData()
  form.append('source', 'paper.pdf')
  form.append('source_type', 'document')
  form.append('collection', 'engineer-knowledge')
  form.append('file', new Blob([pdf], { type: 'application/pdf' }), 'paper.pdf')
  const res = await booted.app.request('/v1/data/documents?multipart=1', { method: 'POST', body: form })
  return { ...booted, res }
}

function assertFallback(body: any, reason: string, taskId: string) {
  expect(body.processed_by).toMatch(/^pdf-processor/)
  expect(body.processed_by).not.toContain('pdf-docling-processor')
  expect(body.parser).toBe('pdf-processor')
  expect(body.formatter).toBe('pdfjs-page-text')
  expect(body.fallback).toMatchObject({
    used: true,
    reason,
    parser: 'pdf-processor',
    formatter: 'pdfjs-page-text',
    docling_parser: 'pdf-docling-processor',
    docling_formatter: 'docling-markdown-formatter',
    docling_task_id: taskId,
    docling_error: { code: reason, task_id: taskId },
  })
  expect(body.processing_attempts).toHaveLength(2)
  expect(body.processing_attempts[0]).toMatchObject({
    parser: 'pdf-docling-processor', formatter: 'docling-markdown-formatter', ok: false,
  })
  expect(body.processing_attempts[1]).toMatchObject({
    parser: 'pdf-processor', formatter: 'pdfjs-page-text', ok: true,
  })
  for (const attempt of body.processing_attempts) {
    expect(attempt.started_at).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(attempt.finished_at).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(typeof attempt.elapsed_ms).toBe('number')
  }
  expect(body.processing_errors).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: reason, task_id: taskId }),
  ]))
}

describe('runtime PDF.js fallback in auto mode (#489)', () => {
  it('falls back on a Docling task failure and records retrievable provenance', async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(json({ task_id: 'task-fail', task_status: 'pending' }))
      .mockResolvedValueOnce(json({ task_id: 'task-fail', task_status: 'failure', error_message: 'GPU out of memory' })) as any
    const { app, storage, res } = await upload({})
    expect(res.status).toBe(201)
    const body = await res.json()
    assertFallback(body, 'docling_task_failed', 'task-fail')
    expect(body.fallback.docling_error).toMatchObject({
      code: 'docling_task_failed', task_id: 'task-fail', server_message: 'GPU out of memory',
    })
    expect(body.error).toBeUndefined()

    const index = JSON.parse((await storage.get('knowledge/_index.json'))!)
    expect(index.documents[body.id].fallback.used).toBe(true)
    expect(index.documents[body.id].processed_by).not.toContain('pdf-docling-processor')
    const manifest = JSON.parse((await storage.get(`knowledge/${body.id}/manifest.json`))!)
    expect(manifest.fallback.reason).toBe('docling_task_failed')
    expect(await storage.get(body.processing_errors_key)).toContain('GPU out of memory')
    expect(await storage.list('knowledge/_rejected/')).toEqual([])
    const listed = await (await app.request('/v1/data/documents?limit=100')).json()
    expect(listed.entries.find((entry: any) => entry.id === body.id)).toMatchObject({
      processed_by: 'pdf-processor', fallback: { reason: 'docling_task_failed', docling_task_id: 'task-fail' },
    })
  })

  it('falls back on a Docling task timeout', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/v1/convert/file/async')) {
        return json({ task_id: 'task-timeout', task_status: 'pending' })
      }
      return json({ task_id: 'task-timeout', task_status: 'pending' })
    }) as any
    const { res } = await upload({ SAIP_DOCLING_TIMEOUT_MS: '60' })
    expect(res.status).toBe(201)
    const body = await res.json()
    assertFallback(body, 'docling_timeout', 'task-timeout')
    expect(body.fallback.docling_error.phase).toBe('poll')
    expect(body.fallback.docling_error.message).toMatch(/timed out waiting for docling/)
  })

  it('falls back when the Docling result is malformed or unusable', async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(json({ task_id: 'task-bad', task_status: 'pending' }))
      .mockResolvedValueOnce(json({ task_id: 'task-bad', task_status: 'success' }))
      .mockResolvedValueOnce(json({ document: { md_content: '   ' } })) as any
    const { res } = await upload({})
    expect(res.status).toBe(201)
    const body = await res.json()
    assertFallback(body, 'docling_malformed_result', 'task-bad')
    expect(body.fallback.docling_error.message).toMatch(/no markdown content/)
    expect(body.fallback.docling_error.phase).toBe('format')
  })

  it('falls back when the Docling service becomes unreachable mid-run', async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(json({ task_id: 'task-drop', task_status: 'pending' }))
      .mockRejectedValueOnce(new TypeError('fetch failed')) as any
    const { res } = await upload({})
    expect(res.status).toBe(201)
    const body = await res.json()
    assertFallback(body, 'docling_unreachable', 'task-drop')
    expect(body.fallback.docling_error).toMatchObject({
      code: 'docling_unreachable', task_id: 'task-drop', phase: 'poll',
    })
  })

  it('falls back when the Docling service is unavailable on submit and still stores a usable PDF.js document', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError('fetch failed')) as any
    const { app, storage, res } = await upload({})
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.processed_by).toBe('pdf-processor')
    expect(body.parser).toBe('pdf-processor')
    expect(body.formatter).toBe('pdfjs-page-text')
    expect(body.fallback).toMatchObject({
      used: true,
      reason: 'docling_unreachable',
      parser: 'pdf-processor',
      formatter: 'pdfjs-page-text',
      docling_parser: 'pdf-docling-processor',
      docling_formatter: 'docling-markdown-formatter',
      docling_error: { code: 'docling_unreachable', message: 'docling request failed: fetch failed', phase: 'submit' },
    })
    expect(body.fallback.docling_task_id).toBeUndefined()
    expect(body.processing_attempts).toHaveLength(2)
    expect(body.processing_attempts[0]).toMatchObject({
      parser: 'pdf-docling-processor', formatter: 'docling-markdown-formatter', ok: false,
      error: { code: 'docling_unreachable', phase: 'submit' },
    })
    expect(body.processing_attempts[1]).toMatchObject({ parser: 'pdf-processor', formatter: 'pdfjs-page-text', ok: true })
    expect(body.processing_errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'docling_unreachable', message: 'docling request failed: fetch failed' }),
    ]))
    expect(body.error).toBeUndefined()

    // The fallback is a complete document, not a rejection or an empty shell.
    const processed = await storage.get(body.processed_key)
    expect(processed).toContain('Hello SAIP PDF')
    const source = await storage.getBytes(body.source_key)
    expect(source && Buffer.from(source).equals(pdf)).toBe(true)
    const structure = JSON.parse((await storage.get(`knowledge/${body.id}/structure.json`))!)
    expect(structure.nodes.some((node: any) => node.type === 'heading')).toBe(true)
    const manifest = JSON.parse((await storage.get(`knowledge/${body.id}/manifest.json`))!)
    expect(manifest).toMatchObject({
      processed_by: 'pdf-processor', parser: 'pdf-processor', formatter: 'pdfjs-page-text',
      fallback: { used: true, reason: 'docling_unreachable', docling_parser: 'pdf-docling-processor' },
    })
    expect(await storage.get(body.processing_errors_key)).toContain('docling_unreachable')
    expect(await storage.list('knowledge/_rejected/')).toEqual([])
    const listed = await (await app.request('/v1/data/documents?limit=100')).json()
    expect(listed.entries.find((entry: any) => entry.id === body.id)).toMatchObject({
      processed_by: 'pdf-processor', fallback: { reason: 'docling_unreachable' },
    })
  })

  it('keeps docling-required mode failing visibly without a fallback', async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(json({ task_id: 'task-required', task_status: 'pending' }))
      .mockResolvedValueOnce(json({ task_id: 'task-required', task_status: 'failure', error_message: 'model failed' })) as any
    const { app, storage, res } = await upload({ SAIP_PDF_PARSER: 'docling' })
    expect(res.status).toBe(422)
    const body = await res.json()
    expect(body.error.code).toBe('processing_failed')
    expect(body.error.detail).toMatchObject({
      code: 'docling_task_failed', task_id: 'task-required', server_message: 'model failed',
    })
    const index = await storage.get('knowledge/_index.json')
    expect(index === undefined || Object.keys(JSON.parse(index).documents).length === 0).toBe(true)
    expect(await storage.list('knowledge/_rejected/')).toEqual(expect.arrayContaining([
      expect.stringContaining('manifest.json'),
    ]))
    const rejection = JSON.parse((await storage.get(body.error.rejection.manifest_key))!)
    expect(rejection.error).toMatchObject({
      code: 'processing_failed',
      failure: { code: 'docling_task_failed', task_id: 'task-required', server_message: 'model failed' },
    })
    const listed = await (await app.request('/v1/data/documents?limit=100')).json()
    expect(listed.entries).toEqual([])
  })
})
