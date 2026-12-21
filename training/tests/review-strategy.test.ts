import { describe, it, expect } from 'vitest'
import { Context } from 'cordis'
import { MemoryStorage, type LearningJobRecord } from '@saip/shared'
import { CorrectiveSftService, exportDataset } from '../src/index.js'
import { WeightedKtoService } from '../src/plugins/strategy-weighted-kto.js'

const SESSION_ID = 'sess-review'

const baseMessages = [
  { id: 'u1', role: 'user', content: 'how do I rebase?', created_at: '2026-01-01T00:00:00Z' },
  { id: 'a1', role: 'assistant', content: 'git pull --rebase', created_at: '2026-01-01T00:00:01Z' },
  { id: 'u2', role: 'user', content: 'and to undo?', created_at: '2026-01-01T00:00:02Z' },
  { id: 'a2', role: 'assistant', content: 'git rebase --abort', created_at: '2026-01-01T00:00:03Z' },
  { id: 'u3', role: 'user', content: 'thanks', created_at: '2026-01-01T00:00:04Z' },
]

const reviewer = {
  model: 'producer', resolved_model: 'coding@000001', task: 'success-review',
  prompt_version: 'v1', schema_version: 'v1',
}

const successReview = (over: Record<string, unknown> = {}) => ({
  id: 'rev-success', session_id: SESSION_ID, message_id: 'a1', source: 'model-review', review_kind: 'success',
  success: true, strengths: 'Found the failing import.', guidance: 'Run the tests before claiming completion.',
  evidence_message_ids: ['u1', 'a1'], reviewer, created_at: '2026-02-01T00:00:00Z', ...over,
})

const reactionReview = (over: Record<string, unknown> = {}) => ({
  id: 'rev-reaction', session_id: SESSION_ID, message_id: 'a1', source: 'model-review', review_kind: 'reaction',
  rating: -4, guidance: 'Check the import path.', improved_response: 'Import the module before running the suite.',
  evidence_message_ids: ['a1', 'u2'],
  reviewer: { ...reviewer, model: 'general@latest', resolved_model: 'general@000001', task: 'reaction-rating' },
  created_at: '2026-02-02T00:00:00Z', ...over,
})

async function storageWith(messages: any[], feedback: any[]) {
  const storage = new MemoryStorage()
  await storage.put(`sessions/${SESSION_ID}/conversation.jsonl`, messages.map((m) => JSON.stringify(m)).join('\n') + '\n')
  await storage.put(`sessions/${SESSION_ID}/manifest.json`, JSON.stringify({ id: SESSION_ID, created_at: '2026-01-01T00:00:00Z' }))
  for (const record of feedback) await storage.put(`feedback/${record.id}.json`, JSON.stringify(record))
  await storage.put('feedback/_index.json', JSON.stringify({ records: {} }))
  return storage
}

const job = (strategy: string): LearningJobRecord => ({
  id: `train-20261221-${strategy.slice(0, 3)}-0001`, caller: 'adrian', adapter: 'engineer-behavior', strategy,
  data_scopes: ['sessions', 'feedback'], params: {}, inherited: { strategy: true, data_scopes: true },
  status: 'queued', history: [], created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
} as LearningJobRecord)

async function services() {
  const ctx = new Context()
  await ctx.plugin(CorrectiveSftService)
  await ctx.plugin(WeightedKtoService as never)
  return ctx as any
}

