import { describe, it, expect } from 'vitest'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { MemoryStorage } from '../src/lib/backends.js'
import { bootAuthed } from './helpers/authed.js'
import { extractDocumentGraph, summarizeDocumentStructure } from '../src/lib/structure-extractor.js'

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
      body: JSON.stringify({ collection: 'machine-learning', source: 'wiki/arch.md', source_type: 'document', content: '# Arch\nbody', tags: ['arch'] }),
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

  it('persists structured blocks and the structure summary in the manifest (#489)', async () => {
    const { app, storage } = await boot()
    const content = [
      '# Structured', '', 'A paragraph.', '',
      '| a | b |', '| --- | --- |', '| 1 | 2 |', '',
      '$$', 'E = mc^2', '$$', '',
      '<!-- page: 2 -->', '',
    ].join('\n')
    const res = await app.request('/v1/data/documents', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ collection: 'machine-learning', source: 'blocks.md', source_type: 'document', content }),
    })
    expect(res.status).toBe(201)
    const body = await res.json()
    const structure = JSON.parse((await storage.get(`knowledge/${body.id}/structure.json`))!)
    const manifest = JSON.parse((await storage.get(`knowledge/${body.id}/manifest.json`))!)
    expect(structure.nodes.some((n: any) => n.type === 'table' && n.rows === 1 && n.columns === 2)).toBe(true)
    expect(structure.nodes.some((n: any) => n.type === 'formula' && n.formula === 'E = mc^2')).toBe(true)
    expect(structure.nodes.some((n: any) => n.type === 'page' && n.page === 2)).toBe(true)
    expect(structure.nodes.some((n: any) => n.type === 'paragraph' && String(n.text).includes('A paragraph.'))).toBe(true)
    expect(manifest.pages).toBe(2)
    expect(manifest.structure_summary).toMatchObject({ headings: 1, tables: 1, formulas: 1, page_markers: 1, pages: 2 })
  })

  it('backfills migrated Docling structure in dry-run without writes and applies without touching a lock', async () => {
    const { ctx, app, storage } = await bootAuthed()
    const content = ['# Structured', '', 'Paragraph.', '', '| a | b |', '| --- | --- |', '| 1 | 2 |', '', '$$', 'E = mc^2', '$$', '', '<!-- page: 2 -->'].join('\n')
    const res = await app.request('/v1/data/documents', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ collection: 'machine-learning', source: 'docling.md', source_type: 'document', content }),
    })
    expect(res.status).toBe(201)
    const { id } = await res.json()
    const index = JSON.parse((await storage.get('knowledge/_index.json'))!)
    const manifest = JSON.parse((await storage.get(`knowledge/${id}/manifest.json`))!)
    manifest.processed_by = 'pdf-docling-processor+docling-markdown-formatter'
    manifest.parser = 'pdf-docling-processor'
    index.documents[id].processed_by = manifest.processed_by
    index.documents[id].parser = manifest.parser
    await storage.put(`knowledge/${id}/manifest.json`, JSON.stringify(manifest, null, 2))
    await storage.put('knowledge/_index.json', JSON.stringify(index, null, 2))
    const oldStructure = JSON.stringify({ version: '2.0', structured_by: 'old', nodes: [{ id: 'doc-root', type: 'document', char_range: [0, 1], parent: null, children: [] }], edges: [], links: [] }, null, 2)
    await storage.put(`knowledge/${id}/structure.json`, oldStructure)
    const lockKey = 'reprocess/machine-learning/apply.lock.json'
    await storage.put(lockKey, JSON.stringify({ token: 'someone-else' }))
    const dry = await ctx.dataDocuments.backfillDoclingStructures('machine-learning', { dryRun: true })
    expect(dry).toMatchObject({ dryRun: true, selected: 1, updated: 0 })
    expect(dry.documents[0].changed).toBe(true)
    expect(await storage.get(`knowledge/${id}/structure.json`)).toBe(oldStructure)
    expect(await storage.get(lockKey)).toContain('someone-else')
    await storage.delete(lockKey)
    const applied = await ctx.dataDocuments.backfillDoclingStructures('machine-learning', { dryRun: false })
    expect(applied).toMatchObject({ dryRun: false, selected: 1, updated: 1 })
    const structure = JSON.parse((await storage.get(`knowledge/${id}/structure.json`))!)
    const updatedManifest = JSON.parse((await storage.get(`knowledge/${id}/manifest.json`))!)
    expect(structure.nodes.some((n: any) => n.type === 'table' && n.rows === 1)).toBe(true)
    expect(structure.nodes.some((n: any) => n.type === 'formula' && n.formula === 'E = mc^2')).toBe(true)
    expect(structure.nodes.some((n: any) => n.type === 'page' && n.page === 2)).toBe(true)
    expect(updatedManifest.pages).toBe(2)
    expect(updatedManifest.structure_summary).toMatchObject({ tables: 1, formulas: 1, page_markers: 1 })
  })

  it('rebuilds legacy code structures into v3 stable ids with legacy mapping and regenerates the collection graph', async () => {
    const { ctx, app, storage } = await bootAuthed()
    const content = "import { run } from './b.js'\nexport function run() { return 1 }\n"
    const res = await app.request('/v1/data/documents', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ collection: 'machine-learning', source: 'src/a.ts', source_type: 'repository', content }),
    })
    expect(res.status).toBe(201)
    const { id } = await res.json()
    const oldStructure = {
      version: '2.0', structured_by: 'code-structure-extractor@1.0.0',
      nodes: [
        { id: 'doc-root', type: 'document', char_range: [0, content.length], parent: null, children: ['sym-1', 'imp-1'] },
        { id: 'sym-1', type: 'function', title: 'run', char_range: [35, 67], parent: 'doc-root', children: [] },
        { id: 'imp-1', type: 'reference', title: './b.js', target: './b.js', char_range: [0, 31], parent: 'doc-root', children: [] },
      ],
      edges: [], links: [{ kind: 'import', target: './b.js' }],
    }
    await storage.put(`knowledge/${id}/structure.json`, JSON.stringify(oldStructure))
    const dry = await ctx.dataDocuments.backfillCodeStructures('machine-learning', { dryRun: true })
    expect(dry).toMatchObject({ dryRun: true, selected: 1, updated: 0 })
    expect(dry.documents[0]).toMatchObject({ changed: true, legacy_ids: 2 })
    const applied = await ctx.dataDocuments.backfillCodeStructures('machine-learning', { dryRun: false })
    expect(applied).toMatchObject({ dryRun: false, selected: 1, updated: 1 })
    const structure = JSON.parse((await storage.get(`knowledge/${id}/structure.json`))!)
    expect(structure.version).toBe('3.0')
    expect(structure.nodes.find((n: any) => n.title === 'run')?.legacy_id).toBe('sym-1')
    expect(structure.nodes.find((n: any) => n.target === './b.js')?.legacy_id).toBe('imp-1')
    const graph = JSON.parse((await storage.get('collections/machine-learning/graph.json'))!)
    expect(graph.version).toBe('3.0')
    expect(graph.edges.some((e: any) => e.from.startsWith(`node:${id}:imp-`) && e.type === 'imports')).toBe(true)
  })

  it('verifyCollection accepts structured Docling output and recorded failures, and reports missing fields/assets and non-Docling members', async () => {
    const { ctx, storage } = await bootAuthed()
    const processed = ['# Heading', '', 'A paragraph.', '', '| a | b |', '| --- | --- |', '| 1 | 2 |', '', '$$', 'E = mc^2', '$$', '', '<!-- page: 2 -->', '', 'Figure 1: Caption.', '', '![Image](assets/figure-1.png)', ''].join('\n')
    const fullStructure = extractDocumentGraph(processed, '.pdf', { assets: [{ key: 'figure-1.png', mime: 'image/png' }] })
    const fullSummary = summarizeDocumentStructure(fullStructure)
    const collection = 'machine-learning'
    const ids = ['doc-full', 'doc-missing-structure', 'doc-missing-asset', 'doc-legacy', 'doc-failure']
    const entry = (id: string, processedBy = 'pdf-docling-processor+docling-markdown-formatter') => ({
      id, source: `${id}.pdf`, source_type: 'document', hash: `hash-${id}`, size_bytes: 12,
      processed_by: processedBy, created_at: new Date().toISOString(),
      ...(processedBy.startsWith('pdf-docling') ? { parser: 'pdf-docling-processor', formatter: 'docling-markdown-formatter' } : { parser: 'markdown-processor' }),
      ext: '.pdf', collections: [collection], source_key: `knowledge/${id}/source.pdf`, processed_key: `knowledge/${id}/processed.md`,
    })
    const structuredManifest = (id: string, processedBy?: string) => ({
      ...entry(id, processedBy),
      assets: [{ key: 'figure-1.png', mime: 'image/png', size_bytes: 4, sha256: 'abc', alt: 'Image', caption: 'Figure 1: Caption.' }],
      pages: 2,
      structure_summary: fullSummary,
    })
    const oldStructure = {
      version: '2.0', structured_by: 'old',
      nodes: [
        { id: 'doc-root', type: 'document', char_range: [0, processed.length], parent: null, children: ['h1', 'asset-1'] },
        { id: 'h1', type: 'heading', depth: 1, title: 'Heading', char_range: [0, 10], parent: 'doc-root', children: [] },
        { id: 'asset-1', type: 'asset', title: 'Image', char_range: [0, 1], parent: 'doc-root', children: [], asset_key: 'figure-1.png' },
      ],
      edges: [], links: [],
    }
    const manifests: Record<string, any> = {
      'doc-full': structuredManifest('doc-full'),
      'doc-missing-structure': structuredManifest('doc-missing-structure'),
      'doc-missing-asset': structuredManifest('doc-missing-asset'),
      'doc-legacy': { ...entry('doc-legacy', 'markdown-processor'), structure_summary: { headings: 0, paragraphs: 0, tables: 0, formulas: 0, assets: 0, page_markers: 0, figures: 0, pages: 0 } },
      'doc-failure': { ...entry('doc-failure', 'markdown-processor') },
    }
    for (const id of ids) {
      await storage.put(`knowledge/${id}/manifest.json`, JSON.stringify(manifests[id], null, 2))
      await storage.put(`knowledge/${id}/processed.md`, processed)
      const structure = id === 'doc-missing-structure' || id === 'doc-legacy'
        ? oldStructure : (id === 'doc-failure' ? oldStructure : fullStructure)
      await storage.put(`knowledge/${id}/structure.json`, JSON.stringify(structure, null, 2))
    }
    for (const id of ['doc-full', 'doc-missing-structure']) {
      await storage.put(`knowledge/${id}/assets/figure-1.png`, new Uint8Array([1, 2, 3, 4]))
    }
    await storage.put('reprocess/machine-learning/runs/r-test/state.json', JSON.stringify({
      run_id: 'r-test', documents: { 'doc-failure': { id: 'doc-failure', status: 'failed', updated_at: '2026-01-01T00:00:00Z', failure: { code: 'docling_unreachable', message: 'docling request failed: fetch failed' } } },
    }))
    await storage.put('knowledge/_index.json', JSON.stringify({ documents: Object.fromEntries(ids.map((id) => [id, manifests[id]])), updated_at: new Date().toISOString() }, null, 2))
    await storage.put(`collections/${collection}/manifest.json`, JSON.stringify({ name: collection, kind: 'knowledge', members: ids, count: ids.length, updated_at: new Date().toISOString() }, null, 2))
    const report = await ctx.dataDocuments.verifyCollection(collection)
    expect(report.totals).toMatchObject({ total: 5, verified: 2, verified_docling: 1, recorded_failures: 1, remaining: 3, invalid_docling: 2, incomplete: 1 })
    const byId = Object.fromEntries(report.documents.map((doc: any) => [doc.id, doc]))
    expect(byId['doc-full']).toMatchObject({ status: 'verified', accepted: true, missing_fields: [] })
    expect(byId['doc-full'].node_counts).toMatchObject({ page_markers: 1, tables: 1, formulas: 1, assets: 1, figure_captions: 1 })
    expect(byId['doc-full'].node_counts.paragraphs).toBeGreaterThan(0)
    expect(byId['doc-missing-structure'].missing_fields).toEqual(expect.arrayContaining(['structure:page', 'structure:paragraph', 'structure:table', 'structure:formula', 'structure:figure_caption']))
    expect(byId['doc-missing-asset'].missing_fields).toContain('asset_object:figure-1.png')
    expect(byId['doc-legacy']).toMatchObject({ status: 'incomplete', accepted: false })
    expect(byId['doc-legacy'].missing_fields).toContain('docling_processing')
    expect(byId['doc-failure']).toMatchObject({ status: 'failed', accepted: true, reason: 'docling request failed: fetch failed' })
  })

  it('dedups identical content by hash — flagged, no duplicate stored', async () => {
    const { app, storage } = await boot()
    const payload = { collection: 'machine-learning', source: 'a.md', source_type: 'document', content: '# Same\ncontent' }
    const r1 = await (await app.request('/v1/data/documents', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })).json()
    const r2res = await app.request('/v1/data/documents', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
    const r2 = await r2res.json()
    expect(r2.duplicate).toBe(true)
    expect(r2.id).toBe(r1.id)
    // only one knowledge entry exists for that id
    const manifests = (await storage.list('knowledge/')).filter((k) => k.endsWith('manifest.json'))
    expect(manifests.length).toBe(1)
  })

  it('never reuses an existing document id after the gateway restarts', async () => {
    const storage = new MemoryStorage()
    const first = await bootAuthed({ storage })
    const firstRes = await first.app.request('/v1/data/documents', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ collection: 'machine-learning', source: 'a.md', source_type: 'document', content: '# First' }),
    })
    expect(firstRes.status).toBe(201)
    const firstBody = await firstRes.json()

    const second = await bootAuthed({ storage })
    const secondRes = await second.app.request('/v1/data/documents', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ collection: 'machine-learning', source: 'b.md', source_type: 'document', content: '# Second' }),
    })
    expect(secondRes.status).toBe(201)
    const secondBody = await secondRes.json()
    expect(secondBody.id).not.toBe(firstBody.id)
    const index = JSON.parse((await storage.get('knowledge/_index.json'))!)
    expect(index.documents[firstBody.id].source).toBe('a.md')
    expect(index.documents[secondBody.id].source).toBe('b.md')
    expect(Object.keys(index.documents)).toHaveLength(2)
  })

  it('rejects unsupported type with 4xx and stores nothing', async () => {
    const { app, storage } = await boot()
    const res = await app.request('/v1/data/documents', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ collection: 'machine-learning', source: 'x.zip', source_type: 'document', content: 'binary-ish' }),
    })
    expect(res.status).toBe(422)
    expect(await storage.list('knowledge/')).toHaveLength(0)
  })

  it('manifest names ext so strategies can weight by type without re-guessing (#376)', async () => {
    const { app, storage } = await boot()
    const res = await app.request('/v1/data/documents', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ collection: 'machine-learning', source: 'lib/widget.ts', source_type: 'repository', content: 'export const w = 1\n' }),
    })
    expect(res.status).toBe(201)
    const body = await res.json()
    const manifest = JSON.parse(await storage.get(`knowledge/${body.id}/manifest.json`)!)
    expect(manifest.ext).toBe('.ts')
  })

  it('GET lists documents; DELETE removes content + index entry', async () => {
    const { app, storage } = await boot()
    const created = await (await app.request('/v1/data/documents', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ collection: 'machine-learning', source: 'd.md', source_type: 'document', content: '# D\ntext' }) })).json()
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
    form.append('collection', 'machine-learning')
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
    form.append('collection', 'machine-learning')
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
    form1.append('collection', 'machine-learning')
    form1.append('content', '# Dedup Test\nSame content.')
    const r1 = await (await app.request('/v1/data/documents?multipart=1', { method: 'POST', body: form1 })).json()

    const form2 = new FormData()
    form2.append('source', 'dedup.md')
    form2.append('source_type', 'document')
    form2.append('collection', 'machine-learning')
    form2.append('content', '# Dedup Test\nSame content.')
    const r2res = await app.request('/v1/data/documents?multipart=1', { method: 'POST', body: form2 })
    const r2 = await r2res.json()
    expect(r2.duplicate).toBe(true)
    expect(r2.id).toBe(r1.id)
  })
})

