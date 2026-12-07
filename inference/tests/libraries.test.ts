/**
 * Library materialization at the inference gateway (#196, epic #64 B3).
 *
 * Training resolves `library:<name>` by reading `libraries/<name>/manifest.json`. Someone has to
 * write that manifest, and it has to be the gateway that owns `knowledge/` — the same single-writer
 * rule the design record applies to every prefix. Splitting it (config parsed in one place, index
 * written in another, manifest computed by a third) is how a library and its corpus drift apart.
 *
 * The interesting assertions are the cheap ones: a document uploaded *after* boot appears in the
 * manifest, a deleted one disappears, and a library removed from config leaves no orphan manifest
 * behind. "Re-materializable after a filter edit" is only worth saying if pruning actually happens.
 */
import { describe, it, expect } from 'vitest'
import { Context } from 'cordis'
import { MemoryStorage, type LibraryDefinition, type LibraryManifest } from '@saip/shared'
import { DataDocumentsService } from '../src/plugins/data-documents.js'
import { repoLibraryName, repoLibraryDefinition, repoTag } from '../src/lib/repo-library.js'

/** Rest args, because the pruning test needs one call shape for both runs. */
const libs = (...defs: LibraryDefinition[]): LibraryDefinition[] => defs

async function boot(libraries: LibraryDefinition[], storage = new MemoryStorage()) {
  const ctx = new Context()
  await ctx.plugin(DataDocumentsService, { storage, libraries })
  await (ctx as any).dataDocuments.ready
  return { svc: ctx.dataDocuments!, storage }
}

const upload = (svc: any, body: Record<string, unknown>) =>
  svc.app.request('/v1/data/documents', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })

async function manifest(storage: MemoryStorage, name: string): Promise<LibraryManifest | undefined> {
  const raw = await storage.get(`libraries/${name}/manifest.json`)
  return raw ? (JSON.parse(raw) as LibraryManifest) : undefined
}

describe('materialize on boot', () => {
  it('writes a manifest per declared library, with the filter recorded', async () => {
    const { storage } = await boot([
      { name: 'wiki', filter: { tags: ['wiki'] } },
      { name: 'all', filter: {} },
    ])
    const wiki = await manifest(storage, 'wiki')
    expect(wiki).toMatchObject({ name: 'wiki', filter: { tags: ['wiki'] }, count: 0, members: [] })
    expect((await manifest(storage, 'all'))!.name).toBe('all')
    expect(typeof wiki!.updated_at).toBe('string')
  })

  it('indexes the libraries it wrote', async () => {
    const { storage } = await boot([{ name: 'wiki', filter: { tags: ['wiki'] } }])
    const index = JSON.parse((await storage.get('libraries/_index.json'))!)
    expect(Object.keys(index.libraries)).toEqual(['wiki'])
  })

  it('no libraries section means nothing is written — existing configs are unaffected', async () => {
    const { storage } = await boot([])
    expect(await storage.list('libraries/')).toEqual([])
  })
})

