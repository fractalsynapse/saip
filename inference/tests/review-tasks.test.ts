import { describe, it, expect } from 'vitest'
import {
  ReviewOutputError,
  parseReactionReview,
  parseSuccessReview,
  reactionTargets,
  readSessionMessages,
  successTargets,
} from '../src/lib/review-tasks.js'

describe('review task planning (#422)', () => {
  it('derives stable message ids and keeps message indexes for sessions without ids', () => {
    const messages = readSessionMessages([
      JSON.stringify({ role: 'user', content: 'hello' }),
      JSON.stringify({ id: 'a-1', role: 'assistant', content: 'hi' }),
      JSON.stringify({ role: 'user', content: 'next' }),
    ].join('\n'), 'sess-1')
    expect(messages.map((message) => message.id)).toEqual(['sess-1:m0', 'a-1', 'sess-1:m2'])
    expect(messages.map((message) => message.index)).toEqual([0, 1, 2])
  })

  it('pairs a human message with the last assistant response before it, ignoring tool turns', () => {
    const messages = readSessionMessages([
      JSON.stringify({ id: 'u-1', role: 'user', content: 'run it' }),
      JSON.stringify({ id: 'a-tool', role: 'assistant', content: 'Running the tool.' }),
      JSON.stringify({ id: 't-1', role: 'tool', content: 'ok' }),
      JSON.stringify({ id: 'a-final', role: 'assistant', content: 'Done.' }),
      JSON.stringify({ id: 'u-2', role: 'user', content: 'Thanks, now add a test.' }),
      JSON.stringify({ id: 'a-last', role: 'assistant', content: 'No following human.' }),
    ].join('\n'), 'sess-2')
    const targets = reactionTargets(messages)
    expect(targets).toHaveLength(1)
    expect(targets[0].target.id).toBe('a-final')
    expect(targets[0].human?.id).toBe('u-2')
    expect(targets[0].evidenceIds).toEqual(['a-final', 'u-2'])
  })

  it('reviews only assistant turns with text', () => {
    const messages = readSessionMessages([
      JSON.stringify({ id: 'u-1', role: 'user', content: 'go' }),
      JSON.stringify({ id: 'a-empty', role: 'assistant', content: '' }),
      JSON.stringify({ id: 'a-real', role: 'assistant', content: 'done' }),
    ].join('\n'), 'sess-3')
    expect(successTargets(messages).map((target) => target.target.id)).toEqual(['a-real'])
    expect(successTargets(messages)[0].evidenceIds).toEqual(['u-1', 'a-empty', 'a-real'])
  })

  it('rejects malformed reviewer output instead of inventing a verdict', () => {
    expect(() => parseSuccessReview('not json')).toThrow(ReviewOutputError)
    expect(() => parseSuccessReview('{"success":true}')).toThrow(ReviewOutputError)
    expect(() => parseReactionReview('{"rating":9}')).toThrow(ReviewOutputError)
    expect(() => parseReactionReview('{"rating":-2}')).not.toThrow()
  })
})
