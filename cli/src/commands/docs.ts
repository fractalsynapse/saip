/**
 * saip docs — integrated entry point for document-provider comparison and guarded collection
 * re-processing capabilities (#489).
 *
 * Backends register a provider on the generic `documentOperations` Cordis service; this command
 * resolves the provider by name (or the only registered provider) and passes a structured request.
 * It never imports a document backend implementation directly.
 */
import { readFileSync } from 'node:fs'
import { resolveConfigFile, mergedShellEnv } from '@saip/shared'
import type { Context } from 'cordis'
import type { CommandSpec } from '../lib/command-registry.js'

const thresholdFlags: Record<string, string> = {
  '--min-compared-papers': 'minComparedPapers',
  '--min-semantic-headings': 'minSemanticHeadings',
  '--min-heading-gain': 'minHeadingGain',
  '--max-page-headings': 'maxPageHeadings',
  '--min-table-blocks': 'minTableBlocks',
  '--min-formula-blocks': 'minFormulaBlocks',
  '--min-assets': 'minAssets',
  '--min-page-markers': 'minPageMarkers',
}

function thresholdsFromOptions(options: Record<string, unknown>): { thresholds: Record<string, number>; raw?: string } {
  const thresholds: Record<string, number> = {}
  let raw: string | undefined
  if (options.thresholds) raw = String(options.thresholds)
  if (raw) {
    let parsed: any
    try { parsed = JSON.parse(raw) } catch {
      parsed = JSON.parse(readFileSync(raw, 'utf8'))
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('--thresholds must be a JSON object or path')
    Object.assign(thresholds, parsed)
  }
  for (const [flag, key] of Object.entries(thresholdFlags)) {
    const camel = flag.replace(/^--/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase())
    const value = options[camel]
    if (value !== undefined) thresholds[key] = Number(value)
  }
  return { thresholds, raw }
}


const toCamel = (value: string) => value.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())

/** Parse arbitrary provider flags from commander's unparsed args using the provider's descriptors. */
export function parseProviderOptions(rawArgs: string[], provider: any): Record<string, unknown> {
  const descriptors = provider.options ?? []
  const byName = new Map<string, any>()
  const byFlag = new Map<string, any>()
  for (const descriptor of descriptors) {
    byName.set(descriptor.name, descriptor)
    byFlag.set(descriptor.flag ?? String(descriptor.name).replace(/[A-Z]/g, (c: string) => `-${c.toLowerCase()}`), descriptor)
  }
  const out: Record<string, unknown> = {}
  const tokens = rawArgs.slice(1)
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (!token.startsWith('--')) throw new Error(`unexpected argument: ${token}`)
    let name = token.slice(2)
    let inline: string | undefined
    const eq = name.indexOf('=')
    if (eq >= 0) { inline = name.slice(eq + 1); name = name.slice(0, eq) }
    let negated = false
    if (name.startsWith('no-')) { negated = true; name = name.slice(3) }
    const descriptor = byFlag.get(name) ?? byName.get(toCamel(name))
    if (!descriptor) {
      const supported = descriptors.map((d: any) => `--${d.flag ?? String(d.name).replace(/[A-Z]/g, (c: string) => `-${c.toLowerCase()}`)}`).join(', ')
      throw new Error(`unknown option --${name} for provider "${provider.name}"${supported ? `; supported: ${supported}` : ''}`)
    }
    let value: unknown
    if (negated) value = false
    else if (inline !== undefined) value = inline
    else if (tokens[i + 1] !== undefined && !tokens[i + 1].startsWith('--')) { value = tokens[i + 1]; i += 1 }
    else value = true
    if (descriptor.type === 'boolean') {
      if (typeof value === 'string') {
        if (value !== 'true' && value !== 'false') throw new Error(`--${name} expects true or false`)
        value = value === 'true'
      }
      value = Boolean(value)
    } else if (descriptor.type === 'number') {
      const n = Number(value)
      if (!Number.isFinite(n)) throw new Error(`--${name} expects a number`)
      value = n
    } else {
      if (typeof value !== 'string') throw new Error(`--${name} expects a value`)
    }
    out[descriptor.name] = value
  }
  return out
}

