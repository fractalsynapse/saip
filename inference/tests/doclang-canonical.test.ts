/** DocLang is the canonical stored document artifact (#504). */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { bootAuthed } from './helpers/authed.js'

const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch })
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
const doclang = '<doclang version="0.11">\n  <heading>DocLang Heading</heading>\n  <text>Canonical body.</text>\n</doclang>\n'

describe('canonical DocLang storage and no-model rendering (#504)', () => {
  it('stores DocLang as canonical and renders Markdown without the VLM', async () => {
    const docx = readFileSync(new URL('./fixtures/sample.docx', import.meta.url))
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({ task_id: 'doclang-convert', task_status: 'pending' }))
      .mockResolvedValueOnce(json({ task_id: 'doclang-convert', task_status: 'success' }))
      .mockResolvedValueOnce(json({
        document: {
          md_content: '# DocLang Heading\n\nCanonical body.',
          json_content: { texts: [] },
          doclang_content: doclang,
        },
        status: 'success',
      }))
      .mockResolvedValueOnce(json({ task_id: 'doclang-render', task_status: 'pending' }))
      .mockResolvedValueOnce(json({ task_id: 'doclang-render', task_status: 'success' }))
      .mockResolvedValueOnce(json({ document: { md_content: '# DocLang Heading\n\nDerived body.' }, status: 'success' }))
    globalThis.fetch = fetchMock as any
    const { app, storage } = await bootAuthed({
      env: {
        SAIP_DOCLING_BASE_URL: 'http://docling.test:5001',
        SAIP_DOCLING_POLL_MS: '1',
        SAIP_DOCLING_TIMEOUT_MS: '2000',
      },
    })
    const form = new FormData()
    form.append('source', 'manual.docx'); form.append('source_type', 'document'); form.append('collection', 'engineer-knowledge')
    form.append('file', new Blob([docx]), 'manual.docx')
    const upload = await app.request('/v1/data/documents?multipart=1', { method: 'POST', body: form })
    expect(upload.status).toBe(201)
    const entry = await upload.json()
    expect(entry).toMatchObject({
      canonical_format: 'doclang',
      doclang_key: `knowledge/${entry.id}/doclang.dclg.xml`,
      doclang_version: '0.11',
    })
    expect(entry.doclang_sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(await storage.get(entry.doclang_key)).toBe(doclang)
    expect(await storage.get(`knowledge/${entry.id}/processed.md`)).toContain('Canonical body.')

    const render = await app.request(`/v1/data/documents/${entry.id}/render`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ format: 'md' }),
    })
    expect(render.status).toBe(200)
    expect(await render.json()).toEqual({ id: entry.id, format: 'md', content: '# DocLang Heading\n\nDerived body.', assets: [] })
    const renderForm = fetchMock.mock.calls[3][1].body as FormData
    expect(renderForm.get('from_formats')).toBe('xml_doclang')
    expect(renderForm.getAll('to_formats')).toEqual(['md'])
    expect(renderForm.get('pipeline')).toBeNull()
    expect(renderForm.get('vlm_pipeline_preset')).toBeNull()
    expect((renderForm.get('files') as File).name).toBe('document.dclg.xml')
  })
})
