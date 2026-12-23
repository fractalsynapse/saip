/**
 * Import-operation provider contracts (#489).
 *
 * Import sources are plugins too: each registered source name is a first-class `saip import <name>`
 * action, and the command never imports GitHub/arxiv implementations directly. Providers receive a
 * collection and the positional targets (repositories or search queries) plus their declared options.
 */
import type { DocumentProviderOption } from './document-operations-contracts.js'

export interface ImportRequest {
  collection: string
  targets: string[]
  options?: Record<string, unknown>
}

export interface ImportResult {
  ok: boolean
  source: string
  collection: string
  report: unknown
}

export interface ImportProvider {
  name: string
  description?: string
  options?: DocumentProviderOption[]
  import(request: ImportRequest): Promise<ImportResult>
}
