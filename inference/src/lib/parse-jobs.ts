/**
 * Durable parsing jobs for knowledge documents (#525).
 *
 * One job per document and parser kind is stored under `parse/jobs/<collection>/<document>/<kind>.json`.
 * Jobs are created by collection sync for documents added/modified by importers and for documents
 * whose stored form is stale, then drained by the inference service before the collection graph is
 * rebuilt. Records are deliberately small and deterministic so repeated syncs dedupe work and a
 * restart can resume queued work.
 */
import type { StorageProvider } from './backends.js'

export type ParseJobKind = 'processor' | 'doclang' | 'code-ast'
export type ParseJobStatus = 'queued' | 'running' | 'done' | 'failed'
export type ParseJobResult = 'parsed' | 'noop'

export interface ParseJob {
  id: string
  collection: string
  document_id: string
  kind: ParseJobKind
  /** Parser identity or producer expected after the job completes. */
  target: string
  source_hash: string
  status: ParseJobStatus
  reason: 'document_added' | 'document_modified' | 'parse_stale' | 'reconcile'
  attempts: number
  result?: ParseJobResult
  error?: { code: string; message: string }
  created_at: string
  updated_at: string
  started_at?: string
  finished_at?: string
}

export interface ParseJobDrainReport {
  queued: number
  processed: number
  parsed: number
  noop: number
  failed: number
  jobs: Array<{ id: string; document_id: string; kind: ParseJobKind; status: ParseJobStatus; result?: ParseJobResult; error?: ParseJob['error'] }>
}

export const PARSE_JOB_PREFIX = 'parse/jobs/'

const KIND_ORDER: Record<ParseJobKind, number> = { processor: 0, doclang: 1, 'code-ast': 2 }

function token(value: string): string {
  return String(value ?? '').replace(/[^A-Za-z0-9._-]/g, '_')
}

export function parseJobId(collection: string, documentId: string, kind: ParseJobKind): string {
  return `parse:${collection}:${documentId}:${kind}`
}

export function parseJobKey(collection: string, documentId: string, kind: ParseJobKind): string {
  return `${PARSE_JOB_PREFIX}${token(collection)}/${token(documentId)}/${kind}.json`
}

export async function readParseJob(
  storage: StorageProvider,
  collection: string,
  documentId: string,
  kind: ParseJobKind,
): Promise<ParseJob | undefined> {
  const raw = await storage.get(parseJobKey(collection, documentId, kind))
  if (!raw) return undefined
  try { return JSON.parse(raw) as ParseJob } catch { return undefined }
}

export async function listParseJobs(storage: StorageProvider, collection?: string): Promise<ParseJob[]> {
  const prefix = collection ? `${PARSE_JOB_PREFIX}${token(collection)}/` : PARSE_JOB_PREFIX
  const keys = await storage.list(prefix)
  const jobs: ParseJob[] = []
  for (const key of keys) {
    if (!key.endsWith('.json')) continue
    const raw = await storage.get(key)
    if (!raw) continue
    try { jobs.push(JSON.parse(raw) as ParseJob) } catch { /* unreadable job records are ignored; sync re-creates required work */ }
  }
  return jobs.sort((a, b) => (
    (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9)
    || a.collection.localeCompare(b.collection)
    || a.document_id.localeCompare(b.document_id)
    || a.kind.localeCompare(b.kind)
  ))
}

export async function writeParseJob(storage: StorageProvider, job: ParseJob): Promise<void> {
  await storage.put(parseJobKey(job.collection, job.document_id, job.kind), JSON.stringify(job, null, 2))
}

export interface EnqueueParseJobInput {
  collection: string
  document_id: string
  kind: ParseJobKind
  target: string
  source_hash: string
  reason: ParseJob['reason']
  now?: string
}

/**
 * Create or reset a queued job. An already queued job for the same input is reused; done/failed/running
 * records are reset when new work is required (for example after a parser upgrade or a failed attempt).
 */
export async function enqueueParseJob(storage: StorageProvider, input: EnqueueParseJobInput): Promise<ParseJob> {
  const now = input.now ?? new Date().toISOString()
  const existing = await readParseJob(storage, input.collection, input.document_id, input.kind)
  if (existing?.status === 'queued' && existing.target === input.target && existing.source_hash === input.source_hash) return existing
  const job: ParseJob = {
    id: parseJobId(input.collection, input.document_id, input.kind),
    collection: input.collection,
    document_id: input.document_id,
    kind: input.kind,
    target: input.target,
    source_hash: input.source_hash,
    status: 'queued',
    reason: input.reason,
    attempts: existing?.attempts ?? 0,
    ...(existing?.result && existing.status === 'done' && existing.target === input.target && existing.source_hash === input.source_hash ? { result: existing.result } : {}),
    created_at: existing?.created_at ?? now,
    updated_at: now,
  }
  await writeParseJob(storage, job)
  return job
}

export function summarizeParseJobs(jobs: ParseJob[]): ParseJobDrainReport {
  return {
    queued: jobs.filter((job) => job.status === 'queued').length,
    processed: jobs.filter((job) => job.status === 'done').length,
    parsed: jobs.filter((job) => job.status === 'done' && job.result === 'parsed').length,
    noop: jobs.filter((job) => job.status === 'done' && job.result === 'noop').length,
    failed: jobs.filter((job) => job.status === 'failed').length,
    jobs: jobs.map((job) => ({
      id: job.id, document_id: job.document_id, kind: job.kind, status: job.status,
      ...(job.result ? { result: job.result } : {}), ...(job.error ? { error: job.error } : {}),
    })),
  }
}
