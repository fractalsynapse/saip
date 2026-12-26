import { describe, it, expect } from 'vitest'
import { MemoryStorage, resolveEvaluationScopes, resolveScopes, type LearningJobRecord } from '@saip/shared'

// Local alias keeps the fixture readable; the exported type is CollectionDefinition.
type CollectionDef = { name: string; kind: 'knowledge' | 'sessions' | 'feedback'; description?: string; sources?: any[]; selector?: any; evaluation?: boolean }

const rec = (over: Partial<LearningJobRecord> = {}): LearningJobRecord => ({
  id: 'train-20261221-abc-0001', adapter: 'engineer-behavior', strategy: 'corrective_sft',
  data_scopes: [], params: {}, inherited: { strategy: true, data_scopes: true },
  status: 'queued', history: [], created_at: '2026-12-21T00:00:00Z', updated_at: '2026-12-21T00:00:00Z',
  ...over,
})

async function storageWith(entries: Record<string, string>) {
  const s = new MemoryStorage()
  for (const [k, v] of Object.entries(entries)) await s.put(k, v)
  return s
}

const knowledgeDef = (evaluation = false): CollectionDef[] => [{ name: 'k1', kind: 'knowledge', sources: [{ type: 'uploads' }], evaluation }]

describe('named collection resolution (#422)', () => {
  it('resolves a knowledge collection through its materialized manifest and preferred objects', async () => {
    const storage = await storageWith({
      'knowledge/_index.json': JSON.stringify({ documents: { 'doc-1': { id: 'doc-1' }, 'doc-2': { id: 'doc-2' }, 'doc-3': { id: 'doc-3' } } }),
      'knowledge/doc-1/source.md': 'raw', 'knowledge/doc-1/processed.md': '# processed',
      'knowledge/doc-2/source.md': '# raw',
      'knowledge/doc-3/processed.md': '# not a member',
      'collections/k1/manifest.json': JSON.stringify({ name: 'k1', kind: 'knowledge', evaluation: false, members: ['doc-1', 'doc-2'], count: 2, updated_at: '2026-12-21T00:00:00Z' }),
    })
    const r = await resolveScopes(rec({ collections: ['k1'] }), storage, knowledgeDef())
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.scopes).toEqual([{
        scope: 'collection:k1',
        collection: 'k1',
        kind: 'documents',
        keys: ['knowledge/doc-1/processed.md', 'knowledge/doc-2/source.md'],
      }])
    }
  })

  it('excludes evaluation-collection members from training collections of the same kind', async () => {
    const storage = await storageWith({
      'knowledge/_index.json': JSON.stringify({ documents: { 'doc-1': { id: 'doc-1' }, 'doc-2': { id: 'doc-2' } } }),
      'knowledge/doc-1/processed.md': '# train',
      'knowledge/doc-2/processed.md': '# held out',
      'collections/train-k/manifest.json': JSON.stringify({ name: 'train-k', kind: 'knowledge', evaluation: false, members: ['doc-1', 'doc-2'], count: 2 }),
      'collections/eval-k/manifest.json': JSON.stringify({ name: 'eval-k', kind: 'knowledge', evaluation: true, members: ['doc-2'], count: 1 }),
      'sessions/s1/manifest.json': JSON.stringify({ id: 's1', started_at: '2026-01-01T00:00:00Z' }),
      'sessions/s1/conversation.jsonl': '{"role":"user","content":"train"}\n',
      'sessions/s2/manifest.json': JSON.stringify({ id: 's2', started_at: '2026-02-01T00:00:00Z' }),
      'sessions/s2/conversation.jsonl': '{"role":"user","content":"held out"}\n',
      'feedback/f1.json': JSON.stringify({ id: 'f1', session_id: 's1' }),
      'feedback/f2.json': JSON.stringify({ id: 'f2', session_id: 's2' }),
    })
    const defs: CollectionDef[] = [
      { name: 'train-k', kind: 'knowledge', sources: [{ type: 'uploads' }] },
      { name: 'eval-k', kind: 'knowledge', evaluation: true, sources: [{ type: 'uploads' }] },
      { name: 'train-s', kind: 'sessions' },
      { name: 'eval-s', kind: 'sessions', evaluation: true, selector: { session_ids: ['s2'] } },
      { name: 'train-f', kind: 'feedback' },
      { name: 'eval-f', kind: 'feedback', evaluation: true, selector: { session_ids: ['s2'] } },
    ]
    const training = await resolveScopes(rec({ collections: ['train-k', 'train-s', 'train-f'] }), storage, defs)
    expect(training.ok).toBe(true)
    if (training.ok) {
      expect(training.scopes.find((scope) => scope.collection === 'train-k')?.keys).toEqual(['knowledge/doc-1/processed.md'])
      expect(training.scopes.find((scope) => scope.collection === 'train-s')?.keys).toEqual(['sessions/s1/conversation.jsonl'])
      expect(training.scopes.find((scope) => scope.collection === 'train-f')?.keys).toEqual(['feedback/f1.json'])
    }
    // Wide data scopes also enforce the holdout invariant, not only named training collections.
    const wide = await resolveScopes(rec({ data_scopes: ['documents', 'sessions', 'feedback'] }), storage, defs)
    expect(wide.ok).toBe(true)
    if (wide.ok) {
      expect(wide.scopes.find((scope) => scope.kind === 'documents')?.keys).toEqual(['knowledge/doc-1/processed.md'])
      expect(wide.scopes.find((scope) => scope.kind === 'sessions')?.keys).toEqual(['sessions/s1/conversation.jsonl'])
      expect(wide.scopes.find((scope) => scope.kind === 'feedback')?.keys).toEqual(['feedback/f1.json'])
    }
    // Benchmark providers resolve the same evaluation collections through the explicit helper; training
    // resolution still refuses them outright.
    const evalScopes = await resolveEvaluationScopes(['eval-k', 'eval-s', 'eval-f'], storage, defs)
    expect(evalScopes.ok).toBe(true)
    if (evalScopes.ok) {
      expect(evalScopes.scopes.find((scope) => scope.collection === 'eval-k')?.keys).toEqual(['knowledge/doc-2/processed.md'])
      expect(evalScopes.scopes.find((scope) => scope.collection === 'eval-s')?.keys).toEqual(['sessions/s2/conversation.jsonl'])
      expect(evalScopes.scopes.find((scope) => scope.collection === 'eval-f')?.keys).toEqual(['feedback/f2.json'])
    }
    const refused = await resolveScopes(rec({ collections: ['eval-s'] }), storage, defs)
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.error.code).toBe('evaluation_collection')
  })

  it('fails an unmaterialized, empty or evaluation collection instead of training on nothing', async () => {
    const storage = await storageWith({
      'collections/empty/manifest.json': JSON.stringify({ name: 'empty', kind: 'knowledge', evaluation: false, members: [], count: 0 }),
    })
    const missing = await resolveScopes(rec({ collections: ['k1'] }), storage, knowledgeDef())
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.error.code).toBe('collection_not_materialized')

    const empty = await resolveScopes(
      rec({ collections: ['empty'] }),
      storage,
      [{ name: 'empty', kind: 'knowledge', sources: [{ type: 'uploads' }] }],
    )
    expect(empty.ok).toBe(false)
    if (!empty.ok) expect(empty.error.code).toBe('empty_scope')

    const evaluation = await resolveScopes(rec({ collections: ['k1'] }), storage, knowledgeDef(true))
    expect(evaluation.ok).toBe(false)
    if (!evaluation.ok) expect(evaluation.error.code).toBe('evaluation_collection')

    const unknown = await resolveScopes(rec({ collections: ['nope'] }), storage, knowledgeDef())
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) expect(unknown.error.code).toBe('collection_not_found')
  })

  it('applies data_ids as an additional filter on selected collection members', async () => {
    const storage = await storageWith({
      'knowledge/_index.json': JSON.stringify({ documents: { 'doc-1': { id: 'doc-1' }, 'doc-2': { id: 'doc-2' } } }),
      'knowledge/doc-1/processed.md': '# one',
      'knowledge/doc-2/processed.md': '# two',
      'collections/k1/manifest.json': JSON.stringify({ name: 'k1', kind: 'knowledge', evaluation: false, members: ['doc-1', 'doc-2'], count: 2 }),
    })
    const r = await resolveScopes(rec({ collections: ['k1'], data_ids: ['doc-2'] }), storage, knowledgeDef())
    expect(r.ok && r.scopes[0].keys).toEqual(['knowledge/doc-2/processed.md'])
    const missing = await resolveScopes(rec({ collections: ['k1'], data_ids: ['nope'] }), storage, knowledgeDef())
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.error.code).toBe('empty_scope')
  })

  it('resolves session selectors by session ids and started-at bounds', async () => {
    const storage = await storageWith({
      'sessions/s1/manifest.json': JSON.stringify({ id: 's1', started_at: '2026-01-01T00:00:00Z' }),
      'sessions/s1/conversation.jsonl': '{"role":"user","content":"a"}\n',
      'sessions/s2/manifest.json': JSON.stringify({ id: 's2', started_at: '2026-02-01T00:00:00Z' }),
      'sessions/s2/conversation.jsonl': '{"role":"user","content":"b"}\n',
      'sessions/s3/manifest.json': JSON.stringify({ id: 's3', started_at: '2026-03-01T00:00:00Z' }),
      'sessions/s3/conversation.jsonl': '{"role":"user","content":"c"}\n',
    })
    const sinceDef: CollectionDef[] = [{ name: 'recent', kind: 'sessions', selector: { since: '2026-02-01T00:00:00Z' } }]
    const recent = await resolveScopes(rec({ collections: ['recent'] }), storage, sinceDef)
    expect(recent.ok).toBe(true)
    if (recent.ok) expect(recent.scopes[0].keys).toEqual([
      'sessions/s2/conversation.jsonl', 'sessions/s3/conversation.jsonl',
    ])

    const idsDef: CollectionDef[] = [{ name: 'selected', kind: 'sessions', selector: { session_ids: ['s1', 's3'] } }]
    const selected = await resolveScopes(rec({ collections: ['selected'] }), storage, idsDef)
    expect(selected.ok).toBe(true)
    if (selected.ok) expect(selected.scopes[0].keys).toEqual([
      'sessions/s1/conversation.jsonl', 'sessions/s3/conversation.jsonl',
    ])
  })

  it('resolves feedback selectors by provenance, review kind, linked session and time', async () => {
    const storage = await storageWith({
      'feedback/_index.json': '{"records":{}}',
      'feedback/f1.json': JSON.stringify({ id: 'f1', session_id: 's1', reward: 2, created_at: '2026-01-01T00:00:00Z' }),
      'feedback/f2.json': JSON.stringify({
        id: 'f2', session_id: 's1', source: 'model-review', review_kind: 'success',
        success: true, strengths: 'a', guidance: 'b', evidence_message_ids: ['a-1'],
        reviewer: { model: 'producer', task: 'success-review' }, created_at: '2026-01-10T00:00:00Z',
      }),
      'feedback/f3.json': JSON.stringify({
        id: 'f3', session_id: 's2', source: 'model-review', review_kind: 'reaction', rating: -2,
        evidence_message_ids: ['a-1', 'u-2'], reviewer: { model: 'general', task: 'reaction' },
        created_at: '2026-01-20T00:00:00Z',
      }),
      'feedback/f4.json': JSON.stringify({ id: 'f4', session_id: 's2', source: 'systemone', reward: 0, approval: 3, created_at: '2026-01-25T00:00:00Z' }),
    })
    const defs: CollectionDef[] = [
      { name: 'human', kind: 'feedback', selector: { sources: ['human'] } },
      { name: 'legacy-model', kind: 'feedback', selector: { sources: ['systemone'] } },
      { name: 'success', kind: 'feedback', selector: { sources: ['model-review'], review_kinds: ['success'] } },
      { name: 'reaction-s2', kind: 'feedback', selector: { sources: ['model-review'], review_kinds: ['reaction'], session_ids: ['s2'] } },
    ]
    const human = await resolveScopes(rec({ collections: ['human'] }), storage, defs)
    expect(human.ok && human.scopes[0].keys).toEqual(['feedback/f1.json'])
    const legacy = await resolveScopes(rec({ collections: ['legacy-model'] }), storage, defs)
    expect(legacy.ok && legacy.scopes[0].keys).toEqual(['feedback/f4.json'])
    const success = await resolveScopes(rec({ collections: ['success'] }), storage, defs)
    expect(success.ok && success.scopes[0].keys).toEqual(['feedback/f2.json'])
    const reaction = await resolveScopes(rec({ collections: ['reaction-s2'] }), storage, defs)
    expect(reaction.ok && reaction.scopes[0].keys).toEqual(['feedback/f3.json'])
  })

  it('uses a resolved_collections snapshot instead of re-reading membership', async () => {
    const snapshot = [{ name: 's-col', kind: 'sessions' as const, keys: ['sessions/s1/conversation.jsonl'] }]
    const r = await resolveScopes(rec({ collections: ['s-col'], resolved_collections: snapshot }), new MemoryStorage())
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.scopes).toEqual([{ scope: 'collection:s-col', collection: 's-col', kind: 'sessions', keys: snapshot[0].keys }])
  })
})
