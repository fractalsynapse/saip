import { describe, it, expect } from 'vitest'
import { fileURLToPath } from 'node:url'
import { MemoryStorage } from '../src/lib/backends.js'
import { bootAuthed } from './helpers/authed.js'

const repoConfig = fileURLToPath(new URL('../../saip.yaml', import.meta.url))

async function boot() {
  const { ctx, storage, app } = await bootAuthed()
  void ctx
  return { app, storage }
}

describe('Data API documents', () => {
  it('POST uploads, processes, stores manifest + content, returns 201', async () => {
    const { app, storage } = await boot()
    const res = await app.request('/v1/data/documents', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'wiki/arch.md', source_type: 'document', content: '# Arch\nbody', tags: ['arch'] }),
    })
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.processed_by).toBe('markdown-processor')
    expect(body.id).toMatch(/^doc-/)
    // stored under knowledge/<id>/
    const keys = await storage.list(`knowledge/${body.id}/`)
    expect(keys.some((k) => k.endsWith('manifest.json'))).toBe(true)
    // #198: the upload and the processor output are separate objects. The old single
    // `content.md` key held processed text and the raw upload was discarded.
    expect(keys.some((k) => k.endsWith('source.md'))).toBe(true)
    expect(keys.some((k) => k.endsWith('processed.md'))).toBe(true)
    expect(keys.some((k) => k.endsWith('content.md'))).toBe(false)
  })

  it('dedups identical content by hash — flagged, no duplicate stored', async () => {
    const { app, storage } = await boot()
    const payload = { source: 'a.md', source_type: 'document', content: '# Same\ncontent' }
    const r1 = await (await app.request('/v1/data/documents', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })).json()
    const r2res = await app.request('/v1/data/documents', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
    const r2 = await r2res.json()
    expect(r2.duplicate).toBe(true)
    expect(r2.id).toBe(r1.id)
    // only one knowledge entry exists for that id
    const manifests = (await storage.list('knowledge/')).filter((k) => k.endsWith('manifest.json'))
    expect(manifests.length).toBe(1)
  })

  it('rejects unsupported type with 4xx and stores nothing', async () => {
    const { app, storage } = await boot()
    const res = await app.request('/v1/data/documents', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'x.zip', source_type: 'document', content: 'binary-ish' }),
    })
    expect(res.status).toBe(422)
    expect(await storage.list('knowledge/')).toHaveLength(0)
  })

  it('GET lists documents; DELETE removes content + index entry', async () => {
    const { app, storage } = await boot()
    const created = await (await app.request('/v1/data/documents', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: 'd.md', source_type: 'document', content: '# D\ntext' }) })).json()
    const list = await (await app.request('/v1/data/documents')).json()
    expect(list.entries.map((e: any) => e.id)).toContain(created.id)
    const del = await app.request(`/v1/data/documents/${created.id}`, { method: 'DELETE' })
    expect(del.status).toBe(204)
    expect(await storage.get(`knowledge/${created.id}/manifest.json`)).toBeUndefined()
  })
})

describe('Data API documents — multipart/form-data (#376 Phase 0b)', () => {
  it('accepts multipart upload with text content field', async () => {
    const { app, storage } = await boot()
    const form = new FormData()
    form.append('source', 'wiki/multipart.md')
    form.append('source_type', 'document')
    form.append('content', '# Multipart\n\nUploaded via form data.')
    form.append('tags', 'test')
    // ?multipart=1 signals the handler to use parseBody regardless of content-type header
    const res = await app.request('/v1/data/documents?multipart=1', {
      method: 'POST',
      body: form,
    })
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.processed_by).toBe('markdown-processor')
    expect(body.source).toBe('wiki/multipart.md')
    // Verify storage
    const keys = await storage.list(`knowledge/${body.id}/`)
    expect(keys.some((k) => k.endsWith('source.md'))).toBe(true)
    expect(keys.some((k) => k.endsWith('processed.md'))).toBe(true)
  })

  it('accepts multipart upload with file field instead of content', async () => {
    const { app, storage } = await boot()
    const form = new FormData()
    form.append('source', 'upload/test.md')
    form.append('source_type', 'document')
    const fileContent = '# File Upload\n\nThis came from a file field.'
    form.append('file', new Blob([fileContent], { type: 'text/markdown' }), 'test.md')
    const res = await app.request('/v1/data/documents?multipart=1', {
      method: 'POST',
      body: form,
    })
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.processed_by).toBe('markdown-processor')
    // Source bytes should match what was uploaded
    const sourceText = await storage.get(`knowledge/${body.id}/source.md`)
    expect(sourceText).toBe(fileContent)
  })

  it('rejects multipart missing required fields', async () => {
    const { app } = await boot()
    const form = new FormData()
    form.append('source', 'incomplete.md')
    // Missing source_type and content/file
    const res = await app.request('/v1/data/documents?multipart=1', {
      method: 'POST',
      body: form,
    })
    expect(res.status).toBe(400)
  })

  it('multipart dedup works same as JSON', async () => {
    const { app } = await boot()
    const form1 = new FormData()
    form1.append('source', 'dedup.md')
    form1.append('source_type', 'document')
    form1.append('content', '# Dedup Test\nSame content.')
    const r1 = await (await app.request('/v1/data/documents?multipart=1', { method: 'POST', body: form1 })).json()

    const form2 = new FormData()
    form2.append('source', 'dedup.md')
    form2.append('source_type', 'document')
    form2.append('content', '# Dedup Test\nSame content.')
    const r2res = await app.request('/v1/data/documents?multipart=1', { method: 'POST', body: form2 })
    const r2 = await r2res.json()
    expect(r2.duplicate).toBe(true)
    expect(r2.id).toBe(r1.id)
  })
})