describe('corrective_sft consumes success reviews (#422)', () => {
  it('trains a successful review with weight 1 and carries its guidance and provenance', async () => {
    const storage = await storageWith(baseMessages, [successReview()])
    const ctx = await services()
    const rows = await ctx.correctiveSft.build({ storage, job: job('corrective_sft') })
    const target = rows.find((row: any) => row.provenance?.message_id === 'a1' && row.label)
    expect(target).toMatchObject({
      label: 'correct',
      content: 'git pull --rebase',
      weight: 1,
      review: {
        id: 'rev-success', kind: 'success', success: true,
        strengths: 'Found the failing import.', guidance: 'Run the tests before claiming completion.',
        task: 'success-review', model: 'producer', resolved_model: 'coding@000001',
        prompt_version: 'v1', schema_version: 'v1', content_source: 'original',
      },
    })
  })

  it('uses the reviewer improved response when supplied', async () => {
    const storage = await storageWith(baseMessages, [successReview({ improved_response: 'Run the tests and report the result.' })])
    const ctx = await services()
    const rows = await ctx.correctiveSft.build({ storage, job: job('corrective_sft') })
    const target = rows.find((row: any) => row.provenance?.message_id === 'a1' && row.label)
    expect(target).toMatchObject({ label: 'correct', content: 'Run the tests and report the result.', weight: 1 })
    expect(target.review).toMatchObject({ content_source: 'improved', guidance: successReview().guidance })
  })

  it('keeps an unsuccessful review without an improvement out of training targets', async () => {
    const storage = await storageWith(baseMessages, [successReview({ success: false })])
    const ctx = await services()
    const rows = await ctx.correctiveSft.build({ storage, job: job('corrective_sft') })
    const target = rows.find((row: any) => row.provenance?.message_id === 'a1')
    expect(target).toMatchObject({ label: 'corrected', content: 'git pull --rebase' })
    expect(target.review).toMatchObject({ success: false, guidance: successReview().guidance })
  })

  it('lets a human verdict control label and weight while retaining review guidance', async () => {
    const human = {
      id: 'fb-human', session_id: SESSION_ID, message_id: 'a1', reward: -3, source: 'human',
      created_at: '2026-01-03T00:00:00Z',
    }
    const storage = await storageWith(baseMessages, [successReview(), human])
    const ctx = await services()
    const rows = await ctx.correctiveSft.build({ storage, job: job('corrective_sft') })
    const target = rows.find((row: any) => row.provenance?.message_id === 'a1')
    expect(target).toMatchObject({ label: 'corrected', weight: 1 })
    expect(target.review).toMatchObject({ guidance: successReview().guidance, content_source: 'original' })
  })

  it('joins a review to a message that had no exported id by message_index', async () => {
    const idless = [
      { role: 'user', content: 'how do I rebase?', created_at: '2026-01-01T00:00:00Z' },
      { role: 'assistant', content: 'git pull --rebase', created_at: '2026-01-01T00:00:01Z' },
    ]
    const storage = await storageWith(idless, [successReview({ message_id: `${SESSION_ID}:m1`, message_index: 1 })])
    const ctx = await services()
    const rows = await ctx.correctiveSft.build({ storage, job: job('corrective_sft') })
    const target = rows.find((row: any) => row.label === 'correct')
    expect(target).toMatchObject({ content: 'git pull --rebase', review: { guidance: successReview().guidance } })
  })
})

