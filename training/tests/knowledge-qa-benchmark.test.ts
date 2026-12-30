import { describe, expect, it } from 'vitest'
import { MemoryStorage, type CollectionDefinition } from '@saip/shared'
import {
  createKnowledgeQaProvider, extractShortAnswer, generateKnowledgeQaTasks, normalizeShortAnswer, shortAnswerScore,
} from '../src/lib/knowledge-qa-benchmark.js'

const collections: CollectionDefinition[] = [
  { name: 'engineer-knowledge-eval', kind: 'knowledge', evaluation: true, sources: [{ type: 'uploads' }] },
  { name: 'machine-learning', kind: 'knowledge', sources: [{ type: 'uploads' }] },
]

async function qaStorage(): Promise<MemoryStorage> {
  const storage = new MemoryStorage()
  const section = (n: number) => `## Section ${n}\n\nThe widget timeout is 42 ms and the widget uses Redis.\n\nA second paragraph keeps this section answerable.\n`
  const trainingDoc = `# Engineer Notes\n\n${Array.from({ length: 10 }, (_, i) => section(i)).join('\n')}`
  const evalDoc = `# Held-out Notes\n\n${Array.from({ length: 10 }, (_, i) => section(i)).join('\n')}`
  await storage.put('knowledge/_index.json', JSON.stringify({ documents: {
    'train-doc': { id: 'train-doc', processed_key: 'knowledge/train-doc/processed.md' },
    'eval-doc': { id: 'eval-doc', processed_key: 'knowledge/eval-doc/processed.md' },
  } }))
  for (const [id, text] of [['train-doc', trainingDoc], ['eval-doc', evalDoc]] as const) {
    await storage.put(`knowledge/${id}/manifest.json`, JSON.stringify({ id, processed_key: `knowledge/${id}/processed.md` }))
    await storage.put(`knowledge/${id}/processed.md`, text)
  }
  await storage.put('collections/engineer-knowledge-eval/manifest.json', JSON.stringify({
    name: 'engineer-knowledge-eval', kind: 'knowledge', evaluation: true, members: ['eval-doc'], count: 1,
  }))
  return storage
}

const reply = (content: string) => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 })

describe('knowledge-qa-eval short-answer benchmark (#600)', () => {
  it('scores normalized exact answers and partial token F1, and extracts an answer line', () => {
    expect(normalizeShortAnswer(' `42 ms`. ')).toBe('42 ms')
    expect(extractShortAnswer('Thinking Process: hmm\nAnswer: 42 ms')).toBe('42 ms')
    expect(shortAnswerScore('42 ms', '42 ms')).toBe(1)
    expect(shortAnswerScore('widget timeout 42 ms', '42 ms')).toBeGreaterThan(0)
    expect(shortAnswerScore('widget timeout 42 ms', '42 ms')).toBeLessThan(1)
    expect(shortAnswerScore('nonsense', '42 ms')).toBe(0)
  })

  it('generates answerable holdout tasks from training docs excluding the evaluation collection', async () => {
    const storage = await qaStorage()
    const { tasks } = await generateKnowledgeQaTasks({
      storage, collection: 'engineer-knowledge-eval', collectionDefinitions: collections,
      tracks: ['holdout'], sampleSize: 10, maxDocuments: 8,
    })
    expect(tasks).toHaveLength(10)
    expect(tasks.every((task) => task.track === 'holdout')).toBe(true)
    expect(tasks.every((task) => task.documentId === 'train-doc')).toBe(true)
    expect(tasks.every((task) => task.expectedOutput === '42 ms')).toBe(true)
    expect(tasks.every((task) => task.prompt.includes('[BLANK]') && !task.prompt.includes('42 ms'))).toBe(true)
  })

  it('separates a known-good adapter from a wrong-answer adapter', async () => {
    const storage = await qaStorage()
    const good = createKnowledgeQaProvider({
      storage, collections, inferenceUrl: 'http://gateway.invalid',
      fetchImpl: (async () => reply('42 ms')) as typeof fetch,
    })
    const bad = createKnowledgeQaProvider({
      storage, collections, inferenceUrl: 'http://gateway.invalid',
      fetchImpl: (async () => reply('no idea')) as typeof fetch,
    })
    const params = { collection: 'engineer-knowledge-eval', tracks: ['holdout'], sampleSize: 10, min_samples: 1 }
    const goodScore = await good.run({ adapter: 'engineer', version: 1 }, params)
    const badScore = await bad.run({ adapter: 'engineer', version: 1 }, params)
    expect(goodScore.score).toBe(1)
    expect(badScore.score).toBe(0)
    expect(goodScore.tests).toHaveLength(10)
    expect(goodScore.tests?.[0]).toMatchObject({ model_output: '42 ms', reference: '42 ms', extracted_answer: '42 ms' })
    expect(goodScore.identity?.version).toBe('knowledge-qa-eval-v1')
  })

  it('supplies the source context for grounded tasks and enforces the track minimum', async () => {
    const storage = await qaStorage()
    const provider = createKnowledgeQaProvider({
      storage, collections, inferenceUrl: 'http://gateway.invalid',
      fetchImpl: (async () => reply('42 ms')) as typeof fetch,
    })
    const grounded = await provider.run({ adapter: 'engineer', version: 1 }, {
      collection: 'engineer-knowledge-eval', tracks: ['grounded'], sampleSize: 10, min_samples: 1,
    })
    expect(grounded.score).toBe(1)
    expect(grounded.tests?.[0]?.track).toBe('grounded')
    await expect(provider.run({ adapter: 'engineer', version: 1 }, {
      collection: 'engineer-knowledge-eval', tracks: ['grounded'], sampleSize: 2, min_samples: 10,
    })).rejects.toThrow(/benchmark_insufficient_samples/)
  })
})
