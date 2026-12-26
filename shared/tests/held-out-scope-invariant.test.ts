import { describe, it, expect } from 'vitest'
import { MemoryStorage, resolveEvaluationMemberKeys, resolveScopes, type LearningJobRecord } from '@saip/shared'

type CollectionDef = { name: string; kind: 'knowledge' | 'sessions' | 'feedback'; sources?: any[]; selector?: any; evaluation?: boolean }

const rec = (over: Partial<LearningJobRecord> = {}): LearningJobRecord => ({
  id: 'train-20261226-abc-0001', adapter: 'engineer-knowledge', strategy: 'knowledge_embedding',
  data_scopes: [], params: {}, inherited: { strategy: true, data_scopes: true },
  status: 'queued', history: [], created_at: '2026-12-26T00:00:00Z', updated_at: '2026-12-26T00:00:00Z',
  ...over,
})

async function storageWith(entries: Record<string, string>) {
  const s = new MemoryStorage()
  for (const [k, v] of Object.entries(entries)) await s.put(k, v)
  return s
}

describe('held-out scope invariant (#551/#553)', () => {
  it('fabricated wide-selector and library overlap cannot resolve evaluation-role members', async () => {
    const storage = await storageWith({
      'knowledge/_index.json': JSON.stringify({ documents: { 'doc-train-1': { id: 'doc-train-1' }, 'doc-eval-1': { id: 'doc-eval-1' } } }),
      'knowledge/doc-train-1/processed.md': '# train',
      'knowledge/doc-eval-1/processed.md': '# held out',
      'knowledge/doc-eval-1/manifest.json': JSON.stringify({ id: 'doc-eval-1', processed_key: 'knowledge/doc-eval-1/processed.md' }),
      // The training collection deliberately contains the evaluation member, as a regression fixture:
      // direct membership must still be filtered by the evaluation role.
      'collections/machine-learning/manifest.json': JSON.stringify({ name: 'machine-learning', kind: 'knowledge', evaluation: false, members: ['doc-train-1', 'doc-eval-1'], count: 2 }),
      // This evaluation knowledge collection has a materialized manifest but no definition below.
      'collections/engineer-knowledge-eval/manifest.json': JSON.stringify({ name: 'engineer-knowledge-eval', kind: 'knowledge', evaluation: true, members: ['doc-eval-1'], count: 1 }),
      'sessions/s-train/conversation.jsonl': '{"role":"user","content":"train"}\n',
      'sessions/s-eval/conversation.jsonl': '{"role":"user","content":"held out"}\n',
      'feedback/feed-train.json': JSON.stringify({ id: 'feed-train', session_id: 's-train' }),
      'feedback/feed-eval.json': JSON.stringify({ id: 'feed-eval', session_id: 's-eval' }),
      'libraries/leaky/manifest.json': JSON.stringify({
        name: 'leaky', members: ['knowledge/doc-train-1/processed.md', 'knowledge/doc-eval-1/processed.md'], count: 2,
      }),
    })
    const defs: CollectionDef[] = [
      { name: 'machine-learning', kind: 'knowledge', sources: [{ type: 'uploads' }] },
      { name: 'engineer-sessions-eval', kind: 'sessions', evaluation: true, selector: { session_ids: ['s-eval'] } },
      { name: 'engineer-feedback-eval', kind: 'feedback', evaluation: true, selector: { session_ids: ['s-eval'] } },
    ]

    // The invariant applies across every selector form, including the wide scopes that previously
    // leaked before #551 and the library/key path that can bypass collection metadata.
    const wide = await resolveScopes(rec({ data_scopes: ['documents', 'sessions', 'feedback', 'library:leaky'] }), storage, defs)
    expect(wide.ok).toBe(true)
    if (wide.ok) {
      expect(wide.scopes.find((scope) => scope.kind === 'documents')?.keys).toEqual(['knowledge/doc-train-1/processed.md'])
      expect(wide.scopes.find((scope) => scope.kind === 'sessions')?.keys).toEqual(['sessions/s-train/conversation.jsonl'])
      expect(wide.scopes.find((scope) => scope.kind === 'feedback')?.keys).toEqual(['feedback/feed-train.json'])
      expect(wide.scopes.find((scope) => scope.kind === 'library')?.keys).toEqual(['knowledge/doc-train-1/processed.md'])
    }

    // Named collections must also exclude the manifest-only evaluation collection and the member
    // deliberately placed in machine-learning's manifest.
    const named = await resolveScopes(rec({ collections: ['machine-learning'] }), storage, defs)
    expect(named.ok).toBe(true)
    if (named.ok) expect(named.scopes[0].keys).toEqual(['knowledge/doc-train-1/processed.md'])

    const blocked = await resolveEvaluationMemberKeys(storage, defs)
    expect([...blocked].sort()).toEqual([
      'feedback/feed-eval.json',
      'knowledge/doc-eval-1/processed.md',
      'sessions/s-eval/conversation.jsonl',
    ])
  })
})
