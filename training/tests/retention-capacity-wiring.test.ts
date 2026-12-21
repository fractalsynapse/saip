/**
 * Wiring (#409): the capacity guard refuses at the queue boundary, and retention runs on job
 * completion — automatically, not by hand. Both are tested through the real services with only
 * the filesystem probe / worker exec faked, so the assertions are about the wiring, not the math
 * (the math has its own synthetic-tree suites).
 */
import { describe, it, expect } from 'vitest'
import { Context } from 'cordis'
import { MemoryStorage } from '@saip/shared'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { seededStore } from './helpers/corpus.js'
import { LearningApiService } from '../src/plugins/learning-api.js'
import { AxolotlRunnerService } from '../src/plugins/axolotl-runner.js'
import type { AdapterDefinition } from '@saip/shared'
import type { StatfsResult } from '../src/lib/capacity-preflight.js'

const leaf = (name: string): AdapterDefinition => ({
  name, scope: 'global', trainable: true,
  training: { strategy: 'corrective_sft', data_scopes: ['sessions', 'feedback'] },
})

const GiB = 1024 ** 3
const statfs = (freeBytes: number, freeInodes: number): StatfsResult =>
  ({ bavail: Math.ceil(freeBytes / 4096), bsize: 4096, ffree: freeInodes, files: freeInodes + 1000 })

describe('POST /v1/learning/jobs — capacity preflight at the queue boundary', () => {
  async function boot(probe: (p: string) => StatfsResult) {
    const ctx = new Context() as any
    await ctx.plugin(LearningApiService as any, {
      storage: await seededStore(),
      adapters: [leaf('northstar-project')],
      registeredStrategies: ['corrective_sft'],
      defaultAdapterFor: () => 'northstar-project',
      capacity: { outputDir: '/app/output', tmpDir: '/host-tmp', probe },
    })
    return ctx.learningApi
  }

  it('refuses with 503 capacity_preflight_failed and creates NO record when bytes are short', async () => {
    const api = await boot((p) => p === '/app/output' ? statfs(1 * GiB, 1_000_000) : statfs(50 * GiB, 500_000))
    const before = await (await api.app.request('/v1/learning/jobs')).json()
    const beforeCount = (before.entries ?? before.jobs ?? []).length
    const res = await api.app.request('/v1/learning/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ adapter: 'northstar-project' }),
    })
    expect(res.status).toBe(503)
    const body = await res.json()
    expect(body.error.code).toBe('capacity_preflight_failed')
    expect(body.error.message).toContain('/app/output')
    // no job record written: the refusal happens BEFORE record creation, so the job list is unchanged
    const after = await (await api.app.request('/v1/learning/jobs')).json()
    expect((after.entries ?? after.jobs ?? []).length).toBe(beforeCount)
  })

  it('refuses when tmp inodes are short even with ample bytes', async () => {
    const api = await boot((p) => p === '/app/output' ? statfs(100 * GiB, 1_000_000) : statfs(50 * GiB, 5))
    const res = await api.app.request('/v1/learning/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ adapter: 'northstar-project' }),
    })
    expect(res.status).toBe(503)
    expect((await res.json()).error.message).toMatch(/inode/i)
  })

  it('a healthy filesystem queues normally (202)', async () => {
    const api = await boot(() => statfs(100 * GiB, 1_000_000))
    const res = await api.app.request('/v1/learning/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ adapter: 'northstar-project' }),
    })
    expect(res.status).toBe(202)
  })
})

