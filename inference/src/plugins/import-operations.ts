/**
 * `importOperations` Cordis registry for collection import providers (#489).
 */
import { Service } from 'cordis'
import type { ImportProvider, ImportRequest, ImportResult } from '../lib/import-operations-contracts.js'

declare module 'cordis' {
  interface Context {
    importOperations?: ImportOperationsService
  }
}

export class ImportOperationsService extends Service {
  static readonly provide = 'importOperations'
  private readonly providers = new Map<string, ImportProvider>()

  constructor(ctx: any) {
    super(ctx, 'importOperations')
  }

  register(provider: ImportProvider): void {
    if (!provider?.name) throw new Error('import provider requires a name')
    if (this.providers.has(provider.name)) throw new Error(`import provider "${provider.name}" is already registered`)
    this.providers.set(provider.name, provider)
  }

  getProvider(name: string): ImportProvider | undefined {
    return this.providers.get(name)
  }

  listProviders(): Array<{ name: string; description?: string; options: NonNullable<ImportProvider['options']> }> {
    return [...this.providers.values()].map((provider) => ({
      name: provider.name,
      description: provider.description,
      options: provider.options ?? [],
    }))
  }

  async run(name: string, request: ImportRequest): Promise<ImportResult> {
    const provider = this.providers.get(name)
    if (!provider) throw new Error(`import provider "${name}" is not registered`)
    return provider.import(request)
  }
}
