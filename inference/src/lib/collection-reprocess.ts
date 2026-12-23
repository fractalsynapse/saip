/**
 * Bounded, resumable re-processing of a knowledge collection through an existing ingestion service
 * (#489).
 *
 * Work is staged under `reprocess/<collection>/runs/<runId>/...`; the live knowledge index, document
 * artifacts and collection snapshot are touched only after every selected document has staged
 * successfully and the supplied comparison summary passes the configured fidelity thresholds.
 * Apply writes are rolled back on failure, so a failed or partial run leaves the collection as it
 * was.
 */
import { createHash } from 'node:crypto'
import {
  dirtyCollectionKey,
  knowledgeCollectionInputDigest,
  markCollectionDirty,
  readCollectionInputSnapshot,
  updateCollectionInputSnapshot,
  type StorageProvider,
} from '@saip/shared'
import type { ReprocessIngestionService } from './reprocess-types.js'

export interface FidelityThresholds {
  minComparedPapers: number
  minSemanticHeadings: number
  minHeadingGain: number
  maxPageHeadings: number
  minTableBlocks: number
  minFormulaBlocks: number
  minAssets: number
  minPageMarkers: number
}

export const DEFAULT_FIDELITY_THRESHOLDS: FidelityThresholds = {
  minComparedPapers: 2,
  minSemanticHeadings: 1,
  minHeadingGain: 1,
  maxPageHeadings: 0,
  minTableBlocks: 1,
  minFormulaBlocks: 1,
  minAssets: 1,
  minPageMarkers: 0,
}

export interface ReprocessOptions {
  storage: StorageProvider
  dataDocuments: ReprocessIngestionService
  collection: string
  runId?: string
  dryRun?: boolean
  comparison?: unknown
  thresholds?: Partial<FidelityThresholds>
  force?: boolean
  expectedProcessor?: string
  max_bytes?: number
  parserVersion?: string
  preset?: string
  onlyIds?: string[]
  /** Cooperative interruption signal for a running batched writer (used by tests and graceful shutdown). */
  signal?: AbortSignal
  now?: () => Date
}

export interface ReprocessDocumentState {
  id: string
  source: string
  source_revision?: string
  source_hash?: string
  status: 'staged' | 'skipped' | 'failed' | 'applied'
  /** The parser outcome reached by this document: Docling output or a retained PDF.js fallback/failure. */
  outcome?: 'docling' | 'pdfjs'
  parser?: string
  formatter?: string
  parser_version?: string
  preset?: string
  processed_by?: string
  pages?: number
  page_markers?: number
  assets?: Array<{ key: string; mime: string; size_bytes: number; sha256: string; alt?: string; source?: string }>
  processed_digest?: string
  structure_digest?: string
  staged?: { processed_key: string; structure_key: string; manifest_key: string; asset_keys: string[] }
  previous_processed_by?: string
  /** Existing PDF.js fallback provenance; such documents are never treated as Docling-processed. */
  fallback?: ReprocessFallbackSummary
  /** Set only when this document was verified as non-fallback Docling output. */
  verified?: boolean
  failure?: { code: string; message: string }
  updated_at: string
  applied_at?: string
}

export interface ReprocessFallbackSummary {
  id: string
  used: true
  reason: string
  parser?: string
  formatter?: string
  docling_task_id?: string
  docling_error_code?: string
}

export interface ReprocessActiveDocument {
  id: string
  source?: string
  started_at: string
  phase: 'staging' | 'applying'
}

export interface ReprocessLastCompleted {
  id: string
  outcome: 'docling' | 'pdfjs'
  status: 'staged' | 'failed' | 'skipped' | 'applied'
  at: string
}

export interface ReprocessRunState {
  run_id: string
  collection: string
  parser: string
  parser_version: string
  preset: string
  status: 'staging' | 'staged' | 'threshold_refused' | 'failed' | 'applying' | 'partial' | 'applied' | 'completed_with_failures'
  started_at: string
  updated_at: string
  thresholds: FidelityThresholds
  comparison?: { digest: string; ok: boolean; reasons: string[]; checks: Array<{ paper: string; check: string; expected: string; actual: string; ok: boolean }> }
  pre_snapshot: { id?: string; digest: string; captured_at: string }
  post_snapshot?: { id?: string; digest: string; changed: boolean; captured_at: string }
  documents: Record<string, ReprocessDocumentState>
  fallbacks?: ReprocessFallbackSummary[]
  failures: Array<{ id?: string; code: string; message: string; at: string }>
  /** Documents currently being converted/applied; persisted so a status readout shows live work. */
  active?: ReprocessActiveDocument[]
  /** Last document that reached a terminal per-document outcome in this run. */
  last_completed?: ReprocessLastCompleted
  applied_at?: string
}

export interface ReprocessResult {
  ok: boolean
  status: ReprocessRunState['status'] | 'dry_run' | 'applied_noop'
  collection: string
  runId: string
  dryRun: boolean
  stateKey: string
  preSnapshot: ReprocessRunState['pre_snapshot']
  postSnapshot?: ReprocessRunState['post_snapshot']
  comparison?: ReprocessRunState['comparison']
  thresholds: FidelityThresholds
  documents: Record<string, ReprocessDocumentState>
  failures: ReprocessRunState['failures']
  stagedCount: number
  appliedCount: number
  skippedCount: number
  fallbackCount: number
  fallbacks: ReprocessFallbackSummary[]
  resumedCount: number
}

export interface BatchedReprocessOptions extends ReprocessOptions {
  /** Documents staged and committed per single-writer apply batch. */
  batchSize?: number
  /** Maximum concurrent staging requests inside one batch. */
  concurrency?: number
  /** Retries per document before a named failure is recorded. */
  retries?: number
  /** Backoff between per-document staging retries, in milliseconds. */
  retryDelayMs?: number
}

export interface BatchedReprocessResult extends ReprocessResult {
  batches: number
  remainingCount: number
  verifiedCount: number
  applyLockKey: string
}

export class ReprocessError extends Error {
  constructor(public code: string, message: string) {
    super(message)
    this.name = 'ReprocessError'
  }
}

const sha256 = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex')
const safe = (value: string): string => String(value).replace(/[^A-Za-z0-9._-]+/g, '_') || 'document'