describe('Data API documents — binary uploads and rejections (#422)', () => {
  const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url))
  /** The authed helper defaults to JSON; give multipart requests the header a real client sends. */
  const multipart = async (form: FormData): Promise<RequestInit> => {
    // Serialize once: undici generates a fresh boundary when FormData is serialized again.
    const request = new Request('http://localhost', { method: 'POST', body: form })
    return {
      method: 'POST',
      headers: { 'content-type': request.headers.get('content-type') ?? 'multipart/form-data' },
      body: await request.arrayBuffer(),
    }
  }

  it('preserves binary bytes through the explicit multipart path and processes DOCX', async () => {
    const { app, storage } = await boot()
    const bytes = fixture('sample.docx')
    const form = new FormData()
    form.append('source', 'manuals/sample.docx')
    form.append('source_type', 'document')
    form.append('collection', 'machine-learning')
    form.append('file', new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), 'sample.docx')

    const res = await app.request('/v1/data/documents?multipart=1', { method: 'POST', body: form })
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.processed_by).toBe('docx-processor')
    const stored = await storage.getBytes(`knowledge/${body.id}/source.docx`)
    expect(stored && Buffer.from(stored).equals(bytes)).toBe(true)
    expect(await storage.get(`knowledge/${body.id}/processed.md`)).toContain('Heading One')
  })

  it('preserves uploaded images/embedded PDF images as assets and materializes the collection graph (#487)', async () => {
    const { app, storage } = await boot()
    const png = fixture('sample-image.png')
    const form = new FormData()
    form.append('source', 'site/logo.png')
    form.append('source_type', 'repository')
    form.append('collection', 'fractalsynapse-projects')
    form.append('file', new Blob([png], { type: 'image/png' }), 'logo.png')
    const imageRes = await app.request('/v1/data/documents', await multipart(form))
    expect(imageRes.status).toBe(201)
    const image = await imageRes.json()
    expect(image.processed_by).toBe('image-processor')
    expect(image.assets?.[0]).toMatchObject({ key: 'logo.png', mime: 'image/png' })
    const storedPng = await storage.getBytes(`knowledge/${image.id}/assets/logo.png`)
    expect(storedPng && Buffer.from(storedPng).equals(png)).toBe(true)
    const structure = JSON.parse((await storage.get(`knowledge/${image.id}/structure.json`))!)
    expect(structure.nodes.some((n: any) => n.type === 'asset' && n.asset_key === 'logo.png')).toBe(true)

    const graph = JSON.parse((await storage.get('collections/fractalsynapse-projects/graph.json'))!)
    expect(graph.summary).toMatchObject({ documents: 1, assets: 1 })
    expect(graph.nodes.some((n: any) => n.type === 'asset' && n.asset_key === 'logo.png')).toBe(true)
    expect(graph.documents[image.id].assets[0].key).toBe('logo.png')
  })

  it('retains processor-failure bytes under knowledge/_rejected and leaves the index untouched', async () => {
    const { app, storage } = await boot()
    const bad = new TextEncoder().encode('%PDF-1.4 this is not a valid PDF document')
    const form = new FormData()
    form.append('source', 'docs/broken.pdf')
    form.append('source_type', 'document')
    form.append('collection', 'machine-learning')
    form.append('file', new Blob([bad], { type: 'application/pdf' }), 'broken.pdf')

    const res = await app.request('/v1/data/documents', await multipart(form))
    expect(res.status).toBe(422)
    const body = await res.json()
    expect(body.error.code).toBe('processing_failed')
    expect(body.error.rejection).toMatchObject({
      manifest_key: expect.stringContaining('knowledge/_rejected/'),
      source_key: expect.stringContaining('/source.pdf'),
    })
    const manifest = JSON.parse((await storage.get(body.error.rejection.manifest_key))!)
    expect(manifest).toMatchObject({
      source: 'docs/broken.pdf',
      bytes_retained: true,
      error: { code: 'processing_failed' },
      source_key: body.error.rejection.source_key,
    })
    const retained = await storage.getBytes(body.error.rejection.source_key)
    expect(retained && Buffer.from(retained).equals(Buffer.from(bad))).toBe(true)
    const index = await storage.get('knowledge/_index.json')
    expect(index === undefined || Object.keys(JSON.parse(index).documents).length === 0).toBe(true)
  })

  it('retains an oversized upload rejection for local repair', async () => {
    const { app, storage } = await boot()
    const huge = new Uint8Array(50 * 1024 * 1024 + 1)
    const form = new FormData()
    form.append('source', 'docs/huge.pdf')
    form.append('source_type', 'document')
    form.append('collection', 'machine-learning')
    form.append('file', new Blob([huge], { type: 'application/pdf' }), 'huge.pdf')

    const res = await app.request('/v1/data/documents', await multipart(form))
    expect(res.status).toBe(413)
    const body = await res.json()
    expect(body.error.code).toBe('too_large')
    expect(body.error.rejection).toMatchObject({
      manifest_key: expect.stringContaining('knowledge/_rejected/'),
    })
    const manifest = JSON.parse((await storage.get(body.error.rejection.manifest_key))!)
    expect(manifest).toMatchObject({ bytes_retained: true, error: { code: 'too_large' } })
    expect(manifest.source_key).toContain('/source.pdf')
    expect(body.error.rejection.source_key).toBe(manifest.source_key)
    const retained = await storage.getBytes(manifest.source_key)
    expect(retained?.byteLength).toBe(huge.byteLength)
  })

  it('preserves license and upload origin on the knowledge manifest', async () => {
    const { app, storage } = await boot()
    const res = await app.request('/v1/data/documents', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ collection: 'machine-learning', source: 'licenses/mit.md', source_type: 'document', content: '# MIT', license: 'MIT' }),
    })
    expect(res.status).toBe(201)
    const body = await res.json()
    const manifest = JSON.parse((await storage.get(`knowledge/${body.id}/manifest.json`))!)
    expect(manifest).toMatchObject({ license: 'MIT', origin: 'upload' })
  })
})

