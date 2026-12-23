/**
 * `saip import github` provider (#489): public GitHub repositories into a collection.
 */
import type { Context } from 'cordis'
import type { DataDocumentsService } from './data-documents.js'
import type { GitCollectionSource } from '@saip/shared'
import type { ImportProvider } from '../lib/import-operations-contracts.js'

export interface GithubImportProviderConfig {
  dataDocuments: DataDocumentsService
}

function repositoryUrl(target: string): string {
  const value = target.trim()
  if (/^https:\/\/github\.com\/[^/]+\/[^/]+/.test(value)) return value.replace(/\.git$/, '')
  if (/^[^/\s]+\/[^/\s]+$/.test(value)) return `https://github.com/${value}`
  throw new Error(`invalid GitHub repository "${target}"; expected org/repo or https://github.com/org/repo`)
}

export const githubImportProvider = {
  name: 'githubImportProvider',
  inject: ['importOperations'] as const,
  apply(ctx: Context, config: GithubImportProviderConfig) {
    const provider: ImportProvider = {
      name: 'github',
      description: 'Import public GitHub repositories into a knowledge collection',
      options: [
        { name: 'ref', type: 'string', description: 'Git ref (branch/tag/commit)' },
        { name: 'maxFiles', type: 'number', description: 'Maximum files per repository' },
        { name: 'maxFileBytes', type: 'number', description: 'Maximum source file size' },
      ],
      import: async ({ collection, targets, options = {} }) => {
        if (targets.length === 0) throw new Error('at least one org/repo target is required')
        const sources: GitCollectionSource[] = targets.map((target) => ({
          type: 'git', url: repositoryUrl(target),
          ...(options.ref !== undefined ? { ref: String(options.ref) } : {}),
          ...(options.maxFiles !== undefined ? { max_files: Number(options.maxFiles) } : {}),
          ...(options.maxFileBytes !== undefined ? { max_file_bytes: Number(options.maxFileBytes) } : {}),
        }))
        const report = await config.dataDocuments.importCollectionSources(collection, sources)
        return { ok: report.failed === 0, source: 'github', collection, report }
      },
    }
    ctx.importOperations!.register(provider)
  },
}

export default githubImportProvider
