/**
 * The quality gate (#334).
 *
 * `docs/goals/2026-11-25-close-the-loop-end-state.md` is marked 14/14 complete, yet its End state sentence —
 * "The same task, run again in dsh, is **measurably better**" — has no acceptance box anywhere in the file.
 * Every §D report says `truthful: true/true`, which only means the output matched the requested FORMAT. No
 * artifact on this machine has ever compared a promoted adapter against its predecessor.
 *
 * These tests are written before the implementation exists, at the boundary that matters: the comparison
 * function, and the program's own `--help`. The strongest case is the first one — two identical answers must
 * NOT be reported as an improvement, because a gate that can be satisfied by a no-op is worse than no gate.
 */
import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const here = dirname(fileURLToPath(import.meta.url))
const pkg = join(here, '..')
const script = join(pkg, 'scripts', 'quality-gate.ts')
const tsx = join(pkg, 'node_modules', '.bin', 'tsx')

type Turn = { prompt: string; baseline: string; candidate: string }
type Ask = (model: string, prompt: string) => Promise<{ text: string; model: string }>
type Score = (prompt: string, text: string) => Promise<number>

const harness = async (turns: Turn[], ask: Ask, score: Score, threshold = 1) => {
  const mod: any = await import(script)
  return mod.evaluateComparison({
    turns, ask, score,
    baselineModel: 'coding@000001', candidateModel: 'coding@000002',
    threshold,
  })
}

describe('compare two pinned versions on identical prompts (#334)', () => {
  const turns: Turn[] = [
    { prompt: 'p1', baseline: 'b1', candidate: 'c1' },
    { prompt: 'p2', baseline: 'b2', candidate: 'c2' },
  ]
  /** ask() that always reports the model it was given, as the gateway does. */
  const honestAsk = (pick: (m: string, p: string) => string): Ask =>
    async (model, prompt) => ({ text: pick(model, prompt), model })

  it('refuses to call identical answers an improvement', async () => {
    // Same text both sides; approvals identical. A gate that reports `improved` here is decorative.
    const res = await harness(
      turns,
      honestAsk(() => 'IDENTICAL ANSWER'),
      async () => 3,
    )
    expect(res.verdict, `identical answers produced verdict=${res.verdict}`).not.toBe('improved')
    expect(res.mean_delta).toBeCloseTo(0, 6)
  })

  it('reports improved when every prompt gains at least the threshold', async () => {
    const res = await harness(
      turns,
      honestAsk((m) => (m.includes('000002') ? 'better' : 'worse')),
      async (_p, text) => (text === 'better' ? 4 : 1),
    )
    expect(res.verdict).toBe('improved')
    expect(res.mean_delta).toBeCloseTo(3, 6)
    expect(res.wins).toBe(2)
    expect(res.rows.length).toBe(2)
  })

  it('reports regressed rather than hiding a negative delta', async () => {
    const res = await harness(
      turns,
      honestAsk((m) => (m.includes('000002') ? 'worse' : 'better')),
      async (_p, text) => (text === 'better' ? 4 : 1),
    )
    expect(res.verdict).toBe('regressed')
    expect(res.mean_delta).toBeLessThan(0)
  })

  it('aborts on an attribution mismatch instead of comparing a build with itself (#314)', async () => {
    // The gateway answers with a DIFFERENT model than requested — exactly the stale-build case #314 was
    // filed for. Silently continuing would compare baseline against baseline and report a verdict.
    const ask: Ask = async (_model, prompt) => ({ text: `answer:${prompt}`, model: 'coding@000001' })
    await expect(harness(turns, ask, async () => 2)).rejects.toThrow(/attribution_failed/)
  })

  it('forces insufficient_evidence when any prompt is unscored, naming it', async () => {
    let n = 0
    const res = await harness(turns, honestAsk((m) => m), async () => {
      n += 1
      if (n === 3) throw new Error('systemone refused: schema parse failed')
      return 2
    })
    expect(res.verdict).toBe('insufficient_evidence')
    expect(res.unscored.length, 'the failed prompt was not recorded').toBeGreaterThan(0)
    // A partial average must never masquerade as a result.
    expect(res.mean_delta, 'a partial comparison produced a number anyway').toBeNull()
  })

  it('records per-prompt rows with hashes, never full text only', async () => {
    const res = await harness(turns, honestAsk((m) => m), async () => 1)
    expect(res.rows[0].prompt_sha).toMatch(/^[0-9a-f]{16,64}$/)
    expect(res.rows[0].baseline_model).toBe('coding@000001')
    expect(res.rows[0].candidate_model).toBe('coding@000002')
    expect(res.rows[0].delta).toBeTypeOf('number')
  })

  it('is deterministic: the same inputs give the same digest', async () => {
    const run = () => harness(turns, honestAsk((m) => m + ':x'), async (_p, t) => (t.endsWith('2') ? 3 : 1))
    const a = await run()
    const b = await run()
    expect(a.digest).toBe(b.digest)
    expect(a.rows).toEqual(b.rows)
  })
})

describe('the gate runs as a program (#334)', () => {
  it('exists and documents its configuration', () => {
    expect(existsSync(script), 'scripts/quality-gate.ts is missing').toBe(true)
    const r = spawnSync(tsx, [script, '--help'], { encoding: 'utf8', timeout: 120_000, cwd: pkg })
    const out = `${r.stdout}${r.stderr}`
    expect(r.status, out.slice(-400)).toBe(0)
    for (const v of ['SAIP_QG_ADAPTER', 'SAIP_QG_BASELINE', 'SAIP_QG_CANDIDATE', 'SAIP_QG_THRESHOLD', 'SAIP_QG_PROMPTS']) {
      expect(out, `--help omits ${v}`).toContain(v)
    }
  })

  it('refuses to run without the two versions it is comparing', () => {
    const r = spawnSync(tsx, [script], {
      encoding: 'utf8', timeout: 120_000, cwd: pkg,
      env: { ...process.env, SAIP_QG_ADAPTER: 'coding', SAIP_QG_BASELINE: '', SAIP_QG_CANDIDATE: '' },
    })
    const out = `${r.stdout}${r.stderr}`
    expect(r.status, 'a missing version was accepted').not.toBe(0)
    expect(out).toMatch(/baseline|candidate/)
  })
})

/**
 * The scorer's response shape is a contract, and I got it wrong against the live gateway.
 *
 * First real run returned `{"object":"systemone.completion","output":{"approval":0,"reason":"…"}}` and my
 * parser looked for `content`, so all five prompts were recorded as unscored. The gate degraded honestly
 * (`insufficient_evidence`), but it should have produced a delta. Pinned here so a shape change is a test
 * failure rather than a silently empty artifact.
 */
describe('the scorer response shape is parsed (#334)', () => {
  it('accepts an `output` object, a JSON string in `content`, and rejects neither', async () => {
    const mod: any = await import(script)  // the same absolute path the other cases load
    const parse = mod.parseApproval
    expect(typeof parse, 'parseApproval must be exported for the contract to be testable').toBe('function')
    expect(parse({ output: { approval: 3, reason: 'ok' } })).toBe(3)
    expect(parse({ output: '{"approval":-4,"reason":"ignored the ask"}' })).toBe(-4)
    expect(parse({ content: { approval: 1 } })).toBe(1)
    expect(() => parse({ content: 'not json at all' })).toThrow()
    expect(() => parse({})).toThrow()
    // Out-of-scale values are clamped, not passed through: the scale is part of the contract (#299).
    expect(parse({ output: { approval: 99 } })).toBe(5)
  })
})
