/**
 * Knowledge recall benchmarks (#376 Phase 5a).
 *
 * Per-specialist evaluation sets that measure whether trained adapters can
 * answer questions grounded in their training corpus. Tracks improvement
 * across training cycles to validate the learning loop.
 */
import { describe, it, expect } from 'vitest'
import { RecallBenchmarkSuite, type RecallQuestion } from '../src/lib/recall-benchmarks.js'

describe('RecallBenchmarkSuite — construction', () => {
  it('creates a suite with a name and specialist type', () => {
    const suite = new RecallBenchmarkSuite('frontend-engineer', 'engineer')
    expect(suite.name).toBe('frontend-engineer')
    expect(suite.specialistType).toBe('engineer')
    expect(suite.questions).toHaveLength(0)
  })

  it('adds questions to the suite', () => {
    const suite = new RecallBenchmarkSuite('test', 'engineer')
    suite.addQuestion({
      id: 'q1',
      question: 'What does useEffect do in React?',
      expectedKeywords: ['effect', 'render', 'cleanup'],
      category: 'react-hooks',
    })
    expect(suite.questions).toHaveLength(1)
    expect(suite.questions[0].id).toBe('q1')
  })
})

describe('RecallBenchmarkSuite — scoring', () => {
  it('scores a response by keyword match rate', () => {
    const suite = new RecallBenchmarkSuite('test', 'engineer')
    suite.addQuestion({
      id: 'q1',
      question: 'What is a closure?',
      expectedKeywords: ['function', 'scope', 'variable', 'enclosed'],
      category: 'js-fundamentals',
    })

    const score = suite.scoreResponse('q1', 'A closure is a function that has access to variables in its enclosing scope.')
    // Should match: function ✓, scope ✓, variable(s) ✓, enclosed ✗ → 3/4 = 0.75
    expect(score).toBeGreaterThanOrEqual(0.5)
    expect(score).toBeLessThanOrEqual(1.0)
  })

  it('returns 0 for completely wrong answers', () => {
    const suite = new RecallBenchmarkSuite('test', 'engineer')
    suite.addQuestion({
      id: 'q1',
      question: 'What is TCP?',
      expectedKeywords: ['transmission', 'control', 'protocol', 'reliable'],
      category: 'networking',
    })

    const score = suite.scoreResponse('q1', 'The weather is nice today.')
    expect(score).toBe(0)
  })

  it('returns undefined for unknown question IDs', () => {
    const suite = new RecallBenchmarkSuite('test', 'engineer')
    expect(suite.scoreResponse('nonexistent', 'any answer')).toBeUndefined()
  })
})

describe('RecallBenchmarkSuite — run results', () => {
  it('records and retrieves benchmark runs', () => {
    const suite = new RecallBenchmarkSuite('test', 'engineer')
    suite.addQuestion({
      id: 'q1',
      question: 'What is HTTP?',
      expectedKeywords: ['hypertext', 'transfer', 'protocol'],
      category: 'web',
    })

    const runId = suite.recordRun('adapter-v1', [
      { questionId: 'q1', response: 'HTTP is the Hypertext Transfer Protocol.', score: 1.0 },
    ])

    expect(runId).toBeDefined()
    const history = suite.getHistory()
    expect(history).toHaveLength(1)
    expect(history[0].adapterVersion).toBe('adapter-v1')
    expect(history[0].results[0].score).toBe(1.0)
  })

  it('tracks improvement across runs', () => {
    const suite = new RecallBenchmarkSuite('test', 'engineer')
    suite.addQuestion({
      id: 'q1',
      question: 'Test question',
      expectedKeywords: ['answer'],
      category: 'test',
    })

    suite.recordRun('v1', [{ questionId: 'q1', response: 'wrong', score: 0.2 }])
    suite.recordRun('v2', [{ questionId: 'q1', response: 'better answer', score: 0.8 }])

    const history = suite.getHistory()
    expect(history).toHaveLength(2)
    expect(history[1].averageScore).toBeGreaterThan(history[0].averageScore)
  })
})

describe('RecallBenchmarkSuite — serialization', () => {
  it('exports and imports suite data', () => {
    const suite = new RecallBenchmarkSuite('export-test', 'scientist')
    suite.addQuestion({
      id: 'q1',
      question: 'What is photosynthesis?',
      expectedKeywords: ['chlorophyll', 'sunlight', 'glucose'],
      category: 'biology',
    })
    suite.recordRun('v1', [{ questionId: 'q1', response: 'test', score: 0.5 }])

    const exported = suite.export()
    expect(exported.name).toBe('export-test')
    expect(exported.specialistType).toBe('scientist')
    expect(exported.questions).toHaveLength(1)
    expect(exported.runs).toHaveLength(1)

    // Import into new suite
    const imported = RecallBenchmarkSuite.import(exported)
    expect(imported.name).toBe('export-test')
    expect(imported.questions).toHaveLength(1)
    expect(imported.getHistory()).toHaveLength(1)
  })
})