function entryFallback(entry: any, id: string): ReprocessFallbackSummary | undefined {
  const fallback = entry?.fallback
  if (!fallback || fallback.used !== true) return undefined
  return {
    id,
    used: true,
    reason: String(fallback.reason ?? 'unknown'),
    ...(typeof fallback.parser === 'string' ? { parser: fallback.parser } : {}),
    ...(typeof fallback.formatter === 'string' ? { formatter: fallback.formatter } : {}),
    ...(typeof fallback.docling_task_id === 'string' ? { docling_task_id: fallback.docling_task_id } : {}),
    ...(typeof fallback.docling_error?.code === 'string' ? { docling_error_code: fallback.docling_error.code } : {}),
  }
}

function stateKey(collection: string, runId: string): string {
  return `reprocess/${collection}/runs/${runId}/state.json`
}

function stagedRoot(collection: string, runId: string, id: string): string {
  return `reprocess/${collection}/runs/${runId}/staged/${id}`
}

function normalizeThresholds(input?: Partial<FidelityThresholds>): FidelityThresholds {
  const thresholds = { ...DEFAULT_FIDELITY_THRESHOLDS, ...(input ?? {}) }
  for (const [key, value] of Object.entries(thresholds)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new ReprocessError('invalid_thresholds', `fidelity threshold ${key} must be a non-negative finite number`)
    }
  }
  return thresholds
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

const metricOf = (paper: any, mode: 'pdfjs' | 'docling'): any => {
  const value = paper?.captures?.[mode]?.metric ?? paper?.captures?.[mode] ?? paper?.[mode]?.metric ?? paper?.[mode]
  return value && typeof value === 'object' ? value : undefined
}

export function evaluateComparisonSummary(
  summary: unknown,
  thresholdsInput?: Partial<FidelityThresholds>,
): { digest: string; ok: boolean; reasons: string[]; checks: Array<{ paper: string; check: string; expected: string; actual: string; ok: boolean }> } {
  const thresholds = normalizeThresholds(thresholdsInput)
  const digest = sha256(canonicalJson(summary))
  const checks: Array<{ paper: string; check: string; expected: string; actual: string; ok: boolean }> = []
  const reasons: string[] = []
  if ((summary as any)?.bounded === true || (summary as any)?.fullComparison === false) {
    return { digest, ok: false, reasons: ['bounded_trial_not_full_comparison'], checks }
  }
  const papers = (summary as any)?.papers
  if (!Array.isArray(papers) || papers.length === 0) {
    return { digest, ok: false, reasons: ['comparison_summary_has_no_papers'], checks }
  }
  if (papers.length < thresholds.minComparedPapers) {
    reasons.push(`compared_papers ${papers.length} < min ${thresholds.minComparedPapers}`)
  }
  for (const paper of papers) {
    const label = String(paper?.sourceRevision ?? paper?.source_revision ?? paper?.id ?? 'paper')
    const doclingCapture = paper?.captures?.docling
    if (
      doclingCapture?.fallbackUsed === true
      || doclingCapture?.fallback?.used === true
      || (typeof doclingCapture?.processedBy === 'string'
        && doclingCapture.processedBy.length > 0
        && !doclingCapture.processedBy.startsWith('pdf-docling-processor'))
    ) {
      reasons.push(`${label}: docling capture is a PDF.js fallback, not Docling output`)
      continue
    }
    const pdfjs = metricOf(paper, 'pdfjs')
    const docling = metricOf(paper, 'docling')
    if (!docling) {
      reasons.push(`${label}: missing docling metrics`)
      continue
    }
    const add = (check: string, expected: string, actual: string, ok: boolean) => {
      checks.push({ paper: label, check, expected, actual, ok })
      if (!ok) reasons.push(`${label}: ${check} expected ${expected}, got ${actual}`)
    }
    const semanticHeadings = Number(docling.semanticHeadings ?? 0)
    const pageHeadings = Number(docling.pageHeadings ?? 0)
    const tableBlocks = Number(docling.tableBlocks ?? 0)
    const formulaBlocks = Number(docling.formulaBlocks ?? 0)
    const pageMarkers = Number(docling.pageMarkers ?? 0)
    const assets = Number(docling.assets ?? 0)
    add('semantic_headings >= min', `>= ${thresholds.minSemanticHeadings}`, String(semanticHeadings), semanticHeadings >= thresholds.minSemanticHeadings)
    if (pdfjs) {
      const gain = semanticHeadings - Number(pdfjs.semanticHeadings ?? 0)
      add('heading_gain >= min', `>= ${thresholds.minHeadingGain}`, String(gain), gain >= thresholds.minHeadingGain)
    } else if (thresholds.minHeadingGain > 0) {
      add('heading_gain >= min', `>= ${thresholds.minHeadingGain}`, 'missing pdfjs baseline', false)
    }
    add('page_headings <= max', `<= ${thresholds.maxPageHeadings}`, String(pageHeadings), pageHeadings <= thresholds.maxPageHeadings)
    add('table_blocks >= min', `>= ${thresholds.minTableBlocks}`, String(tableBlocks), tableBlocks >= thresholds.minTableBlocks)
    add('formula_blocks >= min', `>= ${thresholds.minFormulaBlocks}`, String(formulaBlocks), formulaBlocks >= thresholds.minFormulaBlocks)
    add('assets >= min', `>= ${thresholds.minAssets}`, String(assets), assets >= thresholds.minAssets)
    add('page_markers >= min', `>= ${thresholds.minPageMarkers}`, String(pageMarkers), pageMarkers >= thresholds.minPageMarkers)
  }
  return { digest, ok: reasons.length === 0, reasons, checks }
}

async function readIndex(storage: StorageProvider): Promise<{ documents: Record<string, any> }> {
  const raw = await storage.get('knowledge/_index.json')
  if (!raw) return { documents: {} }
  try {
    const parsed = JSON.parse(raw)
    return { documents: parsed?.documents && typeof parsed.documents === 'object' ? parsed.documents : {} }
  } catch {
    throw new ReprocessError('invalid_index', 'knowledge/_index.json is not valid JSON')
  }
}