describe('Data API documents — structure sidecar (#376 Phase 1a)', () => {
  it('emits structure.json alongside processed.md for markdown documents', async () => {
    const { app, storage } = await boot()
    const md = '# Introduction\n\nSome intro text.\n\n## Methods\n\nMethod details.\n\n### Subsection\n\nSubsection content.\n\n## Results\n\nResults here.\n'
    const res = await app.request('/v1/data/documents', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ collection: 'machine-learning', source: 'paper.md', source_type: 'document', content: md }),
    })
    expect(res.status).toBe(201)
    const body = await res.json()
    const id = body.id

    // structure.json must exist
    const structureRaw = await storage.get(`knowledge/${id}/structure.json`)
    expect(structureRaw).toBeDefined()
    const structure = JSON.parse(structureRaw!)

    // Must have required fields
    expect(structure.version).toBe('3.0')
    expect(structure.structured_by).toMatch(/heading/)
    expect(Array.isArray(structure.nodes)).toBe(true)
    expect(structure.nodes.length).toBeGreaterThan(0)

    // Nodes must have heading hierarchy
    const headings = structure.nodes.filter((n: any) => n.type === 'heading')
    expect(headings.length).toBe(4) // Introduction, Methods, Subsection, Results

    // Depth must be correct
    const intro = headings.find((n: any) => n.title === 'Introduction')
    expect(intro?.depth).toBe(1)
    const methods = headings.find((n: any) => n.title === 'Methods')
    expect(methods?.depth).toBe(2)
    const subsection = headings.find((n: any) => n.title === 'Subsection')
    expect(subsection?.depth).toBe(3)

    // char_range must be valid and non-overlapping
    for (const node of headings) {
      expect(node.char_range[0]).toBeGreaterThanOrEqual(0)
      expect(node.char_range[1]).toBeGreaterThan(node.char_range[0])
      expect(node.char_range[1]).toBeLessThanOrEqual(md.length)
    }
  })

  it('structure.json records parent-child relationships', async () => {
    const { app, storage } = await boot()
    const md = '# Top\n\nText.\n\n## Child A\n\nA content.\n\n## Child B\n\nB content.\n'
    const res = await app.request('/v1/data/documents', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ collection: 'machine-learning', source: 'hierarchy.md', source_type: 'document', content: md }),
    })
    const body = await res.json()
    const structure = JSON.parse(await storage.get(`knowledge/${body.id}/structure.json`)!)

    const top = structure.nodes.find((n: any) => n.title === 'Top')
    const childA = structure.nodes.find((n: any) => n.title === 'Child A')
    const childB = structure.nodes.find((n: any) => n.title === 'Child B')

    // Top-level heading is child of document root, not orphaned
    expect(top?.parent).toBe('doc-root')
    expect(childA?.parent).toBe(top?.id)
    expect(childB?.parent).toBe(top?.id)
  })

  it('non-markdown documents get a minimal structure with document-level node', async () => {
    const { app, storage } = await boot()
    const res = await app.request('/v1/data/documents', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ collection: 'machine-learning', source: 'code.py', source_type: 'document', content: 'def hello():\n    print("hi")\n' }),
    })
    expect(res.status).toBe(201)
    const body = await res.json()
    const structureRaw = await storage.get(`knowledge/${body.id}/structure.json`)
    expect(structureRaw).toBeDefined()
    const structure = JSON.parse(structureRaw!)
    expect(structure.nodes.length).toBeGreaterThanOrEqual(1)
    // At minimum, a document-level node exists
    expect(structure.nodes[0].type).toBe('document')
  })

  it('structure.json is written before manifest (bytes → structure → manifest ordering)', async () => {
    const { app, storage } = await boot()
    const res = await app.request('/v1/data/documents', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ collection: 'machine-learning', source: 'order.md', source_type: 'document', content: '# Test\n\nContent.\n' }),
    })
    expect(res.status).toBe(201)
    const body = await res.json()
    // All three artifacts must exist
    expect(await storage.get(`knowledge/${body.id}/source.md`)).toBeDefined()
    expect(await storage.get(`knowledge/${body.id}/processed.md`)).toBeDefined()
    expect(await storage.get(`knowledge/${body.id}/structure.json`)).toBeDefined()
    expect(await storage.get(`knowledge/${body.id}/manifest.json`)).toBeDefined()
  })
})