function printReprocessResult(ui: any, result: any): void {
  const body = JSON.stringify({
    ok: result.ok, status: result.status, collection: result.collection, runId: result.runId,
    dryRun: result.dryRun, stateKey: result.stateKey, preSnapshot: result.preSnapshot,
    postSnapshot: result.postSnapshot, comparison: result.comparison ? {
      digest: result.comparison.digest, ok: result.comparison.ok, reasons: result.comparison.reasons,
    } : undefined,
    counts: {
      staged: result.stagedCount, applied: result.appliedCount, skipped: result.skippedCount,
      fallback: result.fallbackCount, resumed: result.resumedCount,
    },
    ...(result.batches !== undefined ? {
      batches: result.batches, remainingCount: result.remainingCount,
      verifiedCount: result.verifiedCount, applyLockKey: result.applyLockKey,
    } : {}),
    fallbacks: result.fallbacks,
    failures: result.failures,
    documents: Object.fromEntries(Object.entries(result.documents ?? {}).map(([id, doc]: [string, any]) => [id, {
      status: doc.status, parser: doc.parser, parser_version: doc.parser_version, processed_by: doc.processed_by,
      fallback: doc.fallback, pages: doc.pages, page_markers: doc.page_markers,
      assets: doc.assets?.length ?? 0, processed_digest: doc.processed_digest,
      structure_digest: doc.structure_digest, failure: doc.failure,
    }])),
  }, null, 2)
  ui.show({ kind: 'raw', lines: body.split('\n') })
}

async function inferenceOperations(env: Record<string, string | undefined>) {
  const configPath = resolveConfigFile('saip.yaml', { envVar: 'SAIP_CONFIG' }).path ?? 'saip.yaml'
  const { createApp } = await import('@saip/inference')
  const ctx = await createApp({ configPath, env })
  const operations = (ctx as any).documentOperations
  if (!operations) throw new Error('inference app did not expose the documentOperations service')
  return { operations }
}

