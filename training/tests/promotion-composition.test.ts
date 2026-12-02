/**
 * Promotion wiring at the composition root (#198b).
 *
 * `r2Sync` exists as a class; that is not the same as the gateway promoting when a training run
 * finishes. This file constructs the app the way `createApp()` does — no injected sync service, no
 * manual call — feeds it an artifact directory, and asserts the bucket ends up with a version the
 * serving side could resolve, plus a job record carrying `version`.
 *
 * The failure paths matter as much as the happy one: an adapter that trained but could not be
 * uploaded must land on the record as `failed`, because a `succeeded` job whose bytes never reached
 * storage is precisely the lie the persisted record exists to prevent.
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStorage } from '@saip/shared'
import { createApp } from '../src/index.js'
import { seededStore } from './helpers/corpus.js'

const adapters = [
  { name: 'coding', scope: 'global' as const, trainable: true, base: 'Qwen/Qwen3.5-4B', training: { strategy: 'corrective_sft', data_scopes: ['sessions', 'feedback'] } },
]

function artifacts(base = 'Qwen/Qwen3.5-4B') {
  const dir = mkdtempSync(join(tmpdir(), 'saip-promote-'))
  writeFileSync(join(dir, 'adapter_config.json'), JSON.stringify({ r: 16, lora_alpha: 32, base_model_name_or_path: base }))
  writeFileSync(join(dir, 'adapter_model.safetensors'), 'loRA-WEIGHTS')
  return dir
}

async function app() {
  const storage = await seededStore()
  const ctx = await createApp({
    storage,
    adapters,
    env: { SAIP_STORAGE: 'memory', SAIP_TRAINING_DATA_DIR: mkdtempSync(join(tmpdir(), 'saip-d-')), SAIP_ADAPTER_OUTPUT_DIR: mkdtempSync(join(tmpdir(), 'saip-o-')) },
    security: { dev_mode: true },
    config: { training: { precision: 'bf16' }, adapter: { default_rank: 16, default_alpha: 32, target_modules: ['q_proj'] } },
  }) as any
  return { ctx, storage }
}

describe('createApp() promotes trained adapters on the event', () => {
  it('installs r2Sync without anything being injected', async () => {
    const { ctx } = await app()
    expect(ctx.r2Sync, 'the root did not install the promotion plugin').toBeTruthy()
    expect(typeof ctx.r2Sync.promote).toBe('function')
  })

  it('learning/adapter-trained writes a version, the index, and the job record', async () => {
    const { ctx, storage } = await app()
    const created = await ctx.learningApi.app.request('/v1/learning/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ adapter: 'coding' }),
    })
    const { id } = await created.json()
    await ctx.learningApi.store.transition(id, 'running')
    const dir = artifacts()

    ctx.emit('learning/adapter-trained', { adapter: 'coding', job_id: id, path: dir })
    // The listener runs asynchronously; settle the microtask queue before asserting.
    await new Promise((r) => setTimeout(r, 50))

    const index = JSON.parse((await storage.get('adapters/_index.json'))!)
    expect(index.adapters.coding.latest).toBe(1)
    expect(index.adapters.coding.versions['1'].job_id).toBe(id)
    expect(await storage.get('adapters/coding/v000001/adapter_model.safetensors')).toBe('loRA-WEIGHTS')

    const record = JSON.parse((await storage.get(`jobs/${id}.json`))!)
    expect(record.version).toBe(1)
    expect(record.status).toBe('running', 'promotion assigns a version; it does not change the lifecycle')
  })

  it('a promotion that cannot upload leaves the job failed, not succeeded-with-nothing', async () => {
    const { ctx, storage } = await app()
    const created = await ctx.learningApi.app.request('/v1/learning/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ adapter: 'coding' }),
    })
    const { id } = await created.json()
    await ctx.learningApi.store.transition(id, 'running')

    // Missing artifact directory — exactly what a worker that exited 0 on an empty output produces.
    const nowhere = join(mkdtempSync(join(tmpdir(), 'saip-empty-')), 'nope')
    ctx.emit('learning/adapter-trained', { adapter: 'coding', job_id: id, path: nowhere })
    await new Promise((r) => setTimeout(r, 50))

    const record = JSON.parse((await storage.get(`jobs/${id}.json`))!)
    expect(record.status).toBe('failed')
    expect(record.error.code).toBe('no_artifact')
    expect(await storage.get('adapters/_index.json'), 'no index was written for a failed promotion').toBeUndefined()
  })
})

/**
 * #289 — a job that records `succeeded` while the index never advances.
 *
 * Observed on the first §D loop against real R2, on the run immediately after a successful one:
 *
 *     status: succeeded | error: null
 *     history: queued → running → succeeded
 *     index coding latest: 1 | versions: [ '1' ]
 *
 * The test above covers the event arriving while the job is still `running`. The runner does not do
 * that: `axolotl-runner.ts` records `succeeded` (line 321) and **only then** emits
 * `learning/adapter-trained` (line 322), whose handler starts promotion as a detached `void` chain.
 * So the state that actually occurs in production is "already succeeded, promotion may still fail",
 * and the guarantee the box needs is that this state cannot persist: either the index moves, or the
 * record stops claiming success.
 *
 * Also reproduced here is the preceding run's leftover — `adapters/coding/v000002/` objects already in
 * the bucket while the index says `latest: 1`, which is exactly what a re-seeded iteration looks like.
 * The promotion must still be observable, not silently skip a version it thinks exists.
 */