async function selectDocuments(
  storage: StorageProvider,
  collection: string,
  onlyIds?: string[],
): Promise<{ selected: Array<{ id: string; entry: Record<string, any> }>; failures: Array<{ id?: string; code: string; message: string; at: string }> }> {
  const manifestRaw = await storage.get(`collections/${collection}/manifest.json`)
  if (!manifestRaw) throw new ReprocessError('collection_not_found', `collection "${collection}" has no materialized manifest`)
  let manifest: any
  try { manifest = JSON.parse(manifestRaw) } catch { throw new ReprocessError('invalid_manifest', `collection "${collection}" manifest is not valid JSON`) }
  const members: string[] = Array.isArray(manifest.members) ? manifest.members.filter((id: unknown): id is string => typeof id === 'string') : []
  const index = await readIndex(storage)
  const now = new Date().toISOString()
  const selected: Array<{ id: string; entry: Record<string, any> }> = []
  const failures: Array<{ id?: string; code: string; message: string; at: string }> = []
  const allowed = onlyIds?.length ? new Set(onlyIds) : undefined
  for (const id of members) {
    const entry = index.documents[id]
    if (allowed && !allowed.has(id) && !(entry?.source_revision && allowed.has(entry.source_revision))) continue
    if (!entry) {
      failures.push({ id, code: 'document_missing_from_index', message: `collection member ${id} has no knowledge index entry`, at: now })
      continue
    }
    const isPdf = entry.ext === '.pdf' || String(entry.source ?? '').toLowerCase().endsWith('.pdf') || String(entry.source_key ?? '').toLowerCase().endsWith('.pdf')
    if (!isPdf) {
      failures.push({ id, code: 'not_a_pdf', message: `collection member ${id} is not a PDF document`, at: now })
      continue
    }
    selected.push({ id, entry })
  }
  return { selected, failures }
}

async function loadState(storage: StorageProvider, collection: string, runId: string): Promise<ReprocessRunState | undefined> {
  const raw = await storage.get(stateKey(collection, runId))
  if (!raw) return undefined
  try {
    const state = JSON.parse(raw) as ReprocessRunState
    if (state.collection !== collection || state.run_id !== runId || !state.documents) {
      throw new Error('state does not match this collection/run')
    }
    return state
  } catch (error) {
    throw new ReprocessError('invalid_run_state', `cannot read run state: ${(error as Error).message}`)
  }
}

async function writeState(storage: StorageProvider, collection: string, state: ReprocessRunState): Promise<void> {
  state.updated_at = new Date().toISOString()
  await storage.put(stateKey(collection, state.run_id), JSON.stringify(state, null, 2))
}

async function stagedFilesPresent(storage: StorageProvider, doc: ReprocessDocumentState): Promise<boolean> {
  if (!doc.staged) return false
  return await storage.exists(doc.staged.processed_key)
    && await storage.exists(doc.staged.structure_key)
    && await storage.exists(doc.staged.manifest_key)
}

export interface ReprocessStatus {
  collection: string
  run_id: string | null
  status: ReprocessRunState['status'] | 'no_run'
  started_at: string | null
  updated_at: string | null
  lock_held: boolean
  total: number
  /** Live collection members whose processed_by is a pdf-docling parser pipeline. */
  migrated: number
  /** Live collection members still on PDF.js. */
  pdfjs: number
  /** Distinct members with a recorded named failure in the run state. */
  failed: number
  staged: number
  applied: number
  skipped: number
  pending: number
  current: ReprocessActiveDocument | null
  active: ReprocessActiveDocument[]
  last_completed: ReprocessLastCompleted | null
  failures: ReprocessRunState['failures']
}

/** Read-only progress/status projection over the live collection and the latest/labelled run state. */
export async function readReprocessStatus(
  storage: StorageProvider,
  collection: string,
  runId?: string,
): Promise<ReprocessStatus> {
  const collectionManifestRaw = await storage.get(`collections/${collection}/manifest.json`)
  const collectionManifest = collectionManifestRaw ? JSON.parse(collectionManifestRaw) : {}
  const members: string[] = Array.isArray(collectionManifest.members) ? collectionManifest.members : []
  const index = await readIndex(storage)
  let state: ReprocessRunState | undefined
  if (runId) {
    state = await loadState(storage, collection, runId)
  } else {
    const keys = (await storage.list(`reprocess/${collection}/runs/`)).filter((key) => key.endsWith('/state.json'))
    let newest = ''
    for (const key of keys) {
      try {
        const raw = await storage.get(key)
        if (!raw) continue
        const candidate = JSON.parse(raw) as ReprocessRunState
        if (!candidate?.documents || candidate.collection !== collection) continue
        if (!state || String(candidate.updated_at ?? '') > newest) {
          state = candidate
          newest = String(candidate.updated_at ?? '')
        }
      } catch {
        // A corrupt historical run must not hide the live collection counts.
      }
    }
  }
  const states = Object.values(state?.documents ?? {})
  const migrated = members.filter((id) => String(index.documents[id]?.processed_by ?? '').startsWith('pdf-docling-processor')).length
  const pdfjs = members.filter((id) => {
    const processor = String(index.documents[id]?.processed_by ?? '')
    return !processor.startsWith('pdf-docling-processor') && /pdf-processor|pdfjs/i.test(processor)
  }).length
  const failedIds = new Set<string>()
  for (const failure of state?.failures ?? []) if (failure.id) failedIds.add(failure.id)
  for (const [id, doc] of Object.entries(state?.documents ?? {})) {
    if (doc.status === 'failed' && doc.failure) failedIds.add(id)
  }
  const staged = states.filter((doc) => doc.status === 'staged').length
  const applied = states.filter((doc) => doc.status === 'applied').length
  const skipped = states.filter((doc) => doc.status === 'skipped').length
  const failedDocuments = states.filter((doc) => doc.status === 'failed').length
  const pending = Math.max(0, members.length - (staged + applied + skipped + failedDocuments))
  return {
    collection,
    run_id: state?.run_id ?? runId ?? null,
    status: state?.status ?? 'no_run',
    started_at: state?.started_at ?? null,
    updated_at: state?.updated_at ?? null,
    lock_held: await storage.exists(`reprocess/${collection}/apply.lock.json`),
    total: members.length,
    migrated,
    pdfjs,
    failed: failedIds.size,
    staged,
    applied,
    skipped,
    pending,
    current: state?.active?.[0] ?? null,
    active: state?.active ?? [],
    last_completed: state?.last_completed ?? null,
    failures: state?.failures ?? [],
  }
}

/**
 * Re-process a knowledge collection into a staged run and, only when every selected document and the
 * comparison thresholds pass, apply the staged artifacts. Returns a structured result; never
 * mutates the collection for a refused, dry-run or partially failed invocation.
 */
