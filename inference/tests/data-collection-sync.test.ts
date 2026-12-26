import { createHash } from 'node:crypto'
import { describe, it, expect, afterEach } from 'vitest'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse, stringify } from 'yaml'
import { MemoryStorage } from '../src/lib/backends.js'
import { bootAuthed, tokenConfigPath } from './helpers/authed.js'

const GIT_STUB = `#!/bin/sh
set -e
cmd="$1"
shift
case "$cmd" in
  clone)
    for last in "$@"; do :; done
    mkdir -p "$last/src"
    printf '# Synced\\nfrom git\\n' > "$last/README.md"
    printf 'export function synced() { return true }\\n' > "$last/src/main.ts"
    ;;
  rev-parse)
    printf 'abc123def456\\n'
    ;;
  ls-files)
    printf 'README.md\\nsrc/main.ts\\nbinary.bin\\n'
    ;;
  *)
    echo "unexpected git command: $cmd" >&2
    exit 1
    ;;
esac
`

const GIT_STUB_CHANGED = `#!/bin/sh
set -e
cmd="$1"
shift
case "$cmd" in
  clone)
    for last in "$@"; do :; done
    mkdir -p "$last/src"
    printf '# Changed\nnew content\n' > "$last/README.md"
    printf 'export function extra() { return true }\n' > "$last/src/extra.ts"
    ;;
  rev-parse)
    printf 'def789012345\n'
    ;;
  ls-files)
    printf 'README.md\nsrc/extra.ts\n'
    ;;
  *)
    echo "unexpected git command: $cmd" >&2
    exit 1
    ;;
esac
`

const GIT_STUB_DELEGATED = `#!/bin/sh
set -e
cmd="$1"
shift
case "$cmd" in
  clone)
    for last in "$@"; do :; done
    printf 'node_modules\\n' > "$last/.gitignore"
    printf '<svg xmlns="http://www.w3.org/2000/svg"></svg>\\n' > "$last/logo.svg"
    ;;
  rev-parse)
    printf 'delegated123\\n'
    ;;
  ls-files)
    printf '.gitignore\\nlogo.svg\\n'
    ;;
  *)
    echo "unexpected git command: $cmd" >&2
    exit 1
    ;;
esac
`

const BIG_GIT_STUB = GIT_STUB.replace(
  'printf \'export function synced() { return true }\\n\' > "$last/src/main.ts"\n',
  'printf \'export function synced() { return true }\\n\' > "$last/src/main.ts"\n    head -c 52428801 /dev/zero | tr "\\0" "a" > "$last/big.txt"\n',
).replace('binary.bin\\n', 'big.txt\\nbinary.bin\\n')

const BIG_GIT_COLLECTION_YAML = `
collections:
  - name: big-knowledge
    kind: knowledge
    sources:
      - type: git
        url: https://example.test/big.git
        max_file_bytes: 60000000
`

const GIT_COLLECTION_YAML = `
collections:
  - name: synced-knowledge
    kind: knowledge
    sources:
      - type: git
        url: https://example.test/repo.git
        ref: main
        max_files: 10
        max_file_bytes: 1024
`

const originalPath = process.env.PATH
afterEach(() => {
  if (originalPath === undefined) delete process.env.PATH
  else process.env.PATH = originalPath
})

function configWithGitCollection(yaml = GIT_COLLECTION_YAML): string {
  const dir = mkdtempSync(join(tmpdir(), 'saip-git-sync-'))
  const path = join(dir, 'saip.yaml')
  const base = parse(readFileSync(tokenConfigPath(), 'utf8')) as Record<string, any>
  const extra = parse(yaml) as Record<string, any>
  writeFileSync(path, stringify({
    ...base,
    collections: [...(base.collections ?? []), ...(extra.collections ?? [])],
  }))
  return path
}

function installGitStub(stub = GIT_STUB): void {
  const dir = mkdtempSync(join(tmpdir(), 'saip-git-stub-'))
  const path = join(dir, 'git')
  writeFileSync(path, stub)
  chmodSync(path, 0o755)
  process.env.PATH = `${dir}:${originalPath ?? ''}`
}

