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
    printf 'export const synced = true\\n' > "$last/src/main.ts"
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

function configWithGitCollection(): string {
  const dir = mkdtempSync(join(tmpdir(), 'saip-git-sync-'))
  const path = join(dir, 'saip.yaml')
  const base = parse(readFileSync(tokenConfigPath(), 'utf8')) as Record<string, any>
  const extra = parse(GIT_COLLECTION_YAML) as Record<string, any>
  writeFileSync(path, stringify({
    ...base,
    collections: [...(base.collections ?? []), ...(extra.collections ?? [])],
  }))
  return path
}

function installGitStub(): void {
  const dir = mkdtempSync(join(tmpdir(), 'saip-git-stub-'))
  const path = join(dir, 'git')
  writeFileSync(path, GIT_STUB)
  chmodSync(path, 0o755)
  process.env.PATH = `${dir}:${originalPath ?? ''}`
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
})
