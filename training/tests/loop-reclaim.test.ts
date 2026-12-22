/**
 * #318 — the reclaim sweep must be evidence-based, because a sweep that guesses destroys a LIVE run.
 *
 * The incident: several harness-loop invocations were launched in one round, and the startup sweep —
 * `docker ps -aq --filter name=saip-loop-` followed by unconditional `rm -f` — let a second run delete
 * the first run's engine. Three objective items were measured under mutual destruction before the lock
 * landed; the lock alone is one file, and `kill -0` cannot be trusted across PID namespaces, so the
 * containers themselves must carry ownership evidence.
 *
 * These tests spawn the REAL script against a shim `docker` on PATH (the loop-e2e technique): the shim
 * scripts `ps`/`inspect`/`logs`, records every `rm` invocation, and fails everything else so the run
 * exits fast at `image_missing` — which is itself the proof that the sweep stage was passed.
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { transpileModule, ModuleKind, ScriptTarget } from 'typescript'
import { takeEphemeralPort } from './helpers/ephemeral-port.js'

const here = dirname(fileURLToPath(import.meta.url))
const pkg = join(here, '..')
const repo = join(pkg, '..')
const script = join(pkg, 'scripts', 'harness-loop.ts')
// #413: transpile the REAL script ONCE (beforeAll) and run it as a plain node program per test.
// Spawning tsx per test put compiler startup inside the 5 s timed path; under parallel-worker CPU
// contention two tsx spawns blew the timeout (the captured full-suite flake). node startup is
// ~40 ms and the script's own work is unchanged — same source, transpiled not rewritten, run from
// training/scripts so import.meta.dirname still resolves the repo. The temp file is removed in
// afterAll. This is the same "test the built program" stance boot/serve-program take.
const compiled = join(pkg, 'scripts', '.reclaim-under-test.mjs')
const helperModules = [
  { source: join(pkg, 'scripts', 'lib', 'harness-loop-resources.ts'), compiled: join(pkg, 'scripts', 'lib', '.reclaim-harness-loop-resources.mjs'), specifier: './lib/harness-loop-resources.js' },
  { source: join(pkg, 'scripts', 'lib', 'harness-loop-honesty.ts'), compiled: join(pkg, 'scripts', 'lib', '.reclaim-harness-loop-honesty.mjs'), specifier: './lib/harness-loop-honesty.js' },
]

beforeAll(() => {
  // #474/#475/#479 added pure helper modules; transpile them too so the plain-node harness still
  // resolves its relative imports without tsx.
  let out = transpileModule(readFileSync(script, 'utf8'), {
    compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 },
  }).outputText
  for (const helper of helperModules) {
    out = out.replaceAll(helper.specifier, helper.specifier.replace(/\.js$/, '').split('/').at(-1)!.replace(/^/, './lib/.reclaim-') + '.mjs')
    const helperOut = transpileModule(readFileSync(helper.source, 'utf8'), {
      compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 },
    }).outputText
    writeFileSync(helper.compiled, helperOut)
  }
  writeFileSync(compiled, out)
})
afterAll(() => {
  for (const f of [compiled, ...helperModules.map((helper) => helper.compiled)]) {
    try { rmSync(f, { force: true }) } catch { /* absent is fine */ }
  }
})



const SHIM = `#!/usr/bin/env bash
case "$1" in
  ps)
    for a in "$@"; do case "$a" in label=*) exit 0;; esac; done
    cat "$SHIM_PS" 2>/dev/null || true
    ;;
  inspect)
    cat "$SHIM_INSPECT_DIR/$2.json" 2>/dev/null || exit 1
    ;;
  rm)
    printf '%s\\n' "$*" >> "$SHIM_RM_LOG"
    ;;
  logs)
    echo "shim logs for $*"
    ;;
  *)
    exit 1
    ;;
esac
exit 0
`

let dir: string
let env: Record<string, string>

function inspectFixture(id: string, f: { running: boolean; startedAgoMs: number; owner?: string; ports?: string[] }) {
  writeFileSync(join(dir, 'inspect', `${id}.json`), JSON.stringify([{
    Id: id,
    Name: `/saip-loop-vllm-${id}`,
    State: {
      Running: f.running,
      StartedAt: new Date(Date.now() - f.startedAgoMs).toISOString(),
      FinishedAt: f.running ? '0001-01-01T00:00:00Z' : new Date().toISOString(),
    },
    Config: { Labels: f.owner ? { 'saip.loop.owner': f.owner } : {} },
    HostConfig: { PortBindings: Object.fromEntries((f.ports ?? []).map((p) => [`${p}/tcp`, [{ HostPort: p }]])) },
  }]))
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'saip-reclaim-'))
  mkdirSync(join(dir, 'inspect'), { recursive: true })
  mkdirSync(join(dir, 'bin'), { recursive: true })
  writeFileSync(join(dir, 'bin', 'docker'), SHIM)
  chmodSync(join(dir, 'bin', 'docker'), 0o755)
  writeFileSync(join(dir, 'ps'), '')
  writeFileSync(join(dir, 'rm.log'), '')
  // Ephemeral ports per test (#413): the kernel assigns free ports, so parallel workers cannot
  // collide (the pid-derived ranges overlapped loop-script's). A private profile copy carries the
  // SAME web port so the consistency check passes; the repo profile bakes 8711 where a live stack
  // gateway would make preflight abort on port_conflict before reaching the sweep this suite pins.
  const webPort = await takeEphemeralPort()
  const enginePort = await takeEphemeralPort()
  const trainPort = await takeEphemeralPort()
  writeFileSync(join(dir, 'profile.yml'), `baseURL: http://host.docker.internal:${webPort}/v1\n`)
  env = {
    ...process.env as Record<string, string>,
    PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
    SAIP_LOOP_LOCK: join(dir, 'loop.lock'),
    SAIP_LOOP_WEB_PORT: String(webPort),
    SAIP_LOOP_PROFILE_PATH: join(dir, 'profile.yml'),
    SAIP_LOOP_ENGINE_PORT: String(enginePort),
    SAIP_LOOP_TRAIN_PORT: String(trainPort),
    SAIP_LOOP_STORAGE_URL: '',
    SHIM_PS: join(dir, 'ps'),
    SHIM_INSPECT_DIR: join(dir, 'inspect'),
    SHIM_RM_LOG: join(dir, 'rm.log'),
  }
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  // The script under test preserves reclaimed logs into the REAL repo's var/loop-evidence/reclaimed/
  // (no env seam redirects it) — remove this test's fixture ids so runs don't litter evidence dirs.
  const reclaimed = join(repo, 'var', 'loop-evidence', 'reclaimed')
  for (const id of ['aaa111', 'bbb222', 'ccc333', 'ddd444', 'eee555', 'fff666']) {
    try { rmSync(join(reclaimed, `${id}.log`), { force: true }) } catch { /* absent is fine */ }
  }
})

