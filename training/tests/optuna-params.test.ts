/**
 * Optuna plumbing contract (#406 phase 4b): parse, merge, tell.
 *
 * The loop treats Optuna as an advisor it can ignore: a malformed ask falls back to heuristic
 * params (observation never blocks training), boost_docs always survives the merge (Optuna tunes
 * hyperparameters, not data weights), and an unmeasured cycle is told as FAILED — never as a
 * number, because a fabricated zero would poison every future draw the sampler makes.
 */
import { describe, it, expect } from 'vitest'
import { parseAskOutput, mergeOptunaParams, tellArgs } from '../scripts/lib/optuna-params.js'

describe('parseAskOutput', () => {
  it('parses the JSON contract', () => {
    const out = parseAskOutput('{"trial": 7, "params": {"learning_rate": 1.8e-5, "lora_r": 32}}')
    expect(out).toEqual({ trial: 7, params: { learning_rate: 1.8e-5, lora_r: 32 } })
  })

  it('tolerates framework noise lines before the JSON (last {…} line wins)', () => {
    const out = parseAskOutput('[I 2026-12-12] A new study has been created.\n{"trial": 0, "params": {"num_epochs": 2}}\n')
    expect(out?.trial).toBe(0)
  })

  it('garbage, empty, or missing fields → null (loop keeps heuristic params)', () => {
    expect(parseAskOutput('')).toBeNull()
    expect(parseAskOutput('Traceback: boom')).toBeNull()
    expect(parseAskOutput('{"trial": "seven"}')).toBeNull()
    expect(parseAskOutput('{"params": {}}')).toBeNull()
    expect(parseAskOutput('{"trial": 1}')).toBeNull()
  })
})

describe('mergeOptunaParams', () => {
  const base = { chunk_chars: 1600, num_epochs: 2, learning_rate: 0.000016, lora_r: 32, lora_alpha: 64, code_weight: 2, boost_docs: { 'doc-1': 3 } }

  it('asked values overlay the base and alpha follows r at 2×', () => {
    const merged = mergeOptunaParams(base, { trial: 1, params: { learning_rate: 2.2e-5, lora_r: 48, num_epochs: 3, code_weight: 1 } })
    expect(merged).toMatchObject({ learning_rate: 2.2e-5, lora_r: 48, lora_alpha: 96, num_epochs: 3, code_weight: 1, chunk_chars: 1600 })
  })

  it('boost_docs survives any draw — Optuna tunes hyperparameters, not data weights', () => {
    const merged = mergeOptunaParams(base, { trial: 1, params: { boost_docs: { 'evil': 99 }, learning_rate: 2e-5 } })
    expect(merged.boost_docs).toEqual({ 'doc-1': 3 })
  })

  it('an ask without lora_r leaves the base alpha untouched', () => {
    const merged = mergeOptunaParams(base, { trial: 1, params: { learning_rate: 2e-5 } })
    expect(merged.lora_alpha).toBe(64)
  })
})

describe('tellArgs', () => {
  it('measured fidelity → --value (even when the gate deferred: the number is still evidence)', () => {
    expect(tellArgs({ trial: 4, fidelity: 0.253 })).toEqual(['tell', '--trial', '4', '--value', '0.253'])
  })

  it('unmeasured or failed cycle → --fail, never a fabricated zero', () => {
    expect(tellArgs({ trial: 4 })).toEqual(['tell', '--trial', '4', '--fail'])
    expect(tellArgs({ trial: 4, fidelity: NaN })).toEqual(['tell', '--trial', '4', '--fail'])
  })

  it('no trial number (optuna off, or ask failed) → no tell at all', () => {
    expect(tellArgs({ fidelity: 0.3 })).toBeNull()
    expect(tellArgs({})).toBeNull()
  })
})