describe('weighted_kto consumes reaction ratings (#422)', () => {
  it('uses the reaction sign and magnitude for label and weight', async () => {
    const storage = await storageWith(baseMessages, [reactionReview()])
    const ctx = await services()
    const rows = await ctx.weightedKto.build({ storage, job: job('weighted_kto') })
    const target = rows.find((row: any) => row.provenance?.message_id === 'a1')
    expect(target).toMatchObject({
      label: false,
      weight: 0.8,
      bucket: 'strong',
      review: {
        id: 'rev-reaction', kind: 'reaction', rating: -4,
        guidance: 'Check the import path.',
        improved_response: 'Import the module before running the suite.',
        model: 'general@latest', resolved_model: 'general@000001', task: 'reaction-rating',
        content_source: 'original',
      },
    })
  })

  it('prefers a human verdict and retains the reaction as a dimension and review metadata', async () => {
    const human = {
      id: 'fb-human', session_id: SESSION_ID, message_id: 'a1', reward: 3, source: 'human',
      created_at: '2026-01-03T00:00:00Z',
    }
    const storage = await storageWith(baseMessages, [reactionReview(), human])
    const ctx = await services()
    const rows = await ctx.weightedKto.build({ storage, job: job('weighted_kto') })
    const target = rows.find((row: any) => row.provenance?.message_id === 'a1')
    expect(target).toMatchObject({ label: true, weight: 1 })
    expect(target.dimensions?.model_review_rating).toBe(-4)
    expect(target.review).toMatchObject({ guidance: 'Check the import path.', rating: -4 })
  })

  it('keeps the following human message out of the training prompt', async () => {
    const human = {
      id: 'fb-human', session_id: SESSION_ID, message_id: 'a1', reward: 3, source: 'human',
      created_at: '2026-01-03T00:00:00Z',
    }
    const storage = await storageWith(baseMessages, [human])
    const ctx = await services()
    const rows = await ctx.weightedKto.build({ storage, job: job('weighted_kto') })
    const target = rows.find((row: any) => row.provenance?.message_id === 'a1')
    expect(target.prompt).toContain('how do I rebase?')
    expect(target.prompt).not.toContain('and to undo?')
    expect(target.prompt).not.toContain('user (after)')
  })

  it('joins a reaction to a message that had no exported id by message_index', async () => {
    const idless = [
      { role: 'user', content: 'how do I rebase?', created_at: '2026-01-01T00:00:00Z' },
      { role: 'assistant', content: 'git pull --rebase', created_at: '2026-01-01T00:00:01Z' },
      { role: 'user', content: 'and to undo?', created_at: '2026-01-01T00:00:02Z' },
    ]
    const storage = await storageWith(idless, [reactionReview({ message_id: `${SESSION_ID}:m1`, message_index: 1 })])
    const ctx = await services()
    const rows = await ctx.weightedKto.build({ storage, job: job('weighted_kto') })
    expect(rows.find((row: any) => row.label === false)).toMatchObject({
      content: 'git pull --rebase',
      review: { rating: -4 },
    })
  })

  it('emits a reviewer improved completion as a desirable example when enabled', async () => {
    const storage = await storageWith(baseMessages, [reactionReview()])
    const ctx = await services()
    const enabled = { ...job('weighted_kto'), params: { include_improved_response: true } }
    const rows = await ctx.weightedKto.build({ storage, job: enabled })
    const targets = rows.filter((row: any) => row.provenance?.message_id === 'a1')
    expect(targets).toHaveLength(2)
    const original = targets.find((row: any) => row.content === 'git pull --rebase')
    const improved = targets.find((row: any) => row.content === 'Import the module before running the suite.')
    expect(original).toMatchObject({ label: false, weight: 0.8, bucket: 'strong' })
    expect(improved).toMatchObject({
      label: true, weight: 0.8, bucket: 'strong', prompt: original.prompt,
      review: { content_source: 'improved', rating: -4, guidance: 'Check the import path.' },
    })
  })

  it('does not emit an improved row unless the strategy enables it, and notes an enabled option with nothing to emit', async () => {
    const storage = await storageWith(baseMessages, [reactionReview()])
    const ctx = await services()
    const rows = await ctx.weightedKto.build({ storage, job: job('weighted_kto') })
    expect(rows.filter((row: any) => row.provenance?.message_id === 'a1')).toHaveLength(1)

    const noImproved = await storageWith(baseMessages, [reactionReview({ improved_response: undefined })])
    const ctx2 = await services()
    const enabled = { ...job('weighted_kto'), params: { include_improved_response: true } }
    const built = await ctx2.weightedKto.build({ storage: noImproved, job: enabled })
    expect(built.filter((row: any) => row.provenance?.message_id === 'a1')).toHaveLength(1)
    expect(ctx2.weightedKto.notes.join(' ')).toMatch(/include_improved_response was enabled but no reviewer-supplied improved completion/)
  })
})

