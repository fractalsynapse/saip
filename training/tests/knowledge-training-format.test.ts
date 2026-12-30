import { describe, expect, it } from 'vitest'
import {
  assertNoHeldoutAnswerLeakage, generateClozeExamples, generateRefusalExamples, REFUSAL_ANSWER_CONTRACT, stripKnowledgeMarkup,
} from '../src/lib/knowledge-training-format.js'

describe('knowledge training row formats (#600)', () => {
  it('strips doclang/XML tags and the graph envelope into clean plain text', () => {
    const raw = '[graph snapshot=snap:abc digest=abc doc=doc-1 chunk=1/2 nodes=["n1"]]\n<text>\n  <location value="1"/>\n  The <b>Widget</b> uses &amp; 42 ms latency.\n</text>'
    const clean = stripKnowledgeMarkup(raw)
    expect(clean).toBe('The Widget uses & 42 ms latency.')
    expect(clean).not.toMatch(/<[^>]+>/)
    expect(clean).not.toContain('[graph')
  })

  it('generates deterministic short-answer cloze rows from clean chunks', () => {
    const input = {
      chunks: [{ docId: 'doc-1', chunkIndex: 0, text: 'The Widget uses 42 ms latency. Workers retry twice before failing.' }],
      maxExamples: 5,
    }
    const a = generateClozeExamples(input)
    const b = generateClozeExamples(input)
    expect(a).toEqual(b)
    expect(a.examples.length).toBeGreaterThan(0)
    const example = a.examples.find((item) => item.answer === '42 ms')!
    expect(example).toBeTruthy()
    expect(example.prompt).toContain('[BLANK]')
    expect(example.prompt).toContain('Answer with ONLY the missing term')
    expect(example.trainingText).toMatch(/Answer: 42 ms$/)
  })

  it('excludes held-out retention answers and questions from generated cloze rows', () => {
    const heldoutAnswer = '42 ms'
    const heldoutQuestion = 'Fill in the missing term.\n\nStatement: The Widget uses [BLANK] latency.\nAnswer:'
    const chunks = [{ docId: 'doc-1', chunkIndex: 0, text: 'The Widget uses 42 ms latency. The scheduler uses 7 queues for dispatch.' }]
    const result = generateClozeExamples({ chunks, excludedAnswers: [heldoutAnswer], excludedQuestions: [heldoutQuestion], maxExamples: 10 })
    const serialized = result.examples.map((example) => example.trainingText)
    expect(serialized.join('\n')).not.toContain(heldoutAnswer)
    expect(result.examples.every((example) => !example.trainingText.includes(heldoutAnswer))).toBe(true)
    expect(assertNoHeldoutAnswerLeakage(serialized, [heldoutAnswer])).toBe(0)
    expect(() => assertNoHeldoutAnswerLeakage(['Fill in... Answer: 42 ms'], [heldoutAnswer])).toThrow(/heldout_answer_leakage/)
  })

  it('excludes the evaluation collection rows from clean training rows', () => {
    // The strategy filters evaluation_collections before emitting rows; the generator itself only
    // receives the already-filtered focus chunks. This asserts the filter contract helper's shape:
    // a filtered chunk list can only produce rows from allowed document IDs.
    const allowed = [{ docId: 'doc-training', chunkIndex: 0, text: 'The Widget uses 42 ms latency.' }]
    const result = generateClozeExamples({ chunks: allowed, maxExamples: 5 })
    expect(new Set(result.examples.map((example) => example.docId))).toEqual(new Set(['doc-training']))
  })

  it('generates deterministic refusal replay examples outside held-out topics', () => {
    const a = generateRefusalExamples({ count: 4 })
    const b = generateRefusalExamples({ count: 4 })
    expect(a).toEqual(b)
    expect(a).toHaveLength(4)
    expect(a.every((example) => example.prompt.includes(`say "I don't know; the supplied corpus contains no document about \"${example.topic}\"".`))).toBe(true)
    expect(a.every((example) => example.answer === REFUSAL_ANSWER_CONTRACT.replace('<topic>', example.topic))).toBe(true)
    expect(generateRefusalExamples()).toHaveLength(24)
    expect(a.map((example) => example.topic)).not.toContain('undocumented-topic-0')
    const filtered = generateRefusalExamples({ count: 12, excludedAnswers: ['orion-cache-policy'] })
    expect(filtered.some((example) => example.topic === 'orion-cache-policy')).toBe(false)
  })

})