export async function reprocessCollection(options: ReprocessOptions): Promise<ReprocessResult> {
  const collection = options.collection
  const runId = options.runId ?? 'docling-v1'
  const thresholds = normalizeThresholds(options.thresholds)
  const dryRun = options.dryRun === true
  const expectedProcessor = options.expectedProcessor ?? 'pdf-docling-processor'
  const parserVersion = options.parserVersion ?? process.env.SAIP_DOCLING_SERVICE_VERSION ?? 'docling-serve-cpu:v1.43.0'
  const preset = options.preset ?? process.env.SAIP_DOCLING_VLM_PRESET ?? 'granite_docling_v2_500m'
  const now = options.now ?? (() => new Date())
  const storage = options.storage
  const key = stateKey(collection, runId)

  const selection = await selectDocuments(storage, collection, options.onlyIds)
  const selectionFallbacks = selection.selected.flatMap(({ id, entry }) => {
    const fallback = entryFallback(entry, id)
    return fallback ? [fallback] : []
  })
  const preSnapshotRow = await readCollectionInputSnapshot(storage, collection)
  const preSnapshot = {
    ...(preSnapshotRow?.id ? { id: preSnapshotRow.id } : {}),
    digest: preSnapshotRow?.digest ?? await knowledgeCollectionInputDigest(storage, collection),
    captured_at: now().toISOString(),
  }
  let comparison: ReprocessRunState['comparison'] | undefined
  let comparisonRefusal: string[] | undefined
  if (options.comparison !== undefined) {
    const evaluated = evaluateComparisonSummary(options.comparison, thresholds)
    comparison = { digest: evaluated.digest, ok: evaluated.ok, reasons: evaluated.reasons, checks: evaluated.checks }
    if (!evaluated.ok) comparisonRefusal = evaluated.reasons
  }

  if (dryRun) {
    const documents: Record<string, ReprocessDocumentState> = {}
    for (const { id, entry } of selection.selected) {
      const fallback = entryFallback(entry, id)
      const isDocling = String(entry.processed_by ?? '').startsWith(expectedProcessor) && !fallback
      documents[id] = {
        id, source: entry.source, ...(entry.source_revision ? { source_revision: entry.source_revision } : {}),
        ...(entry.hash ? { source_hash: entry.hash } : {}),
        status: isDocling && !options.force ? 'skipped' : 'staged',
        ...(entry.processed_by ? { previous_processed_by: entry.processed_by } : {}),
        ...(fallback ? { fallback } : {}),
        updated_at: now().toISOString(),
      }
    }
    return {
      ok: selection.failures.length === 0 && (options.comparison === undefined || comparisonRefusal === undefined),
      status: 'dry_run', collection, runId, dryRun: true, stateKey: key,
      preSnapshot, comparison, thresholds, documents,
      failures: selection.failures,
      stagedCount: Object.values(documents).filter((doc) => doc.status === 'staged').length,
      appliedCount: 0,
      skippedCount: Object.values(documents).filter((doc) => doc.status === 'skipped').length,
      fallbackCount: selectionFallbacks.length,
      fallbacks: selectionFallbacks,
      resumedCount: 0,
    }
  }

  let state = await loadState(storage, collection, runId)
  if (state?.status === 'applied') {
    return {
      ok: true, status: 'applied_noop', collection, runId, dryRun: false, stateKey: key,
      preSnapshot: state.pre_snapshot, postSnapshot: state.post_snapshot, comparison: state.comparison, thresholds: state.thresholds,
      documents: state.documents, failures: state.failures ?? [],
      stagedCount: 0, appliedCount: 0, skippedCount: Object.keys(state.documents).length,
      fallbackCount: (state.fallbacks ?? []).length, fallbacks: state.fallbacks ?? [],
      resumedCount: 0,
    }
  }
  if (!state) {
    state = {
      run_id: runId, collection, parser: expectedProcessor, parser_version: parserVersion, preset,
      status: 'staging', started_at: now().toISOString(), updated_at: now().toISOString(),
      thresholds, ...(comparison ? { comparison } : {}), pre_snapshot: preSnapshot,
      documents: {}, fallbacks: selectionFallbacks, failures: [...selection.failures],
    }
  } else {
    state.parser = expectedProcessor
    state.parser_version = parserVersion
    state.preset = preset
    state.thresholds = thresholds
    if (comparison) state.comparison = comparison
    state.failures = [...selection.failures]
    state.fallbacks = selectionFallbacks
    state.status = 'staging'
    state.pre_snapshot = state.pre_snapshot ?? preSnapshot
  }

  // Selection failures are named and prevent apply; they are recorded before any document work.
  if (selection.failures.length > 0) {
    state.status = 'failed'
    await writeState(storage, collection, state)
    return resultFromState(state, selection.failures, 0, 0, 0)
  }

  let resumedCount = 0
  const failures: ReprocessRunState['failures'] = []
  for (const { id, entry } of selection.selected) {
    const prior = state.documents[id]
    const existingFallback = entryFallback(entry, id)
    const alreadyDocling = String(entry.processed_by ?? '').startsWith(expectedProcessor) && !existingFallback
    if (alreadyDocling && !options.force) {
      const { fallback: _priorFallback, ...priorRest } = prior ?? { id, source: entry.source, updated_at: now().toISOString() }
      state.documents[id] = {
        ...priorRest,
        status: 'skipped',
        ...(entry.source_revision ? { source_revision: entry.source_revision } : {}),
        ...(entry.hash ? { source_hash: entry.hash } : {}),
        previous_processed_by: entry.processed_by,
        updated_at: now().toISOString(),
      }
      continue
    }
    if (prior?.status === 'staged' && prior.source_hash === entry.hash && prior.parser_version === parserVersion && prior.preset === preset && await stagedFilesPresent(storage, prior)) {
      if (existingFallback) prior.fallback = existingFallback
      else delete prior.fallback
      resumedCount += 1
      continue
    }
    try {
      const preview = await options.dataDocuments.previewReprocessDocument(id, {
        expectedProcessor, max_bytes: options.max_bytes ?? 100 * 1024 * 1024,
      })
      const root = stagedRoot(collection, runId, id)
      const processedKey = `${root}/processed.md`
      const structureKey = `${root}/structure.json`
      const manifestKey = `${root}/manifest.json`
      const assetKeys: string[] = []
      for (const asset of preview.assets) {
        const assetKey = `${root}/assets/${safe(asset.key)}`
        await storage.put(assetKey, asset.data)
        assetKeys.push(assetKey)
      }
      const structureText = JSON.stringify(preview.structure, null, 2)
      await storage.put(processedKey, preview.intermediate)
      await storage.put(structureKey, structureText)
      await storage.put(manifestKey, JSON.stringify(preview.manifest, null, 2))
      const pageMarkers = (preview.intermediate.match(/<!--\s*page:\s*\d+\s*-->/g) ?? []).length
      const assets = Array.isArray(preview.manifest.assets)
        ? preview.manifest.assets.map((asset: any) => ({
            key: asset.key, mime: asset.mime, size_bytes: asset.size_bytes, sha256: asset.sha256,
            ...(asset.alt ? { alt: asset.alt } : {}), ...(asset.source ? { source: asset.source } : {}),
          }))
        : []
      const processedBy = String(preview.processedBy)
      const formatter = processedBy.includes('+') ? processedBy.split('+').slice(1).join('+') : undefined
      state.documents[id] = {
        id, source: entry.source,
        ...(entry.source_revision ? { source_revision: entry.source_revision } : {}),
        ...(entry.hash ? { source_hash: entry.hash } : {}),
        status: 'staged',
        ...(existingFallback ? { fallback: existingFallback } : {}),
        parser: preview.processor,
        ...(formatter ? { formatter } : {}),
        parser_version: parserVersion,
        preset,
        processed_by: processedBy,
        page_markers: pageMarkers,
        ...(pageMarkers > 0 ? { pages: pageMarkers + 1 } : {}),
        assets,
        processed_digest: sha256(preview.intermediate),
        structure_digest: sha256(structureText),
        staged: { processed_key: processedKey, structure_key: structureKey, manifest_key: manifestKey, asset_keys: assetKeys },
        updated_at: now().toISOString(),
      }
      delete state.documents[id].failure
    } catch (error) {
      const code = (error as any)?.code ?? 'reprocess_failed'
      const message = (error as any)?.message ?? String(error)
      const failure = { id, code: String(code), message, at: now().toISOString() }
      failures.push(failure)
      state.documents[id] = {
        ...(prior ?? { id, source: entry.source, updated_at: now().toISOString() }),
        ...(entry.source_revision ? { source_revision: entry.source_revision } : {}),
        ...(entry.hash ? { source_hash: entry.hash } : {}),
        status: 'failed', failure: { code: String(code), message }, updated_at: now().toISOString(),
      }
      if (existingFallback) state.documents[id].fallback = existingFallback
      else delete state.documents[id].fallback
    }
    await writeState(storage, collection, state)
  }

  const selectedIds = new Set(selection.selected.map((doc) => doc.id))
  const staged = Object.values(state.documents).filter((doc) => selectedIds.has(doc.id) && doc.status === 'staged')
  const skipped = Object.values(state.documents).filter((doc) => doc.status === 'skipped')
  if (failures.length > 0 || Object.values(state.documents).some((doc) => doc.status === 'failed')) {
    state.status = 'failed'
    state.failures.push(...failures)
    await writeState(storage, collection, state)
    return resultFromState(state, state.failures, staged.length, 0, resumedCount)
  }

  if (staged.length > 0) {
    if (comparisonRefusal || !comparison) {
      const reasons = comparisonRefusal ?? ['comparison_summary_required']
      state.comparison = comparison ?? { digest: '', ok: false, reasons, checks: [] }
      state.status = 'threshold_refused'
      state.failures.push({ code: 'fidelity_threshold_refused', message: reasons.join('; '), at: now().toISOString() })
      await writeState(storage, collection, state)
      return resultFromState(state, state.failures, staged.length, 0, resumedCount)
    }
    state.status = 'applying'
    await writeState(storage, collection, state)
    let applied: { postSnapshot: ReprocessRunState['post_snapshot']; appliedAt: string }
    try {
      applied = await applyStagedRun(storage, options, state, runId, staged)
    } catch (error) {
      const code = (error as any)?.code ?? 'apply_failed'
      const message = (error as any)?.message ?? String(error)
      for (const doc of Object.values(state.documents)) {
        if (doc.status === 'applied') {
          doc.status = 'staged'
          delete doc.applied_at
          const priorFallback = (state.fallbacks ?? []).find((fallback) => fallback.id === doc.id)
          if (priorFallback) doc.fallback = priorFallback
        }
      }
      state.status = 'failed'
      delete state.post_snapshot
      delete state.applied_at
      state.failures.push({ code: String(code), message, at: now().toISOString() })
      await writeState(storage, collection, state)
      return resultFromState(state, state.failures, staged.length, 0, resumedCount)
    }
    void applied
    return resultFromState(state, [], staged.length, staged.length, resumedCount)
  }

  state.status = 'applied'
  state.applied_at = now().toISOString()
  state.post_snapshot = { ...state.pre_snapshot, captured_at: now().toISOString(), changed: false }
  await writeState(storage, collection, state)
  return {
    ok: true, status: 'applied_noop', collection, runId, dryRun: false, stateKey: key,
    preSnapshot: state.pre_snapshot, postSnapshot: state.post_snapshot, comparison: state.comparison,
    thresholds, documents: state.documents, failures: [],
    stagedCount: 0, appliedCount: 0, skippedCount: skipped.length,
    fallbackCount: (state.fallbacks ?? []).length, fallbacks: state.fallbacks ?? [],
    resumedCount,
  }
}