const spec: CommandSpec = {
  name: 'docs',
  description: 'Compare document providers and re-process knowledge collections',
  positional: '<action>',
  positionalDescription: 'compare, bounded, check, reprocess, or providers',
  allowUnknownOptions: true,
  options: [
    { flag: '--provider <name>', description: 'Document-operation provider (default: the only registered provider)' },
    { flag: '--ids <ids>', description: 'Source revisions or document ids (comma-separated)' },
    { flag: '--out <dir>', description: 'Comparison evidence output directory' },
    { flag: '--collection <name>', description: 'Knowledge collection to re-process (required)' },
    { flag: '--run-id <id>', description: 'Resumable re-processing run id' },
    { flag: '--dry-run', description: 'Plan re-processing without writing' },
    { flag: '--comparison <path>', description: 'Comparison summary required before collection apply' },
    { flag: '--thresholds <json-or-path>', description: 'Fidelity threshold overrides' },
    { flag: '--min-compared-papers <n>', description: 'Default: 2' },
    { flag: '--min-semantic-headings <n>', description: 'Default: 1' },
    { flag: '--min-heading-gain <n>', description: 'Default: 1' },
    { flag: '--max-page-headings <n>', description: 'Default: 0' },
    { flag: '--min-table-blocks <n>', description: 'Default: 1' },
    { flag: '--min-formula-blocks <n>', description: 'Default: 1' },
    { flag: '--min-assets <n>', description: 'Default: 1' },
    { flag: '--min-page-markers <n>', description: 'Default: 0' },
    { flag: '--force', description: 'Re-stage documents already processed by the selected provider' },
    { flag: '--max-bytes <n>', description: 'Source size cap for re-processing' },
    { flag: '--batch-size <n>', description: 'Apply in resumable single-writer batches' },
    { flag: '--concurrency <n>', description: 'Concurrent staging requests inside a batch' },
    { flag: '--retries <n>', description: 'Per-document staging retries' },
  ],
  action: async (ctx: Context, options: Record<string, unknown>, positional?: string[], rawArgs?: string[]) => {
    const ui = (ctx as any).ui
    const action = positional?.[0]
    if (!action || !['compare', 'bounded', 'check', 'reprocess', 'providers'].includes(action)) {
      ui?.show({ kind: 'raw', lines: ['Usage: saip docs <compare|bounded|check|reprocess|providers> [options]'] })
      return
    }
    const env: Record<string, string | undefined> = mergedShellEnv()
    for (const [key, value] of Object.entries(env)) {
      if (value !== undefined && process.env[key] === undefined) process.env[key] = value
    }
    const { operations } = await inferenceOperations(env)
    if (action === 'providers') {
      const providers = operations.listProviders()
      ui?.show({ kind: 'raw', lines: providers.length
        ? providers.flatMap((provider: any) => [
            `${provider.name}${provider.description ? ` — ${provider.description}` : ''} (${provider.capabilities.join(', ')})`,
            ...(provider.options?.length ? [`  options: ${provider.options.map((option: any) => `--${option.flag ?? String(option.name).replace(/[A-Z]/g, (c: string) => `-${c.toLowerCase()}`)} <${option.type}>`).join(', ')}`] : []),
          ])
        : ['no document-operation providers registered'] })
      return
    }
    const providers = operations.listProviders()
    const configuredProvider = operations.defaultProvider?.()
    const providerName = options.provider
      ? String(options.provider)
      : (configuredProvider ?? (providers.length === 1 ? providers[0].name : undefined))
    if (!providerName) {
      throw new Error(providers.length === 0
        ? 'no document-operation providers registered'
        : `multiple document-operation providers registered (${providers.map((provider: any) => provider.name).join(', ')}); pass --provider`)
    }
    const provider = operations.getProvider(providerName)
    if (!provider) throw new Error(`document-operation provider "${providerName}" is not registered`)
    const providerOptions = parseProviderOptions(rawArgs ?? [], provider)
    if (action === 'compare' || action === 'bounded' || action === 'check') {
      const code = await operations.compare(providerName, {
        ids: options.ids ? String(options.ids).split(',').map((id) => id.trim()).filter(Boolean) : undefined,
        out: options.out ? String(options.out) : undefined,
        check: action === 'check',
        bounded: action === 'bounded',
        providerOptions,
      })
      process.exitCode = Number(code) || 0
      return
    }


    const defaults = operations.defaultsForOperations?.() ?? {}
    const comparisonPath = options.comparison ?? defaults.comparison
    const comparison = comparisonPath ? JSON.parse(readFileSync(String(comparisonPath), 'utf8')) : undefined
    const { thresholds } = thresholdsFromOptions(options)
    const mergedThresholds = { ...(defaults.thresholds && typeof defaults.thresholds === 'object' ? defaults.thresholds : {}), ...thresholds }
    const batchSize = options.batchSize !== undefined ? Number(options.batchSize) : (defaults.batchSize !== undefined ? Number(defaults.batchSize) : undefined)
    if (!options.collection) throw new Error('--collection is required for reprocess')
    const request = {
      collection: String(options.collection),
      runId: options.runId ? String(options.runId) : (defaults.runId ? String(defaults.runId) : undefined),
      dryRun: options.dryRun !== undefined ? Boolean(options.dryRun) : Boolean(defaults.dryRun),
      onlyIds: options.ids ? String(options.ids).split(',').map((id) => id.trim()).filter(Boolean) : undefined,
      comparison,
      thresholds: mergedThresholds,
      force: options.force !== undefined ? Boolean(options.force) : Boolean(defaults.force),
      max_bytes: options.maxBytes !== undefined ? Number(options.maxBytes) : (defaults.maxBytes !== undefined ? Number(defaults.maxBytes) : undefined),
      batchSize,
      concurrency: options.concurrency !== undefined ? Number(options.concurrency) : (defaults.concurrency !== undefined ? Number(defaults.concurrency) : undefined),
      retries: options.retries !== undefined ? Number(options.retries) : (defaults.retries !== undefined ? Number(defaults.retries) : undefined),
      providerOptions,
    }
    const result = await operations.reprocess(providerName, request)
    printReprocessResult(ui, result)
    process.exitCode = result.ok ? 0 : 2
  },
}

function createDocsPlugin() {
  return {
    name: 'docsCommand',
    inject: ['commandRegistry'] as const,
    apply(ctx: Context) {
      ctx.commandRegistry!.register(spec)
    },
  }
}

export default createDocsPlugin()
