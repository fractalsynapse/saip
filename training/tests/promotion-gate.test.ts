/**
 * Promotion gate (#385): a trained version serves only when it beats the incumbent.
 *
 * The ml-engineer loop is the failure record: v10 trained at a degraded lr, auto-promoted over a
 * v8 that was 3.5 points better, and served a regression until a manual rollback. Success at the
 * trainer is not readiness to serve. These tests run the REAL event path the composition root
 * wires (createApp → emit 'learning/adapter-trained' → storage state), with only the benchmark
 * scores faked — a gate decision is exactly the seam where fake collaborators are honest.
 *
 * The invariant that matters most is `unmeasured`: a broken probe must neither commit nor reject.
 * An unreachable engine scored a fake fidelity=0 once already (#380); a gate that treats a failed
 * measurement as "did not beat the incumbent" would silently reject every good adapter during an
 * outage, which is the same conflation in the opposite direction.
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { createMiddleware } from 'hono/factory'
import { MemoryStorage } from '@saip/shared'
import { createApp } from '../src/index.js'
import { LearningApiService } from '../src/plugins/learning-api.js'
import { seededStore } from './helpers/corpus.js'

const TOKEN = 'rollback-guard-token'

function artifacts() {
  const dir = mkdtempSync(join(tmpdir(), 'saip-gate-'))
  writeFileSync(join(dir, 'adapter_config.json'), JSON.stringify({ r: 32, lora_alpha: 64, base_model_name_or_path: 'Qwen/Qwen3.5-4B' }))
  writeFileSync(join(dir, 'adapter_model.safetensors'), 'LORA-BYTES')
  return dir
}

/** Registry + app with the gate on, plus a controllable fake scorer. */
async function gated(margin?: number, scoreOf?: (version: number) => number | 'fail') {
  const adapters = [{
    name: 'coding', scope: 'global' as const, trainable: true, base: 'Qwen/Qwen3.5-4B',
    training: { strategy: 'corrective_sft', data_scopes: ['sessions'] },
    ...(margin === undefined
      ? { promotion: { gate: 'recall-benchmark' as const } }
      : { promotion: { gate: 'recall-benchmark' as const, margin } }),
  }]
  const storage = await seededStore()
  const ctx = await createApp({
    storage,
    adapters,
    env: { SAIP_STORAGE: 'memory', SAIP_TRAINING_DATA_DIR: mkdtempSync(join(tmpdir(), 'saip-gd-')), SAIP_ADAPTER_OUTPUT_DIR: mkdtempSync(join(tmpdir(), 'saip-go-')), SAIP_GATE_RETRY_DELAY_MS: '5' },
    security: { dev_mode: true },
    config: { training: { precision: 'bf16' }, adapter: { default_rank: 16, default_alpha: 32, target_modules: ['q_proj'] } },
  }) as any
  // Replace only the scoring: the gate asks the benchmark service for two pinned runs per decision.
  const calls: number[] = []
  ctx.benchmarkService.runRecallBenchmark = async (_adapterId: string, opts: { version?: number }) => {
    const v = Number(opts.version)
    calls.push(v)
    const s = (scoreOf ?? (() => 0.3))(v)
    if (s === 'fail') throw new Error('benchmark_unreachable: fake outage')
    return { id: `run-${v}`, meanFidelity: s, meanCoverage: 0, meanHallucinationRate: 0, totalTests: 15, results: [] }
  }
  const latestOf = async () => {
    const raw = await storage.get('adapters/_index.json')
    return raw ? JSON.parse(raw).adapters?.coding?.latest ?? 0 : 0
  }
  let decisionCount = 0
  const decisionOf = async (version: number) => {
    const raw = await storage.get(`adapters/coding/decisions/${String(version).padStart(6, '0')}.json`)
    return raw ? JSON.parse(raw) : undefined
  }
  const trainAndGate = async () => {
    const created = await ctx.learningApi.app.request('/v1/learning/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ adapter: 'coding' }),
    })
    const { id } = await created.json()
    await ctx.learningApi.store.transition(id, 'running')
    await ctx.learningApi.store.transition(id, 'succeeded')  // the runner does this before emitting
    ctx.emit('learning/adapter-trained', { adapter: 'coding', job_id: id, path: artifacts() })
    // Settle on the decision artifact — every gated run writes exactly one, and a deferral never
    // moves the index, so waiting on the index would hang the case that matters most.
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 25))
      const keys = await storage.list('adapters/coding/decisions/')
      if (keys.length > decisionCount) { decisionCount = keys.length; break }
    }
    return id
  }
  return { ctx, storage, latestOf, decisionOf, trainAndGate, calls }
}