/**
 * Batched, resumable apply mode for a large collection. Documents are staged in batches and
 * only verified non-fallback Docling documents are committed; each batch is a single-writer
 * index/graph/snapshot commit, and a per-document checkpoint is written for every stage/failure.
 */
export async function reprocessCollectionBatched(options: BatchedReprocessOptions): Promise<BatchedReprocessResult> {
  const collection = options.collection
  const runId = options.runId ?? 'docling-v1'
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? 8))
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 1))
  const retries = Math.max(0, Math.floor(options.retries ?? 1))
  const retryDelayMs = Math.max(0, Math.floor(options.retryDelayMs ?? 0))
  const thresholds = normalizeThresholds(options.thresholds)
  const expectedProcessor = options.expectedProcessor ?? 'pdf-docling-processor'
  const parserVersion = options.parserVersion ?? process.env.SAIP_DOCLING_SERVICE_VERSION ?? 'docling-serve-cpu:v1.43.0'
  const preset = options.preset ?? process.env.SAIP_DOCLING_VLM_PRESET ?? 'granite_docling_v2_500m'
  const now = options.now ?? (() => new Date())
  const storage = options.storage
  const key = stateKey(collection, runId)

  if (options.dryRun) {
    const result = await reprocessCollection(options)
    return {
      ...result, batches: 0,
      remainingCount: Object.values(result.documents).filter((doc) => doc.status === 'staged').length,
      verifiedCount: result.skippedCount, applyLockKey: '',
    }
  }

  const lockKey = `reprocess/${collection}/apply.lock.json`
  const lockToken = `${runId}:${now().toISOString()}:${Math.random().toString(36).slice(2)}`
  if (await storage.exists(lockKey)) {
    throw new ReprocessError('apply_in_progress', `another single-writer apply holds ${lockKey}`)
  }
  await storage.put(lockKey, JSON.stringify({ token: lockToken, runId, collection, started_at: now().toISOString() }))
  let state: ReprocessRunState | undefined
  let stateWriteChain = Promise.resolve()
  try {
    const selection = await selectDocuments(storage, collection, options.onlyIds)
    const selectionFallbacks = selection.selected.flatMap(({ id, entry }) => {
      const fallback = entryFallback(entry, id)
      return fallback ? [fallback] : []
    })
    const preSnapshotRow = await readCollectionInputSnapshot(storage, collection)
    const preSnapshot = {
      ...(preSnapshotRow?.id ? { id: preSnapshotRow.id } : {}),
      digest: preSnapshotRow?.digest ?? await knowledgeCollectionInputDigest(storage, collection),
      captured_at: now().toISOString(),
    }
    const compared = options.comparison !== undefined ? evaluateComparisonSummary(options.comparison, thresholds) : undefined
    const comparison: ReprocessRunState['comparison'] = compared
      ? { digest: compared.digest, ok: compared.ok, reasons: compared.reasons, checks: compared.checks }
      : undefined
    const refusal = compared
      ? (compared.ok ? undefined : compared.reasons)
      : ['comparison summary is required before apply']
    state = await loadState(storage, collection, runId)
    if (state?.status === 'applied') {
      return {
        ...resultFromState(state, state.failures ?? [], 0, 0, 0),
        status: 'applied_noop', batches: 0, remainingCount: 0,
        verifiedCount: Object.values(state.documents).filter((doc) => doc.status === 'applied' || doc.status === 'skipped').length,
        applyLockKey: lockKey,
      }
    }
    if (!state) {
      state = {
        run_id: runId, collection, parser: expectedProcessor, parser_version: parserVersion, preset,
        status: 'staging', started_at: now().toISOString(), updated_at: now().toISOString(),
        thresholds, ...(comparison ? { comparison } : {}), pre_snapshot: preSnapshot,
        documents: {}, fallbacks: selectionFallbacks, failures: [...selection.failures], active: [],
      }
    } else {
      state.parser = expectedProcessor
      state.parser_version = parserVersion
      state.preset = preset
      state.thresholds = thresholds
      if (comparison) state.comparison = comparison
      state.pre_snapshot = state.pre_snapshot ?? preSnapshot
      state.fallbacks = selectionFallbacks
      state.active = []
    }
    const persist = () => {
      stateWriteChain = stateWriteChain.then(() => writeState(storage, collection, state!))
      return stateWriteChain
    }
    if (selection.failures.length > 0) {
      state.failures = [...selection.failures]
      state.status = 'failed'
      await persist()
      return {
        ...resultFromState(state, state.failures, 0, 0, 0),
        batches: 0, remainingCount: selection.selected.length, verifiedCount: 0, applyLockKey: lockKey,
      }
    }
    if (refusal) {
      state.status = 'threshold_refused'
      state.failures = refusal.map((reason) => ({ code: 'threshold_refused', message: reason, at: now().toISOString() }))
      await persist()
      return {
        ...resultFromState(state, state.failures, 0, 0, 0),
        batches: 0, remainingCount: selection.selected.length, verifiedCount: 0, applyLockKey: lockKey,
      }
    }

    for (const { id, entry } of selection.selected) {
      const fallback = entryFallback(entry, id)
      const alreadyDocling = String(entry.processed_by ?? '').startsWith(expectedProcessor) && !fallback
      if (alreadyDocling && !options.force && state.documents[id]?.status !== 'applied') {
        state.documents[id] = {
          ...(state.documents[id] ?? { id, source: entry.source, updated_at: now().toISOString() }),
          status: 'skipped',
          outcome: 'docling',
          ...(entry.source_revision ? { source_revision: entry.source_revision } : {}),
          ...(entry.hash ? { source_hash: entry.hash } : {}),
          previous_processed_by: entry.processed_by,
          updated_at: now().toISOString(),
        }
      }
    }
    await persist()
    const pending = selection.selected.filter(({ id, entry }) => {
      const fallback = entryFallback(entry, id)
      const alreadyDocling = String(entry.processed_by ?? '').startsWith(expectedProcessor) && !fallback
      return options.force || (!alreadyDocling && state!.documents[id]?.status !== 'applied')
    })

    let resumedCount = 0
    const failures: ReprocessRunState['failures'] = []
    let batches = 0
    let applyFailed = false

    const stageOne = async (id: string, entry: Record<string, any>): Promise<void> => {
      const prior = state!.documents[id]
      const existingFallback = entryFallback(entry, id)
      const alreadyDocling = String(entry.processed_by ?? '').startsWith(expectedProcessor) && !existingFallback
      if (alreadyDocling && !options.force) {
        const { fallback: _priorFallback, ...priorRest } = prior ?? { id, source: entry.source, updated_at: now().toISOString() }
        state!.documents[id] = {
          ...priorRest,
          status: 'skipped',
          outcome: 'docling',
          ...(entry.source_revision ? { source_revision: entry.source_revision } : {}),
          ...(entry.hash ? { source_hash: entry.hash } : {}),
          previous_processed_by: entry.processed_by,
          updated_at: now().toISOString(),
        }
        await persist()
        return
      }
      if (prior?.status === 'staged' && prior.verified === true && prior.source_hash === entry.hash
        && prior.parser_version === parserVersion && prior.preset === preset && await stagedFilesPresent(storage, prior)) {
        if (existingFallback) prior.fallback = existingFallback
        prior.outcome = prior.outcome ?? 'docling'
        resumedCount += 1
        await persist()
        return
      }
      if (options.signal?.aborted) return
      state!.active = [...(state!.active ?? []).filter((active) => active.id !== id), {
        id, source: entry.source, started_at: now().toISOString(), phase: 'staging',
      }]
      await persist()
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        if (options.signal?.aborted) {
          state!.active = (state!.active ?? []).filter((active) => active.id !== id)
          await persist()
          return
        }
        try {
          const preview = await options.dataDocuments.previewReprocessDocument(id, {
            expectedProcessor, max_bytes: options.max_bytes ?? 100 * 1024 * 1024,
          })
          const processedBy = String(preview.processedBy)
          const fallbackUsed = Boolean((preview as any).fallbackUsed ?? (preview as any).fallback?.used
            ?? (preview.manifest as any)?.fallback?.used ?? (preview.manifest as any)?.fallback_used)
          if (preview.processor !== expectedProcessor || !processedBy.startsWith(expectedProcessor) || fallbackUsed) {
            throw new ReprocessError('not_verified_docling', `document ${id} did not produce verified non-fallback Docling output`)
          }
          const root = stagedRoot(collection, runId, id)
          const processedKey = `${root}/processed.md`
          const structureKey = `${root}/structure.json`
          const manifestKey = `${root}/manifest.json`
          const assetKeys: string[] = []
          for (const asset of preview.assets) {
            const assetKey = `${root}/assets/${safe(asset.key)}`
            await storage.put(assetKey, asset.data)
            assetKeys.push(assetKey)
          }
          const structureText = JSON.stringify(preview.structure, null, 2)
          await storage.put(processedKey, preview.intermediate)
          await storage.put(structureKey, structureText)
          await storage.put(manifestKey, JSON.stringify(preview.manifest, null, 2))
          const pageMarkers = (preview.intermediate.match(/<!--\s*page:\s*\d+\s*-->/g) ?? []).length
          const assets = Array.isArray(preview.manifest.assets)
            ? preview.manifest.assets.map((asset: any) => ({
                key: asset.key, mime: asset.mime, size_bytes: asset.size_bytes, sha256: asset.sha256,
                ...(asset.alt ? { alt: asset.alt } : {}), ...(asset.source ? { source: asset.source } : {}),
              }))
            : []
          const formatter = processedBy.includes('+') ? processedBy.split('+').slice(1).join('+') : undefined
          state!.documents[id] = {
            id, source: entry.source,
            ...(entry.source_revision ? { source_revision: entry.source_revision } : {}),
            ...(entry.hash ? { source_hash: entry.hash } : {}),
            status: 'staged',
            outcome: 'docling',
            verified: true,
            ...(existingFallback ? { fallback: existingFallback } : {}),
            parser: preview.processor,
            ...(formatter ? { formatter } : {}),
            parser_version: parserVersion,
            preset,
            processed_by: processedBy,
            page_markers: pageMarkers,
            ...(pageMarkers > 0 ? { pages: pageMarkers + 1 } : {}),
            assets,
            processed_digest: sha256(preview.intermediate),
            structure_digest: sha256(structureText),
            staged: { processed_key: processedKey, structure_key: structureKey, manifest_key: manifestKey, asset_keys: assetKeys },
            updated_at: now().toISOString(),
          }
          delete state!.documents[id].failure
          state!.active = (state!.active ?? []).filter((active) => active.id !== id)
          state!.last_completed = { id, outcome: 'docling', status: 'staged', at: now().toISOString() }
          await persist()
          return
        } catch (error) {
          if (options.signal?.aborted) {
            state!.active = (state!.active ?? []).filter((active) => active.id !== id)
            await persist()
            return
          }
          if (attempt < retries) {
            if (retryDelayMs > 0) await new Promise((resolveDelay) => setTimeout(resolveDelay, retryDelayMs * (attempt + 1)))
            continue
          }
          const code = String((error as any)?.code ?? 'reprocess_failed')
          const message = (error as any)?.message ?? String(error)
          failures.push({ id, code, message, at: now().toISOString() })
          state!.documents[id] = {
            ...(prior ?? { id, source: entry.source, updated_at: now().toISOString() }),
            ...(entry.source_revision ? { source_revision: entry.source_revision } : {}),
            ...(entry.hash ? { source_hash: entry.hash } : {}),
            status: 'failed', outcome: 'pdfjs', verified: false, failure: { code, message }, updated_at: now().toISOString(),
          }
          state!.active = (state!.active ?? []).filter((active) => active.id !== id)
          state!.last_completed = { id, outcome: 'pdfjs', status: 'failed', at: now().toISOString() }
          await persist()
          return
        }
      }
    }

    for (let offset = 0; offset < pending.length && !applyFailed; offset += batchSize) {
      const batch = pending.slice(offset, offset + batchSize)
      let cursor = 0
      await Promise.all(Array.from({ length: Math.min(concurrency, batch.length) }, async () => {
        while (cursor < batch.length) {
          const next = batch[cursor]
          cursor += 1
          await stageOne(next.id, next.entry)
        }
      }))
      if (options.signal?.aborted) {
        state.status = 'partial'
        state.active = []
        await persist()
        break
      }
      const verified = batch
        .map(({ id }) => state!.documents[id])
        .filter((doc): doc is ReprocessDocumentState => Boolean(doc && doc.status === 'staged' && doc.verified === true
          && doc.parser === expectedProcessor && String(doc.processed_by ?? '').startsWith(expectedProcessor)))
      if (verified.length === 0) continue
      state.status = 'applying'
      await persist()
      try {
        await applyStagedRun(storage, options, state, runId, verified, false)
        batches += 1
        state.status = 'partial'
        await persist()
      } catch (error) {
        const reloaded = await loadState(storage, collection, runId)
        if (reloaded) state = reloaded
        const code = String((error as any)?.code ?? 'batch_apply_failed')
        const message = (error as any)?.message ?? String(error)
        state.failures = [...(state.failures ?? []), { code, message, at: now().toISOString() }]
        state.status = 'failed'
        await persist()
        applyFailed = true
      }
    }

    const finalFailures = selection.selected.flatMap(({ id }) => {
      const doc = state!.documents[id]
      return doc?.status === 'failed' && doc.failure
        ? [{ id, code: doc.failure.code, message: doc.failure.message, at: doc.updated_at }]
        : []
    })
    state.failures = applyFailed ? state.failures : finalFailures
    const remainingCount = selection.selected.filter(({ id }) => {
      const status = state!.documents[id]?.status
      return status !== 'applied' && status !== 'skipped'
    }).length
    const verifiedCount = selection.selected.filter(({ id }) => {
      const status = state!.documents[id]?.status
      return status === 'applied' || status === 'skipped'
    }).length
    if (!applyFailed) {
      state.status = remainingCount === 0 && finalFailures.length === 0
        ? 'applied'
        : (remainingCount === 0 ? 'completed_with_failures' : 'partial')
      if (state.status === 'applied') state.applied_at = now().toISOString()
    }
    await persist()
    const appliedDocumentCount = Object.values(state.documents).filter((doc) => doc.status === 'applied').length
    return {
      ...resultFromState(state, state.failures, 0, appliedDocumentCount, resumedCount),
      ok: state.status === 'applied',
      status: state.status,
      batches,
      remainingCount,
      verifiedCount,
      applyLockKey: lockKey,
    }
  } finally {
    try {
      const raw = await storage.get(lockKey)
      if (raw) {
        const lock = JSON.parse(raw)
        if (lock?.token === lockToken) await storage.delete(lockKey)
      }
    } catch { /* lock cleanup is best-effort */ }
  }
}