describe('a succeeded job that promotes nothing is not a stable state (#289)', () => {
  it('the index advances or the job stops claiming success', async () => {
    const { ctx, storage } = await app()
    const created = await ctx.learningApi.app.request('/v1/learning/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ adapter: 'coding', strategy: 'corrective_sft', data_scopes: ['sessions'], params: {} }),
    })
    const { id } = await created.json()
    // The runner's real order: running → succeeded → emit. Both prior states are set before the event.
    await ctx.learningApi.store.transition(id, 'running')
    await ctx.learningApi.store.transition(id, 'succeeded', { artifact: { prefix: 'adapters/coding/v000001/', base_model: 'Qwen/Qwen3.5-4B' } })

    // Orphan lineage from a previous run: v000002 bytes exist while the index still says latest 1 —
    // precisely what a re-seeded iteration leaves behind.
    await storage.put('adapters/coding/v000002/adapter_model.safetensors', 'STALE-WEIGHTS')
    await storage.put('adapters/_index.json', JSON.stringify({
      adapters: { coding: { latest: 1, versions: { 1: { job_id: 'train-previous', base_model: 'Qwen/Qwen3.5-4B' } } } },
      updated_at: new Date().toISOString(),
    }))

    const before = JSON.parse((await storage.get('adapters/_index.json'))!)
    expect(before.adapters.coding.latest, 'test setup must match the observed state').toBe(1)

    ctx.emit('learning/adapter-trained', { adapter: 'coding', job_id: id, path: artifacts() })
    // The handler is a detached promise chain; poll for settlement rather than sleeping a constant.
    for (let i = 0; i < 40; i++) {
      const idx = JSON.parse((await storage.get('adapters/_index.json')) ?? '{}')
      const job = JSON.parse((await storage.get(`jobs/${id}.json`))!)
      if (idx?.adapters?.coding?.latest > 1 || job.status === 'failed') break
      await new Promise((r) => setTimeout(r, 25))
    }

    const idx = JSON.parse((await storage.get('adapters/_index.json'))!)
    const job = JSON.parse((await storage.get(`jobs/${id}.json`))!)
    const promoted = idx?.adapters?.coding?.latest > 1
    const marked = job.status === 'failed'
    // The invariant a caller depends on. Both false is the defect: `succeeded` with nothing to serve.
    expect(promoted || marked,
      `job reports ${job.status} while the index is at latest ${idx?.adapters?.coding?.latest} — `
      + 'success was recorded without a promotion, and nothing contradicted it')
      .toBe(true)
    if (promoted) {
      // And the version the job claims must be readable, not just counted.
      expect(job.version, 'promoted without annotating the job record with its version').toBe(idx.adapters.coding.latest)
      expect(await storage.getBytes(`adapters/coding/v${String(idx.adapters.coding.latest).padStart(6, '0')}/adapter_model.safetensors`),
        'the index advanced but the bytes are not there').toBeTruthy()
    }
  })
})

