/**
 * Optuna ask-and-tell advisor for the training gateway (#577).
 *
 * This is the production caller the old learning-loop helper was missing. The evals container owns
 * Optuna and the persisted SQLite study (same contract as saip-optuna.py); this gateway only invokes
 * ask before a profile knowledge job and tell with the measured candidate score (or FAIL when the
 * gate could not measure it). An ask failure keeps the profile's heuristic params, and a tell
 * failure is logged/dropped — observation must never block training or publishing.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { adapterVersionDir, type StorageProvider } from '@saip/shared'
import { parseAskOutput, tellArgs, type OptunaAsk } from './optuna-params.js'

export type OptunaSpace = 'full' | 'warm-start'
export type OptunaTrialState = 'complete' | 'fail' | 'prune'

export interface OptunaTrialStatus {
  best?: { trial: number; value: number } | null
  latest?: { trial: number; state: string; value: number | null } | null
  running: number[]
  counts: Record<string, number>
}

export interface OptunaAdvisor {
  readonly study: string
  readonly storage: string
  ask(options?: { space?: OptunaSpace; attrs?: Record<string, unknown>; objective?: string; parent?: string; dataWindow?: string; datasetSha?: string }): Promise<OptunaAsk | null>
  tell(record: { trial: number; fidelity?: number | null; state?: OptunaTrialState; attrs?: Record<string, unknown>; metrics?: Record<string, number>; study?: string }): Promise<boolean>
  status?(): Promise<OptunaTrialStatus | undefined>
}

function stratifiedStudy(base: string, env: Record<string, string | undefined>): string {
  const parts = [env.SAIP_OPTUNA_OBJECTIVE, env.SAIP_OPTUNA_PARENT, env.SAIP_OPTUNA_DATA_WINDOW].filter((v): v is string => typeof v === 'string' && v.length > 0)
  if (!parts.length) return base
  const digest = createHash('sha1').update(`${env.SAIP_OPTUNA_OBJECTIVE ?? ''}|${env.SAIP_OPTUNA_PARENT ?? ''}|${env.SAIP_OPTUNA_DATA_WINDOW ?? ''}`).digest('hex').slice(0, 10)
  return `${base}--${digest}`
}

export interface OptunaExecResult { code: number; stdout: string; stderr: string }
export type OptunaExec = (argv: string[]) => Promise<OptunaExecResult>

function dockerOptunaExec(container: string): OptunaExec {
  return (argv) => new Promise((resolve) => {
    const child = spawn('docker', ['exec', container, 'python', '/usr/local/bin/saip-optuna.py', ...argv], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (code: number): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    }
    const timer = setTimeout(() => {
      stderr += '\noptuna exec timed out after 120s'
      try { child.kill('SIGTERM') } catch { /* already gone */ }
      finish(-1)
    }, 120_000)
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString() })
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString() })
    child.on('error', (e) => { stderr += String((e as Error).message ?? e); finish(-1) })
    child.on('close', (code) => finish(code ?? -1))
  })
}

export function createOptunaAdvisor(
  env: Record<string, string | undefined>,
  options: { exec?: OptunaExec; onFailure?: (operation: string, detail: string) => void } = {},
): OptunaAdvisor | undefined {
  if (env.SAIP_OPTUNA !== '1') return undefined
  const container = env.SAIP_EVALS_CONTAINER ?? 'saip-evals'
  const baseStudy = env.SAIP_OPTUNA_STUDY ?? 'saip-engineer-knowledge'
  const study = stratifiedStudy(baseStudy, env)
  const storage = env.SAIP_OPTUNA_STORAGE ?? 'sqlite:////data/optuna-saip.db'
  const exec = options.exec ?? dockerOptunaExec(container)
  const annotate = (args: string[], attrs?: Record<string, unknown>, metrics?: Record<string, number>): string[] => {
    const out = [...args]
    if (attrs && Object.keys(attrs).length) out.push('--attrs', JSON.stringify(attrs))
    if (metrics && Object.keys(metrics).length) out.push('--metrics', JSON.stringify(metrics))
    return out
  }
  return {
    study,
    storage,
    async ask(askOptions = {}) {
      const space = askOptions.space ?? 'full'
      const args = ['ask', '--study', study, '--storage', storage, '--space', space]
      const objective = askOptions.objective ?? env.SAIP_OPTUNA_OBJECTIVE
      const parent = askOptions.parent ?? env.SAIP_OPTUNA_PARENT
      const datasetSha = askOptions.datasetSha ?? env.SAIP_OPTUNA_DATA_WINDOW
      const dataWindow = askOptions.dataWindow ?? env.SAIP_OPTUNA_DATA_WINDOW
      if (objective) args.push('--objective', objective)
      if (parent) args.push('--parent', parent)
      if (datasetSha) args.push('--dataset-sha', datasetSha)
      if (dataWindow) args.push('--data-window', dataWindow)
      const annotated = annotate(args, askOptions.attrs)
      const result = await exec(annotated)
      if (result.code !== 0) {
        options.onFailure?.('ask', result.stderr || `exit ${result.code}`)
        return null
      }
      return parseAskOutput(result.stdout)
    },
    async tell(record) {
      const state = record.state ?? (typeof record.fidelity === 'number' ? 'complete' : 'fail')
      let args: string[] | null
      if (state === 'fail') args = tellArgs({ trial: record.trial })
      else if (state === 'prune') args = ['tell', '--trial', String(record.trial), '--prune']
      else args = tellArgs({ trial: record.trial, ...(typeof record.fidelity === 'number' ? { fidelity: record.fidelity } : {}) })
      if (!args) return false
      const tellStudy = record.study ?? study
      const result = await exec(annotate([...args, '--study', tellStudy, '--storage', storage], record.attrs, record.metrics))
      if (result.code !== 0) {
        options.onFailure?.('tell', result.stderr || `exit ${result.code}`)
        return false
      }
      return true
    },
    async status() {
      const result = await exec(['status', '--study', study, '--storage', storage])
      if (result.code !== 0) {
        options.onFailure?.('status', result.stderr || `exit ${result.code}`)
        return undefined
      }
      try {
        const parsed = JSON.parse(result.stdout) as OptunaTrialStatus
        return parsed && typeof parsed === 'object' ? parsed : undefined
      } catch {
        options.onFailure?.('status', 'invalid status output')
        return undefined
      }
    },
  }
}