describe('promotion gate — decisions (#385)', () => {
  it('first version commits unconditionally and records first_version with a baseline', async () => {
    const { ctx, latestOf, decisionOf, trainAndGate } = await gated(undefined, () => 0.25)
    const id = await trainAndGate()
    expect(await latestOf(), 'the first version must be able to serve at all').toBe(1)
    const decision = await decisionOf(1)
    expect(decision?.decision).toBe('first_version')
    expect(decision?.candidate.fidelity).toBeCloseTo(0.25, 5)
    const rec = await ctx.learningApi.store.get(id)
    expect(rec.status).toBe('succeeded')
    expect(rec.promotion?.decision).toBe('first_version')
  })

  it('commits a candidate that beats the incumbent by more than the margin', async () => {
    const { latestOf, decisionOf, trainAndGate } = await gated(undefined, (v) => (v === 1 ? 0.25 : 0.30))
    await trainAndGate() // v1: first_version commits
    const before = await latestOf()
    await trainAndGate() // v2 scores 0.30 > 0.25 + 0.01
    expect(before).toBe(1)
    expect(await latestOf(), 'candidate beat incumbent by 0.05 > margin 0.01 — must commit').toBe(2)
    const d = await decisionOf(2)
    expect(d?.decision).toBe('committed')
    expect(d?.incumbent.fidelity).toBeCloseTo(0.25, 5)
    expect(d?.candidate.fidelity).toBeCloseTo(0.30, 5)
    expect(d?.margin).toBeCloseTo(0.01, 9)
  })

  it('defers a flat candidate: incumbent keeps serving, staged bytes stay pinned-loadable', async () => {
    const { storage, latestOf, decisionOf, trainAndGate } = await gated(undefined, (v) => (v === 1 ? 0.25 : 0.252))
    await trainAndGate()
    await trainAndGate() // +0.002 < margin 0.01
    expect(await latestOf(), 'a coin-flip improvement must not displace the incumbent').toBe(1)
    const d = await decisionOf(2)
    expect(d?.decision).toBe('deferred')
    // The deferred artifact is still complete: its manifest exists, so the loader can serve it pinned.
    const manifest = await storage.get('adapters/coding/v000002/manifest.json')
    expect(manifest, 'deferred ≠ deleted: the staged version must remain auditable and loadable by pin').toBeTruthy()
    const weights = await storage.getBytes('adapters/coding/v000002/adapter_model.safetensors')
    expect(Buffer.from(weights!).toString()).toBe('LORA-BYTES')
  })

  it('rides out a TRANSIENT engine outage and still commits (the round-2 cycle-2 regression)', async () => {
    // vLLM is down for the first probes after a training cycle (single-GPU lifecycle) and comes
    // back mid-evaluation. Recorded live: candidate v12 was written off as `unmeasured` while
    // healthy because the gate one-shotted its probes into a 503 storm.
    let outages = 0
    const { latestOf, decisionOf, trainAndGate } = await gated(undefined, (v) => {
      if (v === 1) return 0.25
      if (outages < 2) { outages++; return 'fail' as const } // benchmark_unreachable twice, then answers
      return 0.40
    })
    await trainAndGate()
    await trainAndGate()
    expect(outages).toBe(2)
    expect(await latestOf(), 'a recovered evaluation must reach a real verdict').toBe(2)
    expect((await decisionOf(2))?.decision).toBe('committed')
  })

  it('unmeasured neither commits nor rejects — an outage cannot fire the gate in either direction', async () => {
    const { latestOf, decisionOf, trainAndGate } = await gated(undefined, (v) => (v === 1 ? 0.25 : 'fail'))
    await trainAndGate()
    await trainAndGate() // candidate measurement blows up
    expect(await latestOf(), 'an outage must not promote an unknown candidate').toBe(1)
    const d = await decisionOf(2)
    expect(d?.decision, 'unmeasured is its own verdict — never coerced into deferred/committed').toBe('unmeasured')
    expect(d?.reason ?? d?.candidate?.error, 'the decision must name why measurement failed').toMatch(/unreachable/)
  })

  it('a job whose candidate deferred still reads as succeeded, annotated with the decision', async () => {
    const { ctx, latestOf, trainAndGate } = await gated(undefined, (v) => (v === 1 ? 0.30 : 0.10))
    await trainAndGate()
    const id = await trainAndGate()
    const rec = await ctx.learningApi.store.get(id)
    expect(rec.status, 'training succeeded; the gate decision is promotion state, not job failure').toBe('succeeded')
    expect(rec.promotion?.decision).toBe('deferred')
    expect(await latestOf()).toBe(1)
  })

  it('a custom margin is honored at its boundary: delta exactly at margin does NOT commit', async () => {
    const { latestOf, trainAndGate } = await gated(0.05, (v) => (v === 1 ? 0.20 : 0.25))
    await trainAndGate()
    await trainAndGate() // +0.05 === margin → not "beats by more than"
    expect(await latestOf()).toBe(1)
    await trainAndGate() // v3 at 0.25 vs new incumbent read: 0.20? incumbent is v1=0.20... v3 vs v1: +0.05 again
    expect(await latestOf(), 'the incumbent remains the committed version, so margin math stays anchored to it').toBe(1)
  })
})

