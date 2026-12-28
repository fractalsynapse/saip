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
import { adapterVersionDir, type StorageProvider } from '@saip/shared'
import { parseAskOutput, tellArgs, type OptunaAsk } from './optuna-params.js'

export type OptunaSpace = 'full' | 'warm-start'

export interface OptunaAdvisor {
  readonly study: string
  readonly storage: string
  ask(options?: { space?: OptunaSpace }): Promise<OptunaAsk | null>
  tell(record: { trial: number; fidelity?: number | null }): Promise<boolean>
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
  options: { exec?: OptunaExec } = {},
): OptunaAdvisor | undefined {
  if (env.SAIP_OPTUNA !== '1') return undefined
  const container = env.SAIP_EVALS_CONTAINER ?? 'saip-evals'
  const study = env.SAIP_OPTUNA_STUDY ?? 'saip-engineer-knowledge'
  const storage = env.SAIP_OPTUNA_STORAGE ?? 'sqlite:////data/optuna-saip.db'
  const exec = options.exec ?? dockerOptunaExec(container)
  return {
    study,
    storage,
    async ask(askOptions = {}) {
      const space = askOptions.space ?? 'full'
      const result = await exec(['ask', '--study', study, '--storage', storage, '--space', space])
      if (result.code !== 0) return null
      return parseAskOutput(result.stdout)
    },
    async tell(record) {
      const args = tellArgs({ trial: record.trial, ...(typeof record.fidelity === 'number' ? { fidelity: record.fidelity } : {}) })
      if (!args) return false
      const result = await exec([...args, '--study', study, '--storage', storage])
      return result.code === 0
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
  decision: { adapter: string; version: number; decision: string; candidate?: { aggregate?: number } }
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
    let leg: { optuna_trial?: unknown }
    try { leg = JSON.parse(legRaw) } catch { continue }
    if (!Number.isInteger(leg.optuna_trial)) continue
    const aggregate = args.decision.candidate?.aggregate
    await args.advisor.tell({
      trial: Number(leg.optuna_trial),
      fidelity: typeof aggregate === 'number' && Number.isFinite(aggregate) ? aggregate : null,
    })
  }
}