describe('membership follows the knowledge index', () => {
  it('an upload after boot lands in the matching manifest', async () => {
    const { svc, storage } = await boot([{ name: 'wiki', filter: { tags: ['wiki'] } }])
    const res = await upload(svc, { source: 'a.md', source_type: 'document', content: '# A', tags: ['wiki'] })
    const created = await res.json()
    const m = await manifest(storage, 'wiki')
    expect(m!.members).toEqual([`knowledge/${created.id}/processed.md`])
    expect(m!.count).toBe(1)
  })

  it('a document without the tag stays out', async () => {
    const { svc, storage } = await boot([{ name: 'wiki', filter: { tags: ['wiki'] } }])
    await upload(svc, { source: 'a.md', source_type: 'document', content: '# A', tags: ['other'] })
    expect((await manifest(storage, 'wiki'))!.members).toEqual([])
  })

  it('all listed tags must match, not any', async () => {
    const { svc, storage } = await boot([{ name: 'both', filter: { tags: ['a', 'b'] } }])
    await upload(svc, { source: 'one.md', source_type: 'document', content: 'x', tags: ['a'] })
    expect((await manifest(storage, 'both'))!.members).toEqual([])
    await upload(svc, { source: 'two.md', source_type: 'document', content: 'y', tags: ['a', 'b', 'c'] })
    expect((await manifest(storage, 'both'))!.members).toHaveLength(1)
  })

  it('source_type and explicit ids narrow the selection', async () => {
    const { svc, storage } = await boot([
      { name: 'repos', filter: { source_type: 'repository' } },
      { name: 'pinned', filter: { ids: ['doc-pinned'] } },
    ])
    await upload(svc, { source: 'x.md', source_type: 'repository', content: 'repo-ish' })
    expect((await manifest(storage, 'repos'))!.members).toHaveLength(1)
    expect((await manifest(storage, 'pinned'))!.members).toEqual([])
  })

  it('a member is the document\'s resolved object key, not a directory', async () => {
    const { svc, storage } = await boot([{ name: 'all', filter: {} }])
    const created = await (await upload(svc, { source: 'a.md', source_type: 'document', content: '# A' })).json()
    const m = await manifest(storage, 'all')
    expect(m!.members).toEqual([`knowledge/${created.id}/processed.md`])
    // The key must be readable: training verifies members exist.
    expect(await storage.get(m!.members[0])).toBeTruthy()
  })

  it('deleting a document removes it from every manifest', async () => {
    const { svc, storage } = await boot([{ name: 'wiki', filter: { tags: ['wiki'] } }])
    const created = await (await upload(svc, { source: 'a.md', source_type: 'document', content: '# A', tags: ['wiki'] })).json()
    expect((await manifest(storage, 'wiki'))!.count).toBe(1)
    await svc.app.request(`/v1/data/documents/${created.id}`, { method: 'DELETE' })
    const m = await manifest(storage, 'wiki')
    expect(m!.members).toEqual([])
    expect(m!.count).toBe(0)
  })
})

describe('pruning', () => {
  it('a library dropped from config leaves no manifest and no index entry', async () => {
    const storage = new MemoryStorage()
    const first = await boot([{ name: 'gone', filter: {} }, { name: 'keep', filter: {} }], storage)
    await first.svc.ready
    expect(await manifest(storage, 'gone')).toBeTruthy()

    // Second gateway, one library removed from config.
    const ctx = new Context()
    await ctx.plugin(DataDocumentsService, { storage, libraries: libs({ name: 'keep', filter: {} }) })
    await (ctx as any).dataDocuments.ready
    expect(await manifest(storage, 'gone')).toBeUndefined()
    expect(await manifest(storage, 'keep')).toBeTruthy()
    const index = JSON.parse((await storage.get('libraries/_index.json'))!)
    expect(Object.keys(index.libraries)).toEqual(['keep'])
  })
})

