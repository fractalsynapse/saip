import { describe, it, expect } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse, stringify } from 'yaml'
import { resolveScopes, type CollectionDefinition } from '@saip/shared'
import type { VllmBackend, VllmChatRequest, VllmChatResponse } from '../src/lib/backends.js'
import { bootAuthed, tokenConfigPath } from './helpers/authed.js'

const REVIEWS_YAML = `
reviews:
  - name: engineer-success
    kind: success
    prompt_version: v1
    schema_version: v1
  - name: engineer-reaction
    kind: reaction
    model: general@latest
    prompt_version: v1
    schema_version: v1
`

const ROUTED_REVIEWS_YAML = `
collections:
  - name: engineer-success-reviews
    kind: feedback
    selector:
      sources: [model-review]
      review_kinds: [success]
  - name: engineer-reaction-reviews
    kind: feedback
    selector:
      sources: [model-review]
      review_kinds: [reaction]
reviews:
  - name: engineer-success
    kind: success
    feedback_collection: engineer-success-reviews
    prompt_version: v1
    schema_version: v1
  - name: engineer-reaction
    kind: reaction
    model: general@latest
    feedback_collection: engineer-reaction-reviews
    prompt_version: v1
    schema_version: v1
`

const V2_REVIEWS_YAML = `
reviews:
  - name: engineer-success
    kind: success
    prompt_version: v2
    schema_version: v2
  - name: engineer-reaction
    kind: reaction
    model: general@latest
    prompt_version: v2
    schema_version: v2
`

const SESSION_MESSAGES = [
  { id: 'u-1', role: 'user', content: 'Fix the import.' },
  { id: 'a-1', role: 'assistant', content: 'Fixed it.' },
  { id: 'u-2', role: 'user', content: 'You did not run the tests.' },
  { id: 'a-2', role: 'assistant', content: 'Running the tests now.' },
]

function configWithReviews(reviews = REVIEWS_YAML): string {
  const dir = mkdtempSync(join(tmpdir(), 'saip-reviews-'))
  const path = join(dir, 'saip.yaml')
  // Review-service tests need arbitrary review task/collection shapes (including v1 and routed
  // collections), so they use a small legacy adapter registry instead of the engineer package.
  const base = parse(readFileSync(tokenConfigPath(), 'utf8')) as Record<string, any>
  delete base.extensions
  const extra = (parse(reviews) ?? {}) as Record<string, any>
  writeFileSync(path, stringify({
    ...base,
    ...extra,
    adapters: [
      { name: 'general', scope: 'global', trainable: true, base: 'Qwen/Qwen3.5-4B', training: { strategy: 'knowledge_embedding', data_scopes: ['documents'] } },
      { name: 'coding', scope: 'domain', trainable: true, base: 'Qwen/Qwen3.5-4B', training: { strategy: 'corrective_sft', data_scopes: ['sessions', 'feedback'] } },
    ],
    users: [{ id: 'adrian', adapters: { inference: 'coding@latest' } }],
    collections: [...(base.collections ?? []), ...(extra.collections ?? [])],
  }))
  return path
}

function completion(req: VllmChatRequest, content: string): VllmChatResponse {
  return {
    id: 'completion-1',
    created: 1,
    model: req.model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }
}

function schemaName(req: VllmChatRequest): string | undefined {
  return (req.response_format as any)?.json_schema?.name
}

class ReviewBackend implements VllmBackend {
  calls: VllmChatRequest[] = []
  fail = false
  malformedSuccess = false

  async chat(req: VllmChatRequest): Promise<VllmChatResponse> {
    this.calls.push(req)
    if (this.fail) throw new Error('engine unavailable')
    if (schemaName(req) === 'saip_success_review') {
      if (this.malformedSuccess) return completion(req, 'this is not json')
      return completion(req, JSON.stringify({
        success: true,
        strengths: 'Clear fix.',
        guidance: 'Run the tests before claiming completion.',
      }))
    }
    if (schemaName(req) === 'saip_reaction_review') return completion(req, JSON.stringify({ rating: -3 }))
    throw new Error(`unexpected reviewer schema: ${schemaName(req)}`)
  }
}

class ReviewBackendV2 implements VllmBackend {
  calls: VllmChatRequest[] = []

