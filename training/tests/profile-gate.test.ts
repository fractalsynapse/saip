/**
 * Profile aggregate gate (#422): the profile authority is the weighted mean of every leg suite,
 * paired candidate vs incumbent, with identical suites/test sets. A candidate publishes only when
 * its aggregate clears the incumbent by the margin; deferred and unmeasured candidates stay staged.
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { vi, afterEach } from 'vitest'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStorage } from '@saip/shared'
import { createApp } from '../src/index.js'

const BASE = 'Qwen/Qwen3.5-4B'

function config() {
  return {
    security: { dev_mode: true },
    collections: [
      { name: 'sessions', kind: 'sessions' as const },
      { name: 'feedback', kind: 'feedback' as const },
    ],
    strategies: [
      { name: 'leg-a', plugin: 'corrective_sft', base: BASE, collections: ['sessions', 'feedback'], benchmark: 'suite-a' },
      { name: 'leg-b', plugin: 'corrective_sft', base: BASE, collections: ['sessions', 'feedback'], benchmark: 'suite-b' },
    ],
    profiles: [{
      name: 'engineer',
      base: BASE,
      strategies: [
        { strategy: 'leg-a', weight: 0.5 },
        { strategy: 'leg-b', weight: 0.5 },
      ],
      merge: { gain: 1, merge: 'weighted_linear' as const },
      benchmarkWeights: { 'leg-a': 0.4, 'leg-b': 0.6 },
      promotion: { gate: 'profile-benchmark' as const, margin: 0.02 },
    }],
    suites: [
      { id: 'suite-a', repeats: 1, benchmarks: [{ provider: 'lm-eval', weight: 1, params: { tasks: 'task-a' } }] },
      { id: 'suite-b', repeats: 1, benchmarks: [{ provider: 'lm-eval', weight: 1, params: { tasks: 'task-b' } }] },
    ],
  }
}

function leafArtifact() {
  const dir = mkdtempSync(join(tmpdir(), 'saip-pg-leaf-'))
  writeFileSync(join(dir, 'adapter_config.json'), JSON.stringify({ r: 16, base_model_name_or_path: BASE }))
  writeFileSync(join(dir, 'adapter_model.safetensors'), 'leaf-bytes')
  return dir
}

async function app(scores: Record<string, number | 'fail' | string>, options: { seedProfile?: boolean; env?: Record<string, string> } = {}) {
  const storage = new MemoryStorage()
  for (const id of ['leg-a', 'leg-b']) {
    await storage.put(`adapters/${id}/v000001/manifest.json`, JSON.stringify({ files: [] }))
    await storage.put(`adapters/${id}/v000001/adapter_model.safetensors`, `bytes-${id}`)
    await storage.put(`adapters/${id}/v000001/adapter_config.json`, JSON.stringify({ r: 16, lora_alpha: 32, peft_type: 'LORA' }))
  }
  if (options.seedProfile !== false) {
    await storage.put('adapters/engineer/v000001/manifest.json', JSON.stringify({ files: [] }))
    await storage.put('adapters/engineer/v000001/adapter_model.safetensors', 'bytes-engineer')
  }
  await storage.put('adapters/_index.json', JSON.stringify({
    adapters: {
      'leg-a': { latest: 1, versions: {} },
      'leg-b': { latest: 1, versions: {} },
      ...(options.seedProfile !== false ? { engineer: { latest: 1, versions: { '1': { job_id: 'compile-1' } } } } : {}),
    },
  }))
  await storage.put('sessions/s1/manifest.json', JSON.stringify({ id: 's1', started_at: '2026-01-01T00:00:00Z' }))
  await storage.put('sessions/s1/conversation.jsonl', '{"role":"user","content":"go"}\n{"role":"assistant","content":"done"}\n')
  await storage.put('feedback/f1.json', JSON.stringify({ id: 'f1', session_id: 's1', reward: 2, created_at: '2026-01-01T00:00:00Z' }))

  const dataDir = mkdtempSync(join(tmpdir(), 'saip-pg-data-'))
  const suiteCalls: string[] = []
  const ctx = (await createApp({
    storage,
    config: config() as any,
    suiteRun: async (args: string[]) => {
      const at = (flag: string) => {
        const i = args.indexOf(flag)
        return i >= 0 ? args[i + 1] : ''
      }
      const model = at('--model')
      const task = at('--tasks')
      const key = `${model}/${task}`
      suiteCalls.push(key)
      const score = scores[key]
      if (score === undefined || score === 'fail') {
        return { code: 2, stdout: '', stderr: `suite provider failed for ${key}` }
      }
      return { code: 0, stdout: JSON.stringify({ score, components: { [task]: score }, ...(Array.from({ length: 5 }, (_, i) => scores[`${model}/test-${i}`]).some((value) => value !== undefined) ? { tests: Array.from({ length: 5 }, (_, i) => ({ id: `test-${i}`, score: scores[`${model}/test-${i}`] ?? score, ...(scores[`${model}/test-${i}/output`] !== undefined ? { model_output: String(scores[`${model}/test-${i}/output`]) } : {}) })) } : {}) }), stderr: '' }
    },
    mergeRun: async (_cmd: string, a: string[]) => {
      const idx = a.indexOf('--out')
      const out = (idx > -1 ? a[idx + 1] : '').replace('/app/data', dataDir)
      mkdirSync(out, { recursive: true })
      writeFileSync(join(out, 'adapter_model.safetensors'), 'merged-bytes')
      writeFileSync(join(out, 'adapter_config.json'), '{"r":16}')
      return { code: 0, stdout: '', stderr: '' }
    },
    env: {
      SAIP_STORAGE: 'memory',
      SAIP_TRAINING_DATA_DIR: dataDir,
      SAIP_ADAPTER_OUTPUT_DIR: dataDir,
      SAIP_GATE_RETRY_DELAY_MS: '5',
      ...(options.env ?? {}),
    },
  })) as any

  const latest = async (name: string): Promise<number> => {
    const raw = await storage.get('adapters/_index.json')
    return raw ? JSON.parse(raw).adapters?.[name]?.latest ?? 0 : 0
  }
  const indexEntry = async (name: string, version: number): Promise<any> => {
    const raw = await storage.get('adapters/_index.json')
    return raw ? JSON.parse(raw).adapters?.[name]?.versions?.[String(version)] : undefined
  }
  const decisionOf = async (version: number): Promise<any> => {
    const raw = await storage.get(`adapters/engineer/decisions/${String(version).padStart(6, '0')}.json`)
    return raw ? JSON.parse(raw) : undefined
  }
  const settle = async (fn: () => Promise<boolean>, ms = 5000): Promise<boolean> => {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if (await fn().catch(() => false)) return true
      await new Promise((resolve) => setTimeout(resolve, 40))
    }
    return false
  }
  const trainLeg = async (adapter: string): Promise<void> => {
    const created = await ctx.learningApi.app.request('/v1/learning/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ adapter }),
    })
    expect(created.status).toBe(202)
    const { id } = await created.json()
    await ctx.learningApi.store.transition(id, 'running')
    await ctx.learningApi.store.transition(id, 'succeeded')
    ctx.emit('learning/adapter-trained', { adapter, job_id: id, path: leafArtifact() })
  }
  return { ctx, storage, suiteCalls, latest, indexEntry, decisionOf, settle, trainLeg }
}

const seedScores = () => ({
  'engineer@000001/task-a': 0.5,
  'engineer@000001/task-b': 0.4,
  'engineer@000002/task-a': 0.8,
  'engineer@000002/task-b': 0.7,
})

describe('profile aggregate gate', () => {
  it('commits a candidate that beats the incumbent aggregate, recording paired leg evidence', async () => {
    const a = await app(seedScores())
    await a.trainLeg('leg-a')
    expect(await a.settle(async () => (await a.decisionOf(2)) !== undefined), 'profile decision should be recorded').toBe(true)
    const d = await a.decisionOf(2)
    expect(d.decision).toBe('committed')
    expect(d.candidate.aggregate).toBeCloseTo(0.4 * 0.8 + 0.6 * 0.7, 6)
    expect(d.incumbent.aggregate).toBeCloseTo(0.4 * 0.5 + 0.6 * 0.4, 6)
    expect(d.weights).toEqual({ 'leg-a': 0.4, 'leg-b': 0.6 })
    expect(d.margin).toBeCloseTo(0.02)
    expect(d.candidate.legs.find((leg: any) => leg.strategy === 'leg-a')).toMatchObject({ suite: 'suite-a', weight: 0.4, score: 0.8 })
    expect(d.candidate.legs.find((leg: any) => leg.strategy === 'leg-b')).toMatchObject({ suite: 'suite-b', weight: 0.6, score: 0.7 })
    for (const leg of d.candidate.legs) {
      expect(leg.perBenchmark[0].identity).toMatchObject({ reviewer: 'lm-eval', version: 'lm-eval-exec' })
      expect(leg.perBenchmark[0].identity.testSetDigest).toMatch(/^[0-9a-f]{64}$/)
    }
    expect(await a.latest('engineer')).toBe(2)
    expect((await a.indexEntry('engineer', 2)).score).toBeCloseTo(0.4 * 0.8 + 0.6 * 0.7, 6)

    const incumbentCalls = a.suiteCalls.filter((call) => call.startsWith('engineer@000001/')).sort()
    const candidateCalls = a.suiteCalls.filter((call) => call.startsWith('engineer@000002/')).sort()
    expect(candidateCalls).toEqual(['engineer@000002/task-a', 'engineer@000002/task-b'])
    expect(incumbentCalls).toEqual(['engineer@000001/task-a', 'engineer@000001/task-b'])
  })

  it('defers a candidate whose aggregate does not clear incumbent + margin', async () => {
    const a = await app({
      ...seedScores(),
      'engineer@000002/task-a': 0.45,
      'engineer@000002/task-b': 0.45,
    })
    await a.trainLeg('leg-a')
    expect(await a.settle(async () => (await a.decisionOf(2)) !== undefined)).toBe(true)
    const d = await a.decisionOf(2)
    expect(d.decision).toBe('deferred')
    expect(d.candidate.aggregate).toBeCloseTo(0.45, 6)
    expect(d.incumbent.aggregate).toBeCloseTo(0.44, 6)
    expect(await a.latest('engineer'), 'incumbent keeps serving').toBe(1)
    expect(await a.storage.get('adapters/engineer/v000002/manifest.json'), 'deferred candidate stays staged').toBeTruthy()
  })

  it('records unmeasured and leaves the incumbent serving when a leg suite fails', async () => {
    const a = await app({ ...seedScores(), 'engineer@000002/task-b': 'fail' })
    await a.trainLeg('leg-a')
    expect(await a.settle(async () => (await a.decisionOf(2)) !== undefined)).toBe(true)
    const d = await a.decisionOf(2)
    expect(d.decision).toBe('unmeasured')
    expect(d.reason).toMatch(/suite_benchmark_failed|suite provider failed/)
    expect(d.candidate.error).toBeTruthy()
    expect(await a.latest('engineer')).toBe(1)
  })

  it('commits the first profile version with a measured baseline score', async () => {
    const a = await app({
      'engineer@000001/task-a': 0.6,
      'engineer@000001/task-b': 0.6,
    }, { seedProfile: false })
    await a.trainLeg('leg-a')
    expect(await a.settle(async () => (await a.decisionOf(1)) !== undefined)).toBe(true)
    const d = await a.decisionOf(1)
    expect(d.decision).toBe('first_version')
    expect(d.candidate.aggregate).toBeCloseTo(0.6, 6)
    expect(d.incumbent).toBeNull()
    expect(await a.latest('engineer')).toBe(1)
    expect((await a.indexEntry('engineer', 1)).score).toBeCloseTo(0.6, 6)
  })

  it('records per-test rows in the profile-gate decision JSON and emits benchmark_tests Trackio artifact', async () => {
    const calls: Array<{ url: string; body: any }> = []
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init: any) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
      calls.push({ url: String(input), body })
      return new Response(JSON.stringify({ data: [], paths: ['/tmp/staged-file'] }), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    const a = await app({
      'engineer@000001/task-a': 0.5,
      'engineer@000001/task-b': 0.4,
      'engineer@000002/task-a': 0.8,
      'engineer@000002/task-b': 0.7,
      'engineer@000001/test-0': 0.2,
      'engineer@000001/test-1': 0.25,
      'engineer@000001/test-2': 0.75,
      'engineer@000001/test-3': 0.3,
      'engineer@000001/test-4': 0.4,
      'engineer@000002/test-0': 0.5,
      'engineer@000002/test-1': 0.5,
      'engineer@000002/test-2': 0.9,
      'engineer@000002/test-3': 0.7,
      'engineer@000002/test-4': 0.8,
    }, { env: { SAIP_TRACKIO_URL: 'http://trackio.invalid', SAIP_TRACKIO_WRITE_TOKEN: 'test-token' } })
    await a.trainLeg('leg-a')
    expect(await a.settle(async () => (await a.decisionOf(2)) !== undefined)).toBe(true)
    const d = await a.decisionOf(2)
    expect(d.perTest).toEqual(expect.arrayContaining([
      expect.objectContaining({ leg: 'leg-a', suite: 'suite-a', provider: 'lm-eval', test_id: 'lm-eval:test-1', candidate: 0.5, incumbent: 0.25 }),
      expect.objectContaining({ leg: 'leg-a', suite: 'suite-a', provider: 'lm-eval', test_id: 'lm-eval:test-2', candidate: 0.9, incumbent: 0.75 }),
    ]))
    expect(d.decision).toBe('committed')
    expect(d.paired?.ci.low).toBeGreaterThan(0.02)
    const raw = await a.storage.get('adapters/engineer/decisions/000002.json')
    expect(JSON.parse(raw!).perTest.length).toBe(10)
    const artifactCalls = calls.filter((call) => call.url.includes('/api/artifact_log'))
    const artifactCall = artifactCalls.find((call) => call.body?.name === 'benchmark_tests')
    expect(artifactCall?.body?.name).toBe('benchmark_tests')
    expect(artifactCall).toBeDefined()
    fetchSpy.mockRestore()
  })

  it('defers when candidate and incumbent output text is identical on every test', async () => {
    const scores: Record<string, number | string> = {}
    for (const version of ['000001', '000002']) {
      for (let i = 0; i < 5; i++) {
        scores[`engineer@${version}/test-${i}`] = version === '000002' ? 0.9 : 0.5
        scores[`engineer@${version}/test-${i}/output`] = 'identical answer text'
      }
      scores[`engineer@${version}/task-a`] = version === '000002' ? 0.9 : 0.5
      scores[`engineer@${version}/task-b`] = version === '000002' ? 0.9 : 0.5
    }
    const a = await app(scores)
    await a.trainLeg('leg-a')
    await a.trainLeg('leg-b')
    expect(await a.settle(async () => (await a.decisionOf(2)) !== undefined)).toBe(true)
    const d = await a.decisionOf(2)
    expect(d.decision).toBe('deferred')
    expect(d.reason).toMatch(/no_output_change/)
    expect(d.outputChange).toMatchObject({ total: 10, changed: 0, changed_outputs: false, recorded: true })
    expect(await a.latest('engineer')).toBe(1)
  })

})