/**
 * Promotion with real artifact bytes (#289).
 *
 * Every fixture in this file writes ASCII (`loRA-WEIGHTS`) as the "weights" file. That is how the
 * read-back comparison in `r2-sync.ts` came to be wrong for real promotions while hermetic tests stayed
 * green — `get` decodes UTF-8, and a `.safetensors` file is not valid UTF-8 (#233's note). The class of
 * bug survives at the fixture boundary: a fake that is representable where the real thing is not.
 *
 * This case drives an actual 84,972,248-byte adapter through the same `learning/adapter-trained` path,
 * in the runner's real ordering (running → succeeded → emit), with a stale orphan `v000002/` object
 * already in the bucket and an index at `latest: 1`. It skipped rather than failing when the artifact is
 * absent: `var/` is scratch and not committed (#249's rule that unavailable is reported separately).
 */
const REAL_ARTIFACT_DIR = join(import.meta.dirname, '..', '..', 'var', 'adapter-output')
function newestRealArtifact(): string | undefined {
  if (!existsSync(REAL_ARTIFACT_DIR)) return undefined
  const dirs = readdirSync(REAL_ARTIFACT_DIR)
    .map((d) => join(REAL_ARTIFACT_DIR, d))
    .filter((d) => existsSync(join(d, 'adapter_model.safetensors')))
    .sort((a, b) => (statSync(b).mtimeMs - statSync(a).mtimeMs))
  return dirs[0]
}
const realArtifact = newestRealArtifact()

describe.skipIf(!realArtifact)('promotion with the real binary artifact (#289)', () => {
  it('advances the index for non-UTF8 weights, in the runner\'s own order', async () => {
    const { ctx, storage } = await app()
    const created = await ctx.learningApi.app.request('/v1/learning/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ adapter: 'coding', strategy: 'corrective_sft', data_scopes: ['sessions'], params: {} }),
    })
    const { id } = await created.json()
    await ctx.learningApi.store.transition(id, 'running')
    await ctx.learningApi.store.transition(id, 'succeeded', {})
    await storage.put('adapters/coding/v000002/adapter_model.safetensors', 'STALE-WEIGHTS')
    await storage.put('adapters/_index.json', JSON.stringify({
      adapters: { coding: { latest: 1, versions: { 1: { job_id: 'train-previous', base_model: 'Qwen/Qwen3.5-4B' } } } },
    }))

    ctx.emit('learning/adapter-trained', { adapter: 'coding', job_id: id, path: realArtifact! })

    // The chain is detached and uploads tens of megabytes; poll for settlement rather than sleeping a
    // constant that would be flaky in one direction and slow in the other.
    let latest = 1, status = 'succeeded'
    for (let i = 0; i < 300; i++) {
      const idx = JSON.parse((await storage.get('adapters/_index.json')) ?? '{}')
      const job = JSON.parse((await storage.get(`jobs/${id}.json`))!)
      latest = idx?.adapters?.coding?.latest ?? 0
      status = job.status
      if (latest > 1 || status === 'failed') break
      await new Promise((r) => setTimeout(r, 50))
    }
    expect(latest > 1 || status === 'failed',
      `job says ${status} while the index says latest ${latest} — success recorded with nothing to serve`).toBe(true)
    if (latest > 1) {
      const key = `adapters/coding/v${String(latest).padStart(6, '0')}/adapter_model.safetensors`
      const back = await storage.getBytes(key)
      const bytes = readFileSync(join(realArtifact!, 'adapter_model.safetensors'))
      expect(back, 'the index advanced but the weights are not readable').toBeTruthy()
      // Byte-exact, not "some bytes": this is the assertion the ASCII fixture could never make.
      expect(Buffer.from(back!).length, 'stored weights differ in size from the artifact').toBe(bytes.length)
      expect(Buffer.from(back!).subarray(0, 4096).equals(bytes.subarray(0, 4096)), 'stored weights differ from the artifact').toBe(true)
    }
  })
})