  async chat(req: VllmChatRequest): Promise<VllmChatResponse> {
    this.calls.push(req)
    if (schemaName(req) === 'saip_success_review_v2') {
      return completion(req, JSON.stringify({
        success: false,
        strengths: 'Found the failing import.',
        guidance: 'Run the tests before claiming completion.',
        improved_response: 'I fixed the import and ran the test suite; all tests pass.',
      }))
    }
    if (schemaName(req) === 'saip_reaction_review_v2') {
      return completion(req, JSON.stringify({
        rating: -2,
        guidance: 'State that the tests were not run.',
        improved_response: 'I should have run the tests before saying it was fixed.',
      }))
    }
    throw new Error(`unexpected reviewer schema: ${schemaName(req)}`)
  }
}

async function bootReviewer(backend: VllmBackend, reviews = REVIEWS_YAML) {
  return bootAuthed({
    configPath: configWithReviews(reviews),
    vllm: backend,
    latestVersion: (name) => ({ general: 1, coding: 1, 'default-agent': 1 } as Record<string, number>)[name],
  })
}

async function uploadSession(app: any, body: Record<string, unknown>) {
  const res = await app.request('/v1/data/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ caller: 'adrian', adapter_id: 'coding@latest', messages: SESSION_MESSAGES, ...body }),
  })
  expect(res.status).toBe(201)
}

