import { describe, it, expect } from 'vitest'
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MemoryStorage } from '../src/lib/backends.js'
import { createApp } from '../src/index.js'
import { clearDirtyCollection, type MonitoringProvider } from '@saip/shared'
import type { VllmBackend } from '../src/lib/backends.js'

const fixtureDir = fileURLToPath(new URL('../../extensions/tests/fixtures/fixture-package', import.meta.url))

class Sink implements MonitoringProvider {
  counters: Array<{ name: string; tags: Record<string, string>; value: number }> = []
  gauges: Array<{ name: string; tags: Record<string, string>; value: number }> = []
  counter(name: string, tags: Record<string, string> = {}, value = 1) { this.counters.push({ name, tags, value }) }
  gauge(name: string, tags: Record<string, string> = {}, value = 0) { this.gauges.push({ name, tags, value }) }
  histogram() {}
}

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'saip-inference-dirty-'))
  const target = join(root, 'node_modules', '@saip', 'extension-fixture')
  mkdirSync(dirname(target), { recursive: true })
  cpSync(fixtureDir, target, { recursive: true })
  return root
}

function configPath(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'saip-dirty-config-'))
  const path = join(dir, 'saip.yaml')
  writeFileSync(path, yaml)
  return path
}

const CONFIG = `
model:
  base: Qwen/Qwen3.5-4B
security:
  dev_mode: true
extensions:
  - "@saip/extension-fixture"
collections:
  - name: fixture-source-corpus
    kind: knowledge
    sources:
      - type: fixture-source
`

const fakeVllm = (): VllmBackend => ({
  async chat(req) {
    return {
      id: 'fixture-review-1', created: 1, model: req.model,
      choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify({ success: true, strengths: 'clear', guidance: 'more tests' }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }
  },
})

const tick = () => new Promise((resolve) => setTimeout(resolve, 20))

describe('inference automation and observability (#422)', () => {
  it('emits failed-review gauge alongside pending reviews at boot (#481)', async () => {
    const storage = new MemoryStorage()
    const sink = new Sink()
    await storage.put('reviews/pending/sess-a.json', '{}')
    await storage.put('reviews/failed/rev-b.json', '{}')
    await createApp({
      configPath: configPath(CONFIG),
      storage,
      env: { SAIP_EXTENSIONS_DIR: makeRoot(), SAIP_SECRETS_FILE: join(tmpdir(), 'saip-dirty-secrets.json') },
      vllm: fakeVllm(),
      latestVersion: (name) => name === 'fixture_knowledge' ? 1 : undefined,
      monitoring: sink,
    })
    await tick()
    expect(sink.gauges).toContainEqual({ name: 'saip_reviews_pending', tags: {}, value: 1 })
    expect(sink.gauges).toContainEqual({ name: 'saip_reviews_failed', tags: {}, value: 1 })
  })

  it('marks collection/session/feedback inputs dirty, reports sync/review status, and emits health metrics', async () => {
    const storage = new MemoryStorage()
    const sink = new Sink()
    const ctx = await createApp({
      configPath: configPath(CONFIG),
      storage,
      env: { SAIP_EXTENSIONS_DIR: makeRoot(), SAIP_SECRETS_FILE: join(tmpdir(), 'saip-dirty-secrets.json') },
      vllm: fakeVllm(),
      latestVersion: (name) => name === 'fixture_knowledge' ? 1 : undefined,
      monitoring: sink,
    }) as any

    const sync = await ctx.server.app.request('/v1/data/collections/fixture-source-corpus/sync', { method: 'POST' })
    expect(sync.status).toBe(200)
    expect(JSON.parse((await storage.get('dirty/collections/fixture-source-corpus.json'))!)).toMatchObject({
      collection: 'fixture-source-corpus', kind: 'knowledge', reason: 'collection_sync',
    })
    const status = await ctx.server.app.request('/v1/data/collections/fixture-source-corpus/status')
    expect(status.status).toBe(200)
    const collectionStatus = await status.json()
    expect(collectionStatus).toMatchObject({
      collection: 'fixture-source-corpus', kind: 'knowledge', count: 1, errors: 0,
    })
    expect(collectionStatus.last_sync_at).toEqual(expect.any(String))
    expect(sink.counters).toContainEqual({ name: 'saip_collection_syncs_total', tags: { collection: 'fixture-source-corpus', status: 'success' }, value: 1 })
    expect(sink.gauges.some((entry) => entry.name === 'saip_collection_last_sync_timestamp_seconds'
      && entry.tags.collection === 'fixture-source-corpus' && entry.value > 0)).toBe(true)
    const firstSnapshot = JSON.parse((await storage.get('collections/fixture-source-corpus/input-snapshot.json'))!)
    expect(firstSnapshot).toMatchObject({ collection: 'fixture-source-corpus', kind: 'knowledge' })

    // A repeated sync that only rediscovers the same document must not rewrite the snapshot or leave
    // a new dirty marker (#483).
    await clearDirtyCollection(storage, 'fixture-source-corpus')
    const repeat = await ctx.server.app.request('/v1/data/collections/fixture-source-corpus/sync', { method: 'POST' })
    expect(repeat.status).toBe(200)
    expect(await storage.get('dirty/collections/fixture-source-corpus.json')).toBeUndefined()
    expect(JSON.parse((await storage.get('collections/fixture-source-corpus/input-snapshot.json'))!).id).toBe(firstSnapshot.id)

    const upload = await ctx.server.app.request('/v1/data/documents', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'notes/sample.fixture', source_type: 'document', content: 'fixture bytes', collection: 'fixture-knowledge' }),
    })
    expect(upload.status).toBe(201)
    await tick()
    expect(JSON.parse((await storage.get('dirty/collections/fixture-knowledge.json'))!)).toMatchObject({ reason: 'document_stored' })

    const session = await ctx.server.app.request('/v1/data/sessions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        caller: 'adrian', adapter_id: 'fixture_knowledge@latest',
        messages: [{ id: 'u-1', role: 'user', content: 'Do it.' }, { id: 'a-1', role: 'assistant', content: 'Done.' }],
      }),
    })
    expect(session.status).toBe(201)
    await ctx.reviewService.flush()
    await tick()
    expect(JSON.parse((await storage.get('dirty/collections/fixture-sessions.json'))!)).toMatchObject({ reason: 'session_stored' })
    const feedbackDirty = JSON.parse((await storage.get('dirty/collections/fixture-feedback.json'))!)
    expect(feedbackDirty).toMatchObject({ reason: 'review_batch' })
    expect(typeof feedbackDirty.batch_id).toBe('string')
    expect(typeof feedbackDirty.snapshot_id).toBe('string')
    expect(await storage.get(`reviews/batches/${feedbackDirty.batch_id}.json`)).toContain(feedbackDirty.batch_id)
    const feedbackSnapshot = JSON.parse((await storage.get('collections/fixture-feedback/input-snapshot.json'))!)
    expect(feedbackSnapshot).toMatchObject({ collection: 'fixture-feedback', kind: 'feedback', batch_id: feedbackDirty.batch_id })

    const reviewStatus = await ctx.server.app.request('/v1/data/reviews/status')
    expect(reviewStatus.status).toBe(200)
    expect(await reviewStatus.json()).toMatchObject({ pending: 0, failed: 0, batches: 1 })
    expect(sink.counters.some((entry) => entry.name === 'saip_review_outcomes_total'
      && entry.tags.kind === 'success' && entry.tags.status === 'complete')).toBe(true)
    expect(sink.gauges.some((entry) => entry.name === 'saip_reviews_pending')).toBe(true)
  })
})
