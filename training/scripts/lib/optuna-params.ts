/**
 * Optuna ask-and-tell plumbing for the §D loop (#406, monitoring phase 4b).
 *
 * The loop's tuneFor() encodes round-1 EXPERIMENTAL conclusions (exposure falsified, capacity
 * confirmed, 1.6e-5 lr floor). Optuna replaces the *search* around those conclusions — a persisted
 * study that asks for the next parameter draw at cycle start and is told the measured fidelity at
 * cycle end — while the conclusions themselves become the search space bounds. The boost_docs
 * heuristic (weak-document escalation) stays: that is a data-driven weight, not a hyperparameter.
 *
 * These are pure functions, separate from the loop entry (which executes main() on import), so the
 * contract gets real unit tests without docker, a GPU, or a study.
 */

/** The parsed answer of `saip-optuna.py ask`. */
export interface OptunaAsk {
  trial: number
  params: Record<string, unknown>
}

/** Lenient parse: the exec's stdout must be exactly one JSON object; anything else is null. */
export function parseAskOutput(stdout: string): OptunaAsk | null {
  const text = (stdout ?? '').trim()
  // Take the LAST JSON-looking line: a framework notice on stdout must not break the contract.
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('{')) continue
    try {
      const parsed = JSON.parse(lines[i]) as Partial<OptunaAsk>
      if (Number.isInteger(parsed.trial) && parsed.params && typeof parsed.params === 'object') {
        return { trial: parsed.trial as number, params: parsed.params as Record<string, unknown> }
      }
      return null
    } catch {
      return null
    }
  }
  return null
}

/**
 * Overlay the asked params on the heuristic base:
 * - `boost_docs` (weak-document escalation) always survives — Optuna tunes hyperparameters, not data weights
 * - `lora_alpha` follows `lora_r` at the standard 2× coupling instead of drifting independently
 */
export function mergeOptunaParams(base: Record<string, unknown>, asked: OptunaAsk): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base, ...asked.params }
  if (base.boost_docs !== undefined) merged.boost_docs = base.boost_docs
  if (typeof merged.lora_r === 'number') merged.lora_alpha = 2 * (merged.lora_r as number)
  return merged
}

export interface TellRecord {
  trial?: number
  fidelity?: number
}

/**
 * Tell arguments for a finished cycle: a measured fidelity goes in as the value (direction
 * maximize); anything else — unmeasured, failed, deferred-without-fidelity — is a FAILED trial.
 * A deferred candidate that WAS measured still tells its fidelity: the number is evidence about
 * the parameters even when the gate kept the incumbent.
 */
export function tellArgs(record: TellRecord): string[] | null {
  if (!Number.isInteger(record.trial)) return null
  const base = ['tell', '--trial', String(record.trial)]
  if (typeof record.fidelity === 'number' && Number.isFinite(record.fidelity)) {
    return [...base, '--value', String(record.fidelity)]
  }
  return [...base, '--fail']
}
