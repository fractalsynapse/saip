/**
 * The §D loop is a program the operator runs, so it is tested as one (#317).
 *
 * This exists because of a specific failure: `training/tsconfig.json` includes only the src tree, which means
 * `scripts/harness-loop.ts` — the file that drives every §D run — was **never typechecked or parsed by any
 * check in the repo**. Two separate rounds of broken runs came from that:
 *
 * 1. A scripted edit deleted an `if` header and left its body orphaned. Braces still balanced, so nothing
 *    complained; the run failed with a misleading `engine_not_ready … No such container`, and several §D
 *    attempts went into chasing a concurrency theory (#318) before I read the file and found my own mangled
 *    `main()`.
 * 2. Text I added inside a template literal contained backticks, which terminated the literal. Nothing
 *    caught it statically; the script died at load with a transform error.
 *
 * So this case does three things a build check could not: it **parses the real file by running it**, asserts
 * the stage list includes the stages the code can actually report, and proves `--plan` has no side effects —
 * the mode an operator reaches for to learn what a run would touch.
 *
 * It needs no docker, GPU or network: `--plan` returns before preflight.
 */
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

const repo = join(__dirname, '..', '..')
const pkg = join(repo, 'training')
const script = join(pkg, 'scripts', 'harness-loop.ts')
const tsx = join(pkg, 'node_modules', '.bin', 'tsx')

function plan(strategy?: string) {
  return spawnSync(tsx, [script, '--plan'], {
    encoding: 'utf8',
    env: { ...process.env, ...(strategy ? { SAIP_LOOP_STRATEGY: strategy } : {}) },
    timeout: 120_000,
  })
}

describe('harness-loop runs as a program', () => {
  it('parses and prints the stage list', () => {
    expect(existsSync(tsx), 'tsx not installed; the loop cannot be run either').toBe(true)
    const r = plan('knowledge_embedding')
    // A syntax or transform error exits non-zero with an esbuild trace — the failure that shipped twice.
    expect(r.status, `${r.stderr.slice(-500)}\n${r.stdout.slice(-300)}`).toBe(0)
    expect(r.stdout).toContain('harness-loop stages and their failure codes')
  })

  it('lists every stage the code can report, including knowledge', () => {
    const out = plan().stdout
    for (const stage of ['preflight', 'storage', 'engine', 'gateways', 'run1', 'export', 'knowledge', 'train', 'promote', 'serve', 'report']) {
      expect(out, `--plan omits the ${stage} stage, so operators cannot see its failure codes`).toContain(stage)
    }
    expect(out).toContain('seed_missing')
  })

  it('is side-effect free in plan mode', () => {
    const lock = join(repo, 'var', 'loop.lock')
    const existed = existsSync(lock)
    const before = existed ? statSync(lock).mtimeMs : 0
    try {
      const r = plan()
      expect(r.status).toBe(0)
      // Plan mode must not take the lock, bind ports, or write the generated config.
      if (!existed) expect(existsSync(lock), '--plan created the run lock').toBe(false)
      else expect(statSync(lock).mtimeMs).toBe(before)
      expect(existsSync('/tmp/saip-loop-config.yaml'), '--plan wrote the generated gateway config').toBe(false)
    } finally {
      if (!existed && existsSync(lock)) rmSync(lock, { force: true })
    }
  })
})

/**
 * The static gap that let both failures through. Asserted as a test rather than left as a note, because the
 * remedy is a file in the repo and a silently deleted file would restore the gap.
 */
describe('the loop script is typechecked', () => {
  it('tsconfig.scripts.json covers what tsconfig.json excludes', () => {
    const scriptsCfg = join(pkg, 'tsconfig.scripts.json')
    expect(existsSync(scriptsCfg),
      'the loop is not typechecked by the build: tsconfig.json includes only the src tree').toBe(true)
    const cfg = JSON.parse(readFileSync(scriptsCfg, 'utf8'))
    expect(cfg.include).toContain('scripts/harness-loop.ts')
    const r = spawnSync(join(pkg, 'node_modules', '.bin', 'tsc'), ['-p', scriptsCfg], { encoding: 'utf8', timeout: 300_000 })
    expect(r.status, `harness-loop.ts no longer typechecks:\n${r.stdout.slice(0, 800)}`).toBe(0)
  })
})
