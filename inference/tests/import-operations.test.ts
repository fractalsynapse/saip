import { describe, it, expect, vi } from 'vitest'
import { Context } from 'cordis'
import { ImportOperationsService } from '../src/plugins/import-operations.js'
import { githubImportProvider } from '../src/plugins/github-import-provider.js'
import { arxivImportProvider } from '../src/plugins/arxiv-import-provider.js'

function fakeDataDocuments() {
  return {
    importCollectionSources: vi.fn(async (collection: string, sources: any[]) => ({
      collection, sources, ingested: sources.length, duplicates: 0, failed: 0,
    })),
  } as any
}

describe('import provider registry (#489)', () => {
  it('maps github org/repo targets into git collection sources', async () => {
    const ctx = new Context()
    await ctx.plugin(ImportOperationsService)
    const dataDocuments = fakeDataDocuments()
    await ctx.plugin(githubImportProvider as any, { dataDocuments })
    const result = await ctx.importOperations!.run('github', {
      collection: 'c', targets: ['acme/one', 'https://github.com/acme/two.git'], options: { ref: 'main', maxFiles: 5 },
    })
    expect(result.ok).toBe(true)
    expect(dataDocuments.importCollectionSources).toHaveBeenCalledWith('c', [
      { type: 'git', url: 'https://github.com/acme/one', ref: 'main', max_files: 5 },
      { type: 'git', url: 'https://github.com/acme/two', ref: 'main', max_files: 5 },
    ])
  })

  it('maps arxiv queries and options into one search source', async () => {
    const ctx = new Context()
    await ctx.plugin(ImportOperationsService)
    const dataDocuments = fakeDataDocuments()
    await ctx.plugin(arxivImportProvider as any, { dataDocuments })
    const result = await ctx.importOperations!.run('arxiv', {
      collection: 'c', targets: ['transformers', 'diffusion'],
      options: { category: 'cs.LG,cs.CL', maxResults: 3, fullText: true },
    })
    expect(result.ok).toBe(true)
    const [collection, sources] = dataDocuments.importCollectionSources.mock.calls[0]
    expect(collection).toBe('c')
    expect(sources).toEqual([{ type: 'arxiv', searches: [
      { query: 'transformers', categories: ['cs.LG', 'cs.CL'], max_results: 3, full_text: true },
      { query: 'diffusion', categories: ['cs.LG', 'cs.CL'], max_results: 3, full_text: true },
    ] }])
  })
})