describe('model-driven session reviews (#422)', () => {
  it('reviews every assistant turn and rates the last response before each human message', async () => {
    const backend = new ReviewBackend()
    const { ctx, app } = await bootReviewer(backend)
    await uploadSession(app, { session_id: 'sess-reviews' })
    await ctx.reviewService.flush()

    const list = await (await app.request('/v1/data/feedback?source=model-review')).json()
    expect(list.entries).toHaveLength(3)
    const reaction = list.entries.find((e: any) => e.review_kind === 'reaction')
    const successes = list.entries.filter((e: any) => e.review_kind === 'success')
    expect(reaction).toMatchObject({
      session_id: 'sess-reviews',
      message_id: 'a-1',
      evidence_message_ids: ['a-1', 'u-2'],
      rating: -3,
      source: 'model-review',
      reviewer: {
        model: 'general@latest',
        resolved_model: 'general@000001',
        task: 'engineer-reaction',
        prompt_version: 'v1',
        schema_version: 'v1',
      },
    })
    expect(reaction.reward).toBeUndefined()
    expect(successes.map((e: any) => e.message_id).sort()).toEqual(['a-1', 'a-2'])
    for (const review of successes) {
      expect(review).toMatchObject({
        session_id: 'sess-reviews',
        source: 'model-review',
        review_kind: 'success',
        success: true,
        strengths: 'Clear fix.',
        guidance: 'Run the tests before claiming completion.',
        reviewer: {
          model: 'producer',
          resolved_model: 'coding@000001',
          task: 'engineer-success',
          prompt_version: 'v1',
          schema_version: 'v1',
        },
      })
      expect(review.reward).toBeUndefined()
    }
    const first = successes.find((e: any) => e.message_id === 'a-1')
    const second = successes.find((e: any) => e.message_id === 'a-2')
    expect(first.evidence_message_ids).toEqual(['u-1', 'a-1'])
    expect(second.evidence_message_ids).toEqual(['u-1', 'a-1', 'u-2', 'a-2'])

    const bySchema = (name: string) => backend.calls.filter((call) => schemaName(call) === name)
    expect(bySchema('saip_success_review')).toHaveLength(2)
    expect(bySchema('saip_reaction_review')).toHaveLength(1)
    expect(bySchema('saip_success_review').every((call) => call.model === 'coding@000001')).toBe(true)
    expect(bySchema('saip_reaction_review')[0].model).toBe('general@000001')
    const reactionPrompt = bySchema('saip_reaction_review')[0].messages
      .map((message) => message.content ?? '').join('\n')
    expect(reactionPrompt).toContain('Fixed it.')
    expect(reactionPrompt).toContain('You did not run the tests.')

    const callsBeforeRerun = backend.calls.length
    await ctx.reviewService.reviewSession('sess-reviews')
    expect(backend.calls).toHaveLength(callsBeforeRerun)
  })

  it('uses v2 prompts and stores improved responses and reaction guidance', async () => {
    const backend = new ReviewBackendV2()
    const { ctx, app } = await bootReviewer(backend, V2_REVIEWS_YAML)
    await uploadSession(app, { session_id: 'sess-v2' })
    await ctx.reviewService.flush()

    const list = await (await app.request('/v1/data/feedback?source=model-review')).json()
    expect(list.entries).toHaveLength(3)
    const successes = list.entries.filter((entry: any) => entry.review_kind === 'success')
    expect(successes.every((entry: any) => entry.improved_response === 'I fixed the import and ran the test suite; all tests pass.')).toBe(true)
    for (const review of successes) {
      expect(review).toMatchObject({
        guidance: 'Run the tests before claiming completion.',
        reviewer: { prompt_version: 'v2', schema_version: 'v2' },
      })
    }
    const reaction = list.entries.find((entry: any) => entry.review_kind === 'reaction')
    expect(reaction).toMatchObject({
      rating: -2,
      guidance: 'State that the tests were not run.',
      improved_response: 'I should have run the tests before saying it was fixed.',
      reviewer: { prompt_version: 'v2', schema_version: 'v2' },
    })

    const successCall = backend.calls.find((call) => schemaName(call) === 'saip_success_review_v2')
    expect(successCall?.messages.map((message) => message.content).join('\n')).toContain('improved_response')
    const reactionCall = backend.calls.find((call) => schemaName(call) === 'saip_reaction_review_v2')
    expect(reactionCall?.messages.map((message) => message.content).join('\n')).toContain('guidance')
    expect(reactionCall?.messages.map((message) => message.content).join('\n')).toContain('improved_response')
  })

  it('does not review partial or errored sessions', async () => {
    const backend = new ReviewBackend()
    const { ctx, app } = await bootReviewer(backend)
    await uploadSession(app, {
      session_id: 'sess-partial',
      terminal: { kind: 'error', message: 'turn failed' },
    })
    await ctx.reviewService.flush()
    expect(backend.calls).toHaveLength(0)
    const list = await (await app.request('/v1/data/feedback?source=model-review')).json()
    expect(list.entries).toHaveLength(0)
  })

  it('names malformed reviewer output as a failed review without fabricating a verdict', async () => {
    const backend = new ReviewBackend()
    backend.malformedSuccess = true
    const { ctx, app, storage } = await bootReviewer(backend)
    await uploadSession(app, { session_id: 'sess-malformed' })
    await ctx.reviewService.flush()

    const list = await (await app.request('/v1/data/feedback?source=model-review')).json()
    expect(list.entries).toHaveLength(1)
    expect(list.entries[0].review_kind).toBe('reaction')
    const failedKeys = await storage.list('reviews/failed/')
    expect(failedKeys).toHaveLength(2)
    const failed = JSON.parse((await storage.get(failedKeys[0]))!)
    expect(failed).toMatchObject({
      session_id: 'sess-malformed',
      review_kind: 'success',
      task: 'engineer-success',
      error: expect.any(String),
    })
    expect(failed.success).toBeUndefined()
    expect(failed.rating).toBeUndefined()
  })

  it('keeps a pending session marker when the model is unavailable and retries it later', async () => {
    const backend = new ReviewBackend()
    backend.fail = true
    const { ctx, app, storage } = await bootReviewer(backend)
    await uploadSession(app, { session_id: 'sess-pending' })
    await ctx.reviewService.flush()

    expect(await storage.list('reviews/pending/')).toHaveLength(1)
    const pending = JSON.parse((await storage.get('reviews/pending/sess-pending.json'))!)
    expect(pending).toMatchObject({ session_id: 'sess-pending' })
    expect(pending.last_error).toMatch(/unavailable/i)
    const before = await (await app.request('/v1/data/feedback?source=model-review')).json()
    expect(before.entries).toHaveLength(0)

    backend.fail = false
    await ctx.reviewService.retryPending()
    await ctx.reviewService.flush()
    const after = await (await app.request('/v1/data/feedback?source=model-review')).json()
    expect(after.entries).toHaveLength(3)
    expect(await storage.list('reviews/pending/')).toHaveLength(0)
  })

  it('retries pending sessions through the authenticated Data API route', async () => {
    const backend = new ReviewBackend()
    backend.fail = true
    const { ctx, app, storage } = await bootReviewer(backend)
    await uploadSession(app, { session_id: 'sess-manual' })
    await ctx.reviewService.flush()
    expect(await storage.list('reviews/pending/')).toHaveLength(1)

    backend.fail = false
    const retry = await app.request('/v1/data/reviews/retry', { method: 'POST' })
    expect(retry.status).toBe(202)
    expect(await retry.json()).toMatchObject({ pending: 1, triggered: true })
    await ctx.reviewService.flush()
    expect(await storage.list('reviews/pending/')).toHaveLength(0)
    const list = await (await app.request('/v1/data/feedback?source=model-review')).json()
    expect(list.entries).toHaveLength(3)

    const none = await app.request('/v1/data/reviews/retry', { method: 'POST' })
    expect(none.status).toBe(200)
    expect(await none.json()).toEqual({ pending: 0, triggered: false })
  })

  it('reports reviews_disabled when no review tasks are configured', async () => {
    const { app } = await bootReviewer(new ReviewBackend(), '')
    const res = await app.request('/v1/data/reviews/retry', { method: 'POST' })
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('reviews_disabled')
  })

  it('retries a pending session marker when the gateway boots again', async () => {
    const failing = new ReviewBackend()
    failing.fail = true
    const first = await bootReviewer(failing)
    await uploadSession(first.app, { session_id: 'sess-boot' })
    await first.ctx.reviewService.flush()
    expect(await first.storage.list('reviews/pending/')).toHaveLength(1)

    const backend = new ReviewBackend()
    const second = await bootAuthed({
      configPath: configWithReviews(),
      storage: first.storage,
      vllm: backend,
      latestVersion: (name) => ({ general: 1, coding: 1, 'default-agent': 1 } as Record<string, number>)[name],
    })
    await second.ctx.reviewService.flush()
    const list = await (await second.app.request('/v1/data/feedback?source=model-review')).json()
    expect(list.entries).toHaveLength(3)
    expect(await first.storage.list('reviews/pending/')).toHaveLength(0)
  })

  it('routes review output into the feedback collections named by their tasks', async () => {
    const backend = new ReviewBackend()
    const { ctx, app, storage } = await bootReviewer(backend, ROUTED_REVIEWS_YAML)
    await uploadSession(app, { session_id: 'sess-routed' })
    await ctx.reviewService.flush()

    const list = await (await app.request('/v1/data/feedback?source=model-review')).json()
    expect(list.entries).toHaveLength(3)
    const defs: CollectionDefinition[] = [
      { name: 'engineer-success-reviews', kind: 'feedback', selector: { sources: ['model-review'], review_kinds: ['success'] } },
      { name: 'engineer-reaction-reviews', kind: 'feedback', selector: { sources: ['model-review'], review_kinds: ['reaction'] } },
    ]
    const resolved = await resolveScopes(
      { collections: ['engineer-success-reviews', 'engineer-reaction-reviews'] } as any,
      storage,
      defs,
    )
    expect(resolved.ok).toBe(true)
    if (resolved.ok) {
      const byName = Object.fromEntries(resolved.scopes.map((scope) => [scope.collection, scope.keys]))
      expect(byName['engineer-success-reviews']).toEqual(
        list.entries.filter((entry: any) => entry.review_kind === 'success')
          .map((entry: any) => `feedback/${entry.id}.json`).sort(),
      )
      expect(byName['engineer-reaction-reviews']).toEqual(
        list.entries.filter((entry: any) => entry.review_kind === 'reaction')
          .map((entry: any) => `feedback/${entry.id}.json`).sort(),
      )
    }
  })

  it('refuses a review feedback collection whose selector cannot receive model reviews', async () => {
    await expect(bootReviewer(new ReviewBackend(), `
collections:
  - name: human-feedback
    kind: feedback
    selector:
      sources: [human]
reviews:
  - name: bad
    kind: success
    feedback_collection: human-feedback
`)).rejects.toThrow(/invalid_feedback_collection|feedback collection/i)
  })

  it('refuses reaction tasks without a decision model and unsupported prompt versions', async () => {
    await expect(bootReviewer(new ReviewBackend(), `
reviews:
  - name: bad
    kind: reaction
`)).rejects.toThrow(/reaction.*model|model.*reaction/i)
    await expect(bootReviewer(new ReviewBackend(), `
reviews:
  - name: bad
    kind: success
    prompt_version: v3
`)).rejects.toThrow(/prompt_version/i)
    await expect(bootReviewer(new ReviewBackend(), `
reviews:
  - name: bad
    kind: success
    prompt_version: v1
    schema_version: v2
`)).rejects.toThrow(/match|agree/i)
  })
})
