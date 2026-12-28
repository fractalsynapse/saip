/**
 * data-documents — Data API document ingestion. Validates, dedups by sha256,
 * routes to the matching processor plugin, stores content + manifest under
 * knowledge/<id>/ in storage, maintains knowledge/_index.json and the
 * collections/<name>/manifest.json views for declared knowledge collections. Emits
 * document/uploaded, document/processed, data/stored for other plugins.
 */

import { Service } from 'cordis'
import { Hono } from 'hono'
import type { MiddlewareHandler } from 'hono'
import { createHash } from 'node:crypto'
import type { StorageProvider } from '../lib/backends.js'
import {
  arxivSource,
  githubCloneSource,
  type ArxivConfig,
  type DocumentBatch,
  type IngestionSourceConfig,
  type RejectedDocument,
} from '../lib/ingestion-sources.js'
import {
  applyGraphTableProjection,
  expandGraphNeighbors,
  graphFreshnessIsStale,
  GraphQueryError,
  isTableProjection,
  knowledgeCollectionInputDigest,
  lookupGraphNode,
  markCollectionDirty,
  markGraphStale,
  readCollectionInputSnapshot,
  readCollectionRuntimeStatus,
  readGraphFreshness,
  selectKnowledgeObject,
  traverseGraphSubgraph,
  updateCollectionInputSnapshot,
  type ArxivCollectionSource,
  type CollectionDefinition,
  type CollectionManifest,
  type GitCollectionSource,
  type UploadsCollectionSource,
  type LibraryDefinition,
  type LibraryIndex,
  type LibraryManifest,
  type GraphFreshnessState,
  type GraphInvalidationCategory,
  type GraphNeighborResult,
  type GraphQueryOptions,
  type GraphSubgraphResult,
  type KnowledgeGraph,
  type KnowledgeGraphNode,
  type TableProjection,
} from '@saip/shared'
import type {
  ChunkerContribution,
  DocumentProcessorContribution,
  KnowledgeSourceContribution,
  KnowledgeSourceSyncResult,
} from '@saip/extensions'
import {
  BUILTIN_PROCESSORS, processorFor, type DocProcessor, type ProcessMeta,
  type ProcessedDoc, type ProcessingAttempt, type ProcessingErrorRecord,
} from '../lib/doc-processors.js'
import { extractDocumentGraph, isCodeGraphFile, rebuildDocumentStructure, summarizeDocumentStructure } from '../lib/structure-extractor.js'
import { languageForExtension, parserVersionFor } from '../lib/code-parser.js'
import {
  enqueueParseJob, listParseJobs, parseJobKey, summarizeParseJobs, writeParseJob,
  type ParseJob, type ParseJobDrainReport, type ParseJobKind,
} from '../lib/parse-jobs.js'
import type {
  CollectionCollectionMapping, CollectionLayoutPlan, CollectionLayoutReport, CollectionSourceRef,
} from '../lib/collection-layout.js'
import { gitSourceStaleIds, legacyDocumentIds, referencedAssetKeys } from '../lib/knowledge-reconcile.js'
import { collectionGraphKey, rebuildCollectionGraph, type GraphDocumentEntry } from '../lib/collection-graph.js'
import { ReprocessPreviewError, type ReprocessPreview } from '../lib/reprocess-types.js'
import {
  listUnifiedGraphSnapshots, materializeUnifiedKnowledgeGraph, pruneUnifiedKnowledgeGraph, readUnifiedGraphSnapshot,
  readUnifiedKnowledgeGraph, unifiedGraphQualityMetrics,
  type PruneUnifiedKnowledgeGraphOptions, type PruneUnifiedKnowledgeGraphReport,
  type UnifiedGraphQualityMetrics, type UnifiedGraphSnapshotMeta,
} from '../lib/unified-graph-store.js'

/** Filters a document's index entry against a library's selector clause. */
function inLibrary(entry: DocIndexEntry, filter?: LibraryDefinition['filter']): boolean {
  if (!filter) return true
  if (filter.ids?.length && !filter.ids.includes(entry.id)) return false
  if (filter.source_type && entry.source_type !== filter.source_type) return false
  if (filter.tags?.length) {
    const have = new Set(entry.tags ?? [])
    if (!filter.tags.every((t) => have.has(t))) return false
  }
  return true
}

const splitProcessedBy = (value: string): { parser: string; formatter?: string } => {
  const [parser, ...rest] = String(value).split('+')
  return { parser: parser || String(value), ...(rest.length ? { formatter: rest.join('+') } : {}) }
}

/**
 * Some built-in processors delegate their output to a more specific logical parser.
 * A successful delegated result is current for the selected processor, so repeated syncs must
 * not keep re-enqueueing the same parse job.
 */
const processorResultMatches = (storedParser: string, selectedProcessor: string): boolean => {
  if (storedParser === selectedProcessor) return true
  if (selectedProcessor === 'binary-text-fallback-processor') {
    return storedParser === 'plain-text-processor' || storedParser === 'binary-preserve-processor'
  }
  if (selectedProcessor === 'image-processor') return storedParser === 'svg-processor'
  return false
}

let doclingFormatsPromise: Promise<{ doclingFormatFor: (meta: { source?: string; ext?: string }) => string | null }> | undefined
async function doclingFormatForMeta(meta: { source?: string; ext?: string }): Promise<string | null> {
  const module = await (doclingFormatsPromise ??= import(
    // @ts-expect-error sibling package helper has no declaration emit
    '../../../knowledge-parsers/lib/docling-formats.js'
  ) as Promise<{ doclingFormatFor: (meta: { source?: string; ext?: string }) => string | null }>)
  return module.doclingFormatFor(meta)
}

function manifestExt(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  try { const ext = JSON.parse(raw)?.ext; return typeof ext === 'string' ? ext : undefined } catch { return undefined }
}

const doclingConfigured = (meta: ProcessMeta): boolean => Boolean(String(meta.env?.SAIP_DOCLING_BASE_URL ?? '').trim())

const formatterForProcessor = (name: string): string | undefined => (
  name === 'pdf-docling-processor' ? 'docling-markdown-formatter' : undefined
)

const failureFromError = (error: any, processorName: string): {
  record: ProcessingErrorRecord
  formatter?: string
} => {
  const message = error instanceof Error ? error.message : String(error?.message ?? error)
  const taskId = typeof error?.taskId === 'string'
    ? error.taskId
    : (typeof error?.task_id === 'string' ? error.task_id : undefined)
  const serverMessage = typeof error?.serverMessage === 'string'
    ? error.serverMessage
    : (typeof error?.server_message === 'string' ? error.server_message : undefined)
  const phase = typeof error?.phase === 'string' ? error.phase : undefined
  const formatter = typeof error?.formatter === 'string' ? error.formatter : formatterForProcessor(processorName)
  return {
    record: {
      code: typeof error?.code === 'string' ? error.code : 'processing_failed',
      message,
      ...(taskId ? { task_id: taskId } : {}),
      ...(serverMessage ? { server_message: serverMessage } : {}),
      ...(phase ? { phase } : {}),
    },
    ...(formatter ? { formatter } : {}),
  }
}

export interface DataDocumentsConfig {
  /** Gates the `/v1/data/documents` subtree; see the note on the sibling plugins. */
  authMiddleware?: MiddlewareHandler<any>
  storage: StorageProvider
  /**
   * Declared libraries to materialize as `libraries/<name>/manifest.json` (#196, epic #64 B3).
   * Training resolves `library:<name>` by reading those manifests, and this gateway owns
   * `knowledge/` — the single-writer rule for the prefix extends to the views over it.
   */
  libraries?: LibraryDefinition[]
  /** Declared knowledge collections; the Data Documents plugin materializes their membership (#422). */
  collections?: CollectionDefinition[]
  /** Extension document processors appended to the built-ins (highest priority accepting processor wins). */
  processors?: DocumentProcessorContribution[]
  /** Deployment environment passed to processors for scoped integration settings (never stored). */
  env?: Record<string, string | undefined>
  /** Extension knowledge sources keyed by their collection source `type`. */
  knowledgeSources?: Record<string, KnowledgeSourceContribution>
  /** Extension chunkers registered by loaded packages (observable via `listChunkers`). */
  chunkers?: ChunkerContribution[]
  /** Optional workflow observation hub; absent in unit callers and during early boot. */
  workflowMetrics?: { observe(observation: any): void | Promise<void> }
  /** Observe-only metrics sink for sync/document-processing attempts and freshness. */
  metrics?: {
    counter(name: string, tags?: Record<string, string>, value?: number): void
    gauge(name: string, tags?: Record<string, string>, value?: number): void
    histogram(name: string, tags?: Record<string, string>, value?: number, buckets?: readonly number[]): void
  }
}

/**
 * Index entry for one knowledge document.
 *
 * `source_key` / `processed_key` are new in #198: the raw upload and the processor output are
 * separate objects, so re-processing after a processor change (#199) has something to re-process.
 * Both are optional because entries written before #198 name neither — `contentKeys()` resolves
 * those through the legacy `content<ext>` fallback rather than requiring a migration.
 */
interface DocIndexEntry {
  id: string
  source: string
  source_type: string
  hash: string
  size_bytes: number
  processed_by: string
  tags?: string[]
  created_at: string
  source_key?: string
  /** Derived Markdown view; DocLang is canonical for Docling documents. */
  processed_key?: string
  /** Canonical DocLang XML stored for every Docling conversion. */
  doclang_key?: string
  doclang_version?: string
  doclang_sha256?: string
  canonical_format?: 'doclang' | 'markdown'
  /** Knowledge collections this document belongs to (#422). */
  collections?: string[]
  /** Parsed frontmatter metadata from the source document. (#376 Phase 1c) */
  frontmatter?: Record<string, unknown>
  /** Dotted extension from the source path ('.ts'). #376: strategies derive sampling weights
   * from it; unrecorded here it could only be guessed from source, so new manifests name it. */
  ext?: string
  /** Licence identifier supplied with the upload; preserved instead of dropped (#422). */
  license?: string
  /** How the bytes arrived (#422). */
  origin?: 'upload' | 'source'
  /** Source revision for provenance: Git commit or versioned arxiv id (#422). */
  source_revision?: string
  /** Binary assets preserved from this document (embedded images or tracked image files). */
  assets?: Array<{ key: string; mime: string; size_bytes: number; sha256: string; alt?: string; source?: string; caption?: string }>
  /** Parser/formatter identity that actually produced processed.md. */
  parser?: string
  formatter?: string
  /** Every parser attempt with timings, including failed Docling attempts. */
  processing_attempts?: ProcessingAttempt[]
  /** Counts of structured document elements persisted in structure.json (#489). */
  structure_summary?: ReturnType<typeof summarizeDocumentStructure>
  /** Physical page count derived from the persisted page-provenance markers (#489). */
  pages?: number
}

/** One sync's in-memory index; flushed once instead of rewriting the growing index per document. */
interface IngestionBatch {
  index: { documents: Record<string, DocIndexEntry> }
  /** Documents added or modified by this batch, for parse-job submission. */
  changed?: Map<string, 'document_added' | 'document_modified'>
}

function graphInvalidationCategory(reason: string): GraphInvalidationCategory {
  if (/parse|reprocess|backfill|structure/.test(reason)) return 'parse'
  if (/document/.test(reason)) return 'document'
  return 'collection'
}

interface ParseRequirement {
  kind: ParseJobKind
  target: string
}

interface IngestInput {
  source: string
  source_type: string
  content: Uint8Array
  tags?: string[]
  collection?: string
  origin: 'upload' | 'source'
  license?: string
  revision?: string
  /** Per-source cap when the collection's source declares max_file_bytes; defaults to MAX_BYTES. */
  max_bytes?: number
}

interface IngestRejectionRef {
  manifest_key: string
  source_key?: string
}

type IngestResult =
  | { ok: true; entry: DocIndexEntry; duplicate: boolean }
  | { ok: false; error: { code: string; message: string; detail?: ProcessingErrorRecord; rejection?: IngestRejectionRef }; status: number }

interface ParsedUpload {
  source: string
  source_type: string
  content: Uint8Array
  license?: string
  tags?: string[]
  collection?: string
}

interface ParsedMultipart {
  fields: Record<string, string>
  file?: { name?: string; content: Uint8Array }
}

/** Audit record under knowledge/_rejected/<hash>/ for an upload that could not be processed (#422). */
interface RejectedDocumentRecord {
  hash: string
  source: string
  source_type: string
  ext?: string
  size_bytes: number
  tags?: string[]
  collection?: string
  license?: string
  origin: 'upload' | 'source'
  source_revision?: string
  processor?: string
  error: { code: string; message: string; failure?: ProcessingErrorRecord }
  bytes_retained: boolean
  source_key?: string
  rejected_at: string
  repaired_at?: string
  repaired_document_id?: string
}

interface CollectionSourceSyncResult {
  index: number
  type: string
  url?: string
  ref?: string
  commit_sha?: string
  fetched: number
  ingested: number
  duplicates: number
  failed?: number
  skipped: Array<{ path: string; reason: string }>
  errors: Array<{ source?: string; code: string; message: string; rejection_key?: string }>
  last_synced_at: string
  removed?: number
  searches?: ArxivSearchSyncResult[]
  state?: unknown
}

interface ArxivSearchSyncResult {
  query: string
  categories?: string[]
  max_results: number
  full_text?: boolean
  from_date?: string
  to_date?: string
  total_results?: number
  fetched: number
  ingested: number
  duplicates: number
  errors: Array<{ source?: string; code: string; message: string; rejection_key?: string }>
  cursor?: { last_published?: string }
  last_synced_at: string
}

interface CollectionSyncReport {
  collection: string
  sources: CollectionSourceSyncResult[]
  ingested: number
  duplicates: number
  failed: number
  removed?: number
  cleanup?: { legacy_removed: number; orphan_assets_removed: number; orphan_objects_removed: number }
  parse_jobs?: { queued: number; processed: number; parsed: number; noop: number; failed: number }
}

interface CollectionRepairReport {
  collection: string
  rejected: {
    repaired: number
    failed: number
    skipped: number
    items: Array<{ manifest_key: string; source: string; status: 'repaired' | 'failed' | 'skipped'; code?: string; message?: string; document_id?: string }>
  }
  parse_jobs: NonNullable<CollectionSyncReport['parse_jobs']>
  cleanup: NonNullable<CollectionSyncReport['cleanup']>
}

const MAX_BYTES = 50 * 1024 * 1024 // 50 MB upload guard
const doclangVersionOf = (xml: string): string | undefined => /<(?:doclang|dclg)\b[^>]*\bversion="([^"]+)"/i.exec(xml)?.[1]
/** Docling conversions are long-running; the default seconds buckets top out too low. */
const DOCLING_DURATION_BUCKETS = [1, 5, 15, 30, 60, 120, 300, 600, 1200, 1800] as const
const DOCLING_PROCESSOR_NAME = 'pdf-docling-processor'
/** arxiv asks clients to space API requests; searches in one sync run sequentially. */
const ARXIV_SEARCH_DELAY_MS = 3000

declare module 'cordis' {
  interface Context {
    dataDocuments?: DataDocumentsService
  }
  interface Events {
    'document/uploaded'(payload: { source: string; source_type: string }): void
    'document/processed'(payload: { source: string; processed_by: string }): void
    'data/stored'(payload: { kind: string; id: string; review?: boolean }): void
  }
}

export class DataDocumentsService extends Service {
  static readonly provide = 'dataDocuments'
  readonly app = new Hono()
  private counter = 0
  private readonly syncing = new Set<string>()
  private readonly libraries: LibraryDefinition[]
  private readonly knowledgeCollections: Map<string, CollectionDefinition>
  private readonly processors: DocProcessor[]
  private readonly knowledgeSources: Record<string, KnowledgeSourceContribution>
  private readonly chunkers: ChunkerContribution[]
  /** Resolves after the first materialization; the composition root awaits it before serving. */
  readonly ready: Promise<void>

  constructor(ctx: any, private cfg: DataDocumentsConfig) {
    super(ctx, 'dataDocuments')
    this.libraries = cfg.libraries ?? []
    this.processors = [...BUILTIN_PROCESSORS, ...(cfg.processors ?? [])] as DocProcessor[]
    this.knowledgeSources = cfg.knowledgeSources ?? {}
    this.chunkers = cfg.chunkers ?? []
    this.knowledgeCollections = new Map(
      (cfg.collections ?? [])
        .filter((c) => c.kind === 'knowledge' && typeof c.name === 'string')
        .map((c) => [c.name, c]),
    )
    // A failed refresh is logged and retried on the next write, never a rejected promise: the
    // inference gateway serves chats, and a stale library view is not a reason to be down. The hard
    // failure belongs at job acceptance (#196), where training can say which scope was empty.
    this.ready = (async () => {
      await this.materializeLibraries()
      await this.materializeCollections()
    })().catch((e: Error) => {
      process.stderr.write(`[saip-inference] WARNING: knowledge views not materialized: ${e.message}\n`)
    })
    // Guard the subtree, not the exact path (same lesson as #197a: Hono's exact-path `use()`
    // leaves deeper routes open). These records are what a training job reads.
    if (this.cfg.authMiddleware) (this.app as any).use('/v1/data/documents/*', this.cfg.authMiddleware)
    if (this.cfg.authMiddleware) (this.app as any).use('/v1/data/collections/*', this.cfg.authMiddleware)
    if (this.cfg.authMiddleware) (this.app as any).use('/v1/data/graph/*', this.cfg.authMiddleware)
    this.app.post('/v1/data/documents', (c) => this.create(c))
    this.app.get('/v1/data/documents', (c) => this.list(c))
    this.app.post('/v1/data/documents/:id/render', (c) => this.renderDocument(c))
    this.app.delete('/v1/data/documents/:id', (c) => this.remove(c))
    this.app.get('/v1/data/collections', (c) => this.listCollections(c))
    this.app.get('/v1/data/collections/:name', (c) => this.getCollection(c))
    this.app.get('/v1/data/collections/:name/status', (c) => this.collectionStatus(c))
    this.app.get('/v1/data/collections/:name/graph', (c) => this.collectionGraph(c))
    this.app.post('/v1/data/collections/:name/sync', (c) => this.syncCollection(c))
    this.app.post('/v1/data/collections/:name/repair', (c) => this.repairCollection(c))
    if (this.cfg.authMiddleware) (this.app as any).get('/v1/data/graph', this.cfg.authMiddleware, (c: any) => this.unifiedGraph(c))
    else this.app.get('/v1/data/graph', (c) => this.unifiedGraph(c))
    this.app.get('/v1/data/graph/status', (c) => this.unifiedGraphStatusRoute(c))
    this.app.get('/v1/data/graph/snapshots', (c) => this.unifiedGraphSnapshots(c))
    this.app.get('/v1/data/graph/snapshots/:id', (c) => this.unifiedGraphSnapshot(c))
    this.app.post('/v1/data/graph/rebuild', (c) => this.rebuildUnifiedGraphRoute(c))
    this.app.post('/v1/data/graph/prune', (c) => this.pruneUnifiedGraphRoute(c))
    this.app.get('/v1/data/graph/node', (c) => this.unifiedGraphNodeQuery(c))
    this.app.get('/v1/data/graph/nodes/:id', (c) => this.unifiedGraphNodeQuery(c))
    this.app.get('/v1/data/graph/neighbors', (c) => this.unifiedGraphNeighborsQuery(c))
    this.app.get('/v1/data/graph/nodes/:id/neighbors', (c) => this.unifiedGraphNeighborsQuery(c))
    this.app.get('/v1/data/graph/subgraph', (c) => this.unifiedGraphSubgraphQuery(c))
  }

