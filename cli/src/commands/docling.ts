/**
 * saip docling — integrated entry point for the Docling comparison and guarded collection
 * re-processing capabilities (#489).
 *
 * The durable logic lives in the inference package and is exposed through the
 * `DoclingOperationsService` Cordis service; this command is only the CLI surface. It composes an
 * in-process inference app so the operation uses the same config, storage and extension wiring as
 * the gateway instead of a bespoke Node script.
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

function compareArgv(options: Record<string, unknown>, forced?: 'bounded' | 'check'): string[] {
  const argv: string[] = []
  const add = (flag: string, value: unknown) => {
    if (value !== undefined && value !== null && value !== false && value !== '') argv.push(flag, String(value))
  }
  add('--ids', options.ids)
  add('--out', options.out)
  add('--gateway', options.gateway)
  add('--base-url', options.baseUrl)
  add('--preset', options.preset)
  add('--min-available-mb', options.minAvailableMb)
  add('--min-free-vram-mb', options.minFreeVramMb)
  add('--bounded-mem-limit-mb', options.boundedMemLimitMb)
  add('--timeout-ms', options.timeoutMs)
  add('--warmup-timeout-ms', options.warmupTimeoutMs)
  add('--bounded-threads', options.boundedThreads)
  add('--bounded-cpus', options.boundedCpus)
  if (options.check || forced === 'check') argv.push('--check')
  if (options.start) argv.push('--start')
  if (options.bounded || forced === 'bounded') argv.push('--bounded')
  return argv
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

async function inferenceOperations(options: Record<string, unknown>, env: Record<string, string | undefined>) {
  const configPath = resolveConfigFile('saip.yaml', { envVar: 'SAIP_CONFIG' }).path ?? 'saip.yaml'
  const baseUrl = String(options.baseUrl ?? env.SAIP_DOCLING_BASE_URL ?? 'http://127.0.0.1:5001').replace(/\/+$/, '')
  const preset = String(options.preset ?? env.SAIP_DOCLING_VLM_PRESET ?? 'granite_docling_v2_500m')
  const { createApp } = await import('@saip/inference')
  const ctx = await createApp({
    configPath,
    env: {
      ...env,
      SAIP_PDF_PARSER: 'docling',
      SAIP_DOCLING_BASE_URL: baseUrl,
      SAIP_DOCLING_VLM_PRESET: preset,
    },
  })
  const operations = (ctx as any).doclingOperations
  if (!operations) throw new Error('inference app did not expose the doclingOperations service')
  return { operations, baseUrl, preset }
}

const spec: CommandSpec = {
  name: 'docling',
  description: 'Compare and re-process documents with the integrated Docling V2 service',
  positional: '<action>',
  positionalDescription: 'compare, bounded, check, or reprocess',
  options: [
    { flag: '--ids <ids>', description: 'Compare revisions or re-process document ids (comma-separated)' },
    { flag: '--out <dir>', description: 'Comparison output directory' },
    { flag: '--gateway <url>', description: 'Live inference gateway URL for source metadata' },
    { flag: '--base-url <url>', description: 'Docling service URL' },
    { flag: '--preset <preset>', description: 'Docling VLM preset (default: granite_docling_v2_500m)' },
    { flag: '--min-available-mb <mb>', description: 'Required free RAM before live work' },
    { flag: '--min-free-vram-mb <mb>', description: 'Required free VRAM before live work' },
    { flag: '--check', description: 'Run the headroom preflight only' },
    { flag: '--start', description: 'Start the pinned Docling profile after preflight passes' },
    { flag: '--bounded', description: 'Run the bounded single-paper diagnostic trial' },
    { flag: '--bounded-mem-limit-mb <mb>', description: 'Override the bounded memory cap' },
    { flag: '--timeout-ms <ms>', description: 'Parser/warm-up timeout override' },
    { flag: '--warmup-timeout-ms <ms>', description: 'Bounded model warm-up timeout' },
    { flag: '--bounded-threads <n>', description: 'Bounded intra-op threads' },
    { flag: '--bounded-cpus <n>', description: 'Bounded CPU quota' },
    { flag: '--collection <name>', description: 'Knowledge collection for reprocess (default: arxiv-ml-methods)' },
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
    { flag: '--force', description: 'Re-stage documents already processed by Docling' },
    { flag: '--max-bytes <n>', description: 'Source size cap for re-processing' },
    { flag: '--batch-size <n>', description: 'Apply in resumable single-writer batches' },
    { flag: '--concurrency <n>', description: 'Concurrent staging requests inside a batch' },
    { flag: '--retries <n>', description: 'Per-document staging retries' },
  ],
  action: async (ctx: Context, options: Record<string, unknown>, positional?: string[]) => {
    const ui = (ctx as any).ui
    const action = positional?.[0]
    if (!action || !['compare', 'bounded', 'check', 'reprocess'].includes(action)) {
      ui?.show({ kind: 'raw', lines: ['Usage: saip docling <compare|bounded|check|reprocess> [options]'] })
      return
    }
    const env: Record<string, string | undefined> = mergedShellEnv()
    for (const [key, value] of Object.entries(env)) {
      if (value !== undefined && process.env[key] === undefined) process.env[key] = value
    }
    const { operations, baseUrl, preset } = await inferenceOperations(options, env)
    if (action === 'compare' || action === 'bounded' || action === 'check') {
      const code = await operations.compare(compareArgv(options, action === 'bounded' ? 'bounded' : action === 'check' ? 'check' : undefined))
      process.exitCode = Number(code) || 0
      return
    }

    const comparison = options.comparison ? JSON.parse(readFileSync(String(options.comparison), 'utf8')) : undefined
    const { thresholds } = thresholdsFromOptions(options)
    const batchSize = options.batchSize === undefined ? undefined : Number(options.batchSize)
    const shared = {
      collection: String(options.collection ?? 'arxiv-ml-methods'),
      runId: options.runId ? String(options.runId) : undefined,
      dryRun: Boolean(options.dryRun),
      onlyIds: options.ids ? String(options.ids).split(',').map((id) => id.trim()).filter(Boolean) : undefined,
      comparison,
      thresholds,
      force: Boolean(options.force),
      max_bytes: options.maxBytes === undefined ? undefined : Number(options.maxBytes),
      preset,
    }
    const result = batchSize
      ? await operations.reprocessBatched({
          ...shared, batchSize,
          concurrency: options.concurrency === undefined ? undefined : Number(options.concurrency),
          retries: options.retries === undefined ? undefined : Number(options.retries),
        })
      : await operations.reprocess(shared)
    printReprocessResult(ui, result)
    process.exitCode = result.ok ? 0 : 2
  },
}

function createDoclingPlugin() {
  return {
    name: 'doclingCommand',
    inject: ['commandRegistry'] as const,
    apply(ctx: Context) {
      ctx.commandRegistry!.register(spec)
    },
  }
}

export default createDoclingPlugin()
