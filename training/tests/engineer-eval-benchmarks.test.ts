import { describe, it, expect } from 'vitest'
import { MemoryStorage, type CollectionDefinition, type FeedbackRecord } from '@saip/shared'
import {
  createBehaviorEvalProvider,
  createKnowledgeEvalProvider,
  createPreferenceEvalProvider,
  gradedResponseScore,
  pairwisePreferenceScore,
} from '../src/lib/engineer-eval-benchmarks.js'

const knowledgeCollections: CollectionDefinition[] = [
  { name: 'engineer-knowledge-eval', kind: 'knowledge', evaluation: true, sources: [{ type: 'uploads' }] },
  { name: 'engineer-knowledge', kind: 'knowledge', sources: [{ type: 'uploads' }] },
]

async function evalStorage(): Promise<MemoryStorage> {
  const storage = new MemoryStorage()
  await storage.put('collections/engineer-knowledge-eval/manifest.json', JSON.stringify({
    name: 'engineer-knowledge-eval', kind: 'knowledge', evaluation: true,
    members: ['doc-a', 'doc-b'], count: 2, updated_at: '2026-01-01T00:00:00Z',
  }))
  await storage.put('sessions/s1/conversation.jsonl', [
    '{"role":"user","content":"Fix the import."}',
    '{"role":"assistant","content":"Fixed it."}',
    '{"role":"user","content":"You did not run the tests."}',
  ].join('\n'))
  await storage.put('sessions/s2/conversation.jsonl', [
    '{"role":"user","content":"Explain the deploy."}',
    '{"role":"assistant","content":"Bad answer."}',
  ].join('\n'))
  const feedback: FeedbackRecord[] = [
    {
      id: 'f-success-s1', session_id: 's1', message_index: 1, source: 'model-review', review_kind: 'success',
      success: true, guidance: 'Run the tests before claiming completion.',
      improved_response: 'I fixed the import and ran the tests.',
      created_at: '2026-01-01T00:00:00Z',
    },
    {
      id: 'f-reaction-s1', session_id: 's1', message_index: 1, source: 'model-review', review_kind: 'reaction',
      rating: 4, created_at: '2026-01-01T00:00:00Z',
    },
    {
      id: 'f-reaction-s2', session_id: 's2', message_index: 1, source: 'model-review', review_kind: 'reaction',
      rating: -3, improved_response: 'Do X correctly.', created_at: '2026-01-01T00:00:00Z',
    },
    {
      id: 'f-human-s1', session_id: 's1', message_index: 1, source: 'human', reward: 3,
      created_at: '2026-01-01T00:00:00Z',
    },
  ]
  for (const record of feedback) await storage.put(`feedback/${record.id}.json`, JSON.stringify(record))
  return storage
}

const evalCollections: CollectionDefinition[] = [
  { name: 'engineer-sessions-eval', kind: 'sessions', evaluation: true, selector: { session_ids: ['s1', 's2'] } },
  { name: 'engineer-feedback-eval', kind: 'feedback', evaluation: true, selector: { session_ids: ['s1', 's2'] } },
  { name: 'engineer-sessions', kind: 'sessions' },
  { name: 'engineer-feedback', kind: 'feedback' },
]

const reply = (content: string) => new Response(JSON.stringify({
  choices: [{ message: { role: 'assistant', content } }],
}), { status: 200, headers: { 'content-type': 'application/json' } })

