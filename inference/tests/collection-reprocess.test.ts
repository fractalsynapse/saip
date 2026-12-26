import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MemoryStorage, dirtyCollectionKey, knowledgeCollectionInputDigest, readCollectionInputSnapshot } from '@saip/shared'
import { createApp } from '../src/index.js'
import { evaluateComparisonSummary, readReprocessStatus, reprocessCollection, reprocessCollectionBatched, type FidelityThresholds } from '../src/lib/collection-reprocess.js'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const configPath = join(repoRoot, 'saip.yaml')
const extensionsDir = join(repoRoot, '.saip/extensions')
const samplePdf = readFileSync(new URL('./fixtures/sample.pdf', import.meta.url))
const originalFetch = globalThis.fetch

class FlakyMemoryStorage extends MemoryStorage {
  failOnPutKey?: string
  override async put(key: string, body: string | Uint8Array): Promise<void> {
    if (this.failOnPutKey === key) {
      this.failOnPutKey = undefined
      throw new Error(`injected put failure for ${key}`)
    }
    return super.put(key, body)
  }
}

const THRESHOLDS: FidelityThresholds = {
  minComparedPapers: 1, minSemanticHeadings: 1, minHeadingGain: 1, maxPageHeadings: 0,
  minTableBlocks: 1, minFormulaBlocks: 1, minAssets: 1, minPageMarkers: 0,
}

const PAGED_MARKDOWN = [
  '# Docling Paper', '', '## Abstract', '', 'Readable abstract.', '',
  '| a | b |', '| --- | --- |', '| 1 | 2 |', '',
  '$$', 'E = mc^2', '$$', '',
  '<!-- SAIP_DOCLING_PAGE_BREAK -->', '', '## Methods', '', 'More text.', '',
  '![Figure 1](data:image/png;base64,iVBORw0KGgo=)', '',
].join('\n')

const passingSummary = (revision = '2602.07590v1') => ({
  papers: [{
    sourceRevision: revision,
    captures: {
      docling: { metric: { semanticHeadings: 5, pageHeadings: 0, tableBlocks: 2, formulaBlocks: 3, assets: 1, pageMarkers: 1 } },
    },
  }],
})

const failingSummary = () => ({
  papers: [{
    sourceRevision: '2602.07590v1',
    captures: {
      docling: { metric: { semanticHeadings: 5, pageHeadings: 2, tableBlocks: 2, formulaBlocks: 3, assets: 1, pageMarkers: 1 } },
    },
  }],
})

