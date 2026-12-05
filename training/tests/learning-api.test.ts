import { describe, it, expect } from 'vitest'
import { Context } from 'cordis'
import { MemoryStorage } from '@saip/shared'
import { seededStore } from './helpers/corpus.js'
import { LearningApiService } from '../src/plugins/learning-api.js'
import type { AdapterDefinition } from '@saip/shared'

const leaf = (name: string): AdapterDefinition => ({
  name, scope: 'global', trainable: true,
  training: { strategy: 'corrective_sft', data_scopes: ['sessions', 'feedback'] },
})
const composite = (name: string): AdapterDefinition => ({
  name, scope: 'user', trainable: false,
  composite: { gain: 1, merge: 'weighted_linear', components: [{ adapter: 'a', weight: 1 }, { adapter: 'b', weight: 1 }] },
})

async function boot(methods?: Record<string, { enabled: boolean }>) {
  const ctx = new Context() as any
  await ctx.plugin(LearningApiService as any, {
    storage: await seededStore(),
    methods,
    adapters: [leaf('northstar-project'), composite('agent')],
    registeredStrategies: ['corrective_sft'],
    defaultAdapterFor: () => 'northstar-project',
  })
  return ctx.learningApi.app
}

describe('training.methods.<strategy>.enabled is enforced, not decorative (#230)', () => {
  it('a method switched off refuses job creation with a named code', async () => {
    // Before #230 nothing read `enabled`: `saip.yaml` could declare `corrective_sft: { enabled: false }`
    // and the gateway queued the job anyway. A control that reads as enforced and is not is the #225
    // class of defect in configuration clothing.
    const app = await boot({ corrective_sft: { enabled: false } })
    const res = await app.request('/v1/learning/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ adapter: 'northstar-project' }),
    })
    expect(res.status).toBe(422)
    const body = await res.json()
    expect(body.error.code).toBe('method_disabled')
    expect(body.error.message).toMatch(/corrective_sft/)
    expect(body.job, 'a refused job must not exist as a record').toBeUndefined()
    const list = await (await app.request('/v1/learning/jobs')).json()
    expect((list.jobs ?? []).length).toBe(0)
  })

  it('enabled: true and an absent methods block both allow the job', async () => {
    for (const methods of [{ corrective_sft: { enabled: true } }, undefined]) {
      const app = await boot(methods)
      const res = await app.request('/v1/learning/jobs', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ adapter: 'northstar-project' }),
      })
      expect(res.status, `methods=${JSON.stringify(methods)}`).toBe(202)
    }
  })

  it('refuses only the disabled strategy', async () => {
    const app = await boot({ weighted_kto: { enabled: false }, corrective_sft: { enabled: true } })
    const res = await app.request('/v1/learning/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ adapter: 'northstar-project' }),
    })
    expect(res.status).toBe(202)
  })
})

describe('Learning API HTTP contract', () => {
  it('POST /v1/learning/jobs inherits linkage and returns 202', async () => {
    const app = await boot()
    const res = await app.request('/v1/learning/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ adapter: 'northstar-project' }),
    })
    expect(res.status).toBe(202)
    const body = await res.json()
    expect(body.adapter).toBe('northstar-project')
    expect(body.strategy).toBe('corrective_sft')
    // #197a: the response IS the persisted record, so `inherited` carries the booleans from
    // ResolvedJob (`training/src/lib/job-linkage.ts`) rather than re-reporting the scope list, and
    // the linkage fields appear at the top level. The old body was a fourth shape invented in the
    // handler; the record says persistence must not invent one.
    expect(body.inherited).toEqual({ strategy: true, data_scopes: true })
    expect(body.data_scopes).toEqual(['sessions', 'feedback'])
    expect(body.strategy).toBe('corrective_sft')
    expect(body.id).toMatch(/^train-\d{8}-[0-9a-z]+-[0-9a-z]{4}$/)
    expect(body.status).toBe('queued')
    expect(body.status).toBe('queued')
  })

  it('422 for composite target', async () => {
    const app = await boot()
    const res = await app.request('/v1/learning/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ adapter: 'agent' }),
    })
    expect(res.status).toBe(422)
    const body = await res.json()
    expect(body.error.code).toBe('composite_not_trainable')
  })

  it('404 for unknown adapter', async () => {
    const app = await boot()
    const res = await app.request('/v1/learning/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ adapter: 'ghost' }),
    })
    expect(res.status).toBe(404)
  })

  it('GET /v1/learning/strategies lists registered strategies', async () => {
    const app = await boot()
    const res = await app.request('/v1/learning/strategies')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.strategies).toContain('corrective_sft')
  })
})
