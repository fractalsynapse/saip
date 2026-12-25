import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '../src/lib/backends.js'
import {
  enqueueParseJob, listParseJobs, parseJobId, parseJobKey, readParseJob, summarizeParseJobs, writeParseJob,
} from '../src/lib/parse-jobs.js'

describe('durable knowledge parse jobs (#525)', () => {
  it('stores one deterministic queued job per document/kind and lists by kind priority', async () => {
    const storage = new MemoryStorage()
    const now = '2026-12-25T00:00:00.000Z'
    const code = await enqueueParseJob(storage, {
      collection: 'engineer-knowledge', document_id: 'doc-1', kind: 'code-ast', target: 'tree-sitter@test', source_hash: 'sha256:a', reason: 'document_added', now,
    })
    await enqueueParseJob(storage, {
      collection: 'engineer-knowledge', document_id: 'doc-1', kind: 'processor', target: 'code-processor', source_hash: 'sha256:a', reason: 'document_added', now,
    })
    expect(code.id).toBe(parseJobId('engineer-knowledge', 'doc-1', 'code-ast'))
    expect(await storage.get(parseJobKey('engineer-knowledge', 'doc-1', 'code-ast'))).toContain('"status": "queued"')
    expect((await listParseJobs(storage)).map((job) => job.kind)).toEqual(['processor', 'code-ast'])
  })

  it('reuses an identical queued job and resets completed/failed work when re-enqueued', async () => {
    const storage = new MemoryStorage()
    const input = {
      collection: 'engineer-knowledge', document_id: 'doc-2', kind: 'processor' as const, target: 'plain-text-processor',
      source_hash: 'sha256:b', reason: 'document_modified' as const, now: '2026-12-25T00:00:00.000Z',
    }
    const first = await enqueueParseJob(storage, input)
    const same = await enqueueParseJob(storage, { ...input, now: '2026-12-25T00:01:00.000Z' })
    expect(same).toEqual(first)
    const done = { ...first, status: 'done', result: 'parsed', attempts: 1, finished_at: '2026-12-25T00:02:00.000Z', updated_at: '2026-12-25T00:02:00.000Z' } as any
    await writeParseJob(storage, done)
    expect(await readParseJob(storage, 'engineer-knowledge', 'doc-2', 'processor')).toMatchObject({ status: 'done', result: 'parsed' })
    const rerun = await enqueueParseJob(storage, { ...input, source_hash: 'sha256:c' })
    expect(rerun.status).toBe('queued')
    expect(rerun.attempts).toBe(1)
    expect(rerun.source_hash).toBe('sha256:c')
  })

  it('summarizes queued/done/failed outcomes', () => {
    const base = {
      collection: 'c', document_id: 'd', target: 't', source_hash: 'h', reason: 'parse_stale' as const, attempts: 0,
      created_at: '2026-12-25T00:00:00.000Z', updated_at: '2026-12-25T00:00:00.000Z',
    }
    const report = summarizeParseJobs([
      { ...base, id: '1', kind: 'code-ast', status: 'done', result: 'parsed' },
      { ...base, id: '2', kind: 'processor', status: 'done', result: 'noop' },
      { ...base, id: '3', kind: 'doclang', status: 'failed', error: { code: 'x', message: 'y' } },
    ] as any)
    expect(report).toMatchObject({ processed: 2, parsed: 1, noop: 1, failed: 1, queued: 0 })
  })
})
