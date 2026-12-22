import { describe, it, expect } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse, stringify } from 'yaml'
import { MemoryStorage } from '../src/lib/backends.js'
import { bootAuthed, tokenConfigPath } from './helpers/authed.js'

const COLLECTIONS_YAML = `
collections:
  - name: engineer-knowledge
    kind: knowledge
    description: Engineer training corpus
    sources:
      - type: uploads
        formats: ['.md', '.txt', '.pdf', '.docx']
  - name: fractalsynapse-projects
    kind: knowledge
    sources:
      - type: uploads
  - name: arxiv-ml-methods
    kind: knowledge
    sources:
      - type: uploads
  - name: engineer-knowledge-eval
    kind: knowledge
    description: Held-out fidelity set
    evaluation: true
    sources:
      - type: uploads
  - name: engineer-sessions
    kind: sessions
  - name: engineer-feedback
    kind: feedback
`

function configWith(extraYaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'saip-collections-'))
  const path = join(dir, 'saip.yaml')
  const base = parse(readFileSync(tokenConfigPath(), 'utf8')) as Record<string, unknown>
  const extra = parse(extraYaml) as Record<string, unknown>
  writeFileSync(path, stringify({ ...base, ...extra }))
  return path
}

const bootWith = (extraYaml = COLLECTIONS_YAML) =>
  bootAuthed({ configPath: configWith(extraYaml), storage: new MemoryStorage() })

const upload = (app: { request(path: string, init?: RequestInit): Promise<Response> }, payload: Record<string, unknown>) =>
  app.request('/v1/data/documents', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })

