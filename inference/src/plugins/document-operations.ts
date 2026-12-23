/**
 * `documentOperations` Cordis service — a registry of document-operation providers (#489).
 *
 * Docling is one provider registered by `DoclingOperationsProvider`; the command layer and any
 * future backend (other layout parsers, OCR/VLM providers, or remote services) depend on this
 * service instead of a concrete implementation.
 */
import { Service } from 'cordis'
import type {
  DocumentCompareRequest,
  DocumentOperationsProvider,
  DocumentReprocessRequest,
  DocumentStatusRequest,
} from '../lib/document-operations-contracts.js'

declare module 'cordis' {
  interface Context {
    documentOperations?: DocumentOperationsService
  }
}

export class DocumentOperationsService extends Service {
  static readonly provide = 'documentOperations'

  private readonly providers = new Map<string, DocumentOperationsProvider>()
  private readonly defaultProviderName?: string
  private readonly defaults: Record<string, unknown>

  constructor(ctx: any, config: { defaultProvider?: string; defaults?: Record<string, unknown> } = {}) {
    super(ctx, 'documentOperations')
    this.defaultProviderName = config.defaultProvider
    this.defaults = config.defaults ?? {}
  }

  register(provider: DocumentOperationsProvider): void {
    if (!provider?.name) throw new Error('document operation provider requires a name')
    if (this.providers.has(provider.name)) {
      throw new Error(`document operation provider "${provider.name}" is already registered`)
    }
    this.providers.set(provider.name, provider)
  }

  defaultProvider(): string | undefined {
    return this.defaultProviderName
  }

  getProvider(name: string): DocumentOperationsProvider | undefined {
    return this.providers.get(name)
  }

  defaultsForOperations(): Record<string, unknown> {
    return { ...this.defaults }
  }

  listProviders(): Array<{ name: string; description?: string; capabilities: string[]; options: NonNullable<DocumentOperationsProvider['options']> }> {
    return [...this.providers.values()].map((provider) => ({
      name: provider.name,
      description: provider.description,
      options: provider.options ?? [],
      capabilities: [
        ...(provider.compare ? ['compare'] : []),
        ...(provider.reprocess ? ['reprocess'] : []),
        ...(provider.status ? ['status'] : []),
      ],
    }))
  }

  /** Resolve a provider by name, or the only registered provider when none is named. */
  resolveProvider(name?: string): DocumentOperationsProvider | undefined {
    if (name) return this.providers.get(name)
    if (this.defaultProviderName) return this.providers.get(this.defaultProviderName)
    if (this.providers.size === 1) return [...this.providers.values()][0]
    return undefined
  }

  async compare(name: string, request: DocumentCompareRequest): Promise<number> {
    const provider = this.providers.get(name)
    if (!provider?.compare) throw new Error(`document operation provider "${name}" cannot compare`)
    return provider.compare(request)
  }

  async reprocess(name: string, request: DocumentReprocessRequest) {
    const provider = this.providers.get(name)
    if (!provider?.reprocess) throw new Error(`document operation provider "${name}" cannot reprocess`)
    return provider.reprocess(request)
  }

  async status(name: string, request: DocumentStatusRequest) {
    const provider = this.providers.get(name)
    if (!provider?.status) throw new Error(`document operation provider "${name}" cannot report status`)
    return provider.status(request)
  }
}