/**
 * Tell the study from a recorded composite-profile gate decision. The candidate's leg manifest
 * carries the trial that produced it; a measured candidate aggregate is the value (deferred
 * candidates still teach the study), and an unmeasured/failed gate tells TrialState.FAIL.
 */
export async function tellOptunaForProfileDecision(args: {
  advisor?: OptunaAdvisor
  storage: StorageProvider
  decision: {
    adapter: string; version: number; decision: string; margin?: number
    candidate?: { aggregate?: number; legs?: Array<{ strategy?: string; suite?: string; score?: number }> }
    incumbent?: { aggregate?: number } | null
  }
}): Promise<void> {
  if (!args.advisor) return
  const raw = await args.storage.get(`adapters/${args.decision.adapter}/${adapterVersionDir(args.decision.version)}/manifest.json`)
  if (!raw) return
  let manifest: { composition?: { components?: Array<{ id?: unknown; version?: unknown }> } }
  try { manifest = JSON.parse(raw) } catch { return }
  for (const component of manifest.composition?.components ?? []) {
    if (typeof component.id !== 'string' || !Number.isInteger(Number(component.version))) continue
    const legRaw = await args.storage.get(`adapters/${component.id}/${adapterVersionDir(Number(component.version))}/manifest.json`)
    if (!legRaw) continue
    let leg: { optuna_trial?: unknown; optuna_study?: unknown }
    try { leg = JSON.parse(legRaw) } catch { continue }
    if (!Number.isInteger(leg.optuna_trial)) continue
    const aggregate = args.decision.candidate?.aggregate
    const incumbent = args.decision.incumbent?.aggregate
    const attrs: Record<string, unknown> = {
      'saip.profile': args.decision.adapter,
      'saip.profile_version': args.decision.version,
      'saip.gate_decision': args.decision.decision,
      'saip.correlation': JSON.stringify({ adapter: args.decision.adapter, version: args.decision.version, decision: args.decision.decision }),
    }
    if (typeof aggregate === 'number') attrs['saip.profile_aggregate'] = aggregate
    if (typeof incumbent === 'number') attrs['saip.profile_incumbent'] = incumbent
    if (typeof args.decision.margin === 'number') attrs['saip.profile_margin'] = args.decision.margin
    if (args.decision.candidate?.legs) attrs['saip.leg_scores'] = JSON.stringify(args.decision.candidate.legs.map((l) => ({ strategy: l.strategy, suite: l.suite, score: l.score })))
    await args.advisor.tell({
      trial: Number(leg.optuna_trial),
      ...(typeof leg.optuna_study === 'string' && leg.optuna_study.length > 0 ? { study: leg.optuna_study } : {}),
      fidelity: typeof aggregate === 'number' && Number.isFinite(aggregate) ? aggregate : null,
      state: typeof aggregate === 'number' && Number.isFinite(aggregate) ? 'complete' : 'fail',
      attrs,
      ...(typeof aggregate === 'number' ? { metrics: { profile_aggregate: aggregate } } : {}),
    })
  }
}
