import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { bootAuthed } from './helpers/authed.js'

const originalFetch = globalThis.fetch
const pdf = readFileSync(new URL('./fixtures/sample.pdf', import.meta.url))
afterEach(() => { globalThis.fetch = originalFetch })

async function upload(env: Record<string, string>) {
  const booted = await bootAuthed({ env })
  const form = new FormData()
  form.append('source', 'paper.pdf')
  form.append('source_type', 'document')
  form.append('collection', 'engineer-knowledge')
  form.append('file', new Blob([pdf], { type: 'application/pdf' }), 'paper.pdf')
  const res = await booted.app.request('/v1/data/documents?multipart=1', { method: 'POST', body: form })
  return { ...booted, res }
}

describe('Docling is the only PDF parser (#489)', () => {
  it('fails visibly when Docling is unreachable with no local fallback', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError('fetch failed')) as any
    const { app, storage, res } = await upload({ SAIP_DOCLING_BASE_URL: 'http://docling.test:5001', SAIP_DOCLING_TIMEOUT_MS: '2000', SAIP_DOCLING_POLL_MS: '1' })
    expect(res.status).toBe(422)
    const body = await res.json()
    expect(body.error).toMatchObject({ code: 'processing_failed', detail: { code: 'docling_unreachable', phase: 'submit' } })
    expect(body.processed_by).toBeUndefined()
    const index = JSON.parse((await storage.get('knowledge/_index.json')) ?? '{}')
    expect(Object.keys(index.documents ?? {})).toEqual([])
    const rejected = (await storage.list('knowledge/_rejected/')).filter((key) => key.endsWith('/manifest.json'))
    expect(rejected.length).toBeGreaterThan(0)
    const rejection = JSON.parse((await storage.get(rejected[0]))!)
    expect(rejection.error.failure).toMatchObject({ code: 'docling_unreachable' })
    const listed = await (await app.request('/v1/data/documents?limit=100')).json()
    expect(listed.entries).toEqual([])
  })

  it('fails visibly when Docling is not configured', async () => {
    const { storage, res } = await upload({ SAIP_DOCLING_BASE_URL: '' })
    expect(res.status).toBe(422)
    const body = await res.json()
    expect(body.error).toMatchObject({ code: 'processing_failed', detail: { code: 'docling_not_configured' } })
    const index = JSON.parse((await storage.get('knowledge/_index.json')) ?? '{}')
    expect(Object.keys(index.documents ?? {})).toEqual([])
  })
})
