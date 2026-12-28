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
    expect(told).toEqual([{ trial: 9, fidelity: 0.2 }])
    await tellOptunaForProfileDecision({ advisor, storage, decision: { adapter: 'engineer', version: 2, decision: 'unmeasured', candidate: {} } })
    expect(told[1]).toEqual({ trial: 9, fidelity: null })
  })
})
