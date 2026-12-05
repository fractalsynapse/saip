/**
 * Boot the training gateway as a program (#218).
 *
 * These are the process-level assertions: built entry point, real socket, real exit status. The
 * library-level tests in `learning-api.test.ts` compose `createApp()` in-process and pass `app.request`
 * — which is exactly why a gateway that never bound a socket could be "fully tested".
 *
 * Each case gets its OWN spawned process, on its own port, stopped in `afterEach`. The first version
 * shared one module-level `child` and one `exitedEarly` across cases: a case that needed
 * `dev_mode: true` reused whichever process an earlier case had started, and an exit recorded by one
 * case failed another. Locally the ordering hid it; on CI it produced `expected 401 to be 422` and
 * "the gateway exited while it should be serving" — a harness whose assertions depend on test order is
 * not a harness.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'

const pkgRoot = join(import.meta.dirname, '..')
const repoRoot = join(pkgRoot, '..')
const entry = join(pkgRoot, 'dist', 'index.js')
const tmp = () => mkdtempSync(join(tmpdir(), 'saip-tboot-'))

// A dedicated band: boot-program.test.ts runs in the same vitest pool and
// previously both files drew from overlapping random ranges, so a collision looked like
// "gateway never bound". Sequential within the file, disjoint across files.
let portSeq = 8810
function nextPort(): number { return portSeq++ }

type Probe = { code: number | null; out: string; exited: boolean }

/** Run the built gateway with an explicit environment; stop it when `until` matches or after `ms`. */
function runWith(env: Record<string, string>, until?: (out: string) => boolean, ms = 20_000): Promise<Probe> {
  return new Promise((resolve) => {
    const child: ChildProcess = spawn(process.execPath, [entry], {
      cwd: repoRoot,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
    })
    let out = ''
    let exited: boolean
    const settle = (): void => { if (until?.(out)) child.kill('SIGTERM') }
    child.stdout?.on('data', (c) => { out += c; settle() })
    child.stderr?.on('data', (c) => { out += c; settle() })
    const timer = setTimeout(() => child.kill('SIGKILL'), ms)
    child.on('exit', (code) => {
      clearTimeout(timer)
      exited = true
      resolve({ code, out, exited })
    })
    // Keep a handle so the case can assert the process is still alive before stopping it.
    live.push(child)
    void exited
  })
}

let live: ChildProcess[] = []
afterEach(async () => {
  for (const c of live) c.kill('SIGKILL')
  live = []
  await new Promise((r) => setTimeout(r, 120))
})

function baseEnv(over: Record<string, string> = {}): Record<string, string> {
  return {
    SAIP_CONFIG: join(repoRoot, 'saip.yaml'),
    SAIP_ENV_FILE: join(tmp(), 'missing.env'),
    SAIP_SECRETS_FILE: join(tmp(), 'secrets.enc.json'),
    SAIP_TRAINING_PORT: String(nextPort()),
    ...over,
  }
}

/** A copy of the committed config with dev auth, for cases that must get past the bearer guard. */
function devConfig(): string {
  const p = join(tmp(), 'saip.yaml')
  writeFileSync(p, readFileSync(join(repoRoot, 'saip.yaml'), 'utf8').replace('dev_mode: false', 'dev_mode: true'))
  return p
}

