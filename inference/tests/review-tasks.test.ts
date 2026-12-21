import { describe, it, expect } from 'vitest'
import {
  DEFAULT_REVIEW_VERSION,
  ReviewOutputError,
  parseReactionReview,
  parseSuccessReview,
  reactionReviewMessages,
  reactionReviewSchema,
  reactionReviewSchemaName,
  reactionTargets,
  readSessionMessages,
  reviewVersionFor,
  successReviewMessages,
  successReviewSchema,
  successReviewSchemaName,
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

  it('defaults to v2 and rejects mismatched or unsupported prompt/schema versions', () => {
    expect(DEFAULT_REVIEW_VERSION).toBe('v2')
    expect(reviewVersionFor({} as any)).toBe('v2')
    expect(reviewVersionFor({ prompt_version: 'v1', schema_version: 'v1' } as any)).toBe('v1')
    expect(() => reviewVersionFor({ prompt_version: 'v1', schema_version: 'v2' } as any)).toThrow(/agree/i)
    expect(() => reviewVersionFor({ prompt_version: 'v3' } as any)).toThrow(/unsupported/i)
  })

  it('asks v2 reviewers for improved responses and reaction guidance', () => {
    const messages = readSessionMessages([
      JSON.stringify({ id: 'u-1', role: 'user', content: 'fix it' }),
      JSON.stringify({ id: 'a-1', role: 'assistant', content: 'fixed' }),
      JSON.stringify({ id: 'u-2', role: 'user', content: 'did you run tests?' }),
    ].join('\n'), 'sess-v2')
    const successPrompt = successReviewMessages(
      { name: 'success', kind: 'success', prompt_version: 'v2', schema_version: 'v2' } as any,
      successTargets(messages)[0],
    ).map((message) => message.content).join('\n')
    expect(successPrompt).toContain('prompt v2')
    expect(successPrompt).toContain('improved_response')

    const reactionPrompt = reactionReviewMessages(
      { name: 'reaction', kind: 'reaction', model: 'decision', prompt_version: 'v2', schema_version: 'v2' } as any,
      reactionTargets(messages)[0],
    ).map((message) => message.content).join('\n')
    expect(reactionPrompt).toContain('guidance')
    expect(reactionPrompt).toContain('improved_response')

    expect((successReviewSchema('v2') as any).required).toContain('improved_response')
    expect((reactionReviewSchema('v2') as any).required).toEqual(expect.arrayContaining(['rating', 'guidance', 'improved_response']))
    expect(successReviewSchemaName('v2')).toBe('saip_success_review_v2')
    expect(reactionReviewSchemaName('v2')).toBe('saip_reaction_review_v2')
  })

  it('validates v2 reviewer output fields while keeping v1 parsing compatible', () => {
    expect(parseSuccessReview(
      JSON.stringify({ success: false, strengths: 'a', guidance: 'b', improved_response: 'c' }),
      'v2',
    )).toMatchObject({ improved_response: 'c' })
    expect(() => parseSuccessReview(
      JSON.stringify({ success: true, strengths: 'a', guidance: 'b' }),
      'v2',
    )).toThrow(ReviewOutputError)
    expect(parseSuccessReview(
      JSON.stringify({ success: true, strengths: 'a', guidance: 'b', improved_response: '' }),
      'v2',
    ).improved_response).toBeUndefined()

    expect(parseReactionReview(
      JSON.stringify({ rating: -2, guidance: 'g', improved_response: 'imp' }),
      'v2',
    )).toEqual({ rating: -2, guidance: 'g', improved_response: 'imp' })
    expect(parseReactionReview(
      JSON.stringify({ rating: -2, guidance: 'g', improved_response: '' }),
      'v2',
    )).toEqual({ rating: -2, guidance: 'g' })
    expect(() => parseReactionReview(JSON.stringify({ rating: -2 }), 'v2')).toThrow(ReviewOutputError)
  })
})