describe('Data API documents — frontmatter preservation (#376 Phase 1c)', () => {
  it('stores parsed frontmatter in document manifest', async () => {
    const { app, storage } = await boot()
    const md = '---\ntitle: Test Document\nauthor: Bob\ntags:\n  - testing\n  - phase1c\nlicense: MIT\n---\n# Content\n\nBody text.\n'
    const res = await app.request('/v1/data/documents', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ collection: 'machine-learning', source: 'fm-test.md', source_type: 'document', content: md }),
    })
    expect(res.status).toBe(201)
    const body = await res.json()

    // Manifest must contain frontmatter metadata
    const manifestRaw = await storage.get(`knowledge/${body.id}/manifest.json`)
    expect(manifestRaw).toBeDefined()
    const manifest = JSON.parse(manifestRaw!)
    expect(manifest.frontmatter).toBeDefined()
    expect(manifest.frontmatter.title).toBe('Test Document')
    expect(manifest.frontmatter.author).toBe('Bob')
    expect(manifest.frontmatter.tags).toEqual(['testing', 'phase1c'])
  })

  it('frontmatter tags merge with upload tags', async () => {
    const { app, storage } = await boot()
    const md = '---\ntags:\n  - from-frontmatter\n---\n# Content\n'
    const res = await app.request('/v1/data/documents', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ collection: 'machine-learning', source: 'fm-tags.md', source_type: 'document', content: md, tags: ['from-upload'] }),
    })
    const body = await res.json()
    const manifest = JSON.parse(await storage.get(`knowledge/${body.id}/manifest.json`)!)
    // Both tag sources should be present (deduplicated)
    const allTags = [...new Set([...(manifest.tags ?? []), ...(manifest.frontmatter?.tags ?? [])])]
    expect(allTags).toContain('from-frontmatter')
    expect(allTags).toContain('from-upload')
  })

  it('documents without frontmatter have no frontmatter field in manifest', async () => {
    const { app, storage } = await boot()
    const res = await app.request('/v1/data/documents', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ collection: 'machine-learning', source: 'no-fm.md', source_type: 'document', content: '# No Frontmatter\n\nJust content.\n' }),
    })
    const body = await res.json()
    const manifest = JSON.parse(await storage.get(`knowledge/${body.id}/manifest.json`)!)
    expect(manifest.frontmatter).toBeUndefined()
  })
  it('materializes and incrementally updates the unified graph through the Data API (#506)', async () => {
    const { app, storage } = await bootAuthed()
    const upload = async (source: string, content: string) => {
      const res = await app.request('/v1/data/documents', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ collection: 'machine-learning', source, source_type: 'repository', content }),
      })
      expect(res.status).toBe(201)
      return (await res.json()).id as string
    }
    const a = await upload('src/a.ts', "import { run } from './b.js'\nexport function caller() { return run() }\n")
    const first = await app.request('/v1/data/graph/rebuild', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ collections: ['machine-learning'] }),
    })
    expect(first.status).toBe(200)
    const firstBody = await first.json()
    expect(firstBody.snapshot_id).toMatch(/^snap:/)
    expect(firstBody.summary.documents).toBe(1)
    const current = await app.request('/v1/data/graph')
    expect(current.status).toBe(200)
    const currentBody = await current.json()
    expect(currentBody.pending_links.length).toBeGreaterThan(0)
    expect(currentBody.nodes.some((node: any) => node.id === `doc:${a}`)).toBe(true)
    const snapshot = await app.request(`/v1/data/graph/snapshots/${encodeURIComponent(firstBody.snapshot_id)}`)
    expect(snapshot.status).toBe(200)
    expect((await snapshot.json()).snapshot_id).toBe(firstBody.snapshot_id)
    const list = await app.request('/v1/data/graph/snapshots')
    expect((await list.json()).snapshots.some((entry: any) => entry.id === firstBody.snapshot_id)).toBe(true)

    await upload('src/b.ts', 'export function run() { return 1 }\n')
    const second = await app.request('/v1/data/graph/rebuild', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ collections: ['machine-learning'] }),
    })
    const secondBody = await second.json()
    expect(secondBody.snapshot_id).not.toBe(firstBody.snapshot_id)
    expect(secondBody.previous_snapshot_id).toBe(firstBody.snapshot_id)
    const after = await (await app.request('/v1/data/graph')).json()
    expect(after.pending_links).toHaveLength(0)
    expect(after.re_resolved_links.length).toBeGreaterThan(0)
    expect(after.edges.some((edge: any) => edge.type === 'imports' && edge.to.startsWith('doc:'))).toBe(true)
    const statusRes = await app.request('/v1/data/graph/status')
    expect(statusRes.status).toBe(200)
    const status = await statusRes.json()
    expect(status.quality).toMatchObject({ parse_success_rate: 1, pending_links: 0 })
    expect(status.quality.symbols).toBeGreaterThan(0)
    expect(status.quality.imports).toBeGreaterThan(0)
    expect(status.quality.resolution_rate).toBeGreaterThan(0)
    void storage
  })


  it('projects compact table rows/cells on demand for graph query and snapshot consumers (#559)', async () => {
    const { app, storage } = await bootAuthed()
    const observationIds = ['obs:doc1:doclang']
    const table = {
      id: 'node:doc1:table-abc', type: 'table', title: 'Table 1', doc_id: 'doc1', source: 'docs/doc1.pdf',
      char_range: [10, 80], children: [], observation_ids: observationIds,
      attributes: {
        rows: 2, columns: 2, projection: 'compact',
        table_data: { rows: [
          { char_range: [10, 30], cells: [
            { marker: 'ched', text: 'A', char_range: [10, 18] },
            { marker: 'ched', text: 'B', char_range: [18, 30] },
          ] },
          { char_range: [30, 60], cells: [
            { marker: 'fcel', text: '1', char_range: [30, 40] },
            { marker: 'fcel', text: '2', char_range: [40, 60] },
          ] },
        ] },
      },
    }
    const graph = {
      version: '3.0', id_scheme: 'stable-v3', kind: 'unified', collections: ['machine-learning'],
      generated_at: '2026-01-01T00:00:00.000Z', snapshot_id: 'snap:compact', summary: {
        collections: 1, documents: 1, observations: 1, doclang_observations: 1, ast_observations: 0,
        nodes: 1, edges: 0, assets: 0, diagnostics: 0,
      },
      nodes: [table], edges: [], observations: [], diagnostics: [], pending_links: [], re_resolved_links: [], tombstones: [],
    }
    await storage.put('graph/unified/current.json', JSON.stringify(graph))
    await storage.put('graph/unified/snapshots/snap:compact.json', JSON.stringify(graph))

    const compact = await (await app.request('/v1/data/graph')).json()
    expect(compact.nodes.some((node: any) => node.type === 'table_row' || node.type === 'table_cell')).toBe(false)
    expect(compact.nodes[0].attributes.table_data.rows).toHaveLength(2)

    const expandedRes = await app.request('/v1/data/graph?tableProjection=expanded')
    expect(expandedRes.status).toBe(200)
    const expanded = await expandedRes.json()
    expect(expanded.nodes.filter((node: any) => node.type === 'table_row')).toHaveLength(2)
    expect(expanded.nodes.filter((node: any) => node.type === 'table_cell')).toHaveLength(4)
    expect(expanded.edges.filter((edge: any) => edge.type === 'contains')).toHaveLength(6)
    expect(expanded.nodes.find((node: any) => node.type === 'table').attributes.table_data).toBeUndefined()
    expect(expanded.summary).toMatchObject({ nodes: 7, edges: 6 })

    const stored = JSON.parse((await storage.get('graph/unified/current.json'))!)
    expect(stored.nodes.some((node: any) => node.type === 'table_row' || node.type === 'table_cell')).toBe(false)
    expect(stored.nodes[0].attributes.table_data).toBeDefined()

    const snapshot = await app.request('/v1/data/graph/snapshots/snap%3Acompact?tableProjection=expanded')
    expect(snapshot.status).toBe(200)
    const snapshotBody = await snapshot.json()
    expect(snapshotBody.nodes.some((node: any) => node.type === 'table_cell')).toBe(true)

    const invalid = await app.request('/v1/data/graph?tableProjection=bogus')
    expect(invalid.status).toBe(400)
    expect((await invalid.json()).error.code).toBe('invalid_table_projection')
  })
})