async function bootstrapIndex(storage: MemoryStorage, docs: Record<string, any>): Promise<void> {
  await storage.put('knowledge/_index.json', JSON.stringify({ documents: docs }, null, 2))
}

describe('Git collection sync', () => {
  it('clones, ingests text files, records state and is idempotent by content hash', async () => {
    const storage = new MemoryStorage()
    const { app } = await bootAuthed({ configPath: configWithGitCollection(), storage })
    installGitStub()

    const first = await app.request('/v1/data/collections/synced-knowledge/sync', { method: 'POST' })
    expect(first.status).toBe(200)
    const report = await first.json()
    expect(report).toMatchObject({
      collection: 'synced-knowledge',
      ingested: 2,
      duplicates: 0,
      failed: 0,
    })
    expect(report.sources).toHaveLength(1)
    expect(report.sources[0]).toMatchObject({
      index: 0,
      type: 'git',
      url: 'https://example.test/repo.git',
      ref: 'main',
      commit_sha: 'abc123def456',
      fetched: 2,
      ingested: 2,
      duplicates: 0,
      errors: [],
    })
    expect(report.sources[0].skipped.map((s: any) => s.path)).toContain('binary.bin')

    const state = JSON.parse((await storage.get('collections/synced-knowledge/sources/0-git.json'))!)
    expect(state).toMatchObject({
      index: 0, type: 'git', url: 'https://example.test/repo.git', ref: 'main',
      commit_sha: 'abc123def456', ingested: 2, duplicates: 0,
    })
    const manifest = JSON.parse((await storage.get('collections/synced-knowledge/manifest.json'))!)
    expect(manifest.count).toBe(2)

    const second = await app.request('/v1/data/collections/synced-knowledge/sync', { method: 'POST' })
    expect(second.status).toBe(200)
    const secondReport = await second.json()
    expect(secondReport).toMatchObject({ ingested: 0, duplicates: 2, failed: 0 })
    expect(secondReport.sources[0]).toMatchObject({ fetched: 2, ingested: 0, duplicates: 2 })

    const documentManifests = (await storage.list('knowledge/')).filter((k) => k.endsWith('/manifest.json'))
    expect(documentManifests).toHaveLength(2)
    const firstDoc = JSON.parse((await storage.get(documentManifests[0]))!)
    expect(firstDoc).toMatchObject({ origin: 'source', source_revision: 'abc123def456' })
  })

  it('accepts a tracked file above the upload guard when the source raises max_file_bytes', async () => {
    const storage = new MemoryStorage()
    const { app } = await bootAuthed({ configPath: configWithGitCollection(BIG_GIT_COLLECTION_YAML), storage })
    installGitStub(BIG_GIT_STUB)

    const res = await app.request('/v1/data/collections/big-knowledge/sync', { method: 'POST' })
    expect(res.status).toBe(200)
    const report = await res.json()
    expect(report).toMatchObject({ ingested: 3, duplicates: 0, failed: 0 })
    expect(report.sources[0].errors).toEqual([])
    const manifest = JSON.parse((await storage.get('collections/big-knowledge/manifest.json'))!)
    expect(manifest.count).toBe(3)
    const docManifests = (await storage.list('knowledge/')).filter((k) => k.endsWith('/manifest.json'))
    const entries = await Promise.all(docManifests.map(async (k) => JSON.parse((await storage.get(k))!)))
    const big = entries.find((d: any) => d.source?.endsWith('/big.txt')) as any
    expect(big).toBeDefined()
    expect(big.size_bytes).toBe(52428801)
  })

  it('returns 404 for an unknown collection and 200 with no sources for an uploads-only collection', async () => {
    const { app } = await bootAuthed({
      configPath: configWithGitCollection(),
      storage: new MemoryStorage(),
    })
    const missing = await app.request('/v1/data/collections/not-declared/sync', { method: 'POST' })
    expect(missing.status).toBe(404)
    expect((await missing.json()).error.code).toBe('not_found')

    const uploadsOnly = await bootAuthed({
      configPath: (() => {
        const dir = mkdtempSync(join(tmpdir(), 'saip-uploads-only-'))
        const path = join(dir, 'saip.yaml')
        const base = parse(readFileSync(tokenConfigPath(), 'utf8')) as Record<string, any>
        writeFileSync(path, stringify({
          ...base,
          collections: [...(base.collections ?? []), { name: 'push-only', kind: 'knowledge', sources: [{ type: 'uploads' }] }],
        }))
        return path
      })(),
      storage: new MemoryStorage(),
    })
    const res = await uploadsOnly.app.request('/v1/data/collections/push-only/sync', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ collection: 'push-only', sources: [], ingested: 0, duplicates: 0, failed: 0 })
  })
  it('retires removed and modified git paths and parses current files', async () => {
    const storage = new MemoryStorage()
    const { app } = await bootAuthed({ configPath: configWithGitCollection(), storage })
    installGitStub()
    expect((await app.request('/v1/data/collections/synced-knowledge/sync', { method: 'POST' })).status).toBe(200)
    const indexAfterFirst = JSON.parse((await storage.get('knowledge/_index.json'))!)
    const firstDocs = Object.values(indexAfterFirst.documents) as any[]
    const oldReadme = firstDocs.find((d) => d.source === 'synced-knowledge-0/README.md')
    const oldMain = firstDocs.find((d) => d.source === 'synced-knowledge-0/src/main.ts')
    expect(oldReadme?.id).toBeTruthy()
    expect(oldMain?.id).toBeTruthy()

    installGitStub(GIT_STUB_CHANGED)
    const second = await app.request('/v1/data/collections/synced-knowledge/sync', { method: 'POST' })
    expect(second.status).toBe(200)
    const report = await second.json()
    expect(report).toMatchObject({ collection: 'synced-knowledge', ingested: 2, duplicates: 0, failed: 0, removed: 2 })
    expect(report.parse_jobs.failed).toBe(0)

    const indexAfterSecond = JSON.parse((await storage.get('knowledge/_index.json'))!)
    const docs = Object.values(indexAfterSecond.documents) as any[]
    expect(docs.some((d) => d.source === 'synced-knowledge-0/src/main.ts')).toBe(false)
    expect(docs.filter((d) => d.source === 'synced-knowledge-0/README.md')).toHaveLength(1)
    const readme = docs.find((d) => d.source === 'synced-knowledge-0/README.md')
    const extra = docs.find((d) => d.source === 'synced-knowledge-0/src/extra.ts')
    expect(readme.id).not.toBe(oldReadme.id)
    expect(extra?.processed_by).toBe('code-processor')
    expect(await storage.list(`knowledge/${oldReadme.id}/`)).toEqual([])
    expect(await storage.list(`knowledge/${oldMain.id}/`)).toEqual([])
    const structure = JSON.parse((await storage.get(`knowledge/${extra.id}/structure.json`))!)
    expect(structure.parser_version).toContain('tree-sitter-wasms')
    expect(structure.nodes.some((node: any) => node.type === 'function' && node.title === 'extra')).toBe(true)
    const jobs = (await storage.list('parse/jobs/synced-knowledge/')).map(async (key) => JSON.parse((await storage.get(key))!))
    const records = await Promise.all(jobs)
    expect(records.some((job: any) => job.document_id === extra.id && job.kind === 'code-ast' && job.status === 'done')).toBe(true)
    expect(records.some((job: any) => job.document_id === readme.id && job.kind === 'processor' && job.status === 'done')).toBe(true)

    const third = await app.request('/v1/data/collections/synced-knowledge/sync', { method: 'POST' })
    const thirdReport = await third.json()
    expect(thirdReport).toMatchObject({ ingested: 0, duplicates: 2, removed: 0 })
    expect(thirdReport.parse_jobs.queued).toBe(0)
  })

  it('does not re-queue parse jobs for delegated processor results on an unchanged sync', async () => {
    const storage = new MemoryStorage()
    const { app } = await bootAuthed({ configPath: configWithGitCollection(), storage })
    installGitStub(GIT_STUB_DELEGATED)
    const first = await app.request('/v1/data/collections/synced-knowledge/sync', { method: 'POST' })
    expect(first.status).toBe(200)
    const firstReport = await first.json()
    expect(firstReport.failed).toBe(0)
    const index = JSON.parse((await storage.get('knowledge/_index.json'))!)
    const docs = Object.values(index.documents) as any[]
    expect(docs.find((doc) => doc.source.endsWith('/.gitignore'))?.processed_by).toBe('plain-text-processor')
    expect(docs.find((doc) => doc.source.endsWith('/logo.svg'))?.processed_by).toBe('svg-processor')

    const second = await app.request('/v1/data/collections/synced-knowledge/sync', { method: 'POST' })
    const secondReport = await second.json()
    expect(second).toHaveProperty('status', 200)
    expect(secondReport).toMatchObject({ ingested: 0, duplicates: 2 })
    expect(secondReport.parse_jobs).toMatchObject({ queued: 0, processed: 0, failed: 0 })
  })

  it('repairs retained rejections locally and requeues stale parse jobs without a source sync', async () => {
    const storage = new MemoryStorage()
    const { app } = await bootAuthed({ configPath: configWithGitCollection(), storage })
    installGitStub()
    expect((await app.request('/v1/data/collections/synced-knowledge/sync', { method: 'POST' })).status).toBe(200)
    const firstIndex = JSON.parse((await storage.get('knowledge/_index.json'))!)
    const mainEntry = Object.values(firstIndex.documents).find((doc: any) => doc.source === 'synced-knowledge-0/src/main.ts') as any
    const structure = JSON.parse((await storage.get(`knowledge/${mainEntry.id}/structure.json`))!)
    structure.parser_version = 'heuristic-legacy'
    await storage.put(`knowledge/${mainEntry.id}/structure.json`, JSON.stringify(structure, null, 2))

    const bytes = new TextEncoder().encode('# Recovered book\n\nRepaired from retained bytes.\n')
    const hash = 'sha256:' + createHash('sha256').update(bytes).digest('hex')
    const rejectedId = hash.slice('sha256:'.length)
    const sourceKey = `knowledge/_rejected/${rejectedId}/source.md`
    const manifestKey = `knowledge/_rejected/${rejectedId}/manifest.json`
    await storage.put(sourceKey, bytes)
    await storage.put(manifestKey, JSON.stringify({
      hash, source: 'books/recovered.md', source_type: 'document', ext: '.md', size_bytes: bytes.length,
      tags: ['book'], collection: 'synced-knowledge', origin: 'upload',
      error: { code: 'too_large', message: 'old limit' }, bytes_retained: true, source_key: sourceKey,
      rejected_at: new Date().toISOString(),
    }))

    const repair = await app.request('/v1/data/collections/synced-knowledge/repair', { method: 'POST' })
    expect(repair.status).toBe(200)
    const report = await repair.json()
    expect(report.rejected).toMatchObject({ repaired: 1, failed: 0, skipped: 0 })
    expect(report.rejected.items[0]).toMatchObject({ source: 'books/recovered.md', status: 'repaired' })
    expect(report.parse_jobs.failed).toBe(0)
    expect(report.parse_jobs.parsed).toBeGreaterThanOrEqual(1)

    const repairedIndex = JSON.parse((await storage.get('knowledge/_index.json'))!)
    const recovered = Object.values(repairedIndex.documents).find((doc: any) => doc.source === 'books/recovered.md') as any
    expect(recovered).toBeTruthy()
    expect(Buffer.from(await storage.getBytes(recovered.source_key)!).equals(Buffer.from(bytes))).toBe(true)
    const repairedStructure = JSON.parse((await storage.get(`knowledge/${mainEntry.id}/structure.json`))!)
    expect(repairedStructure.parser_version).toContain('tree-sitter-wasms')
    const rejectedManifest = JSON.parse((await storage.get(manifestKey))!)
    expect(rejectedManifest).toMatchObject({ repaired_document_id: recovered.id, bytes_retained: false })
    expect(rejectedManifest.source_key).toBeUndefined()
    expect(rejectedManifest.repaired_at).toBeTruthy()
    expect(await storage.get(sourceKey)).toBeUndefined()

    const again = await app.request('/v1/data/collections/synced-knowledge/repair', { method: 'POST' })
    const againReport = await again.json()
    expect(againReport.rejected).toMatchObject({ repaired: 0, failed: 0, skipped: 1 })
  })

  it('removes legacy uncollected documents and unreferenced assets automatically', async () => {
    const storage = new MemoryStorage()
    const { app } = await bootAuthed({ configPath: configWithGitCollection(), storage })
    installGitStub()
    expect((await app.request('/v1/data/collections/synced-knowledge/sync', { method: 'POST' })).status).toBe(200)
    const index = JSON.parse((await storage.get('knowledge/_index.json'))!)
    const readme = Object.values(index.documents).find((d: any) => d.source === 'synced-knowledge-0/README.md') as any
    index.documents['legacy-doc'] = { id: 'legacy-doc', source: 'old/legacy.ts', hash: 'sha256:legacy', collections: [] }
    await storage.put('knowledge/_index.json', JSON.stringify(index, null, 2))
    await storage.put('knowledge/legacy-doc/manifest.json', JSON.stringify({ id: 'legacy-doc', source: 'old/legacy.ts' }))
    await storage.put('knowledge/legacy-doc/processed.md', 'legacy')
    await storage.put('knowledge/legacy-doc/source.ts', 'legacy')
    const manifest = JSON.parse((await storage.get(`knowledge/${readme.id}/manifest.json`))!)
    manifest.assets = [{ key: 'keep.png', mime: 'image/png', size_bytes: 4, sha256: 'x' }]
    await storage.put(`knowledge/${readme.id}/manifest.json`, JSON.stringify(manifest, null, 2))
    await storage.put(`knowledge/${readme.id}/processed.md`, '# Synced\n![keep](assets/keep.png)\n')
    await storage.put(`knowledge/${readme.id}/assets/keep.png`, new Uint8Array([1, 2, 3, 4]))
    await storage.put(`knowledge/${readme.id}/assets/stale.png`, new Uint8Array([5, 6, 7, 8]))

    const res = await app.request('/v1/data/collections/synced-knowledge/sync', { method: 'POST' })
    expect(res.status).toBe(200)
    const report = await res.json()
    expect(report.cleanup).toMatchObject({ legacy_removed: 1, orphan_assets_removed: 1, orphan_objects_removed: 0 })
    const after = JSON.parse((await storage.get('knowledge/_index.json'))!)
    expect(after.documents['legacy-doc']).toBeUndefined()
    expect(await storage.list('knowledge/legacy-doc/')).toEqual([])
    expect(await storage.list(`knowledge/${readme.id}/assets/`)).toEqual([`knowledge/${readme.id}/assets/keep.png`])
  })

  it('repairs stale code structures through a drained parse job before rebuilding the graph', async () => {
    const storage = new MemoryStorage()
    const { app } = await bootAuthed({ configPath: configWithGitCollection(), storage })
    installGitStub()
    expect((await app.request('/v1/data/collections/synced-knowledge/sync', { method: 'POST' })).status).toBe(200)
    const index = JSON.parse((await storage.get('knowledge/_index.json'))!)
    const main = Object.values(index.documents).find((d: any) => d.source === 'synced-knowledge-0/src/main.ts') as any
    await storage.put(`knowledge/${main.id}/structure.json`, JSON.stringify({
      version: '3.0', id_scheme: 'stable-v3', structured_by: 'minimal@1.0.0',
      nodes: [{ id: 'doc-root', type: 'document', char_range: [0, 1], parent: null, children: [] }], edges: [], links: [],
    }))
    const res = await app.request('/v1/data/collections/synced-knowledge/sync', { method: 'POST' })
    expect(res.status).toBe(200)
    const report = await res.json()
    expect(report.parse_jobs.failed).toBe(0)
    expect(report.parse_jobs.parsed).toBeGreaterThanOrEqual(1)
    const structure = JSON.parse((await storage.get(`knowledge/${main.id}/structure.json`))!)
    expect(structure.parser_version).toContain('tree-sitter-wasms')
    expect(structure.structured_by).toContain('code-structure-extractor@2.0.0')
    const jobs = await Promise.all((await storage.list('parse/jobs/synced-knowledge/')).map(async (key) => JSON.parse((await storage.get(key))!)))
    expect(jobs.some((job: any) => job.document_id === main.id && job.kind === 'code-ast' && job.status === 'done' && job.result === 'parsed')).toBe(true)
    const graph = JSON.parse((await storage.get('collections/synced-knowledge/graph.json'))!)
    expect(graph.nodes.some((node: any) => node.type === 'function' && node.title === 'synced')).toBe(true)
  })

  it('reparses a legacy txt document through the processor parse job after Docling routing is removed', async () => {
    const storage = new MemoryStorage()
    const { app } = await bootAuthed({ configPath: configWithGitCollection(), storage })
    installGitStub()
    const legacyId = 'doc-legacy-txt'
    const manifest = {
      id: legacyId, source: 'legacy/notes.txt', source_type: 'repository', hash: 'sha256:txt', size_bytes: 5,
      processed_by: 'pdf-docling-processor+docling-markdown-formatter', parser: 'pdf-docling-processor', created_at: new Date().toISOString(),
      ext: '.txt', origin: 'source', collections: ['synced-knowledge'],
      source_key: `knowledge/${legacyId}/source.txt`, processed_key: `knowledge/${legacyId}/processed.md`,
      doclang_key: `knowledge/${legacyId}/doclang.dclg.xml`, doclang_version: '0.11', canonical_format: 'doclang',
    }
    await bootstrapIndex(storage, { [legacyId]: manifest })
    await storage.put(`knowledge/${legacyId}/manifest.json`, JSON.stringify(manifest, null, 2))
    await storage.put(`knowledge/${legacyId}/source.txt`, 'hello')
    await storage.put(`knowledge/${legacyId}/processed.md`, '# old docling')
    await storage.put(`knowledge/${legacyId}/doclang.dclg.xml`, '<doclang version="0.11"><text>hello</text></doclang>')
    await storage.put(`knowledge/${legacyId}/structure.json`, JSON.stringify({ version: '3.0', id_scheme: 'stable-v3', structured_by: 'heading-extractor@1.0.0', nodes: [{ id: 'doc-root', type: 'document', char_range: [0, 1], parent: null, children: [] }], edges: [], links: [] }))
    installGitStub()
    const res = await app.request('/v1/data/collections/synced-knowledge/sync', { method: 'POST' })
    expect(res.status).toBe(200)
    const report = await res.json()
    expect(report.parse_jobs.failed).toBe(0)
    const index = JSON.parse((await storage.get('knowledge/_index.json'))!)
    const updated = index.documents[legacyId]
    expect(updated.processed_by).toBe('plain-text-processor')
    expect(updated.doclang_key).toBeUndefined()
    expect(await storage.get(`knowledge/${legacyId}/doclang.dclg.xml`)).toBeUndefined()
    expect(await storage.get(`knowledge/${legacyId}/processed.md`)).toContain('# language: txt')
    const jobs = await Promise.all((await storage.list(`parse/jobs/synced-knowledge/${legacyId}/`)).map(async (key) => JSON.parse((await storage.get(key))!)))
    expect(jobs).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'processor', target: 'plain-text-processor', status: 'done', result: 'parsed' })]))
  })
  it('can restrict a sync to selected source types without touching skipped sources', async () => {
    const storage = new MemoryStorage()
    const { app } = await bootAuthed({ configPath: configWithGitCollection(), storage })
    installGitStub()
    const skipped = await app.request('/v1/data/collections/synced-knowledge/sync?source_types=arxiv', { method: 'POST' })
    expect(skipped.status).toBe(200)
    expect((await skipped.json()).sources).toEqual([])
    expect(await storage.list('knowledge/doc-')).toEqual([])
    const all = await app.request('/v1/data/collections/synced-knowledge/sync', { method: 'POST' })
    expect(all.status).toBe(200)
    expect((await all.json()).ingested).toBe(2)
  })

})
