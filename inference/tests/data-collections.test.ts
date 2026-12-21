import { describe, it, expect } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStorage } from '../src/lib/backends.js'
import { createApp } from '../src/index.js'
import { bootAuthed, TEST_TOKEN_VALUE, tokenConfigPath } from './helpers/authed.js'

const COLLECTIONS_YAML = `
collections:
  - name: engineer-knowledge
    kind: knowledge
    description: Engineer training corpus
    sources:
      - type: uploads
        formats: ['.md', '.txt']
  - name: engineer-knowledge-eval
    kind: knowledge
    description: Held-out fidelity set
    evaluation: true
    sources:
      - type: uploads
`

function configWith(extraYaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'saip-collections-'))
  const path = join(dir, 'saip.yaml')
  writeFileSync(path, `${readFileSync(tokenConfigPath(), 'utf8')}\n${extraYaml}`)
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
    expect(body.total).toBe(2)
    expect(body.entries.map((e: any) => e.name)).toEqual(['engineer-knowledge', 'engineer-knowledge-eval'])
    expect(body.entries[0]).toMatchObject({ kind: 'knowledge', evaluation: false, members: [], count: 0 })
    expect(body.entries[1]).toMatchObject({ kind: 'knowledge', evaluation: true, members: [], count: 0 })
    expect(JSON.parse((await storage.get('collections/engineer-knowledge/manifest.json'))!)).toMatchObject({
      name: 'engineer-knowledge', evaluation: false, count: 0,
    })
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

  it('rejects unsupported collection kinds and source types at boot', async () => {
    const storage = new MemoryStorage()
    const env = { SAIP_STORAGE: 'memory', SAIP_SUITE_TOKEN: TEST_TOKEN_VALUE }
    await expect(createApp({
      configPath: configWith(`
collections:
  - name: session-collection
    kind: sessions
`),
      storage,
      env,
    })).rejects.toThrow(/only knowledge collections/i)

    await expect(createApp({
      configPath: configWith(`
collections:
  - name: arxiv-collection
    kind: knowledge
    sources:
      - type: arxiv
        searches:
          - query: LoRA
`),
      storage,
      env,
    })).rejects.toThrow(/only uploads and git sources|arxiv.*not implemented/i)
  })
})