  /**
   * Import ad-hoc sources into an existing knowledge collection (#489). This is the service seam
   * behind `saip import github|arxiv`: it uses the same source poll/ingest, original-file retention,
   * dedupe, graph and snapshot path as a configured collection sync, while allowing the import
   * command to supply repositories/searches directly instead of editing saip.yaml.
   */
  async importCollectionSources(
    collectionName: string,
    sources: Array<GitCollectionSource | ArxivCollectionSource>,
  ): Promise<CollectionSyncReport> {
    const collection = this.knowledgeCollections.get(collectionName)
    if (!collection) throw new Error(`unknown collection: ${collectionName}`)
    if (this.syncing.has(collectionName)) throw new Error(`sync already running for collection: ${collectionName}`)
    this.syncing.add(collectionName)
    try {
      const before = await readCollectionInputSnapshot(this.cfg.storage, collectionName)
      const batch: IngestionBatch = { index: await this.readIndex(), changed: new Map() }
      const report: CollectionSyncReport = {
        collection: collection.name, sources: [], ingested: 0, duplicates: 0, failed: 0,
      }
      const base = collection.sources?.length ?? 0
      for (let offset = 0; offset < sources.length; offset += 1) {
        const source = sources[offset]
        const index = base + offset
        if (source.type === 'git') {
          const result = await this.syncGitSource(collection, source, index, batch)
          report.sources.push(result)
          report.ingested += result.ingested
          report.duplicates += result.duplicates
          report.failed += this.sourceErrorCount(result)
          await this.cfg.storage.put(`collections/${collection.name}/sources/${index}-git.json`, JSON.stringify(result, null, 2))
        } else if (source.type === 'arxiv') {
          const result = await this.syncArxivSource(collection, source, index, batch)
          report.sources.push(result)
          report.ingested += result.ingested
          report.duplicates += result.duplicates
          report.failed += this.sourceErrorCount(result)
          await this.cfg.storage.put(`collections/${collection.name}/sources/${index}-arxiv.json`, JSON.stringify(result, null, 2))
        } else {
          report.sources.push({
            index, type: String((source as any).type), fetched: 0, ingested: 0, duplicates: 0, skipped: [],
            errors: [{ code: 'unknown_source_type', message: `import source type "${(source as any).type}" is not supported` }],
            last_synced_at: new Date().toISOString(),
          })
          report.failed += 1
        }
      }
      await this.finalizeCollectionMutation(collectionName, batch, report, 'collection_import')
      try {
        const digest = await knowledgeCollectionInputDigest(this.cfg.storage, collectionName)
        const updated = await updateCollectionInputSnapshot(this.cfg.storage, {
          collection: collectionName, kind: collection.kind, reason: 'collection_import', digest,
        })
        if (!before || before.digest !== updated.snapshot.digest) {
          await markCollectionDirty(this.cfg.storage, {
            collection: collectionName, kind: collection.kind, reason: 'collection_import', snapshot_id: updated.snapshot.id,
          })
        }
      } catch (error) {
        process.stderr.write(`[saip-inference] WARNING: could not record collection ${collectionName} import snapshot: ${(error as Error).message}\n`)
      }
      return report
    } finally {
      this.syncing.delete(collectionName)
    }
  }

  /** Names of the chunkers available in this gateway (built-in training chunkers are separate). */
  listChunkers(): string[] {
    return this.chunkers.map((chunker) => chunker.name)
  }