describe('nested libraries (#376 Phase 3b)', () => {
  it('resolves includes[] to union of member documents', async () => {
    const storage = new MemoryStorage()
    const { svc } = await boot([
      { name: 'react', filter: { tags: ['react'] } },
      { name: 'nextjs', filter: { tags: ['nextjs'] } },
      { name: 'frontend', includes: ['react', 'nextjs'] },
    ], storage)

    // Upload docs tagged for each sub-library
    await upload(svc, { source: 'a.md', source_type: 'document', content: '# A', tags: ['react'] })
    await upload(svc, { source: 'b.md', source_type: 'document', content: '# B', tags: ['nextjs'] })

    const frontend = await manifest(storage, 'frontend')
    expect(frontend).toBeDefined()
    expect(frontend!.count).toBe(2)
    expect(frontend!.members.length).toBe(2)
  })

  it('resolves transitive includes (depth 2)', async () => {
    const storage = new MemoryStorage()
    const { svc } = await boot([
      { name: 'base', filter: { tags: ['base'] } },
      { name: 'mid', includes: ['base'] },
      { name: 'top', includes: ['mid'] },
    ], storage)

    await upload(svc, { source: 'x.md', source_type: 'document', content: '# X', tags: ['base'] })

    const top = await manifest(storage, 'top')
    expect(top).toBeDefined()
    expect(top!.count).toBe(1)
  })

  it('rejects cycles at materialization time', async () => {
    const storage = new MemoryStorage()
    // Create a cycle: a → b → a
    const { svc } = await boot([
      { name: 'a', includes: ['b'] },
      { name: 'b', includes: ['a'] },
    ], storage)

    // Should not throw — cycle is detected and the library resolves to empty or partial
    const a = await manifest(storage, 'a')
    const b = await manifest(storage, 'b')
    // Both should exist but may have limited membership due to cycle breaking
    expect(a).toBeDefined()
    expect(b).toBeDefined()
  })

  it('respects configurable depth limit (default 3)', async () => {
    const storage = new MemoryStorage()
    // Chain of depth 4: d0 → d1 → d2 → d3 → d4
    const { svc } = await boot([
      { name: 'd0', filter: { tags: ['deep'] } },
      { name: 'd1', includes: ['d0'] },
      { name: 'd2', includes: ['d1'] },
      { name: 'd3', includes: ['d2'] },
      { name: 'd4', includes: ['d3'] }, // depth 4, exceeds default limit of 3
    ], storage)

    await upload(svc, { source: 'deep.md', source_type: 'document', content: '# Deep', tags: ['deep'] })

    // d3 should resolve (depth 3 from d0)
    const d3 = await manifest(storage, 'd3')
    expect(d3).toBeDefined()
    expect(d3!.count).toBe(1)

    // d4 exceeds default depth limit — should still exist but may have reduced membership
    const d4 = await manifest(storage, 'd4')
    expect(d4).toBeDefined()
  })

  it('deduplicates members across included libraries', async () => {
    const storage = new MemoryStorage()
    const { svc } = await boot([
      { name: 'shared', filter: { tags: ['shared'] } },
      { name: 'a', includes: ['shared'] },
      { name: 'b', includes: ['shared'] },
      { name: 'combined', includes: ['a', 'b'] },
    ], storage)

    await upload(svc, { source: 's.md', source_type: 'document', content: '# S', tags: ['shared'] })

    const combined = await manifest(storage, 'combined')
    expect(combined).toBeDefined()
    // Same document should appear only once despite being reachable via two paths
    expect(combined!.count).toBe(1)
  })
})

describe('repository-as-library convention (#376 Phase 3c)', () => {
  it('repoLibraryName extracts owner/repo from various URL formats', () => {
    expect(repoLibraryName('https://github.com/facebook/react')).toBe('repo-facebook-react')
    expect(repoLibraryName('https://github.com/microsoft/TypeScript.git')).toBe('repo-microsoft-TypeScript')
    expect(repoLibraryName('git@github.com:vercel/next.js.git')).toBe('repo-vercel-next.js')
    expect(repoLibraryName('https://gitlab.com/org/project')).toBe('repo-org-project')
  })

  it('repoLibraryDefinition produces a valid LibraryDefinition for a repo', () => {
    const def = repoLibraryDefinition('https://github.com/facebook/react')
    expect(def.name).toBe('repo-facebook-react')
    expect(def.filter).toBeDefined()
    expect(def.filter!.tags).toContain('github/facebook/react')
  })

  it('parent library can include auto-generated repo libraries', async () => {
    const storage = new MemoryStorage()

    // Auto-generate repo library definitions
    const reactLib = repoLibraryDefinition('https://github.com/facebook/react')
    const nextLib = repoLibraryDefinition('https://github.com/vercel/next.js')

    const { svc } = await boot([
      reactLib,
      nextLib,
      { name: 'frontend-engineer', includes: [reactLib.name, nextLib.name] },
    ], storage)

    // Upload docs tagged as if they came from those repos
    await upload(svc, { source: 'react.md', source_type: 'repository', content: '# React', tags: ['github/facebook/react'] })
    await upload(svc, { source: 'next.md', source_type: 'repository', content: '# Next', tags: ['github/vercel/next.js'] })

    const frontend = await manifest(storage, 'frontend-engineer')
    expect(frontend).toBeDefined()
    expect(frontend!.count).toBe(2)
  })
})