describe('rollback route (#385)', () => {
  /** Two promoted versions via the ungated path, then rollback through the real route. */
  async function served() {
    const adapters = [{ name: 'coding', scope: 'global' as const, trainable: true, base: 'Qwen/Qwen3.5-4B', training: { strategy: 'corrective_sft', data_scopes: ['sessions'] } }]
    const storage = await seededStore()
    const ctx = await createApp({
      storage,
      adapters,
      env: { SAIP_STORAGE: 'memory', SAIP_TRAINING_DATA_DIR: mkdtempSync(join(tmpdir(), 'saip-rb-d-')), SAIP_ADAPTER_OUTPUT_DIR: mkdtempSync(join(tmpdir(), 'saip-rb-o-')) },
      security: { dev_mode: true },
      config: { training: { precision: 'bf16' }, adapter: { default_rank: 16, default_alpha: 32, target_modules: ['q_proj'] } },
    }) as any
    for (let i = 0; i < 2; i++) {
      const created = await ctx.learningApi.app.request('/v1/learning/jobs', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ adapter: 'coding' }),
      })
      const { id } = await created.json()
      await ctx.learningApi.store.transition(id, 'running')
      await ctx.learningApi.store.transition(id, 'succeeded')
      ctx.emit('learning/adapter-trained', { adapter: 'coding', job_id: id, path: artifacts() })
      for (let w = 0; w < 40; w++) { await new Promise((r) => setTimeout(r, 25)); if ((await served_latest(storage)) === i + 1) break }
    }
    return { ctx, storage }
  }
  async function served_latest(storage: MemoryStorage) {
    const raw = await storage.get('adapters/_index.json')
    return raw ? JSON.parse(raw).adapters?.coding?.latest : undefined
  }

  it('POST /v1/learning/adapters/:name/rollback moves latest back; history survives', async () => {
    const { ctx, storage } = await served()
    expect(await served_latest(storage)).toBe(2)
    const res = await ctx.learningApi.app.request('/v1/learning/adapters/coding/rollback', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: 1 }),
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.adapter).toBe('coding')
    expect(body.latest).toBe(1)
    // Immutable history: v2's manifest survives the rollback — attribution stays possible.
    expect(await storage.get('adapters/coding/v000002/manifest.json')).toBeTruthy()
    // The inference resolver follows the index, so @latest now means v1.
    const res2 = await ctx.learningApi.app.request('/v1/learning/adapters/coding/rollback', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: 5 }),
    })
    expect(res2.status, 'never-promoted version must be refused, not created').toBe(404)
  })

  it('rejects malformed bodies at the boundary', async () => {
    const { ctx } = await served()
    const bad = await ctx.learningApi.app.request('/v1/learning/adapters/coding/rollback', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: 'one' }),
    })
    expect(bad.status).toBe(400)
    const none = await ctx.learningApi.app.request('/v1/learning/adapters/nope/rollback', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: 1 }),
    })
    expect(none.status).toBe(404)
  })

  it('sits behind the bearer guard: no token, no rollback', async () => {
    // The guard pattern from job-routes-auth.test.ts: real middleware, unauthenticated request.
    const api = new LearningApiService(new Context({}) as any, {
      storage: await seededStore(),
      adapters: [{ name: 'coding', scope: 'global', trainable: true, training: { strategy: 'corrective_sft', data_scopes: ['sessions'] } }],
      authMiddleware: createMiddleware(async (c: any, next: any) => {
        if (c.req.header('authorization') !== `Bearer ${TOKEN}`) return c.json({ error: { code: 'unauthorized' } }, 401)
        return next()
      }),
      r2Sync: { rollback: async () => ({ adapters: {} }) } as any,
    } as any)
    const anon = await api.app.request('/v1/learning/adapters/coding/rollback', { method: 'POST', body: '{}' })
    expect(anon.status, 'a mutating route must fail closed like cancel does').toBe(401)
  })
})

describe('version assignment under staging (#385)', () => {
  it('a staged-but-deferred version never collides with the next candidate', async () => {
    const { storage, latestOf, trainAndGate, calls } = await gated(undefined, (v) => (v === 1 ? 0.25 : v === 2 ? 0.251 : 0.40))
    await trainAndGate() // v1 first_version
    await trainAndGate() // v2 staged, deferred
    await trainAndGate() // v3 — must NOT reuse v2's directory
    expect(await latestOf()).toBeGreaterThanOrEqual(3)
    // v2 and v3 are distinct artifacts on distinct paths.
    const m2 = await storage.get('adapters/coding/v000002/manifest.json')
    const m3 = await storage.get('adapters/coding/v000003/manifest.json')
    expect(m2 && m3 && m2 !== m3, 'each staged version owns its prefix').toBeTruthy()
    expect(JSON.parse(m3!).version).toBe(3)
    // the gate benchmarked the candidate pinned to 3, not a re-used 2
    expect(calls).toContain(3)
  })
})