describe('dataset contract retains review metadata (#422)', () => {
  it('writes review metadata for SFT rows and records guidance in the manifest', async () => {
    const storage = await storageWith(baseMessages, [successReview()])
    const ctx = await services()
    const result = await exportDataset({
      job: job('corrective_sft'), storage, strategies: [ctx.correctiveSft, ctx.weightedKto],
    })
    const manifest = JSON.parse((await storage.get(result.key))!)
    expect(manifest.guidance_records).toBe(1)
    expect(manifest.review_metadata).toMatchObject({ records: 1 })
    expect(manifest.review_metadata.key).toMatch(/review_metadata\.jsonl$/)

    const targetFile = manifest.files.find((file: any) => file.role === 'target')
    const rows = (await storage.get(targetFile.key))!.trim().split('\n').map((line) => JSON.parse(line))
    const target = rows.find((row: any) => row.provenance?.message_id === 'a1')
    expect(target.review.guidance).toBe(successReview().guidance)

    const sidecar = (await storage.get(manifest.review_metadata.key))!.trim().split('\n').map((line) => JSON.parse(line))
    expect(sidecar.find((entry: any) => entry.message_id === 'a1').review.guidance).toBe(successReview().guidance)
  })

  it('writes review metadata for KTO and gives the trainer the row weight', async () => {
    const storage = await storageWith(baseMessages, [reactionReview()])
    const ctx = await services()
    const result = await exportDataset({
      job: job('weighted_kto'), storage, strategies: [ctx.correctiveSft, ctx.weightedKto],
      config: { training: { methods: { weighted_kto: { kto_desirable_weight: 1, kto_undesirable_weight: 1 } } } },
    })
    const manifest = JSON.parse((await storage.get(result.key))!)
    expect(manifest.guidance_records).toBe(1)
    expect(manifest.review_metadata).toMatchObject({ records: 1 })
    const targetFile = manifest.files.find((file: any) => file.role === 'target')
    const first = JSON.parse((await storage.get(targetFile.key))!.trim().split('\n')[0])
    expect(Object.keys(first).sort()).toEqual(['completion', 'label', 'prompt', 'weight'])
    expect(first.weight).toBe(0.8)
    const sidecar = (await storage.get(manifest.review_metadata.key))!.trim().split('\n').map((line) => JSON.parse(line))
    expect(sidecar[0].review).toMatchObject({
      guidance: 'Check the import path.',
      improved_response: 'Import the module before running the suite.',
    })
  })

  it('records improved-response coverage in the manifest when the reviewer completion is used', async () => {
    const storage = await storageWith(baseMessages, [reactionReview()])
    const ctx = await services()
    const result = await exportDataset({
      job: { ...job('weighted_kto'), params: { include_improved_response: true } },
      storage, strategies: [ctx.correctiveSft, ctx.weightedKto],
      config: { training: { methods: { weighted_kto: { kto_desirable_weight: 1, kto_undesirable_weight: 1 } } } },
    })
    const manifest = JSON.parse((await storage.get(result.key))!)
    expect(manifest.improved_response_records).toBe(1)
    expect(result.improved_response_records).toBe(1)
    expect(manifest.guidance_records).toBe(2)
    const targetFile = manifest.files.find((file: any) => file.role === 'target')
    const rows = (await storage.get(targetFile.key))!.trim().split('\n').map((line) => JSON.parse(line))
    expect(rows.filter((row: any) => row.label === true)).toHaveLength(1)

    const sftStorage = await storageWith(baseMessages, [successReview({ improved_response: 'Run the tests and report the result.' })])
    const sftCtx = await services()
    const sft = await exportDataset({
      job: job('corrective_sft'), storage: sftStorage, strategies: [sftCtx.correctiveSft, sftCtx.weightedKto],
    })
    expect(JSON.parse((await sftStorage.get(sft.key))!).improved_response_records).toBe(1)
  })
})