  /**
   * Minimal multipart body field extractor (#376 Phase 0b).
   * Parses text fields from a raw multipart body when Hono's parseBody cannot be used
   * (e.g., body stream already consumed, or content-type header not preserved by test runner).
   */
  /**
   * Binary-safe multipart parsing for the explicit `?multipart=1` path. `c.req.text()` would
   * decode a PDF/DOCX as UTF-8 and corrupt it before the processor sees it, so boundaries are
   * located in the byte array and only header fields are decoded as text.
   */
  private parseMultipartBody(body: Uint8Array, boundary: string): ParsedMultipart | null {
    const buf = Buffer.from(body)
    const delimiter = Buffer.from(`--${boundary}`)
    const nextDelimiter = Buffer.from(`\r\n--${boundary}`)
    const headerSeparator = Buffer.from('\r\n\r\n')
    const fields: Record<string, string> = {}
    let file: { name?: string; content: Uint8Array } | undefined
    let pos = 0

    while (pos < buf.length) {
      const start = buf.indexOf(delimiter, pos)
      if (start === -1) break
      const after = start + delimiter.length
      if (buf.subarray(after, after + 2).toString('latin1') === '--') break
      if (buf.subarray(after, after + 2).toString('latin1') !== '\r\n') {
        pos = after
        continue
      }
      const headerStart = after + 2
      const headerEnd = buf.indexOf(headerSeparator, headerStart)
      if (headerEnd === -1) break
      const headers = buf.subarray(headerStart, headerEnd).toString('utf8')
      const contentStart = headerEnd + headerSeparator.length
      const next = buf.indexOf(nextDelimiter, contentStart)
      const contentEnd = next === -1 ? buf.length : next
      const content = buf.subarray(contentStart, contentEnd)
      const nameMatch = headers.match(/name="([^"]+)"/)
      if (nameMatch) {
        const filenameMatch = headers.match(/filename="([^"]+)"/)
        if (filenameMatch) {
          file = { name: filenameMatch[1], content: new Uint8Array(content) }
        } else {
          fields[nameMatch[1]] = content.toString('utf8')
        }
      }
      if (next === -1) break
      pos = next + 2
    }
    return Object.keys(fields).length > 0 || file ? { fields, ...(file ? { file } : {}) } : null
  }

  private extOf(source: string): string | undefined {
    const m = source.match(/(\.[A-Za-z0-9]+)$/)
    return m ? m[1].toLowerCase() : undefined
  }

  private async readIndex(): Promise<{ documents: Record<string, DocIndexEntry> }> {
    try {
      const raw = await this.cfg.storage.get('knowledge/_index.json')
      if (raw) return JSON.parse(raw)
    } catch { /* ignore */ }
    return { documents: {} }
  }
  /**
   * Where a document's bytes live. New entries name their keys; entries written before #198 only
   * ever had `content<ext>`, so the legacy object is returned for both roles — the processed text
   * is all that survives, and pretending otherwise would be a migration this issue does not need.
   */
  async contentKeys(id: string): Promise<{ source: string; processed: string } | undefined> {
    const index = await this.readIndex()
    const entry = index.documents[id]
    if (!entry) return undefined
    if (entry.source_key && entry.processed_key) return { source: entry.source_key, processed: entry.processed_key }
    // No keys recorded: list the prefix, which works whatever extension the source had.
    const objects = (await this.cfg.storage.list(`knowledge/${id}/`))
      .filter((k) => !k.endsWith('manifest.json') && !k.endsWith('_index.json'))
    const legacy = objects.find((k) => k.includes('/content.')) ?? objects[0]
    return legacy ? { source: legacy, processed: legacy } : undefined
  }

  /**
   * Write `libraries/<name>/manifest.json` for every declared library, and remove the manifests of
   * libraries that are no longer declared.
   *
   * Membership is resolved through `selectKnowledgeObject`, so a library points at the same object
   * training would read — the processed text where it exists, the legacy `content.<ext>` otherwise.
   * Re-running this after every index change is deliberately blunt: the corpus is small, the filter
   * semantics live in one function, and an incremental approach is where a tag edit and a manifest
   * disagree.
   */
  /** Default maximum depth for transitive library includes resolution (#376 Phase 3b). */
  private static readonly DEFAULT_MAX_INCLUDE_DEPTH = 3

  async materializeLibraries(): Promise<void> {
    // Nothing declared: touch no storage. A gateway with no libraries must not spend a boot on
    // listing `libraries/`, and with an unreachable bucket it must not report a failure it cannot
    // have caused.
    if (!this.libraries.length) {
      await this.pruneAllManifestsIfAny()
      return
    }
    const index = await this.readIndex()
    const entries = Object.values(index.documents)
    const at = new Date().toISOString()
    const libIndex: LibraryIndex = { libraries: {}, updated_at: at }

    // Build a lookup map for resolving includes
    const libMap = new Map(this.libraries.map((l) => [l.name, l]))

    // Phase 1: materialize filter-based libraries (no includes dependency)
    const resolvedMembers = new Map<string, string[]>()
    for (const lib of this.libraries) {
      const members: string[] = []
      if (lib.filter) {
        for (const entry of entries.filter((e) => inLibrary(e, lib.filter))) {
          const chosen = selectKnowledgeObject(await this.cfg.storage.list(`knowledge/${entry.id}/`))
          if (chosen) members.push(chosen)
        }
      }
      resolvedMembers.set(lib.name, members)
    }

    // Phase 2: resolve includes transitively with depth limit and cycle detection (#376 Phase 3b)
    const resolveIncludes = (name: string, visited: Set<string>, depth: number): string[] => {
      if (depth > DataDocumentsService.DEFAULT_MAX_INCLUDE_DEPTH) return []
      if (visited.has(name)) return [] // cycle detected — break it
      visited.add(name)

      const lib = libMap.get(name)
      if (!lib) return []

      const members = [...(resolvedMembers.get(name) ?? [])]
      if (lib.includes) {
        for (const included of lib.includes) {
          members.push(...resolveIncludes(included, new Set(visited), depth + 1))
        }
      }
      return members
    }

    for (const lib of this.libraries) {
      let members: string[]
      if (lib.includes && lib.includes.length > 0) {
        members = resolveIncludes(lib.name, new Set(), 0)
      } else {
        members = resolvedMembers.get(lib.name) ?? []
      }

      // Deduplicate and sort
      members = [...new Set(members)].sort()

      const manifest: LibraryManifest = { name: lib.name, filter: lib.filter ?? {}, members, count: members.length, updated_at: at }
      await this.cfg.storage.put(`libraries/${lib.name}/manifest.json`, JSON.stringify(manifest, null, 2))
      libIndex.libraries[lib.name] = { count: members.length, updated_at: at }
    }

    // Prune orphans: a library removed from config must not keep serving its old membership, which
    // would train on documents the operator deliberately dropped.
    const known = new Set(this.libraries.map((l) => l.name))
    const manifests = (await this.cfg.storage.list('libraries/')).filter((k) => k.endsWith('/manifest.json'))
    for (const key of manifests) {
      const name = key.split('/')[1]
      if (name && !known.has(name)) await this.cfg.storage.delete(key)
    }

    if (this.libraries.length) await this.cfg.storage.put('libraries/_index.json', JSON.stringify(libIndex, null, 2))
    else await this.cfg.storage.delete('libraries/_index.json')
  }

  /** With no libraries declared, any manifests left from an earlier config are all orphans. */
  private async pruneAllManifestsIfAny(): Promise<void> {
    const manifests = (await this.cfg.storage.list('libraries/')).filter((k) => k.endsWith('/manifest.json'))
    if (!manifests.length && !(await this.cfg.storage.get('libraries/_index.json'))) return
    for (const key of manifests) await this.cfg.storage.delete(key)
    await this.cfg.storage.delete('libraries/_index.json')
  }

  /** Build one collection's manifest from the current index. */
  private collectionManifest(
    name: string,
    index: { documents: Record<string, DocIndexEntry> },
    at: string,
  ): CollectionManifest | undefined {
    const definition = this.knowledgeCollections.get(name)
    if (!definition) return undefined
    const members = Object.values(index.documents)
      .filter((entry) => entry.collections?.includes(name))
      .map((entry) => entry.id)
      .sort()
    return {
      name,
      kind: 'knowledge',
      evaluation: definition.evaluation === true,
      members,
      count: members.length,
      updated_at: at,
    }
  }

  /**
   * Write `collections/<name>/manifest.json` for a declared collection. Callers pass the index
   * they already read or updated, so the manifest and the document index describe the same
   * membership; the manifest is the view training will read.
   */
  private async writeCollectionManifest(
    name: string,
    index?: { documents: Record<string, DocIndexEntry> },
    at = new Date().toISOString(),
    dirtyReason?: string,
    documentIds?: string[],
  ): Promise<CollectionManifest | undefined> {
    const current = index ?? await this.readIndex()
    const manifest = this.collectionManifest(name, current, at)
    if (!manifest) return undefined
    await this.cfg.storage.put(`collections/${name}/manifest.json`, JSON.stringify(manifest, null, 2))
    // #483: a durable input snapshot is the cheap signal the training orchestrator reads; the
    // manifest timestamp is deliberately not part of the digest. Only an actual state change is dirty.
    const digest = await knowledgeCollectionInputDigest(this.cfg.storage, name)
    const updated = await updateCollectionInputSnapshot(this.cfg.storage, {
      collection: name, kind: manifest.kind, reason: dirtyReason ?? 'manifest_materialized', digest,
    })
    if (dirtyReason && updated.changed) {
      await markCollectionDirty(this.cfg.storage, {
        collection: name, kind: manifest.kind, reason: dirtyReason, snapshot_id: updated.snapshot.id,
      })
      await markGraphStale(this.cfg.storage, {
        category: graphInvalidationCategory(dirtyReason), reason: dirtyReason, collection: name,
        ...(documentIds?.length ? { document_ids: documentIds } : {}),
      })
    }
    return manifest
  }

  private async readCollectionManifest(name: string): Promise<CollectionManifest | undefined> {
    const raw = await this.cfg.storage.get(`collections/${name}/manifest.json`)
    if (!raw) return undefined
    try {
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' ? parsed as CollectionManifest : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Materialize every declared knowledge collection from the knowledge index and prune manifests
   * for collections no longer declared. Membership lives on the document index; this is the
   * inference gateway's view for training readers and the Data API.
   */
  private async materializeCollections(): Promise<void> {
    if (!this.knowledgeCollections.size) {
      await this.pruneAllCollectionManifestsIfAny()
      return
    }
    const index = await this.readIndex()
    const at = new Date().toISOString()
    for (const name of this.knowledgeCollections.keys()) {
      await this.writeCollectionManifest(name, index, at)
    }
    const known = new Set(this.knowledgeCollections.keys())
    const manifests = (await this.cfg.storage.list('collections/')).filter((k) => k.endsWith('/manifest.json'))
    for (const key of manifests) {
      const name = key.split('/')[1]
      if (name && !known.has(name)) await this.cfg.storage.delete(key)
    }
  }

  /** With no collections declared, any manifests left from an earlier config are orphans. */
  private async pruneAllCollectionManifestsIfAny(): Promise<void> {
    const manifests = (await this.cfg.storage.list('collections/')).filter((k) => k.endsWith('/manifest.json'))
    for (const key of manifests) await this.cfg.storage.delete(key)
  }

  private async writeIndex(idx: { documents: Record<string, DocIndexEntry> }) {
    await this.cfg.storage.put('knowledge/_index.json', JSON.stringify(idx, null, 2))
  }

  /**
   * Extract upload fields from either JSON body or multipart/form-data (#376 Phase 0b).
   * Use `?multipart=1` query parameter to signal multipart parsing when the content-type
   * header may not be preserved (e.g., test runners that override headers). When signaled,
   * reads the raw body and parses multipart boundaries directly since Hono's parseBody
   * requires a matching content-type header.
   */
  private async parseUploadBody(c: any): Promise<ParsedUpload | { error: { message: string; code: string }; status: number }> {
    const rawCt = c.req.header('content-type') ?? ''
    const ct = rawCt.toLowerCase()
    const explicitMultipart = c.req.query('multipart') === '1'
    const isFormByHeader = ct.includes('multipart') || ct.includes('form-data') || ct.includes('urlencoded')

    if (explicitMultipart) {
      // Content-type header may be wrong (e.g., test runner override). Read raw bytes and find
      // the boundary in the header when present, otherwise at the start of the body.
      const rawBody = new Uint8Array(await c.req.arrayBuffer())
      // Keep the original header for the boundary: boundary values are case-sensitive even though
      // the media type itself is not.
      const headerBoundary = rawCt.match(/boundary=(?:"([^"]+)"|([^;]+))/)
      const head = new TextDecoder('latin1').decode(rawBody.subarray(0, Math.min(rawBody.length, 256)))
      const boundary = headerBoundary?.[1] ?? headerBoundary?.[2]?.trim() ?? head.match(/^--([^\r\n]+)/)?.[1]
      if (!boundary) {
        return { error: { message: 'multipart body missing boundary', code: 'invalid_request' }, status: 400 }
      }
      const parsed = this.parseMultipartBody(rawBody, boundary)
      if (!parsed) {
        return { error: { message: 'failed to parse multipart fields', code: 'invalid_request' }, status: 400 }
      }
      const { fields } = parsed
      const source = fields.source
      const source_type = fields.source_type
      const content = fields.content ? new TextEncoder().encode(fields.content) : parsed.file?.content
      if (!source || !source_type || !content) {
        return { error: { message: 'source, source_type, and content (or file) required', code: 'invalid_request' }, status: 400 }
      }
      const tags = fields.tags ? fields.tags.split(',').map((t) => t.trim()).filter(Boolean) : undefined
      const collection = fields.collection?.trim() || undefined
      return { source, source_type, content, license: fields.license, tags, ...(collection ? { collection } : {}) }
    }

    if (isFormByHeader) {
      const formBody = await c.req.parseBody({ all: true }) as Record<string, any>
      const source = formBody.source as string | undefined
      const source_type = formBody.source_type as string | undefined
      const contentText = typeof formBody.content === 'string' ? formBody.content : undefined
      const license = formBody.license as string | undefined
      const tagsRaw = formBody.tags as string | string[] | undefined
      const collectionRaw = formBody.collection
      if (collectionRaw !== undefined && typeof collectionRaw !== 'string') {
        return { error: { message: 'collection must be a string', code: 'invalid_request' }, status: 400 }
      }
      const collection = typeof collectionRaw === 'string' && collectionRaw.trim() ? collectionRaw.trim() : undefined

      let content: Uint8Array | undefined = contentText ? new TextEncoder().encode(contentText) : undefined
      const fileRaw = Array.isArray(formBody.file) ? formBody.file[0] : formBody.file
      if (!content && fileRaw) {
        const file = fileRaw as { arrayBuffer?: () => Promise<ArrayBuffer>; text?: () => Promise<string> }
        try {
          if (typeof file.arrayBuffer === 'function') content = new Uint8Array(await file.arrayBuffer())
          else if (typeof file.text === 'function') content = new TextEncoder().encode(await file.text())
        } catch {
          return { error: { message: 'failed to read uploaded file', code: 'processing_failed' }, status: 422 }
        }
      }

      if (!source || !source_type || !content) {
        return { error: { message: 'source, source_type, and content (or file) required', code: 'invalid_request' }, status: 400 }
      }
      const tags = tagsRaw ? (Array.isArray(tagsRaw) ? tagsRaw : [tagsRaw]).map((t: string) => String(t).trim()).filter(Boolean) : undefined
      return { source, source_type, content, license, tags, ...(collection ? { collection } : {}) }
    }

    // JSON body path (existing behavior)
    let jsonBody: any
    try { jsonBody = await c.req.json() } catch {
      return { error: { message: 'invalid JSON', code: 'invalid_request' }, status: 400 }
    }
    const { source, source_type, content, license, tags, collection: collectionRaw } = jsonBody ?? {}
    if (collectionRaw !== undefined && typeof collectionRaw !== 'string') {
      return { error: { message: 'collection must be a string', code: 'invalid_request' }, status: 400 }
    }
    if (!source || !source_type || typeof content !== 'string') {
      return { error: { message: 'source, source_type, content required', code: 'invalid_request' }, status: 400 }
    }
    const collection = typeof collectionRaw === 'string' && collectionRaw.trim() ? collectionRaw.trim() : undefined
    return { source, source_type, content: new TextEncoder().encode(content), license, tags, ...(collection ? { collection } : {}) }
  }

  private async create(c: any) {
    const parsed = await this.parseUploadBody(c)
    if ('error' in parsed) {
      return c.json({ error: parsed.error }, parsed.status)
    }
    const { source, source_type, content, tags, collection, license } = parsed
    const result = await this.ingestDocument({
      source,
      source_type,
      content,
      tags,
      collection,
      origin: 'upload',
      ...(license ? { license } : {}),
    })
    if (!result.ok) return c.json({ error: result.error }, result.status)
    return c.json(result.duplicate ? { ...result.entry, duplicate: true } : result.entry, result.duplicate ? 200 : 201)
  }

  private uploadFormats(definition: CollectionDefinition): { restricted: boolean; allowed: Set<string> } {
    const uploads = (definition.sources ?? []).filter((s): s is UploadsCollectionSource => s.type === 'uploads')
    return {
      restricted: uploads.some((s) => s.formats !== undefined),
      allowed: new Set(uploads.flatMap((s) => s.formats ?? []).map((f) => f.trim().toLowerCase())),
    }
  }

  /**
   * Shared ingestion path for uploads and pulled collection sources. Input is raw bytes so a
   * binary-capable processor receives exactly what was read; a source document and an upload with
   * the same hash converge on one stored document and add membership additively.
   */
  private async recordRejection(
    input: IngestInput,
    meta: ProcessMeta,
    hash: string,
    error: { code: string; message: string; failure?: ProcessingErrorRecord },
    processor: string | undefined,
    retainBytes: boolean,
  ): Promise<IngestRejectionRef> {
    const id = hash.replace(/^sha256:/, '')
    const dir = `knowledge/_rejected/${id}`
    const sourceKey = retainBytes ? `${dir}/source${meta.ext ?? '.bin'}` : undefined
    if (sourceKey) await this.cfg.storage.put(sourceKey, input.content)
    const manifestKey = `${dir}/manifest.json`
    const record: RejectedDocumentRecord = {
      hash,
      source: input.source,
      source_type: input.source_type,
      ...(meta.ext ? { ext: meta.ext } : {}),
      size_bytes: input.content.byteLength,
      ...(input.tags?.length ? { tags: input.tags } : {}),
      ...(input.collection ? { collection: input.collection } : {}),
      ...(input.license ? { license: input.license } : {}),
      origin: input.origin,
      ...(input.revision ? { source_revision: input.revision } : {}),
      ...(processor ? { processor } : {}),
      error,
      bytes_retained: Boolean(sourceKey),
      ...(sourceKey ? { source_key: sourceKey } : {}),
      rejected_at: new Date().toISOString(),
    }
    await this.cfg.storage.put(manifestKey, JSON.stringify(record, null, 2))
    return { manifest_key: manifestKey, ...(sourceKey ? { source_key: sourceKey } : {}) }
  }

  private async ingestDocument(input: IngestInput, batch?: IngestionBatch): Promise<IngestResult> {
    const collection = input.collection
    const collectionDefinition = collection ? this.knowledgeCollections.get(collection) : undefined
    if (collection && !collectionDefinition) {
      return { ok: false, error: { code: 'unknown_collection', message: `unknown knowledge collection: ${collection}` }, status: 400 }
    }
    if (input.origin === 'upload' && !collection && this.knowledgeCollections.size > 0) {
      return {
        ok: false,
        error: {
          code: 'collection_required',
          message: 'uploads must name a knowledge collection when collections are configured',
        },
        status: 400,
      }
    }

    const meta: ProcessMeta = {
      sourceType: input.source_type as ProcessMeta['sourceType'],
      ext: this.extOf(input.source),
      source: input.source,
      ...(this.cfg.env ? { env: this.cfg.env } : {}),
    }
    const hash = 'sha256:' + createHash('sha256').update(input.content).digest('hex')
    if (input.content.byteLength > (input.max_bytes ?? MAX_BYTES)) {
      const message = 'document exceeds size limit'
      const rejection = await this.recordRejection(input, meta, hash, { code: 'too_large', message }, undefined, true)
      return { ok: false, error: { code: 'too_large', message, rejection }, status: 413 }
    }
    if (input.origin === 'upload' && collectionDefinition) {
      const { restricted, allowed } = this.uploadFormats(collectionDefinition)
      if (restricted && (!meta.ext || !allowed.has(meta.ext))) {
        return {
          ok: false,
          error: {
            code: 'unsupported_type',
            message: `collection "${collection}" does not accept document type ${meta.ext ?? input.source_type}`,
          },
          status: 422,
        }
      }
    }
    const processor = processorFor(meta, this.processors)
    if (!processor) {
      return {
        ok: false,
        error: { code: 'unsupported_type', message: `unsupported document type: ${meta.ext ?? input.source_type}` },
        status: 422,
      }
    }

    const index = batch?.index ?? await this.readIndex()
    // Repository/arxiv ingestion is path-addressed: a tracked file must be represented even when
    // another path happens to have identical bytes (#487). Within the same path/content it still
    // deduplicates, so collection syncs remain idempotent. Explicit uploads keep content-hash dedup.
    const existing = Object.values(index.documents).find((d) =>
      d.hash === hash && (input.origin !== 'source' || d.source === input.source))
    if (existing) {
      if (collection && !existing.collections?.includes(collection)) {
        // Identical bytes are stored once; membership is additive so the same document can
        // participate in a training collection and a held-out evaluation collection.
        existing.collections = [...(existing.collections ?? []), collection]
        index.documents[existing.id] = existing
        await this.cfg.storage.put(`knowledge/${existing.id}/manifest.json`, JSON.stringify(existing, null, 2))
        if (!batch) {
          await this.writeIndex(index)
          await this.writeCollectionManifest(collection, index, undefined, 'document_stored', [existing.id])
          if (!this.syncing.has(collection)) await this.rebuildGraph(collection, index)
        }
      }
      return { ok: true, entry: existing, duplicate: true }
    }

    const priorSourceVersion = input.origin === 'source' && Object.values(index.documents).some((entry) => entry.source === input.source)
    this.ctx.emit('document/uploaded', { source: input.source, source_type: input.source_type })
    const attempts: ProcessingAttempt[] = []
    let processed!: ProcessedDoc
    const tryProcess = async (candidate: DocProcessor): Promise<
      | { ok: true; processed: ProcessedDoc }
      | { ok: false; failure: ReturnType<typeof failureFromError> }
    > => {
      const startedAt = new Date()
      const startedMs = Date.now()
      try {
        // A processor must never be able to alter the bytes we store.
        const result = await candidate.process(input.content.slice(), meta)
        const finishedAt = new Date()
        const parts = splitProcessedBy(result.processedBy)
        const attemptFormatter = parts.formatter
        attempts.push({
          parser: candidate.name,
          ...(attemptFormatter ? { formatter: attemptFormatter } : {}),
          started_at: startedAt.toISOString(),
          finished_at: finishedAt.toISOString(),
          elapsed_ms: finishedAt.getTime() - startedMs,
          ok: true,
        })
        return { ok: true, processed: result }
      } catch (error) {
        const failure = failureFromError(error, candidate.name)
        const finishedAt = new Date()
        attempts.push({
          parser: candidate.name,
          ...(failure.formatter ? { formatter: failure.formatter } : {}),
          started_at: startedAt.toISOString(),
          finished_at: finishedAt.toISOString(),
          elapsed_ms: finishedAt.getTime() - startedMs,
          ok: false,
          error: failure.record,
        })
        return { ok: false, failure }
      }
    }
    const first = await tryProcess(processor)
    if (processor.name === DOCLING_PROCESSOR_NAME) {
      const format = String(meta.ext ?? '').replace(/^\.+/, '').toLowerCase() || 'unknown'
      const status = first.ok ? 'success' : 'failed'
      const elapsed = attempts[attempts.length - 1]
      this.cfg.metrics?.counter('saip_docling_conversions_total', { format, status })
      this.cfg.metrics?.histogram('saip_docling_conversion_duration_seconds', { format, status }, Math.max(0, (elapsed?.elapsed_ms ?? 0) / 1000), DOCLING_DURATION_BUCKETS)
      this.cfg.metrics?.counter('saip_docling_input_bytes_total', { format, status }, input.content.byteLength)
    }
    if (first.ok) {
      processed = first.processed
    } else {
      const firstFailure = first.failure
      const message = firstFailure.record.message
      const rejection = await this.recordRejection(
        input, meta, hash, { code: 'processing_failed', message, failure: firstFailure.record },
        processor.name, true,
      )
      return {
        ok: false,
        error: { code: 'processing_failed', message, detail: firstFailure.record, rejection },
        status: 422,
      }
    }
    const processedParts = splitProcessedBy(processed.processedBy)
    const processedFormatter = processedParts.formatter
    this.ctx.emit('document/processed', {
      source: input.source, processed_by: processed.processedBy,
    })

    // The counter is per-process, so a restarted gateway would otherwise reuse today's earlier
    // ids and overwrite another document's index entry. Advance past every id already present.
    const todayPrefix = `doc-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-`
    let sequence = ++this.counter
    let id = `${todayPrefix}${String(sequence).padStart(3, '0')}`
    while (index.documents[id]) {
      sequence = ++this.counter
      id = `${todayPrefix}${String(sequence).padStart(3, '0')}`
    }
    const contentExt = meta.ext ?? '.txt'
    // #376 Phase 1c: preserve parsed frontmatter in the manifest for library filtering and provenance.
    const entry: DocIndexEntry = {
      id, source: input.source, source_type: input.source_type, hash, size_bytes: input.content.byteLength,
      processed_by: processed.processedBy, tags: input.tags, created_at: new Date().toISOString(),
      parser: processedParts.parser,
      ...(processedFormatter ? { formatter: processedFormatter } : {}),
      processing_attempts: attempts,
      ...(input.license ? { license: input.license } : {}),
      origin: input.origin,
      ...(input.revision ? { source_revision: input.revision } : {}),
      ...(processed.frontmatter ? { frontmatter: processed.frontmatter } : {}),
      ...(meta.ext ? { ext: meta.ext } : {}),
      ...(collection ? { collections: [collection] } : {}),
    }

    // `content<ext>` held the *processed* text and the upload itself was discarded, which made the
    // corpus a one-shot artifact: any change to a processor invalidated every document with nothing
    // left to re-run. Source bytes and processed bytes now live apart and are both named (#198).
    const sourceKey = `knowledge/${id}/source${contentExt}`
    const processedKey = `knowledge/${id}/processed.md`
    entry.source_key = sourceKey
    entry.processed_key = processedKey
    entry.canonical_format = processed.doclang ? 'doclang' : 'markdown'
    const doclangKey = processed.doclang ? `knowledge/${id}/doclang.dclg.xml` : undefined
    if (doclangKey && processed.doclang) {
      entry.doclang_key = doclangKey
      const version = doclangVersionOf(processed.doclang)
      if (version) entry.doclang_version = version
      entry.doclang_sha256 = createHash('sha256').update(processed.doclang).digest('hex')
    }
    // DocLang is the canonical stored document; processed.md is the derived
    // readability view retained for existing graph/benchmark consumers.
    // Bytes → assets → structure → manifest → index (§1.4). A crash before the manifest leaves an
    // orphan object, never an index entry pointing at bytes that were never written.
    const writes: Array<Promise<void>> = [
      this.cfg.storage.put(sourceKey, input.content),
      this.cfg.storage.put(processedKey, processed.intermediate),
      ...(doclangKey && processed.doclang ? [this.cfg.storage.put(doclangKey, processed.doclang)] : []),
    ]
    const assets: NonNullable<DocIndexEntry['assets']> = []
    const usedAssetKeys = new Set<string>()
    for (const asset of processed.assets ?? []) {
      const rawKey = String(asset.key ?? '').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^_+/, '')
      if (!rawKey) continue
      let key = rawKey
      let suffix = 1
      while (usedAssetKeys.has(key)) {
        const dot = rawKey.lastIndexOf('.')
        key = dot > 0 ? `${rawKey.slice(0, dot)}-${++suffix}${rawKey.slice(dot)}` : `${rawKey}-${++suffix}`
      }
      usedAssetKeys.add(key)
      writes.push(this.cfg.storage.put(`knowledge/${id}/assets/${key}`, asset.data))
      const sha256 = createHash('sha256').update(asset.data).digest('hex')
      assets.push({
        key, mime: asset.mime || 'application/octet-stream', size_bytes: asset.data.byteLength, sha256,
        ...(asset.alt ? { alt: asset.alt } : {}),
        ...(asset.source ? { source: asset.source } : {}),
      })
    }
    if (assets.length > 0) entry.assets = assets
    const structure = extractDocumentGraph(processed.intermediate, meta.ext, {
      ...(processed.links ? { links: processed.links } : {}),
      ...(assets.length > 0 ? { assets: assets.map((asset) => ({ key: asset.key, mime: asset.mime, alt: asset.alt })) } : {}),
    })
    const summary = summarizeDocumentStructure(structure)
    for (const asset of assets) {
      const node = structure.nodes.find((candidate) => candidate.type === 'asset' && candidate.asset_key === asset.key)
      if (node?.caption) asset.caption = node.caption
    }
    entry.structure_summary = summary
    if (summary.pages > 0) entry.pages = summary.pages
    writes.push(this.cfg.storage.put(`knowledge/${id}/structure.json`, JSON.stringify(structure, null, 2)))
    // Artifacts can upload concurrently; the manifest is the commit point after all of them.
    await Promise.all(writes)
    await this.cfg.storage.put(`knowledge/${id}/manifest.json`, JSON.stringify(entry, null, 2))
    index.documents[id] = entry
    if (batch?.changed) batch.changed.set(id, priorSourceVersion ? 'document_modified' : 'document_added')
    if (!batch) {
      await this.writeIndex(index)
      await this.materializeLibraries()
      if (collection) {
        await this.writeCollectionManifest(collection, index, undefined, 'document_stored', [id])
        if (!this.syncing.has(collection)) await this.rebuildGraph(collection, index)
      }
    }
    this.ctx.emit('data/stored', { kind: 'document', id })

    return { ok: true, entry, duplicate: false }
  }

  /** Commit a sync batch: one index write, one library pass, one collection manifest. */
  private async flushIngestionBatch(collection: string, batch: IngestionBatch): Promise<void> {
    await this.writeIndex(batch.index)
    await this.materializeLibraries()
    await this.writeCollectionManifest(collection, batch.index)
  }

  /**
   * Run the currently selected processor for an existing document without writing live objects.
   * Collection re-processing stages this preview, validates every document and only then applies;
   * a failed or partial run therefore leaves the live collection untouched.
   */
  async previewReprocessDocument(
    id: string,
    options: { expectedProcessor?: string; max_bytes?: number } = {},
  ): Promise<ReprocessPreview> {
    const index = await this.readIndex()
    const entry = index.documents[id]
    if (!entry) throw new ReprocessPreviewError('document_not_found', `document not found: ${id}`)
    if (!entry.source_key) {
      throw new ReprocessPreviewError('source_missing', `document ${id} has no source_key; re-processing requires retained source bytes`)
    }
    const bytes = await this.cfg.storage.getBytes(entry.source_key)
    if (!bytes) throw new ReprocessPreviewError('source_missing', `document ${id} source bytes are missing at ${entry.source_key}`)
    if (options.max_bytes !== undefined && bytes.byteLength > options.max_bytes) {
      throw new ReprocessPreviewError('too_large', `document ${id} source is ${bytes.byteLength} bytes, exceeding limit ${options.max_bytes}`)
    }
    const meta: ProcessMeta = {
      sourceType: entry.source_type as ProcessMeta['sourceType'],
      ext: entry.ext ?? this.extOf(entry.source),
      source: entry.source,
      ...(this.cfg.env ? { env: this.cfg.env } : {}),
    }
    const processor = processorFor(meta, this.processors)
    if (!processor) throw new ReprocessPreviewError('no_processor', `no document processor accepts ${entry.source}`)
    if (options.expectedProcessor && processor.name !== options.expectedProcessor) {
      throw new ReprocessPreviewError(
        'parser_not_selected',
        `expected processor "${options.expectedProcessor}" but selected "${processor.name}" for ${id}`,
      )
    }
    let processed: ProcessedDoc
    try {
      processed = await processor.process(new Uint8Array(bytes), meta)
    } catch (error) {
      const code = (error as any)?.code ?? 'parse_failed'
      const message = (error as any)?.message ?? String(error)
      throw new ReprocessPreviewError(String(code), message)
    }
    const assets = processed.assets ?? []
    const structure = extractDocumentGraph(processed.intermediate, meta.ext, {
      ...(processed.links ? { links: processed.links } : {}),
      ...(assets.length > 0 ? { assets: assets.map((asset) => ({ key: asset.key, mime: asset.mime, alt: asset.alt })) } : {}),
    })
    const summary = summarizeDocumentStructure(structure)
    for (const asset of assets) {
      const node = structure.nodes.find((candidate) => candidate.type === 'asset' && candidate.asset_key === asset.key)
      if (node?.caption) (asset as any).caption = node.caption
    }
    const {
      assets: _oldAssets, frontmatter: _oldFrontmatter,
      parser: _oldParser, formatter: _oldFormatter, processing_attempts: _oldAttempts,
      doclang_key: _oldDoclangKey, doclang_version: _oldDoclangVersion, doclang_sha256: _oldDoclangSha,
      canonical_format: _oldCanonicalFormat, ...rest
    } = entry
    const previewParts = splitProcessedBy(processed.processedBy)
    const manifest: Record<string, any> = {
      ...rest,
      processed_by: processed.processedBy,
      parser: previewParts.parser,
      canonical_format: processed.doclang ? 'doclang' : 'markdown',
      ...(processed.doclang ? {
        doclang_key: `knowledge/${entry.id}/doclang.dclg.xml`,
        doclang_version: doclangVersionOf(processed.doclang),
        doclang_sha256: createHash('sha256').update(processed.doclang).digest('hex'),
      } : {}),
      structure_summary: summary,
      ...(summary.pages > 0 ? { pages: summary.pages } : {}),
      ...(previewParts.formatter ? { formatter: previewParts.formatter } : {}),
      ...(processed.frontmatter ? { frontmatter: processed.frontmatter } : {}),
      ...(assets.length > 0
        ? {
            assets: assets.map((asset) => ({
              key: asset.key,
              mime: asset.mime,
              size_bytes: asset.data.byteLength,
              sha256: createHash('sha256').update(asset.data).digest('hex'),
              ...(asset.alt ? { alt: asset.alt } : {}),
              ...(asset.source ? { source: asset.source } : {}),
              ...((asset as any).caption ? { caption: (asset as any).caption } : {}),
            })),
          }
        : {}),
    }
    return {
      entry,
      processor: processor.name,
      processedBy: processed.processedBy,
      intermediate: processed.intermediate,
      doclang: processed.doclang,
      structure,
      assets,
      links: processed.links ?? [],
      manifest,
    }
  }

  /** Rebuild a knowledge collection's materialized graph after re-processing its documents. */
  async rebuildCollectionGraph(name: string): Promise<void> {
    if (!this.knowledgeCollections.has(name)) throw new Error(`unknown knowledge collection: ${name}`)
    await this.rebuildGraph(name)
  }

  private parseMeta(entry: DocIndexEntry): ProcessMeta {
    return {
      sourceType: entry.source_type as ProcessMeta['sourceType'],
      ext: entry.ext ?? this.extOf(entry.source),
      source: entry.source,
      ...(this.cfg.env ? { env: this.cfg.env } : {}),
    }
  }

  /** Current-form requirements for one stored document. */
  private async parseRequirements(entry: DocIndexEntry): Promise<ParseRequirement[]> {
    const meta = this.parseMeta(entry)
    const doclingFormat = await doclingFormatForMeta({ source: meta.source, ext: meta.ext })
    const requirements: ParseRequirement[] = []
    if (doclingFormat) {
      let valid = false
      if (entry.doclang_key) {
        const doclang = await this.cfg.storage.get(entry.doclang_key)
        if (doclang !== undefined && (!entry.doclang_sha256 || createHash('sha256').update(doclang).digest('hex') === entry.doclang_sha256)) valid = true
      }
      if (!valid && doclingConfigured(meta)) {
        requirements.push({ kind: 'doclang', target: DOCLING_PROCESSOR_NAME })
      } else if (!valid) {
        // Docling is not configured: current policy falls back to the local processor. If the stored
        // parser differs from that fallback, schedule a local reparse; when Docling is configured
        // later, a sync will detect the missing DocLang and enqueue a docling job.
        const processor = processorFor(meta, this.processors)
        const storedParser = entry.parser ?? splitProcessedBy(entry.processed_by ?? '').parser
        if (processor && !processorResultMatches(storedParser, processor.name)) requirements.push({ kind: 'processor', target: processor.name })
      }
    } else {
      const processor = processorFor(meta, this.processors)
      const storedParser = entry.parser ?? splitProcessedBy(entry.processed_by ?? '').parser
      if (processor && (!processorResultMatches(storedParser, processor.name) || Boolean(entry.doclang_key))) {
        requirements.push({ kind: 'processor', target: processor.name })
      }
    }
    const language = languageForExtension(meta.ext)
    if (language) {
      const target = parserVersionFor(language)
      let current = false
      const raw = await this.cfg.storage.get(`knowledge/${entry.id}/structure.json`)
      if (raw) {
        try { current = JSON.parse(raw)?.parser_version === target } catch { /* malformed structure needs a job */ }
      }
      if (!current) requirements.push({ kind: 'code-ast', target })
    }
    return requirements
  }

  /** Jobs to submit for a document whose bytes were just added or changed by an importer. */
  private async changedParseRequirements(entry: DocIndexEntry): Promise<ParseRequirement[]> {
    const meta = this.parseMeta(entry)
    const requirements: ParseRequirement[] = []
    if (await doclingFormatForMeta({ source: meta.source, ext: meta.ext }) && doclingConfigured(meta)) {
      requirements.push({ kind: 'doclang', target: DOCLING_PROCESSOR_NAME })
      return requirements
    }
    const language = languageForExtension(meta.ext)
    if (language) requirements.push({ kind: 'code-ast', target: parserVersionFor(language) })
    const processor = processorFor(meta, this.processors)
    if (processor) requirements.push({ kind: 'processor', target: processor.name })
    return requirements
  }

  private async enqueueParseJobsForCollection(
    collectionName: string,
    index: { documents: Record<string, DocIndexEntry> },
    changed: Map<string, 'document_added' | 'document_modified'>,
  ): Promise<number> {
    let queued = 0
    const now = new Date().toISOString()
    for (const entry of Object.values(index.documents)) {
      if (!(entry.collections ?? []).includes(collectionName)) continue
      const changedReason = changed.get(entry.id)
      const required = await this.parseRequirements(entry)
      const jobs = new Map<ParseJobKind, { target: string; reason: ParseJob['reason'] }>()
      for (const requirement of required) {
        jobs.set(requirement.kind, { target: requirement.target, reason: changedReason ?? 'parse_stale' })
      }
      if (changedReason) {
        for (const requirement of await this.changedParseRequirements(entry)) {
          if (!jobs.has(requirement.kind)) jobs.set(requirement.kind, { target: requirement.target, reason: changedReason })
        }
      }
      for (const [kind, job] of jobs) {
        await enqueueParseJob(this.cfg.storage, {
          collection: collectionName,
          document_id: entry.id,
          kind,
          target: job.target,
          source_hash: entry.hash ?? '',
          reason: job.reason,
          now,
        })
        queued += 1
      }
    }
    return queued
  }

  private async deleteDocumentObjects(id: string): Promise<number> {
    const keys = await this.cfg.storage.list(`knowledge/${id}/`)
    for (const key of keys) await this.cfg.storage.delete(key)
    return keys.length
  }

  private async retireDocumentFromCollection(
    id: string,
    collectionName: string,
    index: { documents: Record<string, DocIndexEntry> },
  ): Promise<'deleted' | 'unlinked'> {
    const entry = index.documents[id]
    if (!entry) return 'deleted'
    const remaining = (entry.collections ?? []).filter((name) => name !== collectionName && this.knowledgeCollections.has(name))
    if (remaining.length > 0) {
      entry.collections = remaining
      index.documents[id] = entry
      return 'unlinked'
    }
    await this.deleteDocumentObjects(id)
    delete index.documents[id]
    return 'deleted'
  }

  /** Retire an abstract fallback once the full-text PDF for the same arxiv id is stored. */
  private async retireAbstractFallbacks(
    collectionName: string,
    entry: DocIndexEntry,
    index: { documents: Record<string, DocIndexEntry> },
  ): Promise<void> {
    if (!entry.tags?.includes('fulltext:pdf')) return
    const arxivId = entry.tags.find((tag) => tag.startsWith('arxiv-id:'))
    if (!arxivId) return
    for (const [id, other] of Object.entries(index.documents)) {
      if (id === entry.id) continue
      if (other.collections?.includes(collectionName)
        && other.tags?.includes('fulltext:abstract-fallback')
        && other.tags?.includes(arxivId)) {
        await this.retireDocumentFromCollection(id, collectionName, index)
      }
    }
  }

  private async pruneGitSourceDocuments(
    collectionName: string,
    sourceIndex: number,
    current: Array<{ source: string; hash: string }>,
    index: { documents: Record<string, DocIndexEntry> },
  ): Promise<number> {
    const stale = gitSourceStaleIds(Object.values(index.documents), collectionName, sourceIndex, current)
    for (const id of stale) await this.retireDocumentFromCollection(id, collectionName, index)
    return stale.length
  }

  private async pruneLegacyDocuments(index: { documents: Record<string, DocIndexEntry> }): Promise<number> {
    const legacy = legacyDocumentIds(Object.values(index.documents), this.knowledgeCollections.keys())
    for (const id of legacy) await this.deleteDocumentObjects(id)
    for (const id of legacy) delete index.documents[id]
    return legacy.length
  }

  private async pruneOrphanKnowledgeObjects(index: { documents: Record<string, DocIndexEntry> }): Promise<number> {
    const keys = await this.cfg.storage.list('knowledge/')
    const orphans = new Map<string, string[]>()
    for (const key of keys) {
      const match = /^knowledge\/(doc-[^/]+)\//.exec(key)
      if (!match || index.documents[match[1]]) continue
      const list = orphans.get(match[1]) ?? []
      list.push(key)
      orphans.set(match[1], list)
    }
    for (const list of orphans.values()) for (const key of list) await this.cfg.storage.delete(key)
    return [...orphans.values()].reduce((sum, list) => sum + list.length, 0)
  }

  private async pruneUnreferencedAssets(index: { documents: Record<string, DocIndexEntry> }): Promise<number> {
    const keys = await this.cfg.storage.list('knowledge/')
    const byDoc = new Map<string, string[]>()
    for (const key of keys) {
      const match = /^knowledge\/(doc-[^/]+)\/assets\/(.+)$/.exec(key)
      if (!match) continue
      const list = byDoc.get(match[1]) ?? []
      list.push(match[2])
      byDoc.set(match[1], list)
    }
    let removed = 0
    for (const [id, stored] of byDoc) {
      const entry = index.documents[id]
      if (!entry) continue
      const manifestRaw = await this.cfg.storage.get(`knowledge/${id}/manifest.json`)
      let manifest: any = {}
      try { manifest = manifestRaw ? JSON.parse(manifestRaw) : {} } catch { manifest = {} }
      const structureRaw = await this.cfg.storage.get(`knowledge/${id}/structure.json`)
      let structure: any
      try { structure = structureRaw ? JSON.parse(structureRaw) : undefined } catch { structure = undefined }
      const processedKey = entry.processed_key ?? manifest.processed_key ?? `knowledge/${id}/processed.md`
      const processed = await this.cfg.storage.get(processedKey)
      const referenced = referencedAssetKeys(manifest, structure, processed)
      for (const key of stored) {
        if (referenced.has(key)) continue
        await this.cfg.storage.delete(`knowledge/${id}/assets/${key}`)
        removed += 1
      }
    }
    return removed
  }

  private async reconcileKnowledgeRepository(index: { documents: Record<string, DocIndexEntry> }): Promise<{
    legacy_removed: number
    orphan_assets_removed: number
    orphan_objects_removed: number
  }> {
    const legacy_removed = await this.pruneLegacyDocuments(index)
    const orphan_objects_removed = await this.pruneOrphanKnowledgeObjects(index)
    const orphan_assets_removed = await this.pruneUnreferencedAssets(index)
    return { legacy_removed, orphan_assets_removed, orphan_objects_removed }
  }

  private async executeCodeAstJob(
    id: string,
    index: { documents: Record<string, DocIndexEntry> },
    target: string,
  ): Promise<'parsed' | 'noop'> {
    const entry = index.documents[id]
    if (!entry) return 'noop'
    const ext = entry.ext ?? manifestExt(await this.cfg.storage.get(`knowledge/${id}/manifest.json`)) ?? this.extOf(entry.source)
    const language = languageForExtension(ext)
    if (!language) throw Object.assign(new Error(`document ${id} has no tree-sitter language for ${ext}`), { code: 'no_code_language' })
    const expected = target || parserVersionFor(language)
    const structureRaw = await this.cfg.storage.get(`knowledge/${id}/structure.json`)
    let oldStructure: any
    try { oldStructure = structureRaw ? JSON.parse(structureRaw) : undefined } catch { oldStructure = undefined }
    if (oldStructure?.parser_version === expected) return 'noop'
    const processedKey = entry.processed_key ?? `knowledge/${id}/processed.md`
    const processed = await this.cfg.storage.get(processedKey)
    if (processed === undefined) throw Object.assign(new Error(`processed text is missing for ${id}`), { code: 'processed_missing' })
    const manifestRaw = await this.cfg.storage.get(`knowledge/${id}/manifest.json`)
    let manifest: Record<string, any>
    try { manifest = manifestRaw ? JSON.parse(manifestRaw) : { ...entry } } catch { manifest = { ...entry } }
    const storedAssets = (Array.isArray(manifest.assets) ? manifest.assets : []).map((asset: any) => ({
      key: String(asset.key), ...(asset.mime ? { mime: asset.mime } : {}), ...(asset.alt ? { alt: asset.alt } : {}),
    })).filter((asset: any) => asset.key)
    const rebuilt = rebuildDocumentStructure({ processed, ext, manifest, oldStructure, storedAssets })
    await this.cfg.storage.put(`knowledge/${id}/structure.json`, JSON.stringify(rebuilt.structure, null, 2))
    await this.cfg.storage.put(`knowledge/${id}/manifest.json`, JSON.stringify(rebuilt.manifest, null, 2))
    index.documents[id] = rebuilt.manifest as DocIndexEntry
    return 'parsed'
  }

  private async applyReprocessPreview(
    entry: DocIndexEntry,
    preview: ReprocessPreview,
    index: { documents: Record<string, DocIndexEntry> },
  ): Promise<void> {
    const id = entry.id
    const keys = new Set<string>()
    const writes: Array<Promise<void>> = []
    for (const asset of preview.assets ?? []) {
      const key = String(asset.key)
      keys.add(key)
      writes.push(this.cfg.storage.put(`knowledge/${id}/assets/${key}`, asset.data))
    }
    const processedKey = entry.processed_key ?? `knowledge/${id}/processed.md`
    writes.push(this.cfg.storage.put(processedKey, preview.intermediate))
    const doclangKey = `knowledge/${id}/doclang.dclg.xml`
    if (preview.doclang) writes.push(this.cfg.storage.put(doclangKey, preview.doclang))
    writes.push(this.cfg.storage.put(`knowledge/${id}/structure.json`, JSON.stringify(preview.structure, null, 2)))
    writes.push(this.cfg.storage.put(`knowledge/${id}/manifest.json`, JSON.stringify(preview.manifest, null, 2)))
    await Promise.all(writes)
    const storedAssets = await this.cfg.storage.list(`knowledge/${id}/assets/`)
    for (const key of storedAssets) {
      const name = key.slice(`knowledge/${id}/assets/`.length)
      if (!keys.has(name)) await this.cfg.storage.delete(key)
    }
    if (!preview.doclang && entry.doclang_key) await this.cfg.storage.delete(entry.doclang_key)
    if (preview.doclang && entry.doclang_key && entry.doclang_key !== doclangKey) await this.cfg.storage.delete(entry.doclang_key)
    index.documents[id] = preview.manifest as DocIndexEntry
  }

  private async executeProcessorJob(
    id: string,
    index: { documents: Record<string, DocIndexEntry> },
    kind: 'processor' | 'doclang',
    target: string,
  ): Promise<'parsed' | 'noop'> {
    const entry = index.documents[id]
    if (!entry) return 'noop'
    const meta = this.parseMeta(entry)
    if (kind === 'doclang') {
      if (!await doclingFormatForMeta({ source: meta.source, ext: meta.ext })) return 'noop'
      if (entry.doclang_key) {
        const doclang = await this.cfg.storage.get(entry.doclang_key)
        if (doclang !== undefined && (!entry.doclang_sha256 || createHash('sha256').update(doclang).digest('hex') === entry.doclang_sha256)) return 'noop'
      }
      const preview = await this.previewReprocessDocument(id, { expectedProcessor: DOCLING_PROCESSOR_NAME })
      if (!preview.processedBy.startsWith(DOCLING_PROCESSOR_NAME) || !preview.doclang) {
        throw Object.assign(new Error(`Docling produced no DocLang for ${id}`), { code: 'doclang_missing' })
      }
      await this.applyReprocessPreview(entry, preview, index)
      return 'parsed'
    }
    const selected = processorFor(meta, this.processors)
    if (!selected) throw Object.assign(new Error(`no processor accepts ${entry.source}`), { code: 'no_processor' })
    if (selected.name !== target) {
      throw Object.assign(new Error(`selected processor ${selected.name} does not match job target ${target}`), { code: 'parser_not_selected' })
    }
    const storedParser = entry.parser ?? splitProcessedBy(entry.processed_by ?? '').parser
    if (storedParser === target && !entry.doclang_key) return 'noop'
    const preview = await this.previewReprocessDocument(id, { expectedProcessor: target })
    await this.applyReprocessPreview(entry, preview, index)
    return 'parsed'
  }

  /**
   * Drain queued parse jobs. Sync calls this after reconciliation and before graph rebuild so the
   * graph only observes current-form AST/DocLang/plain-text artifacts.
   */
  async drainParseJobs(options: { collection?: string; limit?: number } = {}): Promise<ParseJobDrainReport> {
    const all = await listParseJobs(this.cfg.storage, options.collection)
    const candidates = all.filter((job) => job.status === 'queued').slice(0, options.limit ?? Number.POSITIVE_INFINITY)
    if (candidates.length === 0) return { queued: 0, processed: 0, parsed: 0, noop: 0, failed: 0, jobs: [] }
    const index = await this.readIndex()
    let indexDirty = false
    let processed = 0
    let parsed = 0
    let noop = 0
    let failed = 0
    const parsedByCollection = new Map<string, Set<string>>()
    const results: ParseJobDrainReport['jobs'] = []
    let pendingDone: ParseJob[] = []
    const flushIndexAndJobs = async (): Promise<void> => {
      if (indexDirty) {
        await this.writeIndex(index)
        indexDirty = false
      }
      for (const done of pendingDone) {
        await writeParseJob(this.cfg.storage, done)
        results.push({ id: done.id, document_id: done.document_id, kind: done.kind, status: done.status, ...(done.result ? { result: done.result } : {}), ...(done.error ? { error: done.error } : {}) })
      }
      pendingDone = []
    }
    for (const job of candidates) {
      const now = new Date().toISOString()
      job.status = 'running'
      job.attempts += 1
      job.started_at = now
      job.updated_at = now
      await writeParseJob(this.cfg.storage, job)
      try {
        const result = job.kind === 'code-ast'
          ? await this.executeCodeAstJob(job.document_id, index, job.target)
          : await this.executeProcessorJob(job.document_id, index, job.kind, job.target)
        job.status = 'done'
        job.result = result
        job.updated_at = new Date().toISOString()
        job.finished_at = job.updated_at
        processed += 1
        if (result === 'parsed') {
          parsed += 1; indexDirty = true
          const docs = parsedByCollection.get(job.collection) ?? new Set<string>()
          docs.add(job.document_id)
          parsedByCollection.set(job.collection, docs)
        } else noop += 1
        pendingDone.push(job)
        if (pendingDone.length >= 20) await flushIndexAndJobs()
      } catch (error: any) {
        job.status = 'failed'
        job.error = { code: String(error?.code ?? 'parse_job_failed'), message: error instanceof Error ? error.message : String(error) }
        job.updated_at = new Date().toISOString()
        job.finished_at = job.updated_at
        await writeParseJob(this.cfg.storage, job)
        failed += 1
        processed += 1
        results.push({ id: job.id, document_id: job.document_id, kind: job.kind, status: job.status, error: job.error })
      }
    }
    await flushIndexAndJobs()
    for (const [collection, documents] of [...parsedByCollection].sort(([a], [b]) => a.localeCompare(b))) {
      await markGraphStale(this.cfg.storage, {
        category: 'parse', reason: 'parse_jobs_applied', collection, document_ids: [...documents].sort(),
      })
    }
    return { queued: candidates.length, processed, parsed, noop, failed, jobs: results }
  }

  async listParseJobs(): Promise<ParseJob[]> {
    return listParseJobs(this.cfg.storage)
  }

  private async finalizeCollectionMutation(
    collectionName: string,
    batch: IngestionBatch,
    report: CollectionSyncReport,
    reason: string,
  ): Promise<void> {
    report.cleanup = await this.reconcileKnowledgeRepository(batch.index)
    const queued = await this.enqueueParseJobsForCollection(collectionName, batch.index, batch.changed ?? new Map())
    await this.flushIngestionBatch(collectionName, batch)
    const drained = await this.drainParseJobs({ collection: collectionName })
    report.parse_jobs = { queued, processed: drained.processed, parsed: drained.parsed, noop: drained.noop, failed: drained.failed }
    report.failed += drained.failed
    const afterIndex = await this.readIndex()
    await this.writeCollectionManifest(collectionName, afterIndex, undefined, reason, [...(batch.changed?.keys() ?? [])])
    await this.rebuildGraph(collectionName, afterIndex)
  }

  /**
   * Dry-run-by-default backfill for already-migrated Docling documents (#489). Recomputes the
   * derived structure/manifest metadata from retained processed.md, the existing structure sidecar
   * and stored asset objects without invoking Docling. Dry-run never writes and never reads the
   * live single-writer lock; only explicit apply checks the lock and commits.
   */
  async backfillDoclingStructures(
    collectionName: string,
    options: { dryRun?: boolean } = {},
  ): Promise<{
    collection: string
    dryRun: boolean
    selected: number
    changed: number
    updated: number
    failures: Array<{ id: string; code: string; message: string }>
    documents: Array<{ id: string; changed: boolean; summary: ReturnType<typeof summarizeDocumentStructure>; assets: number }>
  }> {
    const dryRun = options.dryRun !== false
    const collection = this.knowledgeCollections.get(collectionName)
    if (!collection) throw new Error(`unknown collection: ${collectionName}`)
    if (!dryRun && await this.cfg.storage.exists(`reprocess/${collectionName}/apply.lock.json`)) {
      throw new Error(`collection ${collectionName} has an active apply lock; wait for it to be released`)
    }
    const collectionManifestRaw = await this.cfg.storage.get(`collections/${collectionName}/manifest.json`)
    if (!collectionManifestRaw) throw new Error(`collection ${collectionName} has no materialized manifest`)
    const members = (JSON.parse(collectionManifestRaw)?.members ?? []) as string[]
    const before = await readCollectionInputSnapshot(this.cfg.storage, collectionName)
    const index = await this.readIndex()
    const failures: Array<{ id: string; code: string; message: string }> = []
    const documents: Array<{ id: string; changed: boolean; summary: ReturnType<typeof summarizeDocumentStructure>; assets: number }> = []
    let selected = 0
    let changed = 0
    let updated = 0
    for (const id of members) {
      const entry = index.documents[id]
      if (!entry || !String(entry.processed_by ?? '').startsWith('pdf-docling-processor')) continue
      selected += 1
      try {
        const processed = await this.cfg.storage.get(`knowledge/${id}/processed.md`)
        if (processed === undefined) throw new Error('processed.md is missing')
        const manifestRaw = await this.cfg.storage.get(`knowledge/${id}/manifest.json`)
        if (!manifestRaw) throw new Error('manifest.json is missing')
        const manifest = JSON.parse(manifestRaw) as Record<string, any>
        const oldStructureRaw = await this.cfg.storage.get(`knowledge/${id}/structure.json`)
        const oldStructure = oldStructureRaw ? JSON.parse(oldStructureRaw) : undefined
        const existingAssets = Array.isArray(manifest.assets) ? manifest.assets : []
        const referencedAssets = new Set<string>()
        for (const asset of existingAssets) if (asset?.key) referencedAssets.add(String(asset.key))
        for (const node of Array.isArray(oldStructure?.nodes) ? oldStructure.nodes : []) {
          if (node?.type === 'asset' && node.asset_key) referencedAssets.add(String(node.asset_key))
        }
        for (const match of processed.matchAll(/!\[[^\]]*\]\(assets\/([^)]+)\)/g)) referencedAssets.add(match[1])
        const storedKeys = await this.cfg.storage.list(`knowledge/${id}/assets/`)
        const storedAssets = []
        for (const objectKey of storedKeys) {
          const key = objectKey.split('/').pop()!
          // Old page images can remain after a re-apply; never import unreferenced orphans.
          if (!referencedAssets.has(key)) continue
          const bytes = await this.cfg.storage.getBytes(objectKey)
          if (!bytes) continue
          const existing = existingAssets.find((asset: any) => asset.key === key)
          const oldNode = oldStructure?.nodes?.find((node: any) => node.type === 'asset' && node.asset_key === key)
          storedAssets.push({
            key,
            mime: existing?.mime ?? oldNode?.mime ?? 'application/octet-stream',
            ...(existing?.alt ?? oldNode?.alt ? { alt: existing?.alt ?? oldNode?.alt } : {}),
            ...(existing?.source ? { source: existing.source } : {}),
            size_bytes: bytes.byteLength,
            sha256: createHash('sha256').update(bytes).digest('hex'),
          })
        }
        const rebuilt = rebuildDocumentStructure({
          processed, ext: manifest.ext ?? entry.ext, manifest, oldStructure, storedAssets,
        })
        const beforeSignature = JSON.stringify({
          structure: oldStructure, pages: manifest.pages, summary: manifest.structure_summary, assets: manifest.assets,
        })
        const afterSignature = JSON.stringify({
          structure: rebuilt.structure, pages: rebuilt.manifest.pages,
          summary: rebuilt.manifest.structure_summary, assets: rebuilt.manifest.assets,
        })
        const documentChanged = beforeSignature !== afterSignature
        if (documentChanged) changed += 1
        if (!dryRun) {
          await this.cfg.storage.put(`knowledge/${id}/structure.json`, JSON.stringify(rebuilt.structure, null, 2))
          await this.cfg.storage.put(`knowledge/${id}/manifest.json`, JSON.stringify(rebuilt.manifest, null, 2))
          index.documents[id] = rebuilt.manifest as DocIndexEntry
          updated += 1
        }
        documents.push({ id, changed: documentChanged, summary: rebuilt.summary, assets: rebuilt.manifest.assets?.length ?? 0 })
      } catch (error) {
        failures.push({ id, code: 'backfill_failed', message: (error as Error).message })
      }
    }
    if (!dryRun) {
      await this.writeIndex(index)
      await this.rebuildGraph(collectionName, index)
      try {
        const digest = await knowledgeCollectionInputDigest(this.cfg.storage, collectionName)
        const snapshot = await updateCollectionInputSnapshot(this.cfg.storage, {
          collection: collectionName, kind: collection.kind, reason: 'structure_backfill', digest,
        })
        if (!before || before.digest !== snapshot.snapshot.digest) {
          await markCollectionDirty(this.cfg.storage, {
            collection: collectionName, kind: collection.kind, reason: 'structure_backfill', snapshot_id: snapshot.snapshot.id,
          })
          await markGraphStale(this.cfg.storage, { category: 'parse', reason: 'structure_backfill', collection: collectionName })
        }
      } catch (error) {
        process.stderr.write(`[saip-inference] WARNING: could not record ${collectionName} structure backfill snapshot: ${(error as Error).message}\n`)
      }
    }
    return { collection: collectionName, dryRun, selected, changed, updated, failures, documents }
  }

  /**
   * Rebuild legacy code structure graphs into graph v3 (#506). Pure extraction over the retained
   * processed text; dry-run by default. Existing legacy ids are mapped to `legacy_id` on matching
   * new nodes and the collection graph is regenerated after an apply.
   */
  async backfillCodeStructures(
    collectionName: string,
    options: { dryRun?: boolean } = {},
  ): Promise<{
    collection: string
    dryRun: boolean
    selected: number
    changed: number
    updated: number
    failures: Array<{ id: string; code: string; message: string }>
    documents: Array<{ id: string; changed: boolean; summary: ReturnType<typeof summarizeDocumentStructure>; legacy_ids: number }>
  }> {
    const dryRun = options.dryRun !== false
    const collection = this.knowledgeCollections.get(collectionName)
    if (!collection) throw new Error(`unknown collection: ${collectionName}`)
    if (!dryRun && await this.cfg.storage.exists(`reprocess/${collectionName}/apply.lock.json`)) {
      throw new Error(`collection ${collectionName} has an active apply lock; wait for it to be released`)
    }
    const collectionManifestRaw = await this.cfg.storage.get(`collections/${collectionName}/manifest.json`)
    if (!collectionManifestRaw) throw new Error(`collection ${collectionName} has no materialized manifest`)
    const members = (JSON.parse(collectionManifestRaw)?.members ?? []) as string[]
    const before = await readCollectionInputSnapshot(this.cfg.storage, collectionName)
    const index = await this.readIndex()
    const failures: Array<{ id: string; code: string; message: string }> = []
    const documents: Array<{ id: string; changed: boolean; summary: ReturnType<typeof summarizeDocumentStructure>; legacy_ids: number }> = []
    let selected = 0
    let changed = 0
    let updated = 0
    for (const id of members) {
      const entry = index.documents[id]
      if (!entry || !isCodeGraphFile(entry.ext, entry.source)) continue
      selected += 1
      try {
        const processedKey = entry.processed_key ?? `knowledge/${id}/processed.md`
        const processed = await this.cfg.storage.get(processedKey)
        if (processed === undefined) throw new Error('processed text is missing')
        const manifestRaw = await this.cfg.storage.get(`knowledge/${id}/manifest.json`)
        if (!manifestRaw) throw new Error('manifest.json is missing')
        const manifest = JSON.parse(manifestRaw) as Record<string, any>
        const oldStructureRaw = await this.cfg.storage.get(`knowledge/${id}/structure.json`)
        const oldStructure = oldStructureRaw ? JSON.parse(oldStructureRaw) : undefined
        const storedAssets = (Array.isArray(manifest.assets) ? manifest.assets : []).map((asset: any) => ({
          key: String(asset.key), ...(asset.mime ? { mime: asset.mime } : {}), ...(asset.alt ? { alt: asset.alt } : {}),
        })).filter((asset: any) => asset.key)
        const rebuilt = rebuildDocumentStructure({ processed, ext: entry.ext ?? manifest.ext, manifest, oldStructure, storedAssets })
        const beforeSignature = JSON.stringify({ structure: oldStructure, summary: manifest.structure_summary })
        const afterSignature = JSON.stringify({ structure: rebuilt.structure, summary: rebuilt.manifest.structure_summary })
        const documentChanged = beforeSignature !== afterSignature
        if (documentChanged) changed += 1
        if (!dryRun) {
          await this.cfg.storage.put(`knowledge/${id}/structure.json`, JSON.stringify(rebuilt.structure, null, 2))
          await this.cfg.storage.put(`knowledge/${id}/manifest.json`, JSON.stringify(rebuilt.manifest, null, 2))
          index.documents[id] = rebuilt.manifest as DocIndexEntry
          updated += 1
        }
        documents.push({ id, changed: documentChanged, summary: rebuilt.summary, legacy_ids: rebuilt.structure.nodes.filter((node) => node.legacy_id).length })
      } catch (error) {
        failures.push({ id, code: 'code_structure_rebuild_failed', message: (error as Error).message })
      }
    }
    if (!dryRun) {
      await this.writeIndex(index)
      await this.rebuildGraph(collectionName, index)
      try {
        const digest = await knowledgeCollectionInputDigest(this.cfg.storage, collectionName)
        const snapshot = await updateCollectionInputSnapshot(this.cfg.storage, {
          collection: collectionName, kind: collection.kind, reason: 'code_structure_backfill', digest,
        })
        if (!before || before.digest !== snapshot.snapshot.digest) {
          await markCollectionDirty(this.cfg.storage, {
            collection: collectionName, kind: collection.kind, reason: 'code_structure_backfill', snapshot_id: snapshot.snapshot.id,
          })
          await markGraphStale(this.cfg.storage, { category: 'parse', reason: 'code_structure_backfill', collection: collectionName })
        }
      } catch (error) {
        process.stderr.write(`[saip-inference] WARNING: could not record ${collectionName} code structure backfill snapshot: ${(error as Error).message}\n`)
      }
    }
    return { collection: collectionName, dryRun, selected, changed, updated, failures, documents }
  }

  /**
   * Read-only audit of collection membership and persisted document objects against the Docling
   * acceptance contract (#489). A member is accepted when it is either a pdf-docling document with
   * the required structure/manifest/assets, or a recorded named failure with its reason. Non-Docling
   * documents without a recorded failure are reported as incomplete.
   */
  async verifyCollection(collectionName: string): Promise<{
    collection: string
    generated_at: string
    totals: {
      total: number
      verified: number
      verified_docling: number
      recorded_failures: number
      remaining: number
      invalid_docling: number
      incomplete: number
    }
    membership: { members: number; missing_index: string[]; unlisted_documents: string[] }
    documents: Array<{
      id: string
      source?: string
      processed_by?: string
      status: 'verified' | 'failed' | 'invalid' | 'incomplete'
      accepted: boolean
      node_counts: { headings: number; paragraphs: number; tables: number; formulas: number; assets: number; page_markers: number; figure_captions: number }
      missing_fields: string[]
      missing_assets?: string[]
      reason?: string
      failure?: Record<string, any>
    }>
  }> {
    const collection = this.knowledgeCollections.get(collectionName)
    if (!collection) throw new Error(`unknown collection: ${collectionName}`)
    const collectionManifestRaw = await this.cfg.storage.get(`collections/${collectionName}/manifest.json`)
    if (!collectionManifestRaw) throw new Error(`collection ${collectionName} has no materialized manifest`)
    const rawMembers = ((JSON.parse(collectionManifestRaw)?.members ?? []) as string[])
    const members = [...new Set(rawMembers)]
    const index = await this.readIndex()

    // Named failures are recorded in the resumable reprocess state; use the newest one per document.
    const failureRecords = new Map<string, { code?: string; message?: string; run_id?: string; task_id?: string; updated_at?: string; source: string }>()
    const runKeys = (await this.cfg.storage.list(`reprocess/${collectionName}/runs/`)).filter((key) => key.endsWith('/state.json'))
    for (const key of runKeys) {
      try {
        const rawState = await this.cfg.storage.get(key)
        if (!rawState) continue
        const state = JSON.parse(rawState) as any
        for (const [id, detail] of Object.entries(state.documents ?? {})) {
          const d = detail as any
          if (d?.status !== 'failed' || !d?.failure) continue
          const code = typeof d.failure.code === 'string' ? d.failure.code : undefined
          const message = typeof d.failure.message === 'string' ? d.failure.message : undefined
          if (!code && !message) continue
          const record = {
            ...(code ? { code } : {}), ...(message ? { message } : {}),
            ...(state.run_id ? { run_id: String(state.run_id) } : {}),
            ...(d.failure.task_id ? { task_id: String(d.failure.task_id) } : {}),
            ...(d.updated_at ? { updated_at: String(d.updated_at) } : {}),
            source: `run:${state.run_id ?? key}`,
          }
          const existing = failureRecords.get(id)
          if (!existing || String(record.updated_at ?? '') >= String(existing.updated_at ?? '')) failureRecords.set(id, record)
        }
      } catch {
        // A malformed historical run state must not hide live collection verification.
      }
    }

    const documents: Array<any> = []
    for (const id of members) {
      const entry = index.documents[id]
      const base = { id, ...(entry?.source ? { source: entry.source } : {}), ...(entry?.processed_by ? { processed_by: entry.processed_by } : {}) }
      const emptyCounts = { headings: 0, paragraphs: 0, tables: 0, formulas: 0, assets: 0, page_markers: 0, figure_captions: 0 }
      if (!entry) {
        documents.push({
          ...base, status: 'incomplete', accepted: false, node_counts: emptyCounts,
          missing_fields: ['index_entry'], reason: 'document is missing from knowledge/_index.json',
        })
        continue
      }
      const processedBy = String(entry.processed_by ?? '')
      const isDocling = processedBy.startsWith('pdf-docling-processor')
      let manifest: any
      let structure: any
      let processed: string | undefined
      const readErrors: string[] = []
      const manifestRaw = await this.cfg.storage.get(`knowledge/${id}/manifest.json`)
      if (!manifestRaw) readErrors.push('manifest.json')
      else { try { manifest = JSON.parse(manifestRaw) } catch { readErrors.push('manifest.json') } }
      const structureRaw = await this.cfg.storage.get(`knowledge/${id}/structure.json`)
      if (!structureRaw) readErrors.push('structure.json')
      else { try { structure = JSON.parse(structureRaw) } catch { readErrors.push('structure.json') } }
      processed = await this.cfg.storage.get(`knowledge/${id}/processed.md`)
      if (processed === undefined) readErrors.push('processed.md')
      const nodes = Array.isArray(structure?.nodes) ? structure.nodes : []
      const ofType = (type: string) => nodes.filter((node: any) => node.type === type)
      const assetNodes = ofType('asset')
      const captionNodes = assetNodes.filter((node: any) => Boolean(node.caption))
      const figureNodes = ofType('figure').filter((node: any) => Boolean(node.caption))
      const node_counts = {
        headings: ofType('heading').length,
        paragraphs: ofType('paragraph').length,
        tables: ofType('table').length,
        formulas: ofType('formula').length,
        assets: assetNodes.length,
        page_markers: ofType('page').length,
        figure_captions: captionNodes.length + figureNodes.length,
      }
      if (!isDocling) {
        const stateFailure = failureRecords.get(id)
        let manifestFailure: Record<string, any> | undefined
        const failure = stateFailure ?? manifestFailure
        if (failure) {
          documents.push({
            ...base, status: 'failed', accepted: true, node_counts, missing_fields: [],
            reason: failure.message ?? failure.code ?? 'recorded failure', failure,
          })
        } else {
          documents.push({
            ...base, status: 'incomplete', accepted: false, node_counts,
            missing_fields: ['docling_processing'],
            reason: 'not processed by Docling and no recorded named failure',
          })
        }
        continue
      }
      const missing = new Set<string>(readErrors)
      const processedText = processed ?? ''
      const expectedTable = /^\s*\|.*\|\s*$/m.test(processedText) && /^\s*\|?\s*:?-{3,}/m.test(processedText)
      const nonTableText = processedText.split('\n').filter((line) => !/^\s*\|.*\|\s*$/.test(line)).join('\n')
      const expectedFormula = /\$\$[\s\S]*?\$\$/.test(nonTableText)
      const expectedCaption = /^(?:Figure|Fig\.)\s+\d+\s*[:.]/im.test(processedText)
      const manifestAssets = Array.isArray(manifest?.assets) ? manifest.assets : []
      const expectedImage = /!\[[^\]]*\]\(assets\/[^)]+\)/.test(processedText) || manifestAssets.length > 0
      if (!node_counts.page_markers) missing.add('structure:page')
      if (!node_counts.paragraphs) missing.add('structure:paragraph')
      if (expectedTable && !node_counts.tables) missing.add('structure:table')
      if (expectedFormula && !node_counts.formulas) missing.add('structure:formula')
      if (expectedImage && !node_counts.assets) missing.add('structure:asset')
      if (expectedCaption && !node_counts.figure_captions) missing.add('structure:figure_caption')
      if (manifest) {
        if (typeof manifest.pages !== 'number' || manifest.pages <= 0) missing.add('manifest:pages')
        const summary = manifest.structure_summary
        if (!summary || typeof summary !== 'object') missing.add('manifest:structure_summary')
        else {
          for (const key of ['headings', 'paragraphs', 'tables', 'formulas', 'assets', 'page_markers', 'pages']) {
            if (typeof summary[key] !== 'number') missing.add(`manifest:structure_summary:${key}`)
          }
          const expectedSummary: Record<string, number> = {
            headings: node_counts.headings, paragraphs: node_counts.paragraphs, tables: node_counts.tables,
            formulas: node_counts.formulas, assets: node_counts.assets, page_markers: node_counts.page_markers,
            pages: Math.max(0, ...ofType('page').map((node: any) => Number(node.page ?? 0))),
          }
          for (const [key, value] of Object.entries(expectedSummary)) {
            if (typeof summary[key] === 'number' && summary[key] !== value) missing.add(`manifest:structure_summary_mismatch:${key}`)
          }
        }
        if (expectedImage && manifestAssets.length === 0) missing.add('manifest:assets')
        if (expectedCaption) {
          const hasImageAssets = manifestAssets.length > 0 || assetNodes.length > 0
          if (hasImageAssets && !manifestAssets.some((asset: any) => asset?.caption)) missing.add('manifest:asset_captions')
          for (const node of captionNodes) {
            const asset = manifestAssets.find((candidate: any) => candidate?.key === node.asset_key)
            if (!asset?.caption) missing.add(`manifest:asset_caption:${node.asset_key}`)
          }
        }
      }
      const referencedAssets = new Set<string>()
      for (const node of assetNodes) if (node.asset_key) referencedAssets.add(String(node.asset_key))
      for (const asset of manifestAssets) if (asset?.key) referencedAssets.add(String(asset.key))
      for (const match of processedText.matchAll(/!\[[^\]]*\]\(assets\/([^)]+)\)/g)) referencedAssets.add(match[1])
      const stored = new Set(await this.cfg.storage.list(`knowledge/${id}/assets/`))
      const missingAssets: string[] = []
      for (const key of referencedAssets) {
        if (!stored.has(`knowledge/${id}/assets/${key}`)) {
          missing.add(`asset_object:${key}`)
          missingAssets.push(key)
        }
      }
      const missingFields = [...missing]
      if (missingFields.length) {
        documents.push({
          ...base, status: 'invalid', accepted: false, node_counts,
          missing_fields: missingFields, ...(missingAssets.length ? { missing_assets: missingAssets } : {}),
          reason: `missing persisted fields: ${missingFields.slice(0, 6).join(', ')}${missingFields.length > 6 ? '…' : ''}`,
        })
      } else {
        documents.push({ ...base, status: 'verified', accepted: true, node_counts, missing_fields: [] })
      }
    }
    const memberSet = new Set(members)
    const missingIndex = members.filter((id) => !index.documents[id])
    const unlistedDocuments = Object.values(index.documents)
      .filter((entry: any) => entry.collections?.includes(collectionName) && !memberSet.has(entry.id))
      .map((entry: any) => entry.id)
    const verifiedDocling = documents.filter((doc) => doc.status === 'verified').length
    const recordedFailures = documents.filter((doc) => doc.status === 'failed').length
    const invalidDocling = documents.filter((doc) => doc.status === 'invalid').length
    const incompleteCount = documents.filter((doc) => doc.status === 'incomplete').length
    return {
      collection: collectionName,
      generated_at: new Date().toISOString(),
      totals: {
        total: members.length,
        verified: verifiedDocling + recordedFailures,
        verified_docling: verifiedDocling,
        recorded_failures: recordedFailures,
        remaining: members.length - verifiedDocling - recordedFailures,
        invalid_docling: invalidDocling,
        incomplete: incompleteCount,
      },
      membership: { members: rawMembers.length, missing_index: missingIndex, unlisted_documents: unlistedDocuments },
      documents,
    }
  }

  private async list(c: any) {
    const tag = c.req.query('tag')
    const limit = Number(c.req.query('limit') ?? 50)
    const offset = Number(c.req.query('offset') ?? 0)
    const index = await this.readIndex()
    let entries = Object.values(index.documents)
    if (tag) entries = entries.filter((e) => e.tags?.includes(tag))
    const total = entries.length
    return c.json({ entries: entries.slice(offset, offset + limit), total, limit, offset })
  }

  /** Re-render a stored DocLang document through the Docling service, bypassing the model. */
  private async renderDocument(c: any) {
    const id = c.req.param('id')
    const index = await this.readIndex()
    const entry = index.documents[id]
    if (!entry) return c.json({ error: { message: `document not found: ${id}`, code: 'not_found' } }, 404)
    if (!entry.doclang_key) {
      return c.json({ error: { message: `document ${id} has no stored DocLang representation`, code: 'doclang_missing' } }, 409)
    }
    let body: any
    try { body = await c.req.json() } catch { body = {} }
    const format = typeof body?.format === 'string' ? body.format.trim() : ''
    if (!format) return c.json({ error: { message: 'format is required', code: 'invalid_request' } }, 400)
    const doclang = await this.cfg.storage.get(entry.doclang_key)
    if (doclang === undefined) return c.json({ error: { message: 'stored DocLang is missing', code: 'doclang_missing' } }, 409)
    const meta: ProcessMeta = {
      sourceType: entry.source_type as ProcessMeta['sourceType'],
      ...(entry.ext ? { ext: entry.ext } : {}),
      ...(entry.source ? { source: entry.source } : {}),
      ...(this.cfg.env ? { env: this.cfg.env } : {}),
    }
    const processor = this.processors.find((candidate) => candidate.renderDocLang && candidate.name === entry.parser)
      ?? this.processors.find((candidate) => candidate.renderDocLang)
    if (!processor?.renderDocLang) {
      return c.json({ error: { message: 'no processor can render DocLang in this deployment', code: 'renderer_unavailable' } }, 503)
    }
    try {
      const rendered = await processor.renderDocLang(doclang, format, meta, entry.assets ?? [])
      return c.json({ id, format: rendered.format, content: rendered.content, assets: entry.assets ?? [] })
    } catch (error: any) {
      const code = String(error?.code ?? 'docling_render_failed')
      return c.json({ error: { code, message: String(error?.message ?? error) } }, code === 'docling_unsupported_output' ? 400 : 502)
    }
  }

  private async remove(c: any) {
    const id = c.req.param('id')
    const index = await this.readIndex()
    if (!index.documents[id]) return c.json({ error: { message: 'not found', code: 'not_found' } }, 404)
    const memberships = index.documents[id].collections ?? []
    const extKeys = await this.cfg.storage.list(`knowledge/${id}/`)
    for (const k of extKeys) await this.cfg.storage.delete(k)
    delete index.documents[id]
    await this.writeIndex(index)
    await this.materializeLibraries()
    for (const name of memberships) {
      if (this.knowledgeCollections.has(name)) await this.writeCollectionManifest(name, index, undefined, 'document_removed', [id])
    }
    for (const name of memberships) {
      if (this.knowledgeCollections.has(name)) await this.rebuildGraph(name, index)
    }
    return c.body(null, 204)
  }

  private async listCollections(c: any) {
    const entries: CollectionManifest[] = []
    for (const name of this.knowledgeCollections.keys()) {
      const manifest = await this.readCollectionManifest(name)
      if (manifest) entries.push(manifest)
    }
    return c.json({ entries, total: entries.length })
  }

  private async getCollection(c: any) {
    const name = c.req.param('name')
    if (!this.knowledgeCollections.has(name)) {
      return c.json({ error: { message: `unknown collection: ${name}`, code: 'not_found' } }, 404)
    }
    const manifest = await this.readCollectionManifest(name)
    if (!manifest) {
      return c.json({ error: { message: `collection manifest not found: ${name}`, code: 'not_found' } }, 404)
    }
    return c.json(manifest)
  }

  private async collectionStatus(c: any) {
    const name = c.req.param('name')
    const collection = this.knowledgeCollections.get(name)
    if (!collection) {
      return c.json({ error: { message: `unknown collection: ${name}`, code: 'not_found' } }, 404)
    }
    // One definition of freshness/sync failures for the inference Data API and the training
    // profile-loop status surface (#481). The graph summary joins the durability view (#487).
    const status = await readCollectionRuntimeStatus(this.cfg.storage, collection)
    let graph: { key: string; generated_at?: string; summary?: unknown } | undefined
    try {
      const raw = await this.cfg.storage.get(collectionGraphKey(name))
      if (raw) {
        const parsed = JSON.parse(raw)
        graph = { key: collectionGraphKey(name), generated_at: parsed.generated_at, summary: parsed.summary }
      }
    } catch { /* a corrupt graph is reported as absent; training does not depend on this summary */ }
    return c.json({ ...status, ...(graph ? { graph } : {}) }, 200)
  }

  /** Materialize the unified DocLang + AST graph across knowledge collections (#506). */
  async rebuildUnifiedGraph(
    collections?: string[],
    options: { snapshot?: boolean; tableProjection?: 'compact' | 'expanded' } = {},
  ): Promise<KnowledgeGraph> {
    const selected = collections?.length
      ? [...new Set(collections)]
      : [...this.knowledgeCollections.entries()].filter(([, definition]) => definition.evaluation !== true).map(([name]) => name)
    for (const name of selected) {
      if (!this.knowledgeCollections.has(name)) throw new Error(`unknown collection: ${name}`)
    }
    const index = await this.readIndex()
    return materializeUnifiedKnowledgeGraph(
      this.cfg.storage,
      Object.values(index.documents) as GraphDocumentEntry[],
      {
        collections: selected.sort(),
        ...(options.snapshot !== undefined ? { snapshot: options.snapshot } : {}),
        ...(options.tableProjection ? { tableProjection: options.tableProjection } : {}),
      },
    )
  }

  async unifiedGraphStatus(): Promise<{
    materialized: boolean
    snapshot_id?: string
    previous_snapshot_id?: string
    generated_at?: string
    collections?: string[]
    summary?: KnowledgeGraph['summary']
    quality?: UnifiedGraphQualityMetrics
    snapshots?: UnifiedGraphSnapshotMeta[]
    freshness?: GraphFreshnessState
    freshness_error?: string
    stale?: boolean
  }> {
    const graph = await readUnifiedKnowledgeGraph(this.cfg.storage)
    const snapshots = await listUnifiedGraphSnapshots(this.cfg.storage)
    let freshness: GraphFreshnessState | undefined
    let freshnessError: string | undefined
    try { freshness = await readGraphFreshness(this.cfg.storage) } catch (error) { freshnessError = error instanceof Error ? error.message : String(error) }
    const stale = graph ? (freshnessError !== undefined || graphFreshnessIsStale(freshness, graph.snapshot_id)) : freshness?.status === 'stale'
    if (!graph) return {
      materialized: false, snapshots,
      ...(freshness ? { freshness } : {}),
      ...(freshnessError ? { freshness_error: freshnessError } : {}),
      stale: Boolean(stale),
    }
    return {
      materialized: true,
      ...(graph.snapshot_id ? { snapshot_id: graph.snapshot_id } : {}),
      ...(graph.previous_snapshot_id ? { previous_snapshot_id: graph.previous_snapshot_id } : {}),
      generated_at: graph.generated_at,
      collections: graph.collections,
      summary: graph.summary,
      quality: unifiedGraphQualityMetrics(graph),
      snapshots,
      ...(freshness ? { freshness } : {}),
      ...(freshnessError ? { freshness_error: freshnessError } : {}),
      stale: Boolean(stale),
    }
  }

  private async unifiedGraphStatusRoute(c: any) {
    return c.json(await this.unifiedGraphStatus(), 200)
  }

  /** Validate table projection, load the current graph and refuse stale/unreadable freshness state. */
  async graphQueryView(tableProjection?: string | TableProjection): Promise<{ graph: KnowledgeGraph; freshness?: GraphFreshnessState }> {
    if (tableProjection !== undefined && !isTableProjection(tableProjection)) {
      throw new GraphQueryError('invalid_table_projection', 'tableProjection must be "compact" or "expanded"', undefined, 400)
    }
    const graph = await readUnifiedKnowledgeGraph(this.cfg.storage)
    if (!graph) throw new GraphQueryError('graph_not_materialized', 'unified knowledge graph has not been materialized', undefined, 404)
    let freshness: GraphFreshnessState | undefined
    try { freshness = await readGraphFreshness(this.cfg.storage) } catch (error) {
      throw new GraphQueryError('graph_stale', `materialized unified graph freshness state is unreadable: ${error instanceof Error ? error.message : String(error)}`, { snapshot_id: graph.snapshot_id }, 409)
    }
    if (graphFreshnessIsStale(freshness, graph.snapshot_id)) {
      throw new GraphQueryError('graph_stale', `materialized unified graph ${graph.snapshot_id ?? ''} is stale; rebuild before querying`, {
        snapshot_id: graph.snapshot_id, freshness, invalidated_edges: freshness?.invalidated_edges.length ?? 0,
      }, 409)
    }
    return { graph: applyGraphTableProjection(graph, tableProjection === 'expanded' ? 'expanded' : 'compact'), ...(freshness ? { freshness } : {}) }
  }

  async lookupUnifiedGraphNode(id: string, options: { tableProjection?: TableProjection | string } = {}): Promise<KnowledgeGraphNode> {
    const view = await this.graphQueryView(options.tableProjection)
    return lookupGraphNode(view.graph, id)
  }

  async expandUnifiedGraphNeighbors(
    id: string, options: GraphQueryOptions & { tableProjection?: TableProjection | string } = {},
  ): Promise<GraphNeighborResult> {
    const view = await this.graphQueryView(options.tableProjection)
    return expandGraphNeighbors(view.graph, id, options)
  }

  async traverseUnifiedGraphSubgraph(
    id: string, options: GraphQueryOptions & { tableProjection?: TableProjection | string } = {},
  ): Promise<GraphSubgraphResult> {
    const view = await this.graphQueryView(options.tableProjection)
    return traverseGraphSubgraph(view.graph, id, options)
  }

  async pruneUnifiedGraph(options: PruneUnifiedKnowledgeGraphOptions = {}): Promise<PruneUnifiedKnowledgeGraphReport> {
    return pruneUnifiedKnowledgeGraph(this.cfg.storage, options)
  }

  private graphQueryError(c: any, error: unknown) {
    const code = error instanceof GraphQueryError ? error.code : 'graph_query_failed'
    const status = error instanceof GraphQueryError ? error.status : 500
    const message = error instanceof Error ? error.message : String(error)
    return c.json({ error: { code, message, ...(error instanceof GraphQueryError && error.details ? { details: error.details } : {}) } }, status)
  }

  private async unifiedGraph(c: any) {
    try {
      const view = await this.graphQueryView(c.req.query('tableProjection'))
      c.header('X-Graph-Freshness', view.freshness?.status ?? 'unknown')
      return c.json(view.graph)
    } catch (error) { return this.graphQueryError(c, error) }
  }

  private async unifiedGraphSnapshots(c: any) {
    return c.json({ snapshots: await listUnifiedGraphSnapshots(this.cfg.storage) })
  }

  private async unifiedGraphSnapshot(c: any) {
    const rawProjection = c.req.query('tableProjection')
    if (rawProjection !== undefined && !isTableProjection(rawProjection)) {
      return c.json({ error: { code: 'invalid_table_projection', message: 'tableProjection must be "compact" or "expanded"' } }, 400)
    }
    const graph = await readUnifiedGraphSnapshot(this.cfg.storage, c.req.param('id'))
    if (!graph) return c.json({ error: { message: 'snapshot not found', code: 'not_found' } }, 404)
    let freshness: GraphFreshnessState | undefined
    try { freshness = await readGraphFreshness(this.cfg.storage) } catch (error) {
      return c.json({ error: { code: 'graph_stale', message: `materialized unified graph freshness state is unreadable: ${error instanceof Error ? error.message : String(error)}` } }, 409)
    }
    if (freshness?.status === 'stale') {
      return c.json({ error: { code: 'graph_stale', message: 'current unified graph is stale; rebuild before reading graph snapshots', details: { freshness, invalidated_edges: freshness.invalidated_edges.length } } }, 409)
    }
    c.header('X-Graph-Freshness', freshness?.status ?? 'unknown')
    return c.json(applyGraphTableProjection(graph, rawProjection === 'expanded' ? 'expanded' : 'compact'))
  }

  private async unifiedGraphNodeQuery(c: any) {
    try {
      const id = c.req.param('id') ?? c.req.query('id')
      const view = await this.graphQueryView(c.req.query('tableProjection'))
      const node = lookupGraphNode(view.graph, id ?? '')
      c.header('X-Graph-Freshness', view.freshness?.status ?? 'unknown')
      return c.json({ node, freshness: view.freshness?.status ?? 'unknown' })
    } catch (error) { return this.graphQueryError(c, error) }
  }

  private async unifiedGraphNeighborsQuery(c: any) {
    try {
      const id = c.req.param('id') ?? c.req.query('id')
      const view = await this.graphQueryView(c.req.query('tableProjection'))
      const result = expandGraphNeighbors(view.graph, id ?? '', {
        direction: c.req.query('direction'),
        limit: c.req.query('limit'),
        edge_types: c.req.query('edgeTypes') ?? c.req.query('edge_types'),
      })
      c.header('X-Graph-Freshness', view.freshness?.status ?? 'unknown')
      return c.json({ ...result, freshness: view.freshness?.status ?? 'unknown' })
    } catch (error) { return this.graphQueryError(c, error) }
  }

  private async unifiedGraphSubgraphQuery(c: any) {
    try {
      const start = c.req.query('start') ?? c.req.query('id')
      const view = await this.graphQueryView(c.req.query('tableProjection'))
      const result = traverseGraphSubgraph(view.graph, start ?? '', {
        direction: c.req.query('direction'),
        depth: c.req.query('depth'),
        limit: c.req.query('limit'),
        edge_types: c.req.query('edgeTypes') ?? c.req.query('edge_types'),
      })
      c.header('X-Graph-Freshness', view.freshness?.status ?? 'unknown')
      return c.json({ ...result, freshness: view.freshness?.status ?? 'unknown' })
    } catch (error) { return this.graphQueryError(c, error) }
  }

  private async rebuildUnifiedGraphRoute(c: any) {
    let body: any = {}
    try { body = await c.req.json() } catch { body = {} }
    const collections = Array.isArray(body?.collections) ? body.collections.map(String) : undefined
    const tableProjection = body?.tableProjection
    if (tableProjection !== undefined && tableProjection !== 'compact' && tableProjection !== 'expanded') {
      return c.json({ error: { code: 'graph_rebuild_failed', message: 'tableProjection must be "compact" or "expanded"' } }, 400)
    }
    try {
      const graph = await this.rebuildUnifiedGraph(collections, {
        ...(body?.snapshot !== undefined ? { snapshot: body.snapshot !== false } : {}),
        ...(tableProjection ? { tableProjection } : {}),
      })
      return c.json({ snapshot_id: graph.snapshot_id, previous_snapshot_id: graph.previous_snapshot_id, summary: graph.summary, generated_at: graph.generated_at })
    } catch (error) {
      return c.json({ error: { code: 'graph_rebuild_failed', message: (error as Error).message } }, 400)
    }
  }

  private async pruneUnifiedGraphRoute(c: any) {
    let body: any = {}
    try { body = await c.req.json() } catch { body = {} }
    try {
      const report = await this.pruneUnifiedGraph({
        apply: body?.apply === true,
        ...(body?.keepSnapshots !== undefined ? { keepSnapshots: Number(body.keepSnapshots) } : {}),
        ...(body?.tombstoneAgeDays !== undefined ? { tombstoneAgeDays: Number(body.tombstoneAgeDays) } : {}),
      })
      return c.json(report)
    } catch (error: any) {
      const code = String(error?.code ?? 'graph_prune_failed')
      const status = code === 'graph_not_materialized' ? 404 : code === 'invalid_prune_options' ? 400 : 500
      return c.json({ error: { code, message: error instanceof Error ? error.message : String(error) } }, status)
    }
  }

  /** Read the durable, collection-level linked graph index (#487). */
  private async collectionGraph(c: any) {
    const name = c.req.param('name')
    if (!this.knowledgeCollections.has(name)) {
      return c.json({ error: { message: `unknown collection: ${name}`, code: 'not_found' } }, 404)
    }
    const raw = await this.cfg.storage.get(collectionGraphKey(name))
    if (!raw) return c.json({ error: { message: `collection "${name}" has no graph index; sync or upload a document first`, code: 'graph_not_materialized' } }, 404)
    try {
      return c.json(JSON.parse(raw), 200)
    } catch {
      return c.json({ error: { message: `collection "${name}" graph index is not readable JSON`, code: 'graph_unreadable' } }, 500)
    }
  }

  /** Rebuild one collection's linked graph index from current member structures and assets. */
  private async rebuildGraph(collection: string, index?: { documents: Record<string, DocIndexEntry> }): Promise<void> {
    const current = index ?? await this.readIndex()
    const started = Date.now()
    try {
      const graph = await rebuildCollectionGraph(this.cfg.storage, collection, Object.values(current.documents) as GraphDocumentEntry[])
      const summary = graph.summary
      const observe = (obj: Record<string, unknown>) => void this.cfg.workflowMetrics?.observe(obj)
      observe({
        workflow: 'knowledge-graph', stage: 'graph.rebuilt', source: 'inference', outcome: 'succeeded',
        dimensions: { collection, status: 'succeeded' },
        measures: { runs: 1, duration_seconds: Math.max(0, (Date.now() - started) / 1000), documents: summary.documents, unresolved_links: summary.unresolved_links },
      })
      observe({
        workflow: 'knowledge-graph', stage: 'graph.links', source: 'inference', outcome: 'succeeded',
        dimensions: { collection, status: 'unresolved' }, measures: { links: summary.unresolved_links },
      })
      observe({
        workflow: 'knowledge-graph', stage: 'graph.links', source: 'inference', outcome: 'succeeded',
        dimensions: { collection, status: 'external' }, measures: { links: summary.external_links },
      })
    } catch (error) {
      void this.cfg.workflowMetrics?.observe({
        workflow: 'knowledge-graph', stage: 'graph.rebuilt', source: 'inference', outcome: 'failed',
        dimensions: { collection, status: 'failed' },
        measures: { runs: 1, duration_seconds: Math.max(0, (Date.now() - started) / 1000) },
      })
      throw error
    }
  }

  /** Public seam used by the HTTP route, CLI and jobs. */
  async syncKnowledgeCollection(name: string, options: { sourceTypes?: string[] } = {}): Promise<CollectionSyncReport> {
    const collection = this.knowledgeCollections.get(name)
    if (!collection) throw Object.assign(new Error(`unknown collection: ${name}`), { code: 'not_found' })
    if (this.syncing.has(name)) throw Object.assign(new Error(`sync already running for collection: ${name}`), { code: 'sync_in_progress' })
    this.syncing.add(name)
    const syncStarted = Date.now()
    try {
      const before = await readCollectionInputSnapshot(this.cfg.storage, name)
      const batch: IngestionBatch = { index: await this.readIndex(), changed: new Map() }
      const report = await this.runCollectionSync(collection, batch, options)
      await this.finalizeCollectionMutation(name, batch, report, 'collection_sync')
      this.cfg.metrics?.counter('saip_collection_syncs_total', { collection: name, status: report.failed > 0 ? 'failed' : 'success' })
      this.cfg.metrics?.gauge('saip_collection_last_sync_timestamp_seconds', { collection: name }, Date.now() / 1000)
      void this.cfg.workflowMetrics?.observe({
        workflow: 'import', stage: 'collection.synced', source: 'inference',
        outcome: report.failed > 0 ? 'failed' : 'succeeded',
        dimensions: { provider: [...new Set((collection.sources ?? []).map((source: any) => source.type))].sort().join('+') || 'uploads', collection: name, status: report.failed > 0 ? 'failed' : 'succeeded' },
        measures: {
          runs: 1, documents: report.ingested, duplicates: report.duplicates, failures: report.failed,
          duration_seconds: Math.max(0, (Date.now() - syncStarted) / 1000),
        },
      })
      void this.cfg.workflowMetrics?.observe({
        workflow: 'import', stage: 'collection.cursor', source: 'inference', outcome: 'succeeded',
        dimensions: { provider: 'mixed', collection: name }, measures: { cursor_timestamp: Date.now() / 1000 },
      })
      try {
        // #483: sync ends with a durable snapshot. An unchanged sync produces no new snapshot and no
        // dirty marker; a changed one marks the collection with the snapshot id for the orchestrator.
        const digest = await knowledgeCollectionInputDigest(this.cfg.storage, name)
        const updated = await updateCollectionInputSnapshot(this.cfg.storage, {
          collection: name, kind: collection.kind, reason: 'collection_sync', digest,
        })
        if (!before || before.digest !== updated.snapshot.digest) {
          await markCollectionDirty(this.cfg.storage, {
            collection: name, kind: collection.kind, reason: 'collection_sync', snapshot_id: updated.snapshot.id,
          })
        }
      } catch (error) {
        process.stderr.write(`[saip-inference] WARNING: could not record collection ${name} sync snapshot: ${(error as Error).message}\n`)
      }
      return report
    } catch (error) {
      this.cfg.metrics?.counter('saip_collection_syncs_total', { collection: name, status: 'failed' })
      void this.cfg.workflowMetrics?.observe({
        workflow: 'import', stage: 'collection.synced', source: 'inference', outcome: 'failed',
        dimensions: { provider: 'mixed', collection: name, status: 'failed' },
        measures: { runs: 1, failures: 1, duration_seconds: Math.max(0, (Date.now() - syncStarted) / 1000) },
      })
      throw error
    } finally {
      this.syncing.delete(name)
    }
  }


  /**
   * Move or merge collection membership without re-ingesting source bytes (#543).
   * Documents are path-addressed, so changing a collection name/source order rewrites source paths,
   * tags, manifests, source state, parse jobs and rejections; removed documents are pruned by the
   * normal reconciliation pass and affected collection manifests/graphs are rebuilt. The caller
   * updates saip.yaml after this succeeds.
   */
  async applyCollectionLayout(plan: CollectionLayoutPlan): Promise<CollectionLayoutReport> {
    const oldCollections = new Map(this.knowledgeCollections)
    const newCollections = new Map(plan.knowledgeCollections.filter((c) => c.kind === 'knowledge').map((c) => [c.name, c]))
    for (const mapping of plan.collections) {
      if (!oldCollections.has(mapping.from)) throw new Error(`unknown old collection: ${mapping.from}`)
      if (mapping.to && !newCollections.has(mapping.to)) throw new Error(`unknown new collection: ${mapping.to}`)
    }
    for (const mapping of plan.sources) {
      if (!oldCollections.has(mapping.from.collection)) throw new Error(`unknown old collection: ${mapping.from.collection}`)
      if (mapping.to && !newCollections.has(mapping.to.collection)) throw new Error(`unknown new collection: ${mapping.to.collection}`)
    }
    for (const name of plan.affectedCollections) {
      if (!newCollections.has(name)) throw new Error(`unknown affected collection: ${name}`)
    }
    const collectionDest = new Map(plan.collections.map((m) => [m.from, m.to]))
    const prefixOf = (ref: CollectionSourceRef) => `${ref.collection}-${ref.index}/`
    const prefixes = plan.sources.map((mapping) => ({
      mapping,
      fromName: `${mapping.from.collection}-${mapping.from.index}`,
      toName: mapping.to ? `${mapping.to.collection}-${mapping.to.index}` : undefined,
      oldPrefix: prefixOf(mapping.from),
    }))
    const rewriteTags = (tags: string[] | undefined, fromName: string, toName: string, sourceType: string) => {
      if (!tags) return tags
      const kind = sourceType === 'git' ? 'github' : sourceType === 'arxiv' ? 'arxiv' : undefined
      return kind ? tags.map((tag) => tag === `${kind}/${fromName}` ? `${kind}/${toName}` : tag) : [...tags]
    }
    const index = await this.readIndex()
    let updated = 0
    let deleted = 0
    let unchanged = 0
    for (const [id, doc] of Object.entries(index.documents)) {
      const memberships = doc.collections ?? []
      if (!memberships.length) { unchanged++; continue }
      const nextCollections = new Set<string>()
      let sourceRewrite: { fromName: string; toName: string; sourceType: string } | undefined
      for (const oldCollection of memberships) {
        const match = prefixes.find((candidate) => candidate.mapping.from.collection === oldCollection
          && String(doc.source ?? '').startsWith(candidate.oldPrefix))
        if (match) {
          if (!match.mapping.to) continue
          nextCollections.add(match.mapping.to.collection)
          if (!sourceRewrite || match.fromName === sourceRewrite.fromName) {
            sourceRewrite = { fromName: match.fromName, toName: match.toName!, sourceType: match.mapping.from.type }
          }
          continue
        }
        const destination = collectionDest.get(oldCollection) ?? oldCollection
        if (destination) nextCollections.add(destination)
      }
      if (nextCollections.size === 0) {
        delete index.documents[id]
        deleted++
        continue
      }
      const collections = [...nextCollections].sort()
      let source = String(doc.source ?? '')
      let tags = doc.tags ? [...doc.tags] : undefined
      if (sourceRewrite && source.startsWith(`${sourceRewrite.fromName}/`)) {
        source = `${sourceRewrite.toName}/${source.slice(sourceRewrite.fromName.length + 1)}`
        tags = rewriteTags(tags, sourceRewrite.fromName, sourceRewrite.toName, sourceRewrite.sourceType)
      }
      const changed = source !== doc.source
        || JSON.stringify(collections) !== JSON.stringify([...memberships].sort())
        || (tags !== undefined && JSON.stringify(tags) !== JSON.stringify(doc.tags))
      if (!changed) { unchanged++; continue }
      const next = { ...doc, source, collections, ...(tags ? { tags } : {}) }
      index.documents[id] = next
      await this.cfg.storage.put(`knowledge/${id}/manifest.json`, JSON.stringify(next, null, 2))
      updated++
    }

    this.knowledgeCollections.clear()
    for (const definition of newCollections.values()) this.knowledgeCollections.set(definition.name, definition)

    let statesMigrated = 0
    let sourcesMoved = 0
    let sourcesRemoved = 0
    for (const mapping of plan.sources) {
      const fromName = `${mapping.from.collection}-${mapping.from.index}`
      const oldKey = `collections/${mapping.from.collection}/sources/${mapping.from.index}-${mapping.from.type}.json`
      const raw = await this.cfg.storage.get(oldKey)
      if (mapping.to) {
        const toName = `${mapping.to.collection}-${mapping.to.index}`
        if (fromName !== toName || mapping.from.type !== mapping.to.type) sourcesMoved++
        if (raw !== undefined) {
          const newKey = `collections/${mapping.to.collection}/sources/${mapping.to.index}-${mapping.to.type}.json`
          if (newKey !== oldKey) {
            await this.cfg.storage.put(newKey, raw)
            await this.cfg.storage.delete(oldKey)
          }
          statesMigrated++
        }
      } else {
        sourcesRemoved++
        if (raw !== undefined) await this.cfg.storage.delete(oldKey)
      }
    }

    let rejectionsUpdated = 0
    for (const key of (await this.cfg.storage.list('knowledge/_rejected/')).filter((candidate) => candidate.endsWith('/manifest.json'))) {
      const raw = await this.cfg.storage.get(key)
      if (!raw) continue
      let record: RejectedDocumentRecord
      try { record = JSON.parse(raw) as RejectedDocumentRecord } catch { continue }
      const oldCollection = record.collection
      const destination = oldCollection ? collectionDest.get(oldCollection) : undefined
      const match = oldCollection
        ? prefixes.find((candidate) => candidate.mapping.from.collection === oldCollection
          && String(record.source ?? '').startsWith(candidate.oldPrefix))
        : undefined
      let changed = false
      const next: RejectedDocumentRecord = { ...record }
      if (destination !== undefined && destination !== oldCollection) {
        if (destination) next.collection = destination
        else delete next.collection
        changed = true
      }
      if (match?.mapping.to && match.toName) {
        next.source = `${match.toName}/${String(record.source).slice(match.oldPrefix.length)}`
        next.tags = rewriteTags(record.tags, match.fromName, match.toName, match.mapping.from.type)
        changed = true
      }
      if (changed) {
        await this.cfg.storage.put(key, JSON.stringify(next, null, 2))
        rejectionsUpdated++
      }
    }

    let jobsMoved = 0
    let jobsRemoved = 0
    const affectedOldCollections = new Set<string>()
    for (const mapping of plan.collections) if (mapping.to !== mapping.from) affectedOldCollections.add(mapping.from)
    for (const mapping of plan.sources) if (!mapping.to) affectedOldCollections.add(mapping.from.collection)
    const jobKeys = await this.cfg.storage.list('parse/jobs/')
    for (const key of jobKeys) {
      const parts = key.split('/')
      if (parts.length !== 5) continue
      const oldCollection = parts[2]
      if (!affectedOldCollections.has(oldCollection)) continue
      const raw = await this.cfg.storage.get(key)
      if (raw === undefined) continue
      let job: ParseJob
      try { job = JSON.parse(raw) as ParseJob } catch { continue }
      const doc = index.documents[job.document_id]
      if (!doc) {
        await this.cfg.storage.delete(key)
        jobsRemoved++
        continue
      }
      const destination = collectionDest.get(oldCollection) ?? oldCollection
      if (destination && destination !== oldCollection && doc.collections?.includes(destination)) {
        job = { ...job, collection: destination }
        await writeParseJob(this.cfg.storage, job)
        if (parseJobKey(destination, job.document_id, job.kind) !== key) await this.cfg.storage.delete(key)
        jobsMoved++
      } else if (!doc.collections?.includes(oldCollection)) {
        await this.cfg.storage.delete(key)
        jobsRemoved++
      }
    }

    const removedCollections = plan.collections.filter((mapping) => mapping.to !== mapping.from).map((mapping) => mapping.from)
    for (const old of removedCollections) {
      for (const key of await this.cfg.storage.list(`collections/${old}/`)) await this.cfg.storage.delete(key)
      await this.cfg.storage.delete(`dirty/collections/${old}.json`)
    }

    const cleanup = await this.reconcileKnowledgeRepository(index)
    await this.writeIndex(index)
    await this.materializeLibraries()
    for (const name of plan.affectedCollections) {
      await this.writeCollectionManifest(name, index, undefined, 'collection_layout')
      await this.rebuildGraph(name, index)
    }
    return {
      operation: plan.operation,
      documents: { updated, deleted, unchanged },
      sources: { moved: sourcesMoved, removed: sourcesRemoved, states_migrated: statesMigrated },
      collections: { affected: [...plan.affectedCollections], removed: removedCollections },
      parse_jobs: { moved: jobsMoved, removed: jobsRemoved },
      rejections: { updated: rejectionsUpdated },
      cleanup,
    }
  }

  /**
   * Local maintenance: retry retained rejections and stale/failed parse jobs using stored bytes,
   * without touching sources, cursors or source state.
   */
  async repairKnowledgeCollection(name: string): Promise<CollectionRepairReport> {
    const collection = this.knowledgeCollections.get(name)
    if (!collection) throw Object.assign(new Error(`unknown collection: ${name}`), { code: 'not_found' })
    if (this.syncing.has(name)) throw Object.assign(new Error(`sync already running for collection: ${name}`), { code: 'sync_in_progress' })
    this.syncing.add(name)
    try {
      const before = await readCollectionInputSnapshot(this.cfg.storage, name)
      const batch: IngestionBatch = { index: await this.readIndex(), changed: new Map() }
      const items: CollectionRepairReport['rejected']['items'] = []
      const completed: Array<{ manifest_key: string; source_key: string; record: RejectedDocumentRecord; document_id: string }> = []
      let repaired = 0
      let failed = 0
      let skipped = 0
      const manifestKeys = (await this.cfg.storage.list('knowledge/_rejected/')).filter((key) => key.endsWith('/manifest.json'))
      for (const manifestKey of manifestKeys) {
        const raw = await this.cfg.storage.get(manifestKey)
        if (!raw) continue
        let record: RejectedDocumentRecord
        try { record = JSON.parse(raw) as RejectedDocumentRecord } catch { continue }
        if (record.collection !== name) continue
        if (record.repaired_at || !record.bytes_retained || !record.source_key) {
          skipped += 1
          items.push({ manifest_key: manifestKey, source: record.source, status: 'skipped' })
          continue
        }
        const bytes = await this.cfg.storage.getBytes(record.source_key)
        if (!bytes) {
          failed += 1
          items.push({ manifest_key: manifestKey, source: record.source, status: 'failed', code: 'source_missing' })
          continue
        }
        const result = await this.ingestDocument({
          source: record.source,
          source_type: record.source_type,
          content: new Uint8Array(bytes),
          collection: name,
          origin: record.origin,
          ...(record.tags?.length ? { tags: record.tags } : {}),
          ...(record.license ? { license: record.license } : {}),
          ...(record.source_revision ? { revision: record.source_revision } : {}),
        }, batch)
        if (result.ok) {
          repaired += 1
          completed.push({ manifest_key: manifestKey, source_key: record.source_key, record, document_id: result.entry.id })
          await this.retireAbstractFallbacks(name, result.entry, batch.index)
          items.push({ manifest_key: manifestKey, source: record.source, status: 'repaired', document_id: result.entry.id })
        } else {
          failed += 1
          items.push({
            manifest_key: manifestKey, source: record.source, status: 'failed',
            code: result.error.code, message: result.error.message,
          })
        }
      }
      const report: CollectionSyncReport = {
        collection: name, sources: [], ingested: repaired, duplicates: 0, failed,
      }
      await this.finalizeCollectionMutation(name, batch, report, 'local_repair')
      for (const done of completed) {
        const updated: RejectedDocumentRecord = {
          ...done.record,
          repaired_at: new Date().toISOString(),
          repaired_document_id: done.document_id,
          bytes_retained: false,
        }
        delete updated.source_key
        await this.cfg.storage.put(done.manifest_key, JSON.stringify(updated, null, 2))
        await this.cfg.storage.delete(done.source_key)
      }
      try {
        const digest = await knowledgeCollectionInputDigest(this.cfg.storage, name)
        const updated = await updateCollectionInputSnapshot(this.cfg.storage, {
          collection: name, kind: collection.kind, reason: 'local_repair', digest,
        })
        if (!before || before.digest !== updated.snapshot.digest) {
          await markCollectionDirty(this.cfg.storage, {
            collection: name, kind: collection.kind, reason: 'local_repair', snapshot_id: updated.snapshot.id,
          })
        }
      } catch (error) {
        process.stderr.write(`[saip-inference] WARNING: could not record collection ${name} repair snapshot: ${(error as Error).message}\n`)
      }
      return {
        collection: name,
        rejected: { repaired, failed, skipped, items },
        parse_jobs: report.parse_jobs ?? { queued: 0, processed: 0, parsed: 0, noop: 0, failed: 0 },
        cleanup: report.cleanup ?? { legacy_removed: 0, orphan_assets_removed: 0, orphan_objects_removed: 0 },
      }
    } finally {
      this.syncing.delete(name)
    }
  }

  private async syncCollection(c: any) {
    const name = c.req.param('name')
    const sourceTypes = typeof c.req.query?.('source_types') === 'string'
      ? String(c.req.query('source_types')).split(',').map((value: string) => value.trim()).filter(Boolean)
      : undefined
    try {
      return c.json(await this.syncKnowledgeCollection(name, sourceTypes?.length ? { sourceTypes } : {}))
    } catch (error: any) {
      if (error?.code === 'not_found') return c.json({ error: { message: error.message, code: 'not_found' } }, 404)
      if (error?.code === 'sync_in_progress') return c.json({ error: { message: error.message, code: 'sync_in_progress' } }, 409)
      throw error
    }
  }

  private async repairCollection(c: any) {
    const name = c.req.param('name')
    try {
      return c.json(await this.repairKnowledgeCollection(name))
    } catch (error: any) {
      if (error?.code === 'not_found') return c.json({ error: { message: error.message, code: 'not_found' } }, 404)
      if (error?.code === 'sync_in_progress') return c.json({ error: { message: error.message, code: 'sync_in_progress' } }, 409)
      throw error
    }
  }

  private async runCollectionSync(collection: CollectionDefinition, batch: IngestionBatch, options: { sourceTypes?: string[] } = {}): Promise<CollectionSyncReport> {
    const report: CollectionSyncReport = {
      collection: collection.name,
      sources: [],
      ingested: 0,
      duplicates: 0,
      failed: 0,
    }
    const sources = collection.sources ?? []
    for (let index = 0; index < sources.length; index++) {
      const source = sources[index]
      if (source.type === 'uploads') continue
      if (options.sourceTypes?.length && !options.sourceTypes.includes(String(source.type))) continue
      if (source.type === 'git') {
        const result = await this.syncGitSource(collection, source as GitCollectionSource, index, batch)
        report.sources.push(result)
        report.ingested += result.ingested
        report.duplicates += result.duplicates
        report.failed += this.sourceErrorCount(result)
        report.removed = (report.removed ?? 0) + (result.removed ?? 0)
        await this.cfg.storage.put(
          `collections/${collection.name}/sources/${index}-git.json`,
          JSON.stringify(result, null, 2),
        )
        continue
      }
      if (source.type === 'arxiv') {
        const result = await this.syncArxivSource(collection, source as ArxivCollectionSource, index, batch)
        report.sources.push(result)
        report.ingested += result.ingested
        report.duplicates += result.duplicates
        report.failed += this.sourceErrorCount(result)
        report.removed = (report.removed ?? 0) + (result.removed ?? 0)
        await this.cfg.storage.put(
          `collections/${collection.name}/sources/${index}-arxiv.json`,
          JSON.stringify(result, null, 2),
        )
        continue
      }
      {
        const type = String(source.type)
        const handler = this.knowledgeSources[type]
        if (!handler) {
          report.sources.push({
            index, type, fetched: 0, ingested: 0, duplicates: 0, skipped: [],
            errors: [{ code: 'unknown_source_type', message: `collection source type "${type}" is not registered by this gateway` }],
            last_synced_at: new Date().toISOString(),
          })
          report.failed += 1
          continue
        }
        const result = await this.syncContributedSource(collection, source as unknown as Record<string, unknown>, index, handler, batch)
        report.sources.push(result)
        report.ingested += result.ingested
        report.duplicates += result.duplicates
        report.failed += result.failed ?? this.sourceErrorCount(result)
      }
    }
    return report
  }

  private sourceErrorCount(result: CollectionSourceSyncResult): number {
    return result.errors.length + (result.searches ?? []).reduce((sum, search) => sum + search.errors.length, 0)
  }

  private async syncContributedSource(
    collection: CollectionDefinition,
    source: Record<string, unknown>,
    index: number,
    handler: KnowledgeSourceContribution,
    batch: IngestionBatch,
  ): Promise<CollectionSourceSyncResult> {
    const type = String(source.type)
    const stateKey = `collections/${collection.name}/sources/${index}-${type}.json`
    let previousState: unknown
    const stateRaw = await this.cfg.storage.get(stateKey)
    if (stateRaw) {
      try {
        const parsed = JSON.parse(stateRaw) as { state?: unknown }
        previousState = parsed?.state
      } catch { /* corrupt state is treated as absent; the source can rebuild it */ }
    }
    const at = new Date().toISOString()
    let result: KnowledgeSourceSyncResult
    try {
      result = await handler.sync({
        collection: collection.name,
        sourceIndex: index,
        config: source,
        ...(previousState !== undefined ? { state: previousState } : {}),
        storage: {
          get: (key) => this.cfg.storage.get(key),
          put: (key, value) => this.cfg.storage.put(key, value),
          list: (prefix) => this.cfg.storage.list(prefix),
        },
        ingest: async (input) => {
          const ing = await this.ingestDocument({
            source: input.source,
            source_type: input.source_type ?? 'document',
            content: input.content,
            collection: collection.name,
            tags: input.tags,
            origin: 'source',
            license: input.license,
            revision: input.revision,
          }, batch)
          if (ing.ok) return { status: ing.duplicate ? 'duplicate' : 'ingested', id: ing.entry.id }
          return { status: 'failed', error: { code: ing.error.code, message: ing.error.message } }
        },
      })
    } catch (error) {
      result = {
        fetched: 0, ingested: 0, duplicates: 0, failed: 1,
        errors: [{ code: 'source_failed', message: (error as Error).message }],
      }
    }
    const errors = result.errors ?? []
    const state = result.state !== undefined ? result.state : previousState
    const normalized: CollectionSourceSyncResult = {
      index,
      type,
      fetched: result.fetched ?? 0,
      ingested: result.ingested,
      duplicates: result.duplicates,
      failed: result.failed,
      skipped: result.skipped ?? [],
      errors,
      last_synced_at: at,
      ...(state !== undefined ? { state } : {}),
    }
    await this.cfg.storage.put(stateKey, JSON.stringify(normalized, null, 2))
    return normalized
  }

  private async syncGitSource(
    collection: CollectionDefinition,
    source: GitCollectionSource,
    index: number,
    ingestionBatch: IngestionBatch,
  ): Promise<CollectionSourceSyncResult> {
    const config: IngestionSourceConfig = {
      url: source.url,
      name: `${collection.name}-${index}`,
      ...(source.ref ? { ref: source.ref } : {}),
      ...(source.max_files !== undefined ? { maxFiles: source.max_files } : {}),
      ...(source.max_file_bytes !== undefined ? { maxFileSize: source.max_file_bytes } : {}),
    }
    const result: CollectionSourceSyncResult = {
      index,
      type: 'git',
      url: source.url,
      ...(source.ref ? { ref: source.ref } : {}),
      fetched: 0,
      ingested: 0,
      duplicates: 0,
      skipped: [],
      errors: [],
      last_synced_at: new Date().toISOString(),
    }
    try {
      const poll = githubCloneSource.poll
      if (!poll) throw new Error('github source has no poll implementation')
      const batch = await poll.call(githubCloneSource, config)
      result.fetched = batch.documents.length
      if (batch.commitSha) result.commit_sha = batch.commitSha
      if (batch.skipped) result.skipped = batch.skipped
      for (const doc of batch.documents) {
        try {
          const ingested = await this.ingestDocument({
            source: doc.source,
            source_type: doc.source_type,
            content: doc.content,
            tags: doc.tags,
            ...(doc.revision ? { revision: doc.revision } : {}),
            collection: collection.name,
            origin: 'source',
            ...(source.max_file_bytes !== undefined ? { max_bytes: source.max_file_bytes } : {}),
          }, ingestionBatch)
          if (!ingested.ok) {
            result.errors.push({
              source: doc.source,
              code: ingested.error.code,
              message: ingested.error.message,
              ...(ingested.error.rejection?.manifest_key ? { rejection_key: ingested.error.rejection.manifest_key } : {}),
            })
          } else if (ingested.duplicate) {
            result.duplicates += 1
          } else {
            result.ingested += 1
          }
        } catch (error) {
          result.errors.push({ source: doc.source, code: 'ingest_failed', message: (error as Error).message })
        }
      }
      // Git is a full snapshot of tracked paths. Retire removed paths and superseded versions of
      // modified paths only after the poll succeeded; per-file ingest failures keep their old copy.
      const current = batch.documents.map((doc) => ({
        source: doc.source,
        hash: 'sha256:' + createHash('sha256').update(doc.content).digest('hex'),
      }))
      result.removed = await this.pruneGitSourceDocuments(collection.name, index, current, ingestionBatch.index)
    } catch (error) {
      result.errors.push({ code: 'source_failed', message: (error as Error).message })
    }
    result.last_synced_at = new Date().toISOString()
    return result
  }

  private async recordRejectedSourcePayload(
    collectionName: string,
    rejected: RejectedDocument,
  ): Promise<IngestRejectionRef> {
    const meta: ProcessMeta = {
      sourceType: rejected.source_type as ProcessMeta['sourceType'],
      ext: this.extOf(rejected.source),
      source: rejected.source,
      ...(this.cfg.env ? { env: this.cfg.env } : {}),
    }
    const hash = 'sha256:' + createHash('sha256').update(rejected.content).digest('hex')
    const input: IngestInput = {
      source: rejected.source,
      source_type: rejected.source_type,
      content: rejected.content,
      tags: rejected.tags,
      collection: collectionName,
      origin: 'source',
      ...(rejected.revision ? { revision: rejected.revision } : {}),
    }
    return this.recordRejection(input, meta, hash, rejected.error, undefined, true)
  }

  private async syncArxivSource(
    collection: CollectionDefinition,
    source: ArxivCollectionSource,
    index: number,
    ingestionBatch: IngestionBatch,
  ): Promise<CollectionSourceSyncResult> {
    const stateKey = `collections/${collection.name}/sources/${index}-arxiv.json`
    const result: CollectionSourceSyncResult = {
      index,
      type: 'arxiv',
      fetched: 0,
      ingested: 0,
      duplicates: 0,
      skipped: [],
      errors: [],
      searches: [],
      last_synced_at: new Date().toISOString(),
    }

    let previous: CollectionSourceSyncResult | undefined
    try {
      const raw = await this.cfg.storage.get(stateKey)
      if (raw) {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object') previous = parsed as CollectionSourceSyncResult
      }
    } catch (error) {
      result.errors.push({ code: 'state_read_failed', message: (error as Error).message })
    }

    const searches = source.searches ?? []
    for (let searchIndex = 0; searchIndex < searches.length; searchIndex++) {
      const search = searches[searchIndex]
      const previousSearch = previous?.searches?.[searchIndex]
      const sameCategories = JSON.stringify(previousSearch?.categories ?? []) === JSON.stringify(search.categories ?? [])
      const fullText = (search.full_text ?? source.full_text) === true
      const sameFullText = (previousSearch?.full_text ?? false) === fullText
      const fromDate = search.from_date
        ?? (previousSearch && previousSearch.query === search.query && sameCategories && sameFullText
          ? previousSearch.cursor?.last_published
          : undefined)
      const toDate = search.to_date ?? new Date().toISOString()
      const existingSources = new Set(Object.values(ingestionBatch.index.documents)
        .filter((entry) => entry.source && entry.tags?.includes('fulltext:pdf'))
        .map((entry) => entry.source!))
      const config: ArxivConfig = {
        name: `${collection.name}-${index}`,
        query: search.query,
        ...(search.categories?.length ? { categories: search.categories } : {}),
        ...(search.max_results !== undefined ? { maxResults: search.max_results } : {}),
        ...(fromDate ? { fromDate, toDate, sortOrder: 'ascending' as const } : {}),
        ...(search.max_file_bytes !== undefined ? { maxFileSize: search.max_file_bytes } : {}),
        fullText,
        pdfRequestDelayMs: ARXIV_SEARCH_DELAY_MS,
        ...(fullText ? { existingSources } : {}),
      }
      const searchResult: ArxivSearchSyncResult = {
        query: search.query,
        ...(search.categories?.length ? { categories: search.categories } : {}),
        max_results: search.max_results ?? 10,
        full_text: fullText,
        ...(fromDate ? { from_date: fromDate, to_date: toDate } : {}),
        fetched: 0,
        ingested: 0,
        duplicates: 0,
        errors: [],
        last_synced_at: new Date().toISOString(),
      }
      try {
        const poll = arxivSource.poll as ((config: ArxivConfig) => Promise<DocumentBatch>) | undefined
        if (!poll) throw new Error('arxiv source has no poll implementation')
        const batch = await poll.call(arxivSource, config)
        searchResult.fetched = batch.documents.length + (batch.alreadyPresent ?? 0)
        searchResult.duplicates += batch.alreadyPresent ?? 0
        if (batch.totalResults !== undefined) searchResult.total_results = batch.totalResults
        const rejectionKeys = new Map<string, string>()
        for (const rejected of batch.rejected ?? []) {
          try {
            const rejection = await this.recordRejectedSourcePayload(collection.name, rejected)
            if (rejection.manifest_key) rejectionKeys.set(rejected.source, rejection.manifest_key)
          } catch (error) {
            searchResult.errors.push({
              source: rejected.source,
              code: 'rejection_record_failed',
              message: error instanceof Error ? error.message : String(error),
            })
          }
        }
        for (const error of batch.errors ?? []) {
          const rejectionKey = error.source ? rejectionKeys.get(error.source) : undefined
          searchResult.errors.push({
            ...(error.source ? { source: error.source } : {}),
            code: error.code,
            message: error.message,
            ...(rejectionKey ? { rejection_key: rejectionKey } : {}),
          })
        }
        const cursor = [fromDate, batch.latestPublished]
          .filter((value): value is string => typeof value === 'string' && value.length > 0)
          .sort()
          .at(-1)
        if (cursor) searchResult.cursor = { last_published: cursor }
        for (const doc of batch.documents) {
          try {
            const ingested = await this.ingestDocument({
              source: doc.source,
              source_type: doc.source_type,
              content: doc.content,
              tags: doc.tags,
              ...(doc.revision ? { revision: doc.revision } : {}),
              collection: collection.name,
              origin: 'source',
              ...(search.max_file_bytes !== undefined ? { max_bytes: search.max_file_bytes } : {}),
            }, ingestionBatch)
            if (!ingested.ok) {
              searchResult.errors.push({
                source: doc.source,
                code: ingested.error.code,
                message: ingested.error.message,
                ...(ingested.error.rejection?.manifest_key ? { rejection_key: ingested.error.rejection.manifest_key } : {}),
              })
            } else {
              if (ingested.duplicate) searchResult.duplicates += 1
              else searchResult.ingested += 1
              await this.retireAbstractFallbacks(collection.name, ingested.entry, ingestionBatch.index)
            }
          } catch (error) {
            searchResult.errors.push({ source: doc.source, code: 'ingest_failed', message: (error as Error).message })
          }
        }
      } catch (error) {
        searchResult.errors.push({ code: 'source_failed', message: (error as Error).message })
        if (fromDate) searchResult.cursor = { last_published: fromDate }
      }
      searchResult.last_synced_at = new Date().toISOString()
      result.searches!.push(searchResult)
      result.fetched += searchResult.fetched
      result.ingested += searchResult.ingested
      result.duplicates += searchResult.duplicates
      if (searchIndex < searches.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, ARXIV_SEARCH_DELAY_MS))
      }
    }
    result.last_synced_at = new Date().toISOString()
    return result
  }
}
