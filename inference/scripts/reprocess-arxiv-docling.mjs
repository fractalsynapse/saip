#!/usr/bin/env node
/**
 * Bounded arXiv knowledge-collection re-processing through the loaded pdf-docling parser (#489).
 *
 * This command runs the existing in-process ingestion service (real storage, real extension
 * registry) and stages every selected document before applying anything. It never starts Docling.
 * Dry-run writes nothing. Apply requires a comparison summary whose fidelity thresholds pass.
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, '../..')
const configPath = join(repoRoot, 'saip.yaml')

const help = `Usage: node --env-file=.env inference/scripts/reprocess-arxiv-docling.mjs [options]

Options:
  --collection <name>              Knowledge collection (default: arxiv-ml-methods)
  --run-id <id>                    Resumable run id (default: docling-v1)
  --dry-run                        Select documents and report the plan; write nothing
  --ids <id,id>                    Limit to specific document ids (or source revisions are matched too)
  --comparison <path>              Comparison summary JSON required before apply
  --thresholds <json-or-path>      JSON object or file with fidelity threshold overrides
  --min-compared-papers <n>        Default: 2
  --min-semantic-headings <n>      Default: 1
  --min-heading-gain <n>           Default: 1
  --max-page-headings <n>          Default: 0
  --min-table-blocks <n>           Default: 1
  --min-formula-blocks <n>         Default: 1
  --min-assets <n>                 Default: 1
  --min-page-markers <n>           Default: 0
  --force                          Re-stage documents already processed by pdf-docling
  --base-url <url>                 Docling URL (default: SAIP_DOCLING_BASE_URL or http://127.0.0.1:5001)
  --preset <preset>                Docling VLM preset (default: SAIP_DOCLING_VLM_PRESET or granite_docling_v2_500m)
  --max-bytes <n>                  Source size cap for re-processing (default: 104857600)
  --batch-size <n>                 Apply in resumable single-writer batches of this size
  --concurrency <n>                Concurrent staging requests inside one batch (default: 1)
  --retries <n>                    Per-document staging retries before a named failure (default: 1)
  --help                           Show this help

The command uses the existing ingestion service and real storage; it does not mutate the collection
unless every selected document stages and the comparison thresholds pass.
`

function parseArgs(argv) {
  const args = {
    collection: 'arxiv-ml-methods', runId: 'docling-v1', dryRun: false,
    ids: undefined, comparison: undefined, thresholds: undefined, force: false,
    baseUrl: process.env.SAIP_DOCLING_BASE_URL || 'http://127.0.0.1:5001',
    preset: process.env.SAIP_DOCLING_VLM_PRESET || 'granite_docling_v2_500m',
    maxBytes: Number(process.env.SAIP_DOCLING_REPROCESS_MAX_BYTES || 100 * 1024 * 1024),
    thresholdFlags: {},
  }
  const thresholdFlag = {
    '--min-compared-papers': 'minComparedPapers', '--min-semantic-headings': 'minSemanticHeadings',
    '--min-heading-gain': 'minHeadingGain', '--max-page-headings': 'maxPageHeadings',
    '--min-table-blocks': 'minTableBlocks', '--min-formula-blocks': 'minFormulaBlocks',
    '--min-assets': 'minAssets', '--min-page-markers': 'minPageMarkers',
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`)
      return argv[++i]
    }
    if (arg === '--help' || arg === '-h') { console.log(help); process.exit(0) }
    else if (arg === '--dry-run') args.dryRun = true
    else if (arg === '--force') args.force = true
    else if (arg === '--collection') args.collection = next()
    else if (arg === '--run-id') args.runId = next()
    else if (arg === '--ids') args.ids = next().split(',').map((id) => id.trim()).filter(Boolean)
    else if (arg === '--comparison') args.comparison = next()
    else if (arg === '--thresholds') args.thresholds = next()
    else if (arg === '--base-url') args.baseUrl = next()
    else if (arg === '--preset') args.preset = next()
    else if (arg === '--max-bytes') args.maxBytes = Number(next())
    else if (arg === '--batch-size') args.batchSize = Number(next())
    else if (arg === '--concurrency') args.concurrency = Number(next())
    else if (arg === '--retries') args.retries = Number(next())
    else if (thresholdFlag[arg]) args.thresholdFlags[thresholdFlag[arg]] = Number(next())
    else throw new Error(`unknown argument: ${arg}`)
  }
  args.baseUrl = args.baseUrl.replace(/\/+$/, '')
  if (!Number.isFinite(args.maxBytes) || args.maxBytes <= 0) throw new Error('invalid --max-bytes')
  for (const flag of ['batchSize', 'concurrency', 'retries']) {
    if (args[flag] !== undefined && (!Number.isFinite(args[flag]) || args[flag] < (flag === 'retries' ? 0 : 1))) throw new Error(`invalid --${flag.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())}`)
  }
  for (const [key, value] of Object.entries(args.thresholdFlags)) {
    if (!Number.isFinite(value) || value < 0) throw new Error(`invalid threshold ${key}`)
  }
  return args
}

function loadThresholds(args) {
  if (!args.thresholds) return args.thresholdFlags
  let raw
  try { raw = readFileSync(args.thresholds, 'utf8') } catch { raw = args.thresholds }
  let parsed
  try { parsed = JSON.parse(raw) } catch (error) { throw new Error(`thresholds must be a JSON object or path: ${error.message}`) }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('thresholds must be a JSON object')
  return { ...parsed, ...args.thresholdFlags }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const thresholds = loadThresholds(args)
  const comparison = args.comparison ? JSON.parse(readFileSync(args.comparison, 'utf8')) : undefined
  const { createApp } = await import('../dist/index.js')
  const { reprocessCollection, reprocessCollectionBatched } = await import('../dist/lib/collection-reprocess.js')
  const ctx = await createApp({
    configPath,
    env: {
      ...process.env,
      SAIP_PDF_PARSER: 'docling',
      SAIP_DOCLING_BASE_URL: args.baseUrl,
      SAIP_DOCLING_VLM_PRESET: args.preset,
    },
  })
  const dataDocuments = ctx.dataDocuments
  const storage = dataDocuments?.cfg?.storage
  if (!storage) throw new Error('in-process ingestion service did not expose its storage provider')
  const options = {
    storage, dataDocuments, collection: args.collection, runId: args.runId,
    dryRun: args.dryRun, onlyIds: args.ids, comparison, thresholds,
    force: args.force, max_bytes: args.maxBytes, preset: args.preset,
  }
  const result = args.batchSize
    ? await reprocessCollectionBatched({
        ...options, batchSize: args.batchSize, concurrency: args.concurrency, retries: args.retries,
      })
    : await reprocessCollection(options)
  console.log(JSON.stringify({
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
    documents: Object.fromEntries(Object.entries(result.documents).map(([id, doc]) => [id, {
      status: doc.status, parser: doc.parser, parser_version: doc.parser_version, processed_by: doc.processed_by,
      fallback: doc.fallback,
      pages: doc.pages, page_markers: doc.page_markers, assets: doc.assets?.length ?? 0,
      processed_digest: doc.processed_digest, structure_digest: doc.structure_digest, failure: doc.failure,
    }])),
  }, null, 2))
  process.exit(result.ok ? 0 : 2)
}

main().catch((error) => {
  console.error(error?.stack || String(error))
  process.exit(1)
})
