import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const REPO = fileURLToPath(new URL('../..', import.meta.url))
const SCRIPT = resolve(REPO, 'tools/verify-training-scope-isolation.mjs')

describe('held-out training-scope isolation guard (#551/#553)', () => {
  it('hermetic verifier resolves every shipped engineer selector with zero evaluation keys', () => {
    const stdout = execFileSync(process.execPath, [SCRIPT, '--hermetic', '--json'], {
      cwd: REPO,
      encoding: 'utf8',
    })
    const result = JSON.parse(stdout)
    expect(result.ok).toBe(true)
    expect(result.mode).toBe('hermetic')
    expect(result.config).toBe('./saip.yaml')
    expect(result.strategies).toEqual(expect.arrayContaining([
      'engineer-knowledge', 'engineer-behavior', 'engineer-preference',
    ]))
    expect(result.selectors.some((item: any) => item.kind === 'collection' && item.target === 'machine-learning')).toBe(true)
    expect(result.selectors.some((item: any) => item.kind === 'collection' && item.target === 'fractalsynapse-projects')).toBe(true)
    expect(result.selectors.some((item: any) => item.kind === 'wide' && item.target === 'documents')).toBe(true)
    expect(result.selectors.some((item: any) => item.kind === 'wide' && item.target === 'sessions')).toBe(true)
    expect(result.selectors.some((item: any) => item.kind === 'wide' && item.target === 'feedback')).toBe(true)
    expect(result.selectors.some((item: any) => item.kind === 'library' && item.target === 'library:scope-guard-fixture')).toBe(true)
    expect(result.leaks).toEqual([])
    expect(result.errors).toEqual([])
    expect(result.checks.every((check: any) => check.status === 'resolved' && check.evalKeyCount === 0)).toBe(true)
    // The fixture deliberately fabricates evaluation-role knowledge/session/feedback members and
    // training collections that contain them; an empty or leaky fixture would not prove the invariant.
    expect(result.hermeticFixture.fabricatedEvaluationCollections).toEqual(expect.arrayContaining([
      'scope-guard-eval-unconfigured', 'scope-guard-eval-sessions', 'scope-guard-eval-feedback',
    ]))
    expect(result.evaluation.collections).toEqual(expect.arrayContaining([
      'engineer-knowledge-eval', 'scope-guard-eval-sessions', 'scope-guard-eval-feedback',
    ]))
  })
})
