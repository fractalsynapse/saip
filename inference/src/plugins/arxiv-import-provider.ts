/**
 * `saip import arxiv` provider (#489): saved arxiv searches into a collection.
 */
import type { Context } from 'cordis'
import type { DataDocumentsService } from './data-documents.js'
import type { ArxivCollectionSource, ArxivSearchDefinition } from '@saip/shared'
import type { ImportProvider } from '../lib/import-operations-contracts.js'

export interface ArxivImportProviderConfig {
  dataDocuments: DataDocumentsService
}

export const arxivImportProvider = {
  name: 'arxivImportProvider',
  inject: ['importOperations'] as const,
  apply(ctx: Context, config: ArxivImportProviderConfig) {
    const provider: ImportProvider = {
      name: 'arxiv',
      description: 'Import arxiv search results into a knowledge collection',
      options: [
        { name: 'category', type: 'string', description: 'Category filter (or comma-separated categories)' },
        { name: 'maxResults', type: 'number', description: 'Maximum results per query' },
        { name: 'fullText', type: 'boolean', description: 'Ingest full PDF text instead of abstracts' },
        { name: 'fromDate', type: 'string', description: 'Inclusive lower publication bound (ISO-8601)' },
        { name: 'toDate', type: 'string', description: 'Inclusive upper publication bound (ISO-8601)' },
        { name: 'maxFileBytes', type: 'number', description: 'Per-paper PDF size ceiling' },
      ],
      import: async ({ collection, targets, options = {} }) => {
        if (targets.length === 0) throw new Error('at least one arxiv query is required')
        const categories = options.category
          ? String(options.category).split(',').map((value) => value.trim()).filter(Boolean)
          : undefined
        const searches: ArxivSearchDefinition[] = targets.map((query) => ({
          query,
          ...(categories?.length ? { categories } : {}),
          ...(options.maxResults !== undefined ? { max_results: Number(options.maxResults) } : {}),
          ...(options.fromDate !== undefined ? { from_date: String(options.fromDate) } : {}),
          ...(options.toDate !== undefined ? { to_date: String(options.toDate) } : {}),
          ...(options.maxFileBytes !== undefined ? { max_file_bytes: Number(options.maxFileBytes) } : {}),
          ...(options.fullText !== undefined ? { full_text: Boolean(options.fullText) } : {}),
        }))
        const source: ArxivCollectionSource = { type: 'arxiv', searches }
        const report = await config.dataDocuments.importCollectionSources(collection, [source])
        return { ok: report.failed === 0, source: 'arxiv', collection, report }
      },
    }
    ctx.importOperations!.register(provider)
  },
}

export default arxivImportProvider