describe('knowledge collections', () => {
  it('materializes declared collections and lists them before any upload', async () => {
    const { app, storage } = await bootWith()
    const res = await app.request('/v1/data/collections')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.total).toBe(4)
    expect(body.entries.map((e: any) => e.name)).toEqual(['engineer-knowledge', 'fractalsynapse-projects', 'arxiv-ml-methods', 'engineer-knowledge-eval'])
    expect(body.entries.find((e: any) => e.name === 'engineer-knowledge')).toMatchObject({ kind: 'knowledge', evaluation: false, members: [], count: 0 })
    expect(body.entries.find((e: any) => e.name === 'engineer-knowledge-eval')).toMatchObject({ kind: 'knowledge', evaluation: true, members: [], count: 0 })
    expect(JSON.parse((await storage.get('collections/engineer-knowledge/manifest.json'))!)).toMatchObject({
      name: 'engineer-knowledge', evaluation: false, count: 0,
    })
  })

  it('requires uploads to name a collection when knowledge collections are declared', async () => {
    const { app, storage } = await bootWith()
    const res = await upload(app, { source: 'loose.md', source_type: 'document', content: '# no collection' })
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('collection_required')
    expect((await storage.list('knowledge/')).filter((k) => k.endsWith('/manifest.json'))).toHaveLength(0)
  })

  it('accepts a binary DOCX multipart upload into a collection', async () => {
    const { app, storage } = await bootWith()
    const bytes = readFileSync(new URL('./fixtures/sample.docx', import.meta.url))
    const form = new FormData()
    form.append('source', 'manuals/sample.docx')
    form.append('source_type', 'document')
    form.append('collection', 'engineer-knowledge')
    form.append('file', new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), 'sample.docx')
    const res = await app.request('/v1/data/documents?multipart=1', { method: 'POST', body: form })
    expect(res.status).toBe(201)
    const doc = await res.json()
    expect(doc.collections).toEqual(['engineer-knowledge'])
    expect(doc.processed_by).toBe('docx-processor')
    const stored = await storage.getBytes(`knowledge/${doc.id}/source.docx`)
    expect(stored && Buffer.from(stored).equals(bytes)).toBe(true)
    const manifest = JSON.parse((await storage.get('collections/engineer-knowledge/manifest.json'))!)
    expect(manifest).toMatchObject({ members: [doc.id], count: 1 })
  })

  it('adds an upload to its collection, writes the manifest and exposes it by name', async () => {
    const { app, storage } = await bootWith()
    const res = await upload(app, {
      source: 'wiki/arch.md', source_type: 'document', content: '# Arch\nbody',
      collection: 'engineer-knowledge',
    })
    expect(res.status).toBe(201)
    const doc = await res.json()
    expect(doc.collections).toEqual(['engineer-knowledge'])

    const manifest = JSON.parse((await storage.get('collections/engineer-knowledge/manifest.json'))!)
    expect(manifest).toMatchObject({
      name: 'engineer-knowledge', kind: 'knowledge', evaluation: false,
      members: [doc.id], count: 1,
    })
    const get = await app.request('/v1/data/collections/engineer-knowledge')
    expect(get.status).toBe(200)
    expect(await get.json()).toMatchObject({ members: [doc.id], count: 1 })
    const documentManifest = JSON.parse((await storage.get(`knowledge/${doc.id}/manifest.json`))!)
    expect(documentManifest.collections).toEqual(['engineer-knowledge'])
  })

  it('adds membership to the existing document when identical content goes to another collection', async () => {
    const { app, storage } = await bootWith()
    const payload = { source: 'wiki/arch.md', source_type: 'document', content: '# Same\nbody' }
    const first = await (await upload(app, { ...payload, collection: 'engineer-knowledge' })).json()
    const res = await upload(app, { ...payload, collection: 'engineer-knowledge-eval' })
    expect(res.status).toBe(200)
    const second = await res.json()
    expect(second.duplicate).toBe(true)
    expect(second.id).toBe(first.id)
    expect(second.collections).toEqual(['engineer-knowledge', 'engineer-knowledge-eval'])

    const training = JSON.parse((await storage.get('collections/engineer-knowledge/manifest.json'))!)
    const evaluation = JSON.parse((await storage.get('collections/engineer-knowledge-eval/manifest.json'))!)
    expect(training.members).toEqual([first.id])
    expect(evaluation).toMatchObject({ evaluation: true, members: [first.id], count: 1 })

    const del = await app.request(`/v1/data/documents/${first.id}`, { method: 'DELETE' })
    expect(del.status).toBe(204)
    expect(JSON.parse((await storage.get('collections/engineer-knowledge/manifest.json'))!).count).toBe(0)
    expect(JSON.parse((await storage.get('collections/engineer-knowledge-eval/manifest.json'))!).count).toBe(0)
  })

  it('refuses an unknown collection and a format excluded by the collection', async () => {
    const { app, storage } = await bootWith()
    const unknown = await upload(app, {
      source: 'a.md', source_type: 'document', content: '# A', collection: 'missing-collection',
    })
    expect(unknown.status).toBe(400)
    expect((await unknown.json()).error.code).toBe('unknown_collection')
    expect((await app.request('/v1/data/collections/missing-collection')).status).toBe(404)

    const excluded = await upload(app, {
      source: 'sample.ts', source_type: 'document', content: 'export const a = 1', collection: 'engineer-knowledge',
    })
    expect(excluded.status).toBe(422)
    expect((await excluded.json()).error.code).toBe('unsupported_type')
    expect(await storage.list('knowledge/')).toHaveLength(0)
  })

  it('accepts session and feedback collection declarations without materializing them', async () => {
    const { app } = await bootAuthed({
      configPath: configWith(`
collections:
  - name: engineer-knowledge
    kind: knowledge
    sources:
      - type: uploads
  - name: fractalsynapse-projects
    kind: knowledge
    sources:
      - type: uploads
  - name: arxiv-ml-methods
    kind: knowledge
    sources:
      - type: uploads
  - name: engineer-sessions
    kind: sessions
  - name: engineer-feedback
    kind: feedback
  - name: session-collection
    kind: sessions
    selector:
      since: "2026-01-01T00:00:00Z"
  - name: feedback-collection
    kind: feedback
    selector:
      sources: [human]
`),
    })
    const list = await (await app.request('/v1/data/collections')).json()
    expect(list.entries.map((entry: any) => entry.name)).toEqual(['engineer-knowledge', 'fractalsynapse-projects', 'arxiv-ml-methods'])
  })
})