function resultFromState(
  state: ReprocessRunState,
  failures: ReprocessRunState['failures'],
  stagedCount: number,
  appliedCount: number,
  resumedCount: number,
): ReprocessResult {
  const docs = Object.values(state.documents)
  return {
    ok: failures.length === 0 && (state.status === 'applied' || state.status === 'staged'),
    status: state.status, collection: state.collection, runId: state.run_id, dryRun: false,
    stateKey: stateKey(state.collection, state.run_id),
    preSnapshot: state.pre_snapshot, postSnapshot: state.post_snapshot, comparison: state.comparison,
    thresholds: state.thresholds, documents: state.documents, failures,
    stagedCount,
    appliedCount,
    skippedCount: docs.filter((doc) => doc.status === 'skipped').length,
    fallbackCount: (state.fallbacks ?? []).length,
    fallbacks: state.fallbacks ?? [],
    resumedCount,
  }
}

async function applyStagedRun(
  storage: StorageProvider,
  options: ReprocessOptions,
  state: ReprocessRunState,
  runId: string,
  stagedDocs: ReprocessDocumentState[],
  final = true,
): Promise<{ postSnapshot: ReprocessRunState['post_snapshot']; appliedAt: string }> {
  const collection = state.collection
  const indexKey = 'knowledge/_index.json'
  const snapshotKey = `collections/${collection}/input-snapshot.json`
  const graphKey = `collections/${collection}/graph.json`
  const dirtyKey = dirtyCollectionKey(collection)
  const oldStateRaw = await storage.get(stateKey(collection, runId))
  const index = await readIndex(storage)
  const backups = new Map<string, { existed: boolean; value?: string | Uint8Array }>()
  const writtenNewAssets: string[] = []
  const backup = async (key: string) => {
    if (backups.has(key)) return
    const existed = await storage.exists(key)
    backups.set(key, { existed, ...(existed ? { value: (await storage.get(key)) ?? undefined } : {}) })
  }
  const backupBytes = async (key: string) => {
    if (backups.has(key)) return
    const existed = await storage.exists(key)
    backups.set(key, { existed, ...(existed ? { value: await storage.getBytes(key) } : {}) })
  }
  try {
    for (const doc of stagedDocs) {
      if (!doc.staged) throw new ReprocessError('staging_missing', `staged metadata missing for ${doc.id}`)
      const stagedManifest = await storage.get(doc.staged.manifest_key)
      const stagedProcessed = await storage.get(doc.staged.processed_key)
      const stagedStructure = await storage.get(doc.staged.structure_key)
      if (!stagedManifest || stagedProcessed === undefined || stagedStructure === undefined) {
        throw new ReprocessError('staging_incomplete', `staged artifacts are incomplete for ${doc.id}`)
      }
      const entry = index.documents[doc.id]
      if (!entry) throw new ReprocessError('document_missing_from_index', `document ${doc.id} vanished from the live index`)
      const processedKey = entry.processed_key ?? `knowledge/${doc.id}/processed.md`
      const structureKey = `knowledge/${doc.id}/structure.json`
      const manifestKey = `knowledge/${doc.id}/manifest.json`
      await backup(processedKey)
      await backup(structureKey)
      await backup(manifestKey)
      const manifestsAssets = JSON.parse(stagedManifest)?.assets ?? []
      for (const asset of manifestsAssets) {
        const key = `knowledge/${doc.id}/assets/${asset.key}`
        const existed = await storage.exists(key)
        if (existed) {
          await backupBytes(key)
        } else {
          writtenNewAssets.push(key)
        }
        const objectKey = doc.staged.asset_keys.find((candidate) => candidate.endsWith(`/${asset.key}`))
        if (!objectKey) throw new ReprocessError('staging_incomplete', `staged asset ${asset.key} missing for ${doc.id}`)
        const data = await storage.getBytes(objectKey)
        if (!data) throw new ReprocessError('staging_incomplete', `staged asset ${asset.key} unreadable for ${doc.id}`)
        await storage.put(key, data)
      }
      await storage.put(processedKey, stagedProcessed)
      await storage.put(structureKey, stagedStructure)
      await storage.put(manifestKey, stagedManifest)
      index.documents[doc.id] = JSON.parse(stagedManifest)
    }
    await backup(indexKey)
    await storage.put(indexKey, JSON.stringify(index, null, 2))
    await backup(graphKey)
    if (options.dataDocuments.rebuildCollectionGraph) await options.dataDocuments.rebuildCollectionGraph(collection)
    const postDigest = await knowledgeCollectionInputDigest(storage, collection)
    await backup(snapshotKey)
    await backup(dirtyKey)
    const updated = await updateCollectionInputSnapshot(storage, {
      collection, kind: 'knowledge', reason: 'collection_reprocess', digest: postDigest,
    })
    if (updated.changed) {
      await markCollectionDirty(storage, {
        collection, kind: 'knowledge', reason: 'collection_reprocess', snapshot_id: updated.snapshot.id,
      })
    }
    const appliedAt = new Date().toISOString()
    state.status = final ? 'applied' : 'partial'
    state.post_snapshot = { id: updated.snapshot.id, digest: updated.snapshot.digest, changed: updated.changed, captured_at: appliedAt }
    state.applied_at = appliedAt
    if (final) state.failures = []
    for (const doc of stagedDocs) {
      doc.status = 'applied'
      doc.outcome = 'docling'
      doc.applied_at = appliedAt
      doc.updated_at = appliedAt
      delete doc.fallback
      state.last_completed = { id: doc.id, outcome: 'docling', status: 'applied', at: appliedAt }
    }
    await writeState(storage, collection, state)
    return { postSnapshot: state.post_snapshot, appliedAt }
  } catch (error) {
    // Restore every live object touched by apply. Newly written non-colliding assets are deleted;
    // old asset bytes remain in place unless an old key was overwritten (and is restored from backup).
    for (const [key, previous] of backups) {
      if (previous.existed) {
        if (previous.value instanceof Uint8Array) await storage.put(key, previous.value)
        else if (typeof previous.value === 'string') await storage.put(key, previous.value)
      } else {
        await storage.delete(key)
      }
    }
    for (const key of writtenNewAssets) await storage.delete(key)
    if (oldStateRaw !== undefined) await storage.put(stateKey(collection, runId), oldStateRaw)
    else await storage.delete(stateKey(collection, runId))
    throw error
  }
}