describe('default production construction (no fake probe — the seam rule)', () => {
  it('createApp with a declared output dir exercises real statfs and queues on a healthy disk', async () => {
    const { createApp } = await import('../src/index.js')
    const dataDir = mkdtempSync(join(tmpdir(), 'saip-cap-default-'))
    const ctx = (await createApp({
      security: { dev_mode: true },
      storage: new MemoryStorage(),
      adapters: [leaf('northstar-project')] as any[],
      env: { SAIP_STORAGE: 'memory', SAIP_TRAINING_DATA_DIR: dataDir, SAIP_ADAPTER_OUTPUT_DIR: join(dataDir, 'not-created-yet') },
      mergeRun: async () => ({ code: 0, stdout: '', stderr: '' }),
    })) as any
    // The output dir does not exist yet: the default probe must statfs its nearest existing
    // ancestor (same filesystem) rather than fail closed on ENOENT and block the first job ever.
    const res = await ctx.learningApi.app.request('/v1/learning/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ adapter: 'northstar-project' }),
    })
    // 202 queued, or 422 if the empty memory store has no corpus — either proves the CAPACITY gate
    // passed with the real probe; a 503 capacity_preflight_failed would mean the default is broken.
    expect([202, 422]).toContain(res.status)
    if (res.status === 503) {
      const body = await res.json()
      throw new Error(`default capacity probe refused on a healthy disk: ${body.error?.message}`)
    }
  })
})

