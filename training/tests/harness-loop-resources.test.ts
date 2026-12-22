/**
 * Harness-loop resource budgets (#474, #475).
 *
 * The loop serves the harness through a generated copy of harness/profile/cordis.patch.yml and restarts
 * the vLLM container after training. These pure helpers cover the two boundaries that drifted on the
 * 16 GB card: the harness profile advertised 65,536/8,192 limits to a 24,576-token engine, and the
 * engine restart raced the training worker's GPU memory release.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fitHarnessProfileToEngine, gpuHeadroom, parseGpuMemoryCsv } from '../scripts/lib/harness-loop-resources.js'

const pkg = join(dirname(fileURLToPath(import.meta.url)), '..')
const profileSrc = readFileSync(join(pkg, '..', 'harness', 'profile', 'cordis.patch.yml'), 'utf8')

describe('fitHarnessProfileToEngine (#475)', () => {
  it('leaves the full-loop profile limits unchanged', () => {
    const out = fitHarnessProfileToEngine(profileSrc, 65536)
    expect(out.limits).toEqual({ contextWindow: 65536, maxTokens: 8192 })
    expect(out.patched).toBe(profileSrc)
  })

  it('fits the inference-8gb tier to its 24,576-token window and lowers output to 6,144', () => {
    const out = fitHarnessProfileToEngine(profileSrc, 24576)
    expect(out.limits).toEqual({ contextWindow: 24576, maxTokens: 6144 })
    expect(out.patched).toContain('contextWindow: 24576')
    expect(out.patched).toContain('maxTokens: 6144')
  })

  it('never increases the configured output budget and keeps at least 75% of the window for input', () => {
    expect(fitHarnessProfileToEngine(profileSrc, 16384).limits.maxTokens).toBe(4096)
    expect(fitHarnessProfileToEngine(profileSrc, 8192).limits.maxTokens).toBe(2048)
  })

  it('refuses a profile that does not declare the limits explicitly', () => {
    expect(() => fitHarnessProfileToEngine('model: engineer\n', 24576)).toThrow(/contextWindow.*maxTokens/)
  })
})

describe('gpuHeadroom (#474)', () => {
  it('is not ready while the measured free memory is below the engine utilization budget', () => {
    expect(gpuHeadroom(10138, 16384, 0.6875)).toEqual({ freeMiB: 10138, neededMiB: 11264, ready: false })
  })

  it('is ready after the training worker releases GPU memory', () => {
    expect(gpuHeadroom(13481, 16384, 0.6875).ready).toBe(true)
  })

  it('parses nvidia-smi csv numbers and treats garbage as unmeasured', () => {
    expect(parseGpuMemoryCsv('10138, 16384\n')).toEqual({ freeMiB: 10138, totalMiB: 16384 })
    expect(parseGpuMemoryCsv('not a number')).toBeUndefined()
    expect(gpuHeadroom(Number.NaN, 16384, 0.6875).ready).toBe(false)
  })
})
