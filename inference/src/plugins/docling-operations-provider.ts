/**
 * Docling provider for the generic `documentOperations` service (#489).
 *
 * Everything Docling-specific — comparison harness, service URL/preset env, guarded/batched
 * collection re-processing — stays behind this plugin. The CLI only knows the provider name.
 */
import type { Context } from 'cordis'
import type { StorageProvider } from '../lib/backends.js'
import type {
  DocumentCompareRequest,
  DocumentOperationsProvider,
  DocumentReprocessRequest,
} from '../lib/document-operations-contracts.js'
import { runDoclingCompare } from '../lib/docling-compare.js'
import { readReprocessStatus, reprocessCollection, reprocessCollectionBatched } from '../lib/collection-reprocess.js'

export interface DoclingOperationsProviderConfig {
  storage: StorageProvider
  configPath: string
  env: Record<string, string | undefined>
  options?: Record<string, unknown>
}

/** Translate the generic compare request plus provider options into Docling harness arguments. */
function compareArgv(request: DocumentCompareRequest): string[] {
  const o = request.providerOptions ?? {}
  const argv: string[] = []
  const add = (flag: string, value: unknown) => {
    if (value !== undefined && value !== null && value !== false && value !== '') argv.push(flag, String(value))
  }
  if (request.ids?.length) add('--ids', request.ids.join(','))
  add('--out', request.out ?? o.out)
  add('--gateway', o.gateway)
  add('--base-url', o.baseUrl)
  add('--preset', o.preset)
  add('--min-available-mb', o.minAvailableMb)
  add('--min-free-vram-mb', o.minFreeVramMb)
  add('--bounded-mem-limit-mb', o.boundedMemLimitMb)
  add('--timeout-ms', o.timeoutMs)
  add('--warmup-timeout-ms', o.warmupTimeoutMs)
  add('--bounded-threads', o.boundedThreads)
  add('--bounded-cpus', o.boundedCpus)
  if (request.check || o.check) argv.push('--check')
  if (o.start) argv.push('--start')
  if (request.bounded || o.bounded) argv.push('--bounded')
  return argv
}

async function reprocessWithDocling(
  cfg: DoclingOperationsProviderConfig,
  request: DocumentReprocessRequest,
) {
  const { providerOptions = {}, ...rest } = request
  const mergedOptions = { ...(cfg.options ?? {}), ...providerOptions }
  const { createApp } = await import('../index.js')
  const env = {
    ...cfg.env,
    ...process.env,
    SAIP_PDF_PARSER: 'docling',
    SAIP_DOCLING_BASE_URL: String(mergedOptions.baseUrl ?? cfg.env.SAIP_DOCLING_BASE_URL ?? 'http://127.0.0.1:5001'),
    SAIP_DOCLING_VLM_PRESET: String(mergedOptions.preset ?? cfg.env.SAIP_DOCLING_VLM_PRESET ?? 'granite_docling_v2_500m'),
    ...(mergedOptions.timeoutMs !== undefined ? { SAIP_DOCLING_TIMEOUT_MS: String(mergedOptions.timeoutMs) } : {}),
  }
  const app = await createApp({ configPath: cfg.configPath, storage: cfg.storage, env })
  const dataDocuments = (app as any).dataDocuments
  if (!dataDocuments) throw new Error('Docling provider could not compose the ingestion service')
  const options = { ...rest, storage: cfg.storage, dataDocuments }
  return options.batchSize
    ? reprocessCollectionBatched(options)
    : reprocessCollection(options)
}

export const doclingOperationsProvider = {
  name: 'doclingOperationsProvider',
  inject: ['documentOperations'] as const,
  apply(ctx: Context, config: DoclingOperationsProviderConfig) {
    const registered: DocumentOperationsProvider = {
      name: 'docling',
      description: 'Granite Docling V2 via the resource-isolated Docling service (PDF.js remains the fallback)',
      options: [
        { name: 'baseUrl', flag: 'base-url', type: 'string', description: 'Docling service base URL' },
        { name: 'preset', type: 'string', description: 'Docling VLM preset' },
        { name: 'start', type: 'boolean', description: 'Start the pinned provider service after preflight' },
        { name: 'check', type: 'boolean', description: 'Run the preflight/check only' },
        { name: 'gateway', type: 'string', description: 'Live inference gateway URL for source metadata' },
        { name: 'minAvailableMb', type: 'number', description: 'Required free RAM before live work' },
        { name: 'minFreeVramMb', type: 'number', description: 'Required free VRAM before live work' },
        { name: 'boundedMemLimitMb', type: 'number', description: 'Bounded-mode memory cap' },
        { name: 'timeoutMs', type: 'number', description: 'Comparison/parser timeout in milliseconds' },
        { name: 'warmupTimeoutMs', type: 'number', description: 'Model warm-up timeout in milliseconds' },
        { name: 'boundedThreads', type: 'number', description: 'Bounded-mode intra-op threads' },
        { name: 'boundedCpus', type: 'number', description: 'Bounded-mode CPU quota' },
      ],
      compare: (request) => runDoclingCompare(compareArgv({
        ...request,
        providerOptions: { ...(config.options ?? {}), ...(request.providerOptions ?? {}) },
      })),
      reprocess: (request) => reprocessWithDocling(config, request),
      status: (request) => readReprocessStatus(config.storage, request.collection, request.runId),
    }
    ctx.documentOperations!.register(registered)
  },
}

export default doclingOperationsProvider