function installDoclingMock() {
  const calls = { submit: 0, poll: 0, result: 0 }
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.endsWith('/v1/convert/file/async')) {
      calls.submit += 1
      return new Response(JSON.stringify({ task_id: `task-${calls.submit}`, task_status: 'pending' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.includes('/v1/status/poll/')) {
      calls.poll += 1
      return new Response(JSON.stringify({ task_id: 'task', task_status: 'success' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.includes('/v1/result/')) {
      calls.result += 1
      return new Response(JSON.stringify({
        document: {
          md_content: PAGED_MARKDOWN,
          json_content: { texts: [{ label: 'page_footer', text: 'Page 1' }] },
          doclang_content: '<doclang version="0.11"><text>reprocessed</text></doclang>',
        },
        status: 'success',
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    throw new Error(`unexpected fetch ${url}`)
  })
  globalThis.fetch = fetchMock as any
  return { fetchMock, calls }
}

const makeDoc = (id: string, revision: string) => ({
  id,
  source: `machine-learning-1/${revision}.pdf`,
  source_type: 'document',
  hash: `sha256:${'a'.repeat(64)}`,
  size_bytes: samplePdf.byteLength,
  processed_by: 'legacy-page-parser',
  created_at: '2026-12-01T00:00:00.000Z',
  source_key: `knowledge/${id}/source.pdf`,
  processed_key: `knowledge/${id}/processed.md`,
  collections: ['machine-learning'],
  ext: '.pdf',
  origin: 'source',
  source_revision: revision,
  assets: [{ key: 'page-1-image-1.png', mime: 'image/png', size_bytes: 4, sha256: 'old-asset' }],
})

async function seed(storage: MemoryStorage, options: { missingSourceFor?: string } = {}) {
  const docs = {
    'doc-test-1': makeDoc('doc-test-1', '2602.07590v1'),
    'doc-test-2': makeDoc('doc-test-2', '2603.11249v4'),
  }
  for (const [id, entry] of Object.entries(docs)) {
    if (options.missingSourceFor !== id) await storage.put(entry.source_key, new Uint8Array(samplePdf))
    await storage.put(`knowledge/${id}/manifest.json`, JSON.stringify(entry, null, 2))
    await storage.put(`knowledge/${id}/processed.md`, `# Page 1\n\nold page text for ${id}\n`)
    await storage.put(`knowledge/${id}/structure.json`, JSON.stringify({ version: '1.0', nodes: [], links: [] }))
    await storage.put(`knowledge/${id}/assets/page-1-image-1.png`, new Uint8Array([1, 2, 3, 4]))
  }
  await storage.put('knowledge/_index.json', JSON.stringify({ documents: docs }, null, 2))
  await storage.put('collections/machine-learning/manifest.json', JSON.stringify({
    name: 'machine-learning', kind: 'knowledge', evaluation: false,
    members: ['doc-test-1', 'doc-test-2'], count: 2, updated_at: '2026-12-01T00:00:00.000Z',
  }, null, 2))
  const digest = await knowledgeCollectionInputDigest(storage, 'machine-learning')
  await storage.put('collections/machine-learning/input-snapshot.json', JSON.stringify({
    id: 'cs-pre-test', collection: 'machine-learning', kind: 'knowledge', digest,
    updated_at: '2026-12-01T00:00:00.000Z', reason: 'seed',
  }, null, 2))
}

async function boot(storage: MemoryStorage) {
  const ctx = await createApp({
    configPath,
    storage,
    env: {
      SAIP_STORAGE: 'memory',
      SAIP_EXTENSIONS_DIR: extensionsDir,
      SAIP_DOCLING_BASE_URL: 'http://docling.test:5001',
      SAIP_DOCLING_VLM_PRESET: 'granite_docling_v2_500m',
      SAIP_DOCLING_TIMEOUT_MS: '2000',
      SAIP_DOCLING_POLL_MS: '1',
    },
  })
  return ctx.dataDocuments
}

async function liveState(storage: MemoryStorage) {
  const index = JSON.parse((await storage.get('knowledge/_index.json')) ?? '{}')
  return {
    index,
    manifest: await storage.get('collections/machine-learning/manifest.json'),
    processed1: await storage.get('knowledge/doc-test-1/processed.md'),
    processed2: await storage.get('knowledge/doc-test-2/processed.md'),
    snapshot: await storage.get('collections/machine-learning/input-snapshot.json'),
    dirty: await storage.get('dirty/collections/machine-learning.json'),
  }
}

describe('bounded arXiv collection re-processing (#489)', () => {
  let storage: MemoryStorage
  let dataDocuments: any

  beforeEach(async () => {
    storage = new MemoryStorage()
    dataDocuments = await boot(storage)
    await seed(storage)
  })

  afterEach(() => { globalThis.fetch = originalFetch })

  it('dry-run writes nothing and reports the plan', async () => {
    const before = await liveState(storage)
    const result = await reprocessCollection({
      storage, dataDocuments, collection: 'machine-learning', runId: 'dry', dryRun: true,
      thresholds: THRESHOLDS, onlyIds: ['doc-test-1'],
    })
    expect(result).toMatchObject({ ok: true, status: 'dry_run', dryRun: true, stagedCount: 1 })
    expect(result.documents['doc-test-1'].status).toBe('staged')
    expect(await storage.get('reprocess/machine-learning/runs/dry/state.json')).toBeUndefined()
    expect(await liveState(storage)).toEqual(before)
  })

  it('rejects a bounded single-paper summary as collection-apply evidence', () => {
    const evaluation = evaluateComparisonSummary({ ...passingSummary(), bounded: true, fullComparison: false }, THRESHOLDS)
    expect(evaluation.ok).toBe(false)
    expect(evaluation.reasons).toContain('bounded_trial_not_full_comparison')
  })

  it('refuses apply below thresholds, keeps staging resumable, and records pre/post digests after a later apply', async () => {
    const mock = installDoclingMock()
    const before = await liveState(storage)
    const refused = await reprocessCollection({
      storage, dataDocuments, collection: 'machine-learning', runId: 'threshold',
      comparison: failingSummary(), thresholds: THRESHOLDS,
    })
    expect(refused).toMatchObject({ ok: false, status: 'threshold_refused', stagedCount: 2, appliedCount: 0 })
    expect(refused.failures).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'fidelity_threshold_refused' })]))
    expect(await liveState(storage)).toEqual(before)
    const callsAfterRefusal = mock.calls.submit
    const stateAfterRefusal = JSON.parse((await storage.get('reprocess/machine-learning/runs/threshold/state.json'))!)
    expect(stateAfterRefusal.status).toBe('threshold_refused')
    expect(stateAfterRefusal.documents['doc-test-1'].status).toBe('staged')
    expect(stateAfterRefusal.documents['doc-test-1'].processed_digest).toMatch(/^[a-f0-9]{64}$/)
    expect(stateAfterRefusal.documents['doc-test-1'].structure_digest).toMatch(/^[a-f0-9]{64}$/)
    expect(stateAfterRefusal.documents['doc-test-1'].pages).toBe(2)

    const applied = await reprocessCollection({
      storage, dataDocuments, collection: 'machine-learning', runId: 'threshold',
      comparison: passingSummary(), thresholds: THRESHOLDS,
    })
    expect(applied).toMatchObject({ ok: true, status: 'applied', stagedCount: 2, appliedCount: 2 })
    expect(mock.calls.submit).toBe(callsAfterRefusal)
    expect(applied.resumedCount).toBe(2)
    expect(applied.preSnapshot.id).toBe('cs-pre-test')
    expect(applied.postSnapshot?.changed).toBe(true)
    expect(applied.postSnapshot?.digest).not.toBe(applied.preSnapshot.digest)
    expect(applied.postSnapshot?.digest).toBe(await knowledgeCollectionInputDigest(storage, 'machine-learning'))
    expect(applied.documents['doc-test-1']).toMatchObject({
      status: 'applied', parser: 'pdf-docling-processor', parser_version: 'docling-serve-cpu:v1.43.0',
      preset: 'granite_docling_v2_500m', processed_by: 'pdf-docling-processor+docling-markdown-formatter',
    })
    expect(applied.documents['doc-test-1'].assets).toEqual([expect.objectContaining({ key: 'figure-1.png', mime: 'image/png' })])
    expect(applied.documents['doc-test-1'].processed_digest).toMatch(/^[a-f0-9]{64}$/)

    const index = JSON.parse((await storage.get('knowledge/_index.json'))!)
    expect(index.documents['doc-test-1'].processed_by).toBe('pdf-docling-processor+docling-markdown-formatter')
    expect(await storage.get('knowledge/doc-test-1/processed.md')).toContain('## Methods')
    expect(await storage.get('knowledge/doc-test-1/processed.md')).not.toContain('# Page')
    expect(await storage.get('knowledge/doc-test-1/assets/figure-1.png')).toBeDefined()
    expect(JSON.parse((await storage.get('knowledge/doc-test-1/manifest.json'))!).assets[0].key).toBe('figure-1.png')
    const snapshot = await readCollectionInputSnapshot(storage, 'machine-learning')
    expect(snapshot).toMatchObject({ id: applied.postSnapshot?.id, digest: applied.postSnapshot?.digest, reason: 'collection_reprocess' })
    expect(await storage.get(dirtyCollectionKey('machine-learning'))).toContain('collection_reprocess')

    const state = JSON.parse((await storage.get('reprocess/machine-learning/runs/threshold/state.json'))!)
    expect(state.status).toBe('applied')
    expect(state.pre_snapshot.digest).toBe(applied.preSnapshot.digest)
    expect(state.post_snapshot.digest).toBe(applied.postSnapshot?.digest)
  })

  it('stages a partial run, records the named failure, leaves live data unchanged, and resumes without re-parsing completed documents', async () => {
    const partialStorage = new MemoryStorage()
    const partialService = await boot(partialStorage)
    await seed(partialStorage, { missingSourceFor: 'doc-test-2' })
    const mock = installDoclingMock()
    const before = await liveState(partialStorage)
    const partial = await reprocessCollection({
      storage: partialStorage, dataDocuments: partialService, collection: 'machine-learning', runId: 'resume',
      comparison: passingSummary(), thresholds: THRESHOLDS,
    })
    expect(partial).toMatchObject({ ok: false, status: 'failed', stagedCount: 1, appliedCount: 0 })
    expect(partial.failures).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'doc-test-2', code: 'source_missing' }),
    ]))
    expect(await liveState(partialStorage)).toEqual(before)
    const callsAfterPartial = mock.calls.submit
    expect(callsAfterPartial).toBe(1)

    await partialStorage.put('knowledge/doc-test-2/source.pdf', new Uint8Array(samplePdf))
    const resumed = await reprocessCollection({
      storage: partialStorage, dataDocuments: partialService, collection: 'machine-learning', runId: 'resume',
      comparison: passingSummary(), thresholds: THRESHOLDS,
    })
    expect(resumed).toMatchObject({ ok: true, status: 'applied', stagedCount: 2, appliedCount: 2, resumedCount: 1 })
    expect(mock.calls.submit).toBe(callsAfterPartial + 1)
    expect(resumed.documents['doc-test-1'].status).toBe('applied')
    expect(resumed.documents['doc-test-2'].status).toBe('applied')
    expect(await partialStorage.get('knowledge/doc-test-2/processed.md')).toContain('## Methods')
  })

  it('is idempotent per document once Docling has processed it', async () => {
    const mock = installDoclingMock()
    const first = await reprocessCollection({
      storage, dataDocuments, collection: 'machine-learning', runId: 'idempotent',
      comparison: passingSummary(), thresholds: THRESHOLDS,
    })
    expect(first).toMatchObject({ ok: true, status: 'applied', appliedCount: 2 })
    const calls = mock.calls.submit
    const after = await liveState(storage)
    const second = await reprocessCollection({
      storage, dataDocuments, collection: 'machine-learning', runId: 'idempotent',
      comparison: passingSummary(), thresholds: THRESHOLDS,
    })
    expect(second).toMatchObject({ ok: true, status: 'applied_noop' })
    expect(mock.calls.submit).toBe(calls)
    expect(await liveState(storage)).toEqual(after)
  })

  it('rolls back live artifacts and the index when an apply write fails', async () => {
    const flaky = new FlakyMemoryStorage()
    const flakyService = await boot(flaky)
    await seed(flaky)
    installDoclingMock()
    const before = await liveState(flaky)
    flaky.failOnPutKey = 'knowledge/_index.json'
    const result = await reprocessCollection({
      storage: flaky, dataDocuments: flakyService, collection: 'machine-learning', runId: 'rollback',
      comparison: passingSummary(), thresholds: THRESHOLDS,
    })
    expect(result).toMatchObject({ ok: false, status: 'failed', appliedCount: 0 })
    expect(result.failures).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'apply_failed', message: expect.stringContaining('injected put failure') }),
    ]))
    expect(await liveState(flaky)).toEqual(before)
    expect(await flaky.get('knowledge/doc-test-1/assets/figure-1.png')).toBeUndefined()
    const state = JSON.parse((await flaky.get('reprocess/machine-learning/runs/rollback/state.json'))!)
    expect(state.status).toBe('failed')
    expect(state.documents['doc-test-1'].status).toBe('staged')
  })

  it('commits a partial batch, keeps failed prior data, and resumes without reparsing applied documents', async () => {
    const batchStorage = new MemoryStorage()
    const batchService = await boot(batchStorage)
    await seed(batchStorage, { missingSourceFor: 'doc-test-2' })
    const mock = installDoclingMock()
    const first = await reprocessCollectionBatched({
      storage: batchStorage, dataDocuments: batchService, collection: 'machine-learning',
      runId: 'batched-resume', batchSize: 2, concurrency: 1, retries: 0,
      comparison: passingSummary(), thresholds: THRESHOLDS,
    })
    expect(first).toMatchObject({ ok: false, status: 'partial', batches: 1, remainingCount: 1, verifiedCount: 1 })
    const firstState = JSON.parse((await batchStorage.get('reprocess/machine-learning/runs/batched-resume/state.json'))!)
    expect(firstState.documents['doc-test-1'].status).toBe('applied')
    expect(firstState.documents['doc-test-2'].status).toBe('failed')
    expect(firstState.documents['doc-test-2'].failure.code).toBeTruthy()
    const afterFirst = JSON.parse((await batchStorage.get('knowledge/_index.json'))!)
    expect(afterFirst.documents['doc-test-1'].processed_by).toBe('pdf-docling-processor+docling-markdown-formatter')
    expect(afterFirst.documents['doc-test-2'].processed_by).toBe('legacy-page-parser')
    expect(await batchStorage.get('knowledge/doc-test-2/processed.md')).toContain('old page text')

    await batchStorage.put('knowledge/doc-test-2/source.pdf', new Uint8Array(samplePdf))
    const second = await reprocessCollectionBatched({
      storage: batchStorage, dataDocuments: batchService, collection: 'machine-learning',
      runId: 'batched-resume', batchSize: 2, concurrency: 1, retries: 0,
      comparison: passingSummary(), thresholds: THRESHOLDS,
    })
    expect(second).toMatchObject({ ok: true, status: 'applied', remainingCount: 0, verifiedCount: 2 })
    const finalIndex = JSON.parse((await batchStorage.get('knowledge/_index.json'))!)
    expect(finalIndex.documents['doc-test-1'].processed_by).toBe('pdf-docling-processor+docling-markdown-formatter')
    expect(finalIndex.documents['doc-test-2'].processed_by).toBe('pdf-docling-processor+docling-markdown-formatter')
    expect(mock.calls.submit).toBe(2)
    expect(await batchStorage.get('reprocess/machine-learning/apply.lock.json')).toBeUndefined()
  })

  it('persists per-document checkpoints mid-batch and resumes without re-converting a completed document', async () => {
    installDoclingMock()
    const controller = new AbortController()
    const previewCalls: Record<string, number> = {}
    let interruptNext = true
    const original = dataDocuments.previewReprocessDocument.bind(dataDocuments)
    dataDocuments.previewReprocessDocument = async (id: string, options: any) => {
      previewCalls[id] = (previewCalls[id] ?? 0) + 1
      if (interruptNext && id === 'doc-test-2') {
        interruptNext = false
        controller.abort()
        throw new Error('simulated mid-batch interruption')
      }
      return original(id, options)
    }
    const interrupted = await reprocessCollectionBatched({
      storage, dataDocuments, collection: 'machine-learning', runId: 'mid-batch',
      comparison: passingSummary(), thresholds: THRESHOLDS,
      batchSize: 2, concurrency: 1, retries: 0, signal: controller.signal,
    })
    expect(interrupted).toMatchObject({ ok: false, status: 'partial', appliedCount: 0 })
    expect(previewCalls['doc-test-1']).toBe(1)
    expect(previewCalls['doc-test-2']).toBe(1)
    const midState = JSON.parse((await storage.get('reprocess/machine-learning/runs/mid-batch/state.json'))!)
    expect(midState.documents['doc-test-1']).toMatchObject({ status: 'staged', outcome: 'docling' })
    expect(midState.documents['doc-test-2']).toBeUndefined()
    expect(midState.active).toEqual([])
    expect(midState.last_completed).toMatchObject({ id: 'doc-test-1', outcome: 'docling', status: 'staged' })
    expect(await storage.get('knowledge/doc-test-1/processed.md')).toContain('old page text for doc-test-1')
    expect(await storage.get('reprocess/machine-learning/apply.lock.json')).toBeUndefined()

    const resumed = await reprocessCollectionBatched({
      storage, dataDocuments, collection: 'machine-learning', runId: 'mid-batch',
      comparison: passingSummary(), thresholds: THRESHOLDS,
      batchSize: 2, concurrency: 1, retries: 0,
    })
    expect(resumed).toMatchObject({ ok: true, status: 'applied', appliedCount: 2, resumedCount: 1 })
    expect(previewCalls['doc-test-1']).toBe(1)
    expect(previewCalls['doc-test-2']).toBe(2)
    const finalState = JSON.parse((await storage.get('reprocess/machine-learning/runs/mid-batch/state.json'))!)
    expect(finalState.documents['doc-test-1']).toMatchObject({ status: 'applied', outcome: 'docling' })
    expect(finalState.documents['doc-test-2']).toMatchObject({ status: 'applied', outcome: 'docling' })
  })

  it('reports the in-flight document and live migrated/failed counts through the status readout', async () => {
    installDoclingMock()
    let release!: () => void
    const gate = new Promise<void>((resolveGate) => { release = resolveGate })
    let started!: () => void
    const startedPromise = new Promise<void>((resolveStarted) => { started = resolveStarted })
    const original = dataDocuments.previewReprocessDocument.bind(dataDocuments)
    dataDocuments.previewReprocessDocument = async (id: string, options: any) => {
      if (id === 'doc-test-1') {
        started()
        await gate
      }
      return original(id, options)
    }
    const running = reprocessCollectionBatched({
      storage, dataDocuments, collection: 'machine-learning', runId: 'status-view',
      comparison: passingSummary(), thresholds: THRESHOLDS, batchSize: 2, concurrency: 1, retries: 0,
    })
    await startedPromise
    const inFlight = await readReprocessStatus(storage, 'machine-learning', 'status-view')
    expect(inFlight).toMatchObject({
      collection: 'machine-learning', run_id: 'status-view', total: 2,
      migrated: 0, failed: 0, staged: 0, applied: 0, skipped: 0, pending: 2, lock_held: true,
      current: { id: 'doc-test-1', phase: 'staging' },
    })
    release()
    await running
    const after = await readReprocessStatus(storage, 'machine-learning', 'status-view')
    expect(after).toMatchObject({
      total: 2, migrated: 2, failed: 0, staged: 0, applied: 2, skipped: 0, pending: 0,
      lock_held: false, active: [],
    })
    expect(after.current).toBeNull()
    expect(after.last_completed).toMatchObject({ outcome: 'docling', status: 'applied' })
  })

  it('commits one batch with exactly one index/graph rebuild and records the final snapshot digest', async () => {
    const batchStorage = new MemoryStorage()
    const batchService = await boot(batchStorage)
    await seed(batchStorage)
    installDoclingMock()
    const putSpy = vi.spyOn(batchStorage, 'put')
    const originalRebuild = batchService.rebuildCollectionGraph?.bind(batchService)
    const rebuildSpy = vi.fn(async (collection: string) => { await originalRebuild?.(collection) })
    ;(batchService as any).rebuildCollectionGraph = rebuildSpy
    const result = await reprocessCollectionBatched({
      storage: batchStorage, dataDocuments: batchService, collection: 'machine-learning',
      runId: 'batched-final', batchSize: 2, concurrency: 2, retries: 0,
      comparison: passingSummary(), thresholds: THRESHOLDS,
    })
    expect(result).toMatchObject({ ok: true, status: 'applied', batches: 1, remainingCount: 0, verifiedCount: 2 })
    expect(rebuildSpy).toHaveBeenCalledTimes(1)
    const indexPuts = putSpy.mock.calls.filter(([key]) => key === 'knowledge/_index.json')
    expect(indexPuts).toHaveLength(1)
    const state = JSON.parse((await batchStorage.get('reprocess/machine-learning/runs/batched-final/state.json'))!)
    expect(state.post_snapshot.digest).toBe(await knowledgeCollectionInputDigest(batchStorage, 'machine-learning'))
    const index = JSON.parse((await batchStorage.get('knowledge/_index.json'))!)
    const ids = Object.keys(index.documents)
    expect(ids).toHaveLength(2)
    expect(new Set(ids).size).toBe(2)
  })

  it('refuses a concurrent single-writer apply and leaves the collection untouched', async () => {
    const batchStorage = new MemoryStorage()
    const batchService = await boot(batchStorage)
    await seed(batchStorage)
    installDoclingMock()
    await batchStorage.put('reprocess/machine-learning/apply.lock.json', JSON.stringify({ token: 'another-writer' }))
    const before = await liveState(batchStorage)
    await expect(reprocessCollectionBatched({
      storage: batchStorage, dataDocuments: batchService, collection: 'machine-learning',
      runId: 'batched-lock', batchSize: 2, comparison: passingSummary(), thresholds: THRESHOLDS,
    })).rejects.toMatchObject({ code: 'apply_in_progress' })
    expect(await liveState(batchStorage)).toEqual(before)
    expect(String(await batchStorage.get('reprocess/machine-learning/apply.lock.json'))).toContain('another-writer')
  })
})
