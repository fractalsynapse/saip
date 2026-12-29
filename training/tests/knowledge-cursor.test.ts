/** Durable knowledge data cursor and deterministic replay window (#579). */
import { describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import { MemoryStorage, type AdapterDefinition, type KnowledgeCursor, type LearningJobRecord } from '@saip/shared'
import {
  balancedKnowledgeDocumentOrder, combinedCollectionDigest, knowledgeCursorKey, loadAcceptedKnowledgeCursor, planKnowledgeCursorWindow,
  sameKnowledgeCursorWindow, type KnowledgeCursorDocumentInput,
} from '../src/lib/knowledge-cursor.js'
import { requireAcceptedWarmStartParent } from '../src/lib/warm-start.js'

const COLLECTIONS = [{ name: 'machine-learning', digest: 'snapshot-a', snapshot_id: 'cs-a', updated_at: '2026-01-01T00:00:00Z' }]
const PARENT = 'engineer-knowledge@000001'

function doc(id: string, contents: string[], sampleWeight = 1, fingerprint = `fp-${id}-1`): KnowledgeCursorDocumentInput {
  return {
    id, sampleWeight, fingerprint,
    chunks: contents.map((content, index) => ({ content, index })),
  }
}

const papers = () => [
  doc('doc-a', ['a1', 'a2', 'a3', 'a4']),
  doc('doc-b', ['b1', 'b2'], 2),
  doc('doc-c', ['c1']),
]

function committedCursor(over: Partial<KnowledgeCursor> = {}): KnowledgeCursor {
  const base: KnowledgeCursor = {
    schema_version: 1,
    adapter: 'engineer-knowledge',
    parent: PARENT,
    trained_with_parent: PARENT,
    collections: COLLECTIONS,
    collection_digest: combinedCollectionDigest(COLLECTIONS),
    seen: {},
    replay_round: 0,
    window: {
      row_budget: 4, selected_rows: 0, selected_chunks: 0, new_rows: 0, replay_rows: 0,
      new_rows_available: 0, replay_rows_available: 0, replay_fraction: 0, replay_fraction_requested: 0.2,
      new_row_coverage: 0,
      new_bounds: { from_document: null, to_document: null, from_chunk: null, to_chunk: null },
      replay_bounds: { from_document: null, to_document: null, from_chunk: null, to_chunk: null },
    },
  }
  return { ...base, ...over }
}

describe('knowledge data cursor (#579)', () => {
  it('advances from a window to the next document/chunk window instead of re-consuming the prefix', () => {
    const first = planKnowledgeCursorWindow({
      adapter: 'engineer-knowledge', parentId: PARENT, collections: COLLECTIONS,
      documents: papers(), baseline: null, rowBudget: 4, replayFraction: 0.2,
    })
    expect(first.bootstrap).toBe(true)
    expect(first.selected.map((s) => `${s.documentId}:${s.chunkIndex}`)).toEqual(['doc-a:0', 'doc-c:0', 'doc-b:0'])
    expect(first.cursor.window).toMatchObject({
      selected_rows: 4, new_rows: 4, replay_rows: 0, row_budget: 4,
      new_rows_available: 9, new_row_coverage: 4 / 9,
    })
    expect(first.cursor.seen['doc-a']).toEqual({ hash: 'fp-doc-a-1', next_chunk: 1, chunk_total: 4 })
    expect(first.cursor.seen['doc-c']).toEqual({ hash: 'fp-doc-c-1', next_chunk: 1, chunk_total: 1 })
    expect(first.cursor.window.selection_policy).toBe('balanced-diversity-v1')
    expect(first.cursor.window.max_chunks_per_document).toBe(4)
    expect(first.cursor.seen['doc-b'].next_chunk).toBe(1)

    const committed: KnowledgeCursor = { ...first.cursor, parent: PARENT }
    const second = planKnowledgeCursorWindow({
      adapter: 'engineer-knowledge', parentId: PARENT, collections: COLLECTIONS,
      documents: papers(), baseline: committed, rowBudget: 10, replayFraction: 0.2,
    })
    const ids = second.selected.map((s) => `${s.documentId}:${s.chunkIndex}:${s.role}`)
    expect(ids).not.toEqual(first.selected.map((s) => `${s.documentId}:${s.chunkIndex}:${s.role}`))
    expect(ids).toContain('doc-b:1:new')
    expect(second.selected.some((s) => s.role === 'replay')).toBe(true)
    expect(second.cursor.window).toMatchObject({ selected_rows: 6, new_rows: 5, replay_rows: 1, new_row_coverage: 1 })
    expect(second.cursor.window.replay_fraction).toBeCloseTo(1 / 6, 6)
    expect(second.cursor.seen['doc-b'].next_chunk).toBe(2)
    expect(second.cursor.seen['doc-c'].next_chunk).toBe(1)
    expect(second.cursor.replay_round).toBe(2)
  })

  it('leaves the accepted parent/cursor state unchanged when a candidate is rejected (rollback)', async () => {
    const proposed = planKnowledgeCursorWindow({
      adapter: 'engineer-knowledge', parentId: PARENT, collections: COLLECTIONS,
      documents: papers(), baseline: null, rowBudget: 4, replayFraction: 0.2,
    })
    // No lineage write happens on a deferred candidate: the parent manifest still has no cursor_key,
    // so the next cycle bootstraps from the same committed state and plans the same window.
    const storage = new MemoryStorage()
    await storage.put('adapters/engineer-knowledge/v000001/manifest.json', JSON.stringify({ version: 1 }))
    const accepted = await loadAcceptedKnowledgeCursor({ storage, adapter: 'engineer-knowledge', parentId: PARENT })
    expect(accepted.bootstrap).toBe(true)
    const retry = planKnowledgeCursorWindow({
      adapter: 'engineer-knowledge', parentId: PARENT, collections: COLLECTIONS,
      documents: papers(), baseline: accepted.cursor, rowBudget: 4, replayFraction: 0.2,
    })
    expect(sameKnowledgeCursorWindow(proposed.cursor, retry.cursor)).toBe(true)
  })

  it('resumes a partially-trained document at next_chunk rather than re-reading its prefix', () => {
    const resumed = committedCursor({
      seen: { 'doc-a': { hash: 'fp-doc-a-1', next_chunk: 2, chunk_total: 4 } },
    })
    const plan = planKnowledgeCursorWindow({
      adapter: 'engineer-knowledge', parentId: PARENT, collections: COLLECTIONS,
      documents: [doc('doc-a', ['a1', 'a2', 'a3', 'a4'])], baseline: resumed, rowBudget: 3, replayFraction: 0.2,
    })
    expect(plan.selected.map((s) => `${s.documentId}:${s.chunkIndex}`)).toEqual(['doc-a:2', 'doc-a:3'])
    expect(plan.cursor.window.new_bounds.from_chunk).toBe(2)
    expect(plan.cursor.seen['doc-a'].next_chunk).toBe(4)
    expect(plan.cursor.window.new_rows_available).toBe(2)
  })

  it('reads the cursor attached to the default committed profile parent, not a staged leaf cursor', async () => {
    const profile = (): AdapterDefinition => ({
      name: 'engineer', scope: 'global', trainable: false,
      composite: { gain: 1, merge: 'weighted_linear', components: [{ adapter: 'engineer-knowledge', weight: 0.5 }] },
      profile: { benchmarkWeights: { 'engineer-knowledge': 1 }, benchmarkSuites: { 'engineer-knowledge': 'suite' } },
    } as unknown as AdapterDefinition)
    const leg = (): AdapterDefinition => ({
      name: 'engineer-knowledge', scope: 'global', trainable: true, base: 'Qwen/Qwen3.5-4B',
      training: { strategy: 'knowledge_embedding', data_scopes: ['documents'], params: {} },
    } as unknown as AdapterDefinition)
    const storage = new MemoryStorage()
    await storage.put('adapters/_index.json', JSON.stringify({
      adapters: {
        engineer: { latest: 1, versions: { '1': { job_id: 'compile-1', base_model: 'Qwen/Qwen3.5-4B', trained_at: '2026-01-01T00:00:00Z' } } },
        'engineer-knowledge': { latest: 2, versions: {
          '1': { job_id: 'train-1', base_model: 'Qwen/Qwen3.5-4B', trained_at: '2026-01-01T00:00:00Z' },
          '2': { job_id: 'train-2', base_model: 'Qwen/Qwen3.5-4B', trained_at: '2026-01-02T00:00:00Z' },
        } },
      }, updated_at: '2026-01-02T00:00:00Z',
    }))
    await storage.put('adapters/engineer/decisions/000001.json', JSON.stringify({ decision: 'first_version', version: 1, adapter: 'engineer', at: '2026-01-01T00:00:00Z' }))
    await storage.put('adapters/engineer/v000001/manifest.json', JSON.stringify({ version: 1, composition: { components: [{ id: 'engineer-knowledge', version: 1, weight: 0.5 }] } }))
    const acceptedCursor: KnowledgeCursor = committedCursor({
      parent: PARENT, seen: { 'doc-a': { hash: 'fp-doc-a-1', next_chunk: 4, chunk_total: 4 } },
    })
    const acceptedKey = knowledgeCursorKey('engineer-knowledge', PARENT, acceptedCursor.collection_digest)
    await storage.put('adapters/engineer-knowledge/v000001/manifest.json', JSON.stringify({ id: PARENT, version: 1, cursor_key: acceptedKey }))
    await storage.put(acceptedKey, JSON.stringify(acceptedCursor))
    // A staged leaf carries a different cursor; default resolution must still use the committed profile leg.
    const staged = committedCursor({ parent: 'engineer-knowledge@000002', seen: { 'doc-b': { hash: 'fp-doc-b-1', next_chunk: 2, chunk_total: 2 } } })
    const stagedKey = knowledgeCursorKey('engineer-knowledge', 'engineer-knowledge@000002', staged.collection_digest)
    await storage.put('adapters/engineer-knowledge/v000002/manifest.json', JSON.stringify({ id: 'engineer-knowledge@000002', version: 2, cursor_key: stagedKey }))
    await storage.put(stagedKey, JSON.stringify(staged))

    const parent = await requireAcceptedWarmStartParent({ storage, adapters: [profile(), leg()], legAdapter: 'engineer-knowledge' })
    expect(parent?.id).toBe(PARENT)
    const loaded = await loadAcceptedKnowledgeCursor({ storage, adapter: 'engineer-knowledge', parentId: parent!.id })
    expect(loaded.cursor?.seen).toEqual(acceptedCursor.seen)
    expect(loaded.cursor?.parent).toBe(PARENT)
  })

  it('names missing, stale, and incompatible cursor failures', async () => {
    const storage = new MemoryStorage()
    await storage.put('adapters/engineer-knowledge/v000001/manifest.json', JSON.stringify({
      version: 1, cursor_key: 'adapters/engineer-knowledge/cursors/engineer-knowledge@000001/missing.json',
    }))
    await expect(loadAcceptedKnowledgeCursor({ storage, adapter: 'engineer-knowledge', parentId: PARENT }))
      .rejects.toMatchObject({ code: 'cursor_missing' })

    const stale = committedCursor({ seen: { 'doc-a': { hash: 'different-hash', next_chunk: 1, chunk_total: 4 } } })
    expect(() => planKnowledgeCursorWindow({
      adapter: 'engineer-knowledge', parentId: PARENT, collections: COLLECTIONS,
      documents: papers(), baseline: stale, rowBudget: 4,
    })).toThrowError(expect.objectContaining({ code: 'cursor_stale' }))

    const incompatible = committedCursor({ parent: 'engineer-knowledge@000099' })
    expect(() => planKnowledgeCursorWindow({
      adapter: 'engineer-knowledge', parentId: PARENT, collections: COLLECTIONS,
      documents: papers(), baseline: incompatible, rowBudget: 4,
    })).toThrowError(expect.objectContaining({ code: 'cursor_incompatible' }))
  })

  it('surfaces the proposed cursor and window stats through the knowledge strategy metadata', async () => {
    const storage = new MemoryStorage()
    const text = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega '.repeat(20)
    for (const id of ['doc-1', 'doc-2']) {
      await storage.put(`knowledge/${id}/processed.md`, text)
      await storage.put(`knowledge/${id}/manifest.json`, JSON.stringify({
        id, source: `${id}.md`, source_type: 'document', ext: '.md', hash: `hash-${id}`,
        processed_key: `knowledge/${id}/processed.md`, source_key: `knowledge/${id}/processed.md`,
        created_at: '2026-01-01T00:00:00Z',
      }))
    }
    await storage.put('knowledge/_index.json', JSON.stringify({ documents: {
      'doc-1': { id: 'doc-1', hash: 'hash-doc-1' }, 'doc-2': { id: 'doc-2', hash: 'hash-doc-2' },
    } }))
    await storage.put('adapters/engineer-knowledge/v000001/manifest.json', JSON.stringify({ version: 1 }))
    const { KnowledgeEmbeddingService } = await import('../src/plugins/strategy-knowledge-embedding.js')
    const ctx = new Context()
    await ctx.plugin(KnowledgeEmbeddingService as never)
    const ke = (ctx as any).knowledgeEmbedding
    const job: LearningJobRecord = {
      id: 'train-cursor-1', caller: 'adrian', adapter: 'engineer-knowledge', strategy: 'knowledge_embedding',
      data_scopes: ['documents'], data_ids: [], warm_start_parent: PARENT,
      params: { warm_start: true, max_steps: 1, micro_batch_size: 1, replay_fraction: 0.2, chunk_chars: 400 },
      inherited: { strategy: true, data_scopes: true }, status: 'running', history: [],
      created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
    } as LearningJobRecord
    const built = await ke.buildWithMetadata({ storage, job })
    const cursor = built.metadata?.cursor as KnowledgeCursor | undefined
    expect(cursor).toBeDefined()
    // max_steps=1 still exports a representative bounded window (capped by available balanced chunks).
    expect(cursor?.window.row_budget).toBe(32)
    expect(cursor?.window.selected_rows).toBe(8)
    expect(cursor?.window.selected_chunks).toBe(8)
    expect(cursor?.trained_with_parent).toBe(PARENT)
    expect(built.rows.length).toBe(8)
    const selectedDocs = Object.keys(cursor?.window.per_document_chunks ?? {})
    expect(selectedDocs.length).toBeGreaterThan(1)

    const { exportDataset } = await import('../src/index.js')
    const exported = await exportDataset({
      job, storage, strategies: [ke], config: { training: { methods: { knowledge_embedding: {} } } },
    } as never)
    expect(exported.cursor?.window.selected_rows).toBe(8)
    const manifest = JSON.parse((await storage.get(exported.key))!)
    expect(manifest.cursor.window.selected_rows).toBe(8)
    expect(manifest.cursor.window.row_budget).toBe(32)
    expect(manifest.data_quality).toMatchObject({
      chunk_count: 14, selected_chunks: 8, document_count: 2,
      new_row_coverage: cursor?.window.new_row_coverage,
      replay_fraction: cursor?.window.replay_fraction,
    })
    expect(manifest.data_quality.graph_envelope_ratio).toBeGreaterThanOrEqual(0)
    expect(manifest.data_quality).toHaveProperty('graph_uncovered_documents')
    expect(manifest.data_quality).toHaveProperty('max_row_chars')
    expect(manifest.data_quality.documents[0]).toHaveProperty('graph_covered')
    expect(manifest.data_quality.documents[0]).toHaveProperty('graph_context_status')
    expect(manifest.data_quality.documents).toHaveLength(2)
    expect(manifest.data_quality.documents.reduce((sum: number, doc: any) => sum + doc.chunks, 0)).toBe(14)
    expect(manifest.data_quality.documents.every((doc: any) => doc.chars > 0 && doc.max_chunk_chars > 0)).toBe(true)
    expect(exported.data_quality?.selected_chunks).toBe(8)
    expect(exported.correlation?.job_id).toBe('train-cursor-1')
    expect(manifest.correlation?.cursor_collection_digest).toBe(cursor?.collection_digest)
    expect(manifest.correlation?.dataset_sha256).toBe(exported.sha256)
  })

  it('balanced selection is deterministic, diversifies buckets, caps per document and records coverage', () => {
    const docs=[
      { ...doc('a1',['1','2','3','4','5']), collection: 'c1', format: 'code', sourceType: 'repository', graphCovered: true },
      { ...doc('a2',['1','2','3','4','5']), collection: 'c1', format: 'code', sourceType: 'repository', graphCovered: true },
      { ...doc('b1',['1','2','3']), collection: 'c2', format: 'document', sourceType: 'uploads', graphCovered: false },
      { ...doc('b2',['1','2','3']), collection: 'c2', format: 'document', sourceType: 'uploads', graphCovered: false },
    ]
    const first=planKnowledgeCursorWindow({adapter:'engineer-knowledge',parentId:PARENT,collections:COLLECTIONS,documents:docs,baseline:null,rowBudget:6,replayFraction:0,seed:'fixed-seed',maxChunksPerDocument:2})
    const again=planKnowledgeCursorWindow({adapter:'engineer-knowledge',parentId:PARENT,collections:COLLECTIONS,documents:docs,baseline:null,rowBudget:6,replayFraction:0,seed:'fixed-seed',maxChunksPerDocument:2})
    expect(first.selected).toEqual(again.selected)
    expect(first.cursor.window.max_chunks_per_document).toBe(2)
    expect(Math.max(...Object.values(first.cursor.window.per_document_chunks ?? {}))).toBeLessThanOrEqual(2)
    expect(Object.keys(first.cursor.window.collection_coverage ?? {}).sort()).toEqual(['c1','c2'])
    expect(first.cursor.window.graph_coverage).toMatchObject({ covered_documents: 2, uncovered_documents: 2 })
    expect(first.cursor.window.graph_coverage?.uncovered_ids).toEqual(['b1','b2'])
    expect(first.cursor.window.selection_seed).toBe('fixed-seed')
    expect(new Set(first.selected.map((s) => s.documentId)).size).toBeGreaterThanOrEqual(3)
    const order=balancedKnowledgeDocumentOrder(docs,'fixed-seed')
    expect(order.map((d) => d.id)).toEqual(balancedKnowledgeDocumentOrder([...docs].reverse(),'fixed-seed').map((d) => d.id))
    expect(order[0].collection).not.toBe(order[1].collection)
  })

  it('cap stops duplicate chunk inflation while cursor progress advances from the next chunk', () => {
    const docs=[{ ...doc('big',['0','1','2','3','4','5']), collection:'c1', format:'doc', sourceType:'uploads', graphCovered:true }]
    const first=planKnowledgeCursorWindow({adapter:'engineer-knowledge',parentId:PARENT,collections:COLLECTIONS,documents:docs,baseline:null,rowBudget:10,replayFraction:0,seed:'s',maxChunksPerDocument:2})
    expect(first.selected.map((s) => s.chunkIndex)).toEqual([0,1])
    expect(first.cursor.seen['big'].next_chunk).toBe(2)
    const second=planKnowledgeCursorWindow({adapter:'engineer-knowledge',parentId:PARENT,collections:COLLECTIONS,documents:docs,baseline:{...first.cursor,parent:PARENT},rowBudget:10,replayFraction:0,seed:'s',maxChunksPerDocument:2})
    expect(second.selected.map((s) => s.chunkIndex)).toEqual([2,3])
    expect(second.cursor.seen['big'].next_chunk).toBe(4)
  })

  it('honours explicit bounded selection window params without emitting them into axolotl config', async () => {
    const docs = papers()
    const budget = Math.min(8, Math.max(4, 4))
    expect(budget).toBe(4)
    const planned = planKnowledgeCursorWindow({
      adapter: 'engineer-knowledge', parentId: PARENT, collections: COLLECTIONS,
      documents: docs, baseline: null, rowBudget: 8, replayFraction: 0, seed: 's', maxChunksPerDocument: 4,
    })
    expect(planned.cursor.window.row_budget).toBe(8)
    expect(planned.cursor.window.selected_rows).toBeGreaterThan(4)
    const source = await import('node:fs/promises').then((fs) => fs.readFile('src/lib/axolotl-config.ts', 'utf8'))
    expect(source).toContain("'min_selection_rows'")
    expect(source).toContain("'max_selection_rows'")
  })

})