describe('axolotl runner — retention on job completion', () => {
  it('prunes an older PROMOTED job output after a new job succeeds, keeping the new one and all adapter files', async () => {
    const storage = new MemoryStorage()
    const outDir = mkdtempSync(join(tmpdir(), 'saip-retw-'))
    const dataDir = mkdtempSync(join(tmpdir(), 'saip-retw-data-'))
    // An older, promoted job's raw output: the incident's exact shape.
    const oldDir = join(outDir, 'train-old-promoted')
    mkdirSync(join(oldDir, 'checkpoint-79'), { recursive: true })
    writeFileSync(join(oldDir, 'checkpoint-79', 'optimizer.pt'), 'X'.repeat(4096))
    writeFileSync(join(oldDir, 'model.safetensors'), 'Z'.repeat(8192))
    writeFileSync(join(oldDir, 'adapter_model.safetensors'), 'LORA')
    writeFileSync(join(oldDir, 'adapter_config.json'), '{}')
    const past = new Date(Date.now() - 9000_000)
    utimesSync(oldDir, past, past)
    // The promotion evidence: a published version whose manifest names the old job.
    await storage.put('adapters/_index.json', JSON.stringify({ adapters: { coding: { latest: 1, versions: { '1': {} } } } }))
    await storage.put('adapters/coding/v000001/manifest.json', JSON.stringify({ training_run: 'train-old-promoted', files: [] }))
    await storage.put('jobs/train-old-promoted.json', JSON.stringify({ id: 'train-old-promoted', adapter: 'coding', strategy: 'corrective_sft', status: 'succeeded', params: {}, data_scopes: [], inherited: {}, history: [], created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' }))

    // The new job, seeded the way the API writes it.
    const jobId = 'train-20261220-new-0001'
    await storage.put(`jobs/${jobId}.json`, JSON.stringify({ id: jobId, adapter: 'coding', strategy: 'corrective_sft', status: 'queued', params: {}, data_scopes: ['sessions', 'feedback'], inherited: { strategy: true, data_scopes: true }, history: [{ at: '2026-01-01T00:00:00Z', status: 'queued' }], created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' }))
    await storage.put('jobs/_index.json', JSON.stringify({ jobs: { [jobId]: { status: 'queued', adapter: 'coding', strategy: 'corrective_sft', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' } } }))
    await storage.put('sessions/s1/conversation.jsonl', '{"role":"user","content":"q","id":"m0","created_at":"2026-01-01T00:00:00Z"}\n{"role":"assistant","content":"a","id":"m1","created_at":"2026-01-01T00:00:00Z"}\n')
    await storage.put('sessions/s1/manifest.json', JSON.stringify({ id: 's1' }))
    await storage.put('feedback/f1.json', JSON.stringify({ id: 'f1', session_id: 's1', message_id: 'm1', reward: 3, created_at: '2026-01-01T00:00:00Z' }))

    const ctx = new Context() as any
    await ctx.plugin(AxolotlRunnerService, {
      storage,
      adapters: [{ name: 'coding', scope: 'global', trainable: true, base: 'Qwen/Qwen3.5-4B', training: { strategy: 'corrective_sft', data_scopes: ['sessions', 'feedback'] } }] as any,
      config: { training: { precision: 'bf16', sequence_len: 2048, gradient_checkpointing: true, optimizer: 'adamw_bnb_8bit' }, adapter: { default_rank: 16, default_alpha: 32, target_modules: ['q_proj', 'k_proj', 'v_proj', 'o_proj', 'gate_proj', 'up_proj', 'down_proj'] } }, dataDir, outputDir: outDir,
      retention: { keepLastN: 1 },
      run: async () => {
        const dir = join(outDir, jobId)
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'adapter_config.json'), '{}')
        writeFileSync(join(dir, 'adapter_model.safetensors'), 'bytes')
        return { code: 0, stdout: 'done', stderr: '' }
      },
    })
    const result = await ctx.axolotlRunner.runNext()
    expect(result?.status).toBe('succeeded')
    // Retention ran automatically on completion:
    expect(existsSync(join(oldDir, 'checkpoint-79'))).toBe(false)
    expect(existsSync(join(oldDir, 'model.safetensors'))).toBe(false)
    expect(existsSync(join(oldDir, 'adapter_model.safetensors'))).toBe(true)
    expect(existsSync(join(oldDir, 'adapter_config.json'))).toBe(true)
    // The just-finished job is inside the keep window — untouched.
    expect(existsSync(join(outDir, jobId, 'adapter_model.safetensors'))).toBe(true)
  })

  it('a retention failure never fails the job (maintenance is not a verdict)', async () => {
    const storage = new MemoryStorage()
    const outDir = mkdtempSync(join(tmpdir(), 'saip-retw2-'))
    const dataDir = mkdtempSync(join(tmpdir(), 'saip-retw2-data-'))
    const jobId = 'train-20261220-new-0002'
    await storage.put(`jobs/${jobId}.json`, JSON.stringify({ id: jobId, adapter: 'coding', strategy: 'corrective_sft', status: 'queued', params: {}, data_scopes: ['sessions', 'feedback'], inherited: { strategy: true, data_scopes: true }, history: [{ at: '2026-01-01T00:00:00Z', status: 'queued' }], created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' }))
    await storage.put('jobs/_index.json', JSON.stringify({ jobs: { [jobId]: { status: 'queued', adapter: 'coding', strategy: 'corrective_sft', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' } } }))
    await storage.put('sessions/s1/conversation.jsonl', '{"role":"user","content":"q","id":"m0","created_at":"2026-01-01T00:00:00Z"}\n{"role":"assistant","content":"a","id":"m1","created_at":"2026-01-01T00:00:00Z"}\n')
    await storage.put('sessions/s1/manifest.json', JSON.stringify({ id: 's1' }))
    await storage.put('feedback/f1.json', JSON.stringify({ id: 'f1', session_id: 's1', message_id: 'm1', reward: 3, created_at: '2026-01-01T00:00:00Z' }))
    const ctx = new Context() as any
    await ctx.plugin(AxolotlRunnerService, {
      storage,
      adapters: [{ name: 'coding', scope: 'global', trainable: true, base: 'Qwen/Qwen3.5-4B', training: { strategy: 'corrective_sft', data_scopes: ['sessions', 'feedback'] } }] as any,
      config: { training: { precision: 'bf16', sequence_len: 2048, gradient_checkpointing: true, optimizer: 'adamw_bnb_8bit' }, adapter: { default_rank: 16, default_alpha: 32, target_modules: ['q_proj', 'k_proj', 'v_proj', 'o_proj', 'gate_proj', 'up_proj', 'down_proj'] } }, dataDir, outputDir: outDir,
      // A roots entry that explodes when scanned: retention must swallow it.
      retention: { keepLastN: 1, extraRoots: ['/proc/definitely-not-readable/saip'] },
      run: async () => {
        const dir = join(outDir, jobId)
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'adapter_config.json'), '{}')
        writeFileSync(join(dir, 'adapter_model.safetensors'), 'bytes')
        return { code: 0, stdout: 'done', stderr: '' }
      },
    })
    const result = await ctx.axolotlRunner.runNext()
    expect(result?.status).toBe('succeeded')
  })
})
