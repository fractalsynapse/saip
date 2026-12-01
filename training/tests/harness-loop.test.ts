/**
 * The §D loop script as a program (#255), without needing a GPU.
 *
 * The full iteration cannot run in a unit test: it starts vLLM, runs two harness sessions and trains for
 * minutes on real hardware, and §D explicitly reserves that for operator-observed validation. What *can*
 * be asserted cheaply — and what was wrong when this file was first written — is the contract the script
 * promises around the run: that it refuses cleanly with a named stage on a machine that cannot do the work,
 * that its cleanup only touches resources it owns, and that the stage/failure taxonomy it advertises is
 * real. A cleanup that swept the maintainer's containers would be the worst possible defect in a tool whose
 * whole job is to leave the machine as it found it.
 */
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkg = join(here, '..')
const script = join(pkg, 'scripts', 'harness-loop.ts')
const tsx = join(pkg, 'node_modules', '.bin', 'tsx')

function run(args: string[], env: Record<string, string> = {}, timeoutMs = 120_000) {
  // The shim is a shebang script; `node <shim>` is a SyntaxError, which cost a full run earlier.
  const r = spawnSync(tsx, [script, ...args], {
    encoding: 'utf8', cwd: pkg, timeout: timeoutMs,
    env: { ...process.env, ...env },
  })
  return { code: r.status ?? -1, out: (r.stdout ?? '') + (r.stderr ?? '') }
}

describe('harness-loop as a program (#255)', () => {
  it('exists and is registered as a package script', () => {
    expect(existsSync(script), 'training/scripts/harness-loop.ts is missing').toBe(true)
    const pkgJson = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'))
    expect(pkgJson.scripts['harness-loop']).toContain('harness-loop.ts')
  })

  it('--plan lists every stage with a failure code and touches nothing', () => {
    const r = run(['--plan'])
    expect(r.code, r.out).toBe(0)
    for (const stage of ['preflight', 'storage', 'engine', 'gateways', 'run1', 'export', 'train', 'promote', 'serve', 'run2', 'report']) {
      expect(r.out, `stage ${stage} is missing from the plan`).toContain(stage)
    }
    // The taxonomy is the point: these are the named paths #255's box asks for.
    for (const code of ['gpu_unavailable', 'storage_unreachable', 'engine_not_ready', 'gateway_not_ready',
      'harness_no_request', 'empty_export', 'dataset_empty', 'job_failed', 'no_promotion', 'adapter_load_refused', 'report_unwritable']) {
      expect(r.out, `failure code ${code} is not advertised`).toContain(code)
    }
    expect(r.out).toMatch(/cleanup: stops only containers prefixed saip-loop-/)
    // Plan mode must be side-effect free. Counting rather than name-matching: a real iteration may be
    // running concurrently (it owns `saip-loop-*` containers legitimately), and an assertion that fails
    // because of unrelated live state is #138's hermeticity rule in a new costume.
    const before = spawnSync('docker', ['ps', '--filter', 'name=saip-loop-', '--format', '{{.Names}}'], { encoding: 'utf8' }).stdout.trim()
    const r2 = run(['--plan'])
    const after = spawnSync('docker', ['ps', '--filter', 'name=saip-loop-', '--format', '{{.Names}}'], { encoding: 'utf8' }).stdout.trim()
    expect(after, 'plan mode created a container').toBe(before)
    expect(r2.code).toBe(0)
  })

  it('a failing stage reports a code, a stage and evidence — not a bare exit', { timeout: 120_000 }, () => {
    /**
     * The first version of this script died with `storage_unreachable: stand-in exited 1` and nothing else,
     * which is precisely the failure #258 was raised about. A run must hand the operator the reason without
     * re-executing the command by hand.
     */
    // An image that cannot exist makes preflight fail in seconds. Pointing every port at 1 instead would
    // also fail — but only after vLLM had been started and waited on for minutes, which turns a unit test
    // into a 400-second suite member (that is exactly what happened first). The override exists for this.
    const r = run([], { SAIP_LOOP_VLLM_IMAGE: 'saip-no-such-image:0.0.0' }, 120_000)
    expect(r.code).not.toBe(0)
    expect(r.out).toMatch(/FAILED preflight · image_missing/)
    expect(r.out).toMatch(/required image absent/)
    // And cleanup ran anyway, which is the property that protects the machine.
    expect(r.out).toMatch(/cleanup: (saip-loop-.*|nothing to stop)/)
  })

  it('the report writer distinguishes a truthful transcript from a misreporting one (#255)', () => {
    /**
     * §D's demo asked for "whether the answer measurably improved". The script's honest instrument is
     * truthfulness: the task demands an exact count, so the reported number can be compared with the same
     * command run directly. When a real session reported "16 passed and 1 failed" against an actual 17/0,
     * the report had to say so rather than narrate an improvement.
     */
    const src = readFileSync(script, 'utf8')
    expect(src).toContain('Matches reality')
    expect(src).toContain('reported something the tool output did not contain')
    // The claim is bounded in the generated text, not left to the reader.
    expect(src).toContain('No behavioural improvement is claimed')
  })

  it('cleanup cannot reach containers it did not create', () => {
    const src = readFileSync(script, 'utf8')
    // Only tracked names are removed; no blanket prune or project-wide down.
    expect(src).toMatch(/for \(const c of createdContainers\)/)
    expect(src).not.toMatch(/docker.*prune/)
    expect(src).not.toMatch(/compose.*down/)
    expect(src).not.toMatch(/docker[\s\S]{0,40}stop[\s\S]{0,40}-a\b/)
    // And the volume (which holds the operator's session history) is only touched on an explicit opt-in.
    expect(src).toMatch(/SAIP_LOOP_RESET_VOLUME === '1'/)
  })
})