async function listening(port: number, ms = 12_000): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`)
      if (res.status < 500) return true
    } catch { /* not bound yet */ }
    await new Promise((r) => setTimeout(r, 120))
  }
  return false
}

describe('saip training: storage is fail-closed at this root too', () => {
  it('refuses to boot without a bucket, exit 2, naming SAIP_R2_BUCKET', async () => {
    const r = await runWith(baseEnv({ SAIP_STORAGE: '' }))
    expect(r.code).toBe(2)
    expect(r.out).toMatch(/SAIP_R2_BUCKET/)
    expect(r.out).not.toMatch(/at .*node_modules/)
    expect(r.out).not.toMatch(/Listening|starting/i)
  })

  it('names the R2 provider at boot and echoes no credential', async () => {
    const r = await runWith(baseEnv({
      SAIP_R2_BUCKET: 'loop-bucket',
      SAIP_R2_ENDPOINT: 'http://127.0.0.1:1',
      SAIP_R2_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
      SAIP_R2_SECRET_ACCESS_KEY: 'super-secret-value-should-never-print',
    }), (out) => out.includes('storage: R2StorageProvider'))
    expect(r.out).toMatch(/storage: R2StorageProvider/)
    expect(r.out).not.toContain('super-secret-value-should-never-print')
    expect(r.out).not.toContain('AKIAIOSFODNN7EXAMPLE')
    expect(r.out).not.toMatch(/EXPLICIT MEMORY/)
  })

  it('boots on the named memory opt-in and says job records will not survive', async () => {
    const r = await runWith(baseEnv({ SAIP_STORAGE: 'memory' }), (out) => out.includes('job records die at restart'))
    expect(r.out).toMatch(/EXPLICIT MEMORY — job records die at restart/)
  })

  it('refuses to start when jobs/ cannot be reconciled', async () => {
    const r = await runWith(baseEnv({
      SAIP_R2_BUCKET: 'loop-bucket',
      SAIP_R2_ENDPOINT: 'http://127.0.0.1:1',
      SAIP_R2_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
      SAIP_R2_SECRET_ACCESS_KEY: 'shhh',
    }))
    expect(r.code).toBe(2)
    expect(r.out).toMatch(/refusing to start/)
    expect(r.out).toMatch(/jobs\/ must be reconciled/)
  })
})

describe('saip training: serves the Learning API as a program', () => {
  it('binds the configured port and answers /health, then stays up', async () => {
    const port = nextPort()
    const child = spawn(process.execPath, [entry], {
      cwd: repoRoot,
      env: baseEnv({ SAIP_STORAGE: 'memory', SAIP_TRAINING_PORT: String(port), SAIP_CONFIG: devConfig() }),
    })
    live.push(child)
    let out = ''
    child.stdout?.on('data', (c) => { out += c })
    child.stderr?.on('data', (c) => { out += c })
    let exitedEarly: number | null = null
    child.on('exit', (code) => { exitedEarly = code })

    if (!await listening(port)) {
      // Distinct failure message: "never bound" is the #218 defect, "slow" is a harness problem.
      throw new Error(`gateway never bound :${port}. output:\n${out}`)
    }
    expect(exitedEarly, 'process exited before serving').toBeNull()

    const health = await fetch(`http://127.0.0.1:${port}/health`)
    expect(health.status).toBe(200)

    const strategies = await (await fetch(`http://127.0.0.1:${port}/v1/learning/strategies`)).json()
    expect(strategies.strategies).toContain('corrective_sft')

    // Queueing over a real socket against an empty store: the scope gate refuses, with a record.
    const created = await fetch(`http://127.0.0.1:${port}/v1/learning/jobs`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ adapter: 'coding' }),
    })
    expect(created.status).toBe(422)
    const refusal = await created.json()
    expect(refusal.error.code).toBe('empty_scope')
    const read = await fetch(`http://127.0.0.1:${port}/v1/learning/jobs/${refusal.job.id}`)
    expect(read.status).toBe(200)
    expect((await read.json()).status).toBe('failed')

    await new Promise((r) => setTimeout(r, 600))
    expect(exitedEarly, 'a serving gateway must not exit on its own').toBeNull()
  })

  it('rejects anonymous job reads over the wire with the committed config', async () => {
    const port = nextPort()
    const child = spawn(process.execPath, [entry], {
      cwd: repoRoot,
      env: baseEnv({ SAIP_STORAGE: 'memory', SAIP_TRAINING_PORT: String(port) }),
    })
    live.push(child)
    if (!await listening(port)) throw new Error(`gateway never bound :${port} with the committed config`)
    expect((await fetch(`http://127.0.0.1:${port}/v1/learning/jobs`)).status).toBe(401)
    expect((await fetch(`http://127.0.0.1:${port}/v1/learning/jobs/anything`)).status).toBe(401)
  })
})

describe('built artifact is what these tests exercise', () => {
  it('dist exists and is newer than the sources it claims to contain', () => {
    expect(existsSync(entry), `${entry} missing — run pnpm -r build before pnpm -r test`).toBe(true)
    const stale = ['src/index.ts', 'src/plugins/server.ts', 'src/plugins/learning-api.ts', 'src/plugins/axolotl-runner.ts']
      .map((f) => join(pkgRoot, f))
      .filter((f) => existsSync(f) && statSync(f).mtimeMs > statSync(entry).mtimeMs)
    if (stale.length) throw new Error(`dist/ is older than ${stale.map((f) => basename(f)).join(', ')} — rebuild before testing the program`)
  })
})
