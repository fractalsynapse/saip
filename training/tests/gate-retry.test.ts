/**
 * withEngineRetry (#385): the gate must ride out engine restarts, not verdict them.
 *
 * Round-2 cycle 2 of the live loop recorded `unmeasured` for a healthy candidate because every
 * probe 503'd while vLLM was still coming back from its training-phase shutdown. These pin the
 * distinction: transient engine states retry; real evaluation errors fail fast.
 */
import { describe, it, expect, vi } from 'vitest'
import { withEngineRetry } from '../src/lib/gate-retry.js'

const fast = { delayMs: 1 }

describe('withEngineRetry', () => {
  it('retries benchmark_unreachable until the engine answers', async () => {
    let calls = 0
    const result = await withEngineRetry(async () => {
      calls++
      if (calls < 3) throw new Error('benchmark_unreachable: no request succeeded (statuses: 503)')
      return 0.28
    }, fast)
    expect(result).toBe(0.28)
    expect(calls).toBe(3)
  })

  it('retries benchmark_empty (engine up, adapter not loaded yet)', async () => {
    let calls = 0
    const result = await withEngineRetry(async () => {
      calls++
      if (calls < 2) throw new Error('benchmark_empty: every response was empty despite 200s')
      return 0.3
    }, fast)
    expect(result).toBe(0.3)
    expect(calls).toBe(2)
  })

  it('throws a NON-transient evaluation error immediately — retries must not launder it', async () => {
    let calls = 0
    await expect(withEngineRetry(async () => {
      calls++
      throw new Error('corpus_empty: no documents resolved for the sample')
    }, fast)).rejects.toThrow(/corpus_empty/)
    expect(calls, 'a real failure is not an engine-restart symptom').toBe(1)
  })

  it('exhausts attempts and rethrows the transient error (unmeasured, not infinite)', async () => {
    let calls = 0
    await expect(withEngineRetry(async () => {
      calls++
      throw new Error('benchmark_unreachable: still down')
    }, { ...fast, attempts: 4 })).rejects.toThrow(/benchmark_unreachable/)
    expect(calls).toBe(4)
  })

  it('reports each retry through onRetry so the operator sees the wait', async () => {
    const seen: number[] = []
    let calls = 0
    await withEngineRetry(async () => {
      calls++
      if (calls < 3) throw new Error('benchmark_unreachable: x')
      return 1
    }, { ...fast, onRetry: (attempt) => seen.push(attempt) })
    expect(seen).toEqual([1, 2])
  })

  it('sleeps the configured delay between attempts', async () => {
    const slept: number[] = []
    let calls = 0
    await withEngineRetry(async () => {
      calls++
      if (calls < 3) throw new Error('benchmark_unreachable: x')
      return 1
    }, { delayMs: 7, sleep: async (ms) => { slept.push(ms) } })
    expect(slept).toEqual([7, 7])
  })
})