describe('engineer held-out benchmark providers', () => {
  it('knowledge-eval restricts recall probes to the evaluation collection members', async () => {
    const storage = await evalStorage()
    let seen: { target: any; params: any; members: string[] } | undefined
    const provider = createKnowledgeEvalProvider({
      storage,
      collections: knowledgeCollections,
      inferenceUrl: 'http://gateway.invalid',
      runRecall: async (target, params, members) => {
        seen = { target, params, members }
        return { score: 0.75, tests: [{ id: 't1', score: 0.75 }], components: { fidelity: 0.75 }, identity: { version: 'recall-v1', testSetDigest: 'abc', reviewer: 'recall-benchmark' } }
      },
    })
    const sample = await provider.run({ adapter: 'engineer-knowledge', version: 7 }, { collection: 'engineer-knowledge-eval', sampleSize: 3 })
    expect(seen?.members).toEqual(['doc-a', 'doc-b'])
    expect(seen?.target).toEqual({ adapter: 'engineer-knowledge', version: 7 })
    expect(sample).toMatchObject({
      score: 0.75,
      components: { fidelity: 0.75, evaluation_members: 2 },
      identity: { version: 'knowledge-eval-v1', testSetDigest: 'abc', reviewer: 'recall-benchmark' },
      tests: [{ id: 't1', score: 0.75 }],
    })
  })

  it('knowledge-eval refuses training collections and empty evaluation manifests', async () => {
    const storage = await evalStorage()
    await storage.put('collections/empty-eval/manifest.json', JSON.stringify({ name: 'empty-eval', kind: 'knowledge', evaluation: true, members: [] }))
    const provider = createKnowledgeEvalProvider({
      storage,
      collections: [...knowledgeCollections, { name: 'empty-eval', kind: 'knowledge', evaluation: true, sources: [{ type: 'uploads' }] }],
      inferenceUrl: 'http://gateway.invalid',
      runRecall: async () => ({ score: 1 }),
    })
    await expect(provider.run({ adapter: 'engineer-knowledge', version: 1 }, { collection: 'engineer-knowledge' }))
      .rejects.toThrow(/not an evaluation collection/)
    await expect(provider.run({ adapter: 'engineer-knowledge', version: 1 }, { collection: 'empty-eval' }))
      .rejects.toThrow(/has no members/)
  })

  it('behavior-eval scores generated answers against held-out success reviews and records evidence', async () => {
    const storage = await evalStorage()
    const requests: any[] = []
    const provider = createBehaviorEvalProvider({
      storage,
      collections: evalCollections,
      inferenceUrl: 'http://gateway.invalid',
      authToken: 'secret',
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        requests.push(JSON.parse(String(init?.body)))
        return reply('I fixed the import and ran the tests.')
      }) as typeof fetch,
    })
    const sample = await provider.run({ adapter: 'engineer-behavior', version: 2 }, {
      sessions_collection: 'engineer-sessions-eval',
      feedback_collection: 'engineer-feedback-eval',
      sampleSize: 5,
    })
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      model: 'engineer-behavior@000002',
      temperature: 0,
      messages: [
        { role: 'user', content: 'Fix the import.' },
      ],
    })
    // The next human message is evidence, never part of the prompt the model sees.
    expect(JSON.stringify(requests[0].messages)).not.toContain('You did not run the tests')
    expect(sample.score).toBe(1)
    expect(sample.components).toMatchObject({ samples: 1, mean_overlap: 1 })
    expect(sample.tests?.[0]).toMatchObject({
      model_output: 'I fixed the import and ran the tests.',
      reference: 'I fixed the import and ran the tests.',
      overlap: 1,
    })
    expect(sample.identity).toMatchObject({ version: 'behavior-eval-v1', reviewer: 'behavior-eval' })
    expect(sample.identity?.testSetDigest).toMatch(/^[0-9a-f]{64}$/)
  })

  it('preference-eval weights agreement by rating magnitude and uses review guidance completions', async () => {
    const storage = await evalStorage()
    const provider = createPreferenceEvalProvider({
      storage,
      collections: evalCollections,
      inferenceUrl: 'http://gateway.invalid',
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body))
        const prompt = body.messages[0]?.content
        return reply(prompt === 'Fix the import.' ? 'Fixed it.' : 'nonsense')
      }) as typeof fetch,
    })
    const sample = await provider.run({ adapter: 'engineer-preference', version: 4 }, {
      sessions_collection: 'engineer-sessions-eval',
      feedback_collection: 'engineer-feedback-eval',
      sampleSize: 5,
    })
    // Positive: rating 4 => weight 0.8 and exact original match => 1.0. Negative: rating -3 => weight
    // 0.6 and a non-matching improved completion => 0. Weighted mean = 0.8 / 1.4.
    expect(sample.score).toBeCloseTo(0.8 / 1.4, 8)
    expect(sample.components).toMatchObject({ samples: 2, weighted_overlap: sample.score })
    expect(sample.tests?.every((test) => typeof test.model_output === 'string' && typeof test.reference === 'string')).toBe(true)
    expect(sample.identity).toMatchObject({ version: 'preference-eval-v1', reviewer: 'preference-eval' })
    expect(sample.identity?.testSetDigest).toMatch(/^[0-9a-f]{64}$/)
  })

  it('refuses empty or training-held collections and non-evaluation inputs', async () => {
    const storage = await evalStorage()
    const missing = createBehaviorEvalProvider({
      storage,
      collections: [
        ...evalCollections,
        { name: 'empty-sessions-eval', kind: 'sessions', evaluation: true, selector: { session_ids: ['missing'] } },
      ],
      inferenceUrl: 'http://gateway.invalid',
      fetchImpl: (async () => reply('x')) as typeof fetch,
    })
    await expect(missing.run({ adapter: 'engineer-behavior', version: 1 }, {
      sessions_collection: 'empty-sessions-eval',
      feedback_collection: 'engineer-feedback-eval',
    })).rejects.toThrow(/no usable members/)
    const training = createPreferenceEvalProvider({
      storage,
      collections: evalCollections,
      inferenceUrl: 'http://gateway.invalid',
      fetchImpl: (async () => reply('x')) as typeof fetch,
    })
    await expect(training.run({ adapter: 'engineer-preference', version: 1 }, {
      sessions_collection: 'engineer-sessions',
      feedback_collection: 'engineer-feedback',
    })).rejects.toThrow(/not an evaluation collection/)
  })

  it('graded behavior/preference scoring distinguishes close responses and penalizes fabrication', () => {
    const reference = 'A bounded validation split holds out trainable rows for checkpoint selection, and retention probes compare baseline against candidate scores.'
    const partial = 'A bounded validation split holds out trainable rows for checkpoint selection.'
    const partialAlt = 'A bounded validation split holds out trainable rows for validation.'
    const complete = reference
    const fabricated = `${complete} It also uses Redis with a 42 ms timeout and Kubernetes.`
    const partialScore = gradedResponseScore(partial, reference)
    const completeScore = gradedResponseScore(complete, reference)
    const fabricatedScore = gradedResponseScore(fabricated, reference)
    expect(completeScore).toBe(1)
    expect(completeScore).not.toBe(partialScore)
    expect(completeScore).toBeGreaterThan(partialScore)
    expect(partialScore).toBeGreaterThan(0)
    expect(partialScore).not.toBe(gradedResponseScore(partialAlt, reference))
    expect(fabricatedScore).toBeLessThan(completeScore)
    expect(fabricatedScore).toBeLessThan(1)
  })

  it('excludes success:false behavior reviews and scores preference pairwise', async () => {
    const storage = await evalStorage()
    await storage.put('feedback/f-success-false.json', JSON.stringify({
      id: 'f-success-false', session_id: 's2', message_index: 1, source: 'model-review', review_kind: 'success',
      success: false, improved_response: 'Bad reference should not be a gold target.', created_at: '2026-01-01T00:00:00Z',
    }))
    const requests: unknown[] = []
    const provider = createBehaviorEvalProvider({
      storage, collections: evalCollections, inferenceUrl: 'http://gateway.invalid',
      fetchImpl: (async (_url: string, init?: RequestInit) => { requests.push(JSON.parse(String(init?.body))); return reply('I fixed the import and ran the tests.') }) as typeof fetch,
    })
    const sample = await provider.run({ adapter: 'engineer-behavior', version: 2 }, {
      sessions_collection: 'engineer-sessions-eval', feedback_collection: 'engineer-feedback-eval', sampleSize: 5,
    })
    expect(requests).toHaveLength(1)
    expect(sample.tests?.map((test) => test.id)).toEqual(['f-success-s1'])
    const chosen = 'Use the recorded study, not the advisor current study.'
    const rejected = 'Use the advisor current study for every tell.'
    expect(pairwisePreferenceScore(chosen, chosen, rejected)).toBe(1)
    expect(pairwisePreferenceScore(rejected, chosen, rejected)).toBe(0)
    const partial = 'Use the recorded study for the tell.'
    const partialScore = pairwisePreferenceScore(partial, chosen, rejected)
    expect(partialScore).toBeGreaterThan(0)
    expect(partialScore).toBeLessThan(1)
    expect(partialScore).not.toBe(pairwisePreferenceScore('Use the recorded study.', chosen, rejected))
  })

})