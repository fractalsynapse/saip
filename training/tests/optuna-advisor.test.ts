/** Optuna advisor + profile-decision tell seam (#577). */
import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '@saip/shared'
import { createOptunaAdvisor, tellOptunaForProfileDecision, type OptunaAdvisor } from '../src/lib/optuna-advisor.js'

describe('Optuna advisor (#577)', () => {
  it('is inert unless SAIP_OPTUNA=1', () => {
    expect(createOptunaAdvisor({})).toBeUndefined()
  })

  it('asks with the requested space and tells with a measured value or FAIL', async () => {
    const calls: string[][] = []
    const advisor = createOptunaAdvisor({ SAIP_OPTUNA: '1', SAIP_EVALS_CONTAINER: 'evals-test', SAIP_OPTUNA_STUDY: 'study-x', SAIP_OPTUNA_STORAGE: 'sqlite:///x.db' }, {
      exec: async (argv) => {
        calls.push(argv)
        if (argv[0] === 'ask') return { code: 0, stdout: '{"trial": 4, "params": {"learning_rate": 2e-5}}\n', stderr: '' }
        return { code: 0, stdout: '', stderr: '' }
      },
    })!
    expect(advisor.study).toBe('study-x')
    expect(await advisor.ask({ space: 'warm-start' })).toEqual({ trial: 4, params: { learning_rate: 2e-5 } })
    expect(calls[0]).toEqual(['ask', '--study', 'study-x', '--storage', 'sqlite:///x.db', '--space', 'warm-start'])
    expect(await advisor.tell({ trial: 4, fidelity: 0.31 })).toBe(true)
    expect(calls[1]).toEqual(['tell', '--trial', '4', '--value', '0.31', '--study', 'study-x', '--storage', 'sqlite:///x.db'])
    expect(await advisor.tell({ trial: 4, fidelity: null })).toBe(true)
    expect(calls[2]).toEqual(['tell', '--trial', '4', '--fail', '--study', 'study-x', '--storage', 'sqlite:///x.db'])
  })

  it('returns null on a failed ask and false on a failed tell instead of throwing', async () => {
    const advisor = createOptunaAdvisor({ SAIP_OPTUNA: '1' }, { exec: async () => ({ code: 1, stdout: '', stderr: 'no study' }) })!
    expect(await advisor.ask()).toBeNull()
    expect(await advisor.tell({ trial: 1, fidelity: 0.2 })).toBe(false)
  })

  it('tells the trial from the candidate knowledge manifest with aggregate or FAIL', async () => {
    const storage = new MemoryStorage()
    await storage.put('adapters/engineer/v000002/manifest.json', JSON.stringify({
      version: 2, composition: { components: [{ id: 'engineer-knowledge', version: 2, weight: 0.5 }] },
    }))
    await storage.put('adapters/engineer-knowledge/v000002/manifest.json', JSON.stringify({ version: 2, optuna_trial: 9, optuna_study: 'study-x' }))
    const told: Array<{ trial: number; fidelity?: number | null }> = []
    const advisor: OptunaAdvisor = {
      study: 'study-x', storage: 'x',
      async ask() { return null },
      async tell(record) { told.push(record); return true },
    }
    await tellOptunaForProfileDecision({ advisor, storage, decision: { adapter: 'engineer', version: 2, decision: 'deferred', candidate: { aggregate: 0.2 } } })
    expect(told[0]).toMatchObject({ trial: 9, fidelity: 0.2, state: 'complete', attrs: expect.objectContaining({ 'saip.profile': 'engineer', 'saip.profile_version': 2, 'saip.gate_decision': 'deferred' }) })
    await tellOptunaForProfileDecision({ advisor, storage, decision: { adapter: 'engineer', version: 2, decision: 'unmeasured', candidate: {} } })
    expect(told[1]).toMatchObject({ trial: 9, fidelity: null, state: 'fail' })
  })

  it('stores trial attrs/metrics, supports PRUNED and status, and reports failures', async () => {
    const calls: string[][] = []
    const failures: string[] = []
    const advisor = createOptunaAdvisor(
      { SAIP_OPTUNA: '1', SAIP_OPTUNA_STUDY: 'study-y', SAIP_OPTUNA_STORAGE: 'sqlite:///y.db', SAIP_OPTUNA_OBJECTIVE: 'knowledge_recall', SAIP_OPTUNA_PARENT: 'parent@1' },
      {
        exec: async (argv) => {
          calls.push(argv)
          if (argv[0] === 'status') return { code: 0, stdout: JSON.stringify({ best: { trial: 1, value: 0.4 }, latest: { trial: 2, state: 'PRUNED', value: null }, running: [], counts: { COMPLETE: 1, PRUNED: 1 } }), stderr: '' }
          if (argv[0] === 'ask' && argv.includes('--fail-now')) return { code: 1, stdout: '', stderr: 'ask broke' }
          return { code: 0, stdout: '', stderr: '' }
        },
        onFailure: (op, detail) => failures.push(`${op}:${detail}`),
      },
    )!
    expect(advisor.study).toMatch(/^study-y--[0-9a-f]{10}$/)
    await advisor.tell({ trial: 3, fidelity: 0.3, attrs: { 'saip.job_id': 'job-3', 'saip.leg': 'knowledge' }, metrics: { profile_aggregate: 0.3 } })
    expect(calls[0]).toEqual(expect.arrayContaining(['tell', '--trial', '3', '--value', '0.3', '--attrs', JSON.stringify({ 'saip.job_id': 'job-3', 'saip.leg': 'knowledge' }), '--metrics', JSON.stringify({ profile_aggregate: 0.3 })]))
    expect(await advisor.tell({ trial: 4, state: 'prune', attrs: { 'saip.terminal_state': 'pruned' } })).toBe(true)
    expect(calls[1]).toEqual(expect.arrayContaining(['tell', '--trial', '4', '--prune', '--attrs']))
    expect(await advisor.status?.()).toEqual(expect.objectContaining({ best: { trial: 1, value: 0.4 }, latest: expect.objectContaining({ state: 'PRUNED' }) }))
    expect(calls[2][0]).toBe('status')
    await advisor.ask({ space: 'full', attrs: { 'saip.job_id': 'j' }, objective: 'knowledge_recall', parent: 'parent@1', dataWindow: 'window-1' })
    expect(calls[3]).toEqual(expect.arrayContaining(['--objective', 'knowledge_recall', '--parent', 'parent@1', '--data-window', 'window-1', '--attrs']))
  })

  it('records ask failure through the failure callback', async () => {
    const failures: string[] = []
    const advisor = createOptunaAdvisor({ SAIP_OPTUNA: '1' }, {
      exec: async () => ({ code: 1, stdout: '', stderr: 'no study' }),
      onFailure: (op, detail) => failures.push(`${op}:${detail}`),
    })!
    expect(await advisor.ask()).toBeNull()
    expect(failures).toEqual(['ask:no study'])
  })

  it('routes tell to the study recorded on the leg manifest even when the advisor is stratified', async () => {
    const storage = new MemoryStorage()
    await storage.put('adapters/engineer/v000002/manifest.json', JSON.stringify({ version: 2, composition: { components: [{ id: 'engineer-knowledge', version: 2, weight: 0.5 }] } }))
    await storage.put('adapters/engineer-knowledge/v000002/manifest.json', JSON.stringify({ version: 2, optuna_trial: 9, optuna_study: 'saip-engineer-knowledge' }))
    const told: Array<{ trial: number; study?: string; state?: string }> = []
    const advisor: OptunaAdvisor = {
      study: 'saip-engineer-knowledge--stratified', storage: 'x',
      async ask() { return null },
      async tell(record) { told.push(record); return true },
    }
    await tellOptunaForProfileDecision({ advisor, storage, decision: { adapter: 'engineer', version: 2, decision: 'unmeasured', candidate: {} } })
    expect(told[0]).toMatchObject({ trial: 9, study: 'saip-engineer-knowledge', state: 'fail' })
    const calls: string[][] = []
    const real = createOptunaAdvisor({ SAIP_OPTUNA: '1', SAIP_OPTUNA_STUDY: 'saip-engineer-knowledge', SAIP_OPTUNA_OBJECTIVE: 'obj', SAIP_OPTUNA_STORAGE: 'sqlite:///z.db' }, {
      exec: async (argv) => { calls.push(argv); return { code: 0, stdout: '', stderr: '' } },
    })!
    await real.tell({ trial: 9, fidelity: null, state: 'fail', study: 'saip-engineer-knowledge' })
    expect(calls[0]).toEqual(expect.arrayContaining(['tell', '--trial', '9', '--fail', '--study', 'saip-engineer-knowledge', '--storage', 'sqlite:///z.db']))
  })

})