function run(extra: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [compiled], { encoding: 'utf8', timeout: 240_000, env: { ...env, ...extra }, cwd: repo })
  return { out: r.stderr + r.stdout, status: r.status, rmLog: readFileSync(join(dir, 'rm.log'), 'utf8') }
}

describe('the reclaim sweep is evidence-based (#318)', () => {
  it('never touches a RUNNING container that does not bind this run\'s ports, and says what it kept', () => {
    writeFileSync(join(dir, 'ps'), 'aaa111\n')
    inspectFixture('aaa111', { running: true, startedAgoMs: 60_000, owner: `${process.pid}-oldrun`, ports: ['9999'] })
    const r = run()
    expect(r.rmLog, 'a running container was destroyed').toBe('')
    expect(r.out, 'the sweep passed but the run died elsewhere').toContain('image_missing')
    expect(r.out, 'the kept container was not named').toContain('aaa111')
  })

  it('refuses already_running when a RUNNING container binds this run\'s engine port', () => {
    writeFileSync(join(dir, 'ps'), 'bbb222\n')
    inspectFixture('bbb222', { running: true, startedAgoMs: 60_000, owner: `${process.pid}-oldrun`, ports: [env.SAIP_LOOP_ENGINE_PORT] })
    const r = run()
    expect(r.rmLog, 'the running port-holder was destroyed instead of refused').toBe('')
    expect(r.out).toContain('already_running')
    expect(r.out).toContain('bbb222')
  })

  it('reclaims an exited, stale, owner-dead orphan — with its log preserved first', () => {
    writeFileSync(join(dir, 'ps'), 'ccc333\n')
    inspectFixture('ccc333', { running: false, startedAgoMs: 3 * 3_600_000, owner: '4242424-deadrun' })
    const r = run()
    expect(r.rmLog).toContain('ccc333')
    expect(r.out).toContain('image_missing') // sweep passed, run continued
    const preserved = join(repo, 'var', 'loop-evidence', 'reclaimed')
    expect(readdirSync(preserved).some((f) => f.includes('ccc333')), 'the reclaimed log was not preserved (#348)').toBe(true)
  })

  it('does NOT reclaim an exited container that started recently — it may be a live run\'s sleep phase', () => {
    writeFileSync(join(dir, 'ps'), 'ddd444\n')
    inspectFixture('ddd444', { running: false, startedAgoMs: 10 * 60_000, owner: '4242424-sleeping' })
    const r = run()
    expect(r.rmLog, 'a fresh exited container was destroyed — a live run in its sleep phase just lost its engine').toBe('')
    expect(r.out).toContain('image_missing')
  })

  it('does NOT reclaim an exited stale container whose owner pid is alive', () => {
    writeFileSync(join(dir, 'ps'), 'eee555\n')
    inspectFixture('eee555', { running: false, startedAgoMs: 3 * 3_600_000, owner: `${process.pid}-liverun` })
    const r = run()
    expect(r.rmLog, 'a container with a live owner was destroyed').toBe('')
    expect(r.out).toContain('image_missing')
  })

  it('SAIP_LOOP_FORCE=1 reclaims regardless of evidence — the documented escape hatch', () => {
    writeFileSync(join(dir, 'ps'), 'fff666\n')
    inspectFixture('fff666', { running: true, startedAgoMs: 60_000, owner: `${process.pid}-oldrun`, ports: ['9999'] })
    const r = run({ SAIP_LOOP_FORCE: '1' })
    expect(r.rmLog, 'FORCE did not reclaim').toContain('fff666')
    expect(r.out).toContain('image_missing')
  })

  it('a fresh lock held by a live pid refuses; SAIP_LOOP_FORCE=1 passes it', () => {
    writeFileSync(join(dir, 'ps'), '')
    writeFileSync(env.SAIP_LOOP_LOCK, String(process.pid))
    const refused = run()
    expect(refused.out).toContain('already_running')
    const forced = run({ SAIP_LOOP_FORCE: '1' })
    expect(forced.out, 'FORCE did not get past a live lock').toContain('image_missing')
  })
})
