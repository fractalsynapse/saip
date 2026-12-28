import { describe, it, expect } from 'vitest'
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MemoryStorage } from '../src/lib/backends.js'
import { createApp } from '../src/index.js'
import { validateInferenceContributions } from '../src/lib/extension-contributions.js'
import type { VllmBackend } from '../src/lib/backends.js'

const fixtureDir = fileURLToPath(new URL('../../extensions/tests/fixtures/fixture-package', import.meta.url))

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'saip-inference-contrib-'))
  const target = join(root, 'node_modules', '@saip', 'extension-fixture')
  mkdirSync(dirname(target), { recursive: true })
  cpSync(fixtureDir, target, { recursive: true })
  return root
}

function configPath(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'saip-contrib-config-'))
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
        option: value
`

function backend(calls: any[] = []): VllmBackend {
  return {
    async chat(req) {
      calls.push(req)
      return {
        id: 'fixture-review-1', created: 1, model: req.model,
        choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify({ success: true, strengths: 'clear', guidance: 'more tests' }) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }
    },
  }
}

describe('inference extension contributions', () => {
  it('validates contributed kinds and rejects malformed shapes or built-in collisions', () => {
    const valid = validateInferenceContributions([
      { kind: 'knowledge-source', name: 'custom', value: { type: 'custom', async sync() { return { ingested: 0, duplicates: 0, failed: 0 } } } },
      { kind: 'document-processor', name: 'custom-proc', value: { name: 'custom-proc', accepts: () => false, async process() { return { intermediate: '', processedBy: 'custom-proc' } } } },
      { kind: 'chunker', name: 'custom-chunk', value: { name: 'custom-chunk', accepts: () => true, chunk: (text: string) => [{ content: text, index: 0 }] } },
      { kind: 'review-task', name: 'custom-review', value: { name: 'custom-review', kind: 'success', prompt: () => [], responseSchema: { name: 'x', schema: {} }, parse: () => ({ success: true, strengths: '', guidance: '' }) } },
      { kind: 'metric-plugin', name: 'custom-metrics', value: { id: 'custom-metrics', workflows: ['training'], descriptors: [], install() {} } },
    ])
    expect(Object.keys(valid.knowledgeSources)).toEqual(['custom'])
    expect(valid.documentProcessors).toHaveLength(1)
    expect(Object.keys(valid.chunkers)).toEqual(['custom-chunk'])
    expect(Object.keys(valid.reviewTasks)).toEqual(['custom-review'])
    expect(valid.metricPlugins.map((p) => p.id)).toEqual(['custom-metrics'])

    expect(() => validateInferenceContributions([{ kind: 'nope', name: 'x', value: {} }])).toThrow(/does not accept kind/)
    expect(() => validateInferenceContributions([{ kind: 'metric-plugin', name: 'bad', value: { id: 'bad', workflows: [], descriptors: [] } }])).toThrow(/does not implement/)
    expect(() => validateInferenceContributions([{ kind: 'document-processor', name: 'x', value: { name: 'x' } }])).toThrow(/does not implement/)
    expect(() => validateInferenceContributions([{
      kind: 'document-processor', name: 'bad-priority',
      value: { name: 'bad-priority', priority: Number.NaN, accepts: () => false, async process() { return { intermediate: '', processedBy: 'x' } } },
    }])).toThrow(/does not implement/)
    expect(() => validateInferenceContributions([{ kind: 'document-processor', name: 'markdown-processor', value: { name: 'markdown-processor', accepts: () => false, process: async () => ({ intermediate: '', processedBy: 'x' }) } }])).toThrow(/already registered/)
    expect(() => validateInferenceContributions([{ kind: 'knowledge-source', name: 'git', value: { type: 'git', sync: async () => ({ ingested: 0, duplicates: 0, failed: 0 }) } }])).toThrow(/already registered/)
    expect(() => validateInferenceContributions([{ kind: 'chunker', name: 'paragraph', value: { name: 'paragraph', accepts: () => true, chunk: (t: string) => [{ content: t, index: 0 }] } }])).toThrow(/already registered/)
    expect(() => validateInferenceContributions([
      { kind: 'review-task', name: 'r', value: { name: 'r', kind: 'success', prompt: () => [], responseSchema: { name: 'x', schema: {} }, parse: () => ({}) } },
      { kind: 'review-task', name: 'r', value: { name: 'r', kind: 'success', prompt: () => [], responseSchema: { name: 'x', schema: {} }, parse: () => ({}) } },
    ])).toThrow(/already registered/)
  })

  it('boots a custom knowledge source, processor, chunker and review implementation', async () => {
    const root = makeRoot()
    const storage = new MemoryStorage()
    const calls: any[] = []
    const ctx = await createApp({
      configPath: configPath(CONFIG),
      storage,
      env: { SAIP_EXTENSIONS_DIR: root, SAIP_SECRETS_FILE: join(tmpdir(), 'saip-contrib-secrets.json') },
      vllm: backend(calls),
      latestVersion: (name) => name === 'fixture_knowledge' ? 1 : undefined,
    }) as any
    expect(ctx.dataDocuments.listChunkers()).toContain('fixture-chunker')

    const sync = await ctx.server.app.request('/v1/data/collections/fixture-source-corpus/sync', { method: 'POST' })
    expect(sync.status).toBe(200)
    const report = await sync.json()
    expect(report).toMatchObject({ collection: 'fixture-source-corpus', ingested: 1, duplicates: 0, failed: 0 })
    expect(report.sources[0]).toMatchObject({ type: 'fixture-source', fetched: 1, ingested: 1 })
    expect(JSON.parse((await storage.get('collections/fixture-source-corpus/sources/0-fixture-source.json'))!)).toMatchObject({ state: { lastFixture: 'synced' } })
    const corpus = await (await ctx.server.app.request('/v1/data/collections/fixture-source-corpus')).json()
    expect(corpus.count).toBe(1)

    const upload = await ctx.server.app.request('/v1/data/documents', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'notes/sample.fixture', source_type: 'document', content: 'fixture bytes', collection: 'fixture-knowledge' }),
    })
    expect(upload.status).toBe(201)
    expect((await upload.json()).processed_by).toBe('fixture-processor')

    const session = await ctx.server.app.request('/v1/data/sessions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        caller: 'adrian', adapter_id: 'fixture_knowledge@latest',
        messages: [{ id: 'u-1', role: 'user', content: 'Do it.' }, { id: 'a-1', role: 'assistant', content: 'Done.' }],
      }),
    })
    expect(session.status).toBe(201)
    await ctx.reviewService.flush()
    expect(calls.length).toBeGreaterThan(0)
    expect(calls[0].response_format.json_schema.name).toBe('fixture_review')
    expect(calls[0].messages[0].content).toBe('Review the assistant turn as JSON.')
    const feedbackKeys = (await storage.list('feedback/')).filter((key) => key.endsWith('.json') && !key.endsWith('_index.json'))
    const records = await Promise.all(feedbackKeys.map(async (key) => JSON.parse((await storage.get(key))!)))
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({
        source: 'model-review', review_kind: 'success', success: true, strengths: 'clear', guidance: 'more tests',
        reviewer: expect.objectContaining({ task: 'fixture-review', prompt_version: 'fixture-v1', schema_version: 'fixture-v1' }),
      }),
    ]))
  })

  it('refuses a configured custom source type that no loaded extension registered', async () => {
    const root = makeRoot()
    const yaml = `
model:
  base: Qwen/Qwen3.5-4B
security:
  dev_mode: true
extensions:
  - "@saip/extension-fixture"
collections:
  - name: missing-source
    kind: knowledge
    sources:
      - type: not-registered
`
    await expect(createApp({
      configPath: configPath(yaml),
      storage: new MemoryStorage(),
      env: { SAIP_EXTENSIONS_DIR: root, SAIP_SECRETS_FILE: join(tmpdir(), 'saip-contrib-secrets2.json') },
    })).rejects.toThrow(/unknown_source_type|not registered/)
  })
})
