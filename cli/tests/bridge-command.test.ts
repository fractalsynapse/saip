/**
 * The bridge as a *program* (#252).
 *
 * AGENTS.md: "Anything users run as a program must be tested as a program: the built/installed entry
 * path, observed output and exit status." A green library import proves `bridgeDshSession` maps events;
 * it does not prove `saip bridge dsh …` is reachable, that its flags parse, that a missing zstd binary
 * produces an exit code instead of a stack trace, or that the credential rule is enforced at the boundary
 * a human actually stands at. This file runs the built entry point through the pty/piped helpers the rest
 * of the CLI suite uses.
 */
import { describe, it, expect, beforeAll } from 'vitest'
import { existsSync, writeFileSync, mkdirSync, readFileSync, mkdtempSync, unlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'

/** Runs the assembled program — the #76 rule, following config-init.test.ts's convention. */
function piped(args: string[], env: Record<string, string>, cwd: string) {
  // Hard timeout: a child that cannot reach its endpoint must not be able to hold the suite open.
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', cwd, env, timeout: 25_000 })
  return { code: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

const here = dirname(fileURLToPath(import.meta.url))
const BIN = join(here, '..', 'dist', 'bin.js')
const FIXTURE = join(here, '..', 'fixtures', 'dsh-session.jsonl')
const REPO_CONFIG = fileURLToPath(new URL('../../saip.yaml', import.meta.url))

// Skipped when the program has not been assembled, matching config-init.test.ts's `built` gate.
const built = existsSync(BIN)
beforeAll(() => { if (!built) console.log('bridge program tests skipped: dist entry not built') })
const t = built ? it : it.skip

function workspace(overrides: Record<string, string> = {}) {
  const dir = join(tmpdir(), `saip-bridge-${Math.random().toString(36).slice(2, 8)}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'saip.yaml'), readFileSync(REPO_CONFIG, 'utf8'))
  return {
    dir,
    env: { ...process.env, SAIP_CONFIG: join(dir, 'saip.yaml'), DSH_HOME: join(dir, 'no-such-dsh'), ...overrides },
  }
}

describe('saip bridge dsh runs as a program (#252)', () => {
  t('is listed in --help, so the capability is discoverable', () => {
    const w = workspace()
    const r = piped(['--help'], w.env, w.dir)
    expect(r.stdout).toContain('bridge')
  })

  t('--dry-run parses the archive and posts nothing', () => {
    const w = workspace()
    const r = piped(['bridge', 'dsh', FIXTURE, 'coding', '--dry-run', '--url', 'http://127.0.0.1:1/'], w.env, w.dir)
    expect(r.code, r.stdout + r.stderr).toBe(0)
    // The count proves it actually parsed; a message-less success would be the #239 shape again.
    expect(r.stdout + r.stderr).toMatch(/would export 5 messages/)
    expect(r.stdout + r.stderr).toMatch(/decoded via plain JSONL/)
  })

  t('--json emits one parseable object and nothing else on stdout', () => {
    const w = workspace()
    const r = piped(['bridge', 'dsh', FIXTURE, 'coding', '--dry-run', '--json', '--url', 'http://127.0.0.1:1/'], w.env, w.dir)
    expect(r.code, r.stderr).toBe(0)
    const line = r.stdout.trim().split('\n').at(-1)!
    const record = JSON.parse(line)
    // The renderer's contract is a Block (`kind`/`level`/`text` + `data`), not a flat object — asserting
    // the flat shape here would be asserting what I expected rather than what json-mode emits.
    expect(record.kind).toBe('line')
    const parsed = record.data
    // 7 experience events collapse to 5 messages: the tool/call rides on its assistant turn
    // (#239's shape), so a count of 7 would mean the mapping flattened tool activity into prose.
    expect(parsed).toMatchObject({ ok: true, dryRun: true, messages: 5, correctionsSupplied: 0 })
    // Machine mode must not carry diagnostics (#156's defect: prose inside the JSON stream).
    expect(r.stdout.trim().split('\n')).toHaveLength(1)
  })

  t('a missing session reports the searched root and exits non-zero', () => {
    const w = workspace()
    const r = piped(['bridge', 'dsh', 'session-00000000-0000-0000-0000-000000000000'], w.env, w.dir)
    expect(r.code).not.toBe(0)
    const out = r.stdout + r.stderr
    expect(out).toMatch(/no session store at|no session archive matching/)
    // Names the path it looked at, because "not found" without a root is unactionable.
    expect(out).toContain('no-such-dsh')
  })

  t('a zstd archive needs no external binary (#255)', () => {
    // Previously this test asserted the opposite: that a missing `zstd` binary failed with instructions.
    // That PATH dependency was itself the bug — the §D container that *writes* these archives has no zstd
    // binary at all, so the bridge could not read a session on the machine that produces them. The CLI now
    // decodes with Node's own zlib, so a real archive must work with `SAIP_ZSTD_BIN` pointed at nothing.
    const w = workspace()
    const zlib = require('node:zlib') as typeof import('node:zlib')
    const real = join(w.dir, 'session.copy.zst')
    writeFileSync(real, Buffer.concat([
      zlib.zstdCompressSync(Buffer.from('{"type":"session","version":4}\n', 'utf8')),
      zlib.zstdCompressSync(Buffer.from('{"type":"user/message","seq":1,"data":{"id":"u1","content":[{"type":"text","text":"hello"}]}}\n', 'utf8')),
    ]))
    const r = piped(['bridge', 'dsh', real, 'coding', '--dry-run', '--url', 'http://127.0.0.1:1/'],
      { ...w.env, SAIP_ZSTD_BIN: join(w.dir, 'definitely-not-a-real-binary') }, w.dir)
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(r.stdout + r.stderr).toMatch(/would export 1 messages/)
    expect(r.stdout + r.stderr).toContain('node zlib (all frames)')
  })

  t('a file that only claims to be zstd is an error, not an empty export', () => {
    const w = workspace()
    const fake = join(w.dir, 'fake.jsonl.zstd')
    writeFileSync(fake, 'not really zstd')
    const r = piped(['bridge', 'dsh', fake, '--dry-run', '--url', 'http://127.0.0.1:1/'], w.env, w.dir)
    expect(r.code).not.toBe(0)
    const out = r.stdout + r.stderr
    // The honest contract: text without zstd magic IS plain JSONL, so it is parsed as such — and the parse
    // finding no session events must be reported as a refusal, not as a successful "would export 0".
    expect(out).toMatch(/nothing to export|no session events|cannot decode|frame magic/i)
    expect(out).not.toMatch(/would export 0 messages/)
    expect(out).not.toMatch(/at .*node:internal/)
  })

  // A listener run as its OWN process, not inside the test worker: an in-process http server hung this
  // suite for 300s (a keep-alive socket kept `server.close()` from resolving, and vitest's timeout did
  // not cut it). Spawning matches the shape already proven against the real gateway over HTTP.
  async function listener(): Promise<{ port: number; requests: () => Array<{ path: string; auth?: string }>; stop: () => void }> {
    const { spawn } = await import('node:child_process')
    const file = join(tmpdir(), `saip-listener-${Math.random().toString(36).slice(2, 8)}.json`)
    const child = spawn(process.execPath, ['-e', `
      const http = require('http'); const fs = require('fs');
      const log = ${JSON.stringify(file)};
      fs.writeFileSync(log, '[]');
      const s = http.createServer((q, r) => {
        const prev = JSON.parse(fs.readFileSync(log, 'utf8'));
        prev.push({ path: q.url, auth: q.headers.authorization });
        fs.writeFileSync(log, JSON.stringify(prev));
        let b = ''; q.on('data', c => b += c); q.on('end', () => r.end(JSON.stringify({ id: 'sess-listener' })));
      });
      s.listen(0, '127.0.0.1', () => console.log('PORT ' + s.address().port));
      setTimeout(() => process.exit(0), 60000);
    `], { stdio: ['ignore', 'pipe', 'inherit'] })
    const port = await new Promise<number>((resolve, reject) => {
      const to = setTimeout(() => reject(new Error('listener never reported a port')), 10_000)
      child.stdout.on('data', (c) => { const m = /PORT (\d+)/.exec(String(c)); if (m) { clearTimeout(to); resolve(Number(m[1])) } })
      child.on('exit', () => { clearTimeout(to); reject(new Error('listener exited early')) })
    })
    return {
      port,
      requests: () => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return [] } },
      stop: () => { child.kill(); try { unlinkSync(file) } catch { /* gone */ } },
    }
  }

  t('an unresolvable token secret refuses rather than posting anonymously (#225)', async () => {
    // A canary proved this case was decorative when aimed at an unreachable URL: "the request failed" and
    // "no request was made" look identical in the output. So the assertion observes the endpoint.
    const srv = await listener()
    try {
      const w = workspace()
      const r = piped(
        ['bridge', 'dsh', FIXTURE, 'coding', '--token-secret', 'SAIP_BRIDGE_ABSENT', '--url', `http://127.0.0.1:${srv.port}`],
        w.env, w.dir,
      )
      expect(r.code).not.toBe(0)
      const out = r.stdout + r.stderr
      expect(out).toContain('SAIP_BRIDGE_ABSENT')
      expect(out).toMatch(/not resolvable|has not been unlocked/)
      // The assertion that matters: the gateway was never contacted, anonymously or otherwise.
      expect(srv.requests(), 'the bridge posted without a resolvable credential').toEqual([])
    } finally { srv.stop() }
  })

  t('a resolvable token is sent as a bearer credential and never printed', async () => {
    // The positive leg, so the refusal above is a credential rule and not a blanket failure to connect.
    const srv = await listener()
    try {
      const dir = mkdtempSync(join(tmpdir(), 'saip-bridge-tok-'))
      const env = {
        ...process.env,
        SAIP_CONFIG: REPO_CONFIG,
        SAIP_BRIDGE_TOKEN: 'real-token-value',
        SAIP_ENV_FILE: join(dir, 'none.env'),
        SAIP_SECRETS_FILE: join(dir, 'store.json'),
      }
      const r = piped(
        ['bridge', 'dsh', FIXTURE, 'coding', '--token-secret', 'SAIP_BRIDGE_TOKEN', '--url', `http://127.0.0.1:${srv.port}`],
        env as Record<string, string>, dir,
      )
      expect(r.code, r.stdout + r.stderr).toBe(0)
      const seen = srv.requests()
      expect(seen.length, 'no request reached the gateway').toBeGreaterThan(0)
      expect(seen[0].path).toBe('/v1/data/sessions')
      expect(seen[0].auth).toBe('Bearer real-token-value')
      // The value must never appear in the command's own output (#198's rule).
      expect(r.stdout + r.stderr).not.toContain('real-token-value')
    } finally { srv.stop() }
  })

  t('a malformed corrections file names the index and the missing field', () => {
    const w = workspace()
    const bad = join(w.dir, 'corrections.json')
    writeFileSync(bad, JSON.stringify([{ message_id: 'm1', reward: -2 }, { message_id: 'm2' }]))
    const r = piped(['bridge', 'dsh', FIXTURE, 'coding', '--corrections', bad, '--dry-run', '--url', 'http://127.0.0.1:1/'], w.env, w.dir)
    expect(r.code).not.toBe(0)
    expect(r.stdout + r.stderr).toMatch(/corrections\[1\].*numeric reward/)
  })

  t('never accepts a token value where a secret name belongs (usage is discoverable)', () => {
    const w = workspace()
    const r = piped(['bridge', '--help'], w.env, w.dir)
    expect(r.stdout + r.stderr).toMatch(/--token-secret <name>/)
    expect(r.stdout + r.stderr).not.toMatch(/--token </)
  })

/**
 * #329 at the program boundary: the operator (and the §D loop) reads stdout, not the library's return
 * value. A session whose harness run ended in error produced a PARTIAL transcript, and posting it printed
 * the ordinary success line — so training consumed a turn that never finished. The announcement must come
 * from the built program, which is why this uses the same spawned-listener shape as the tests above.
 */

  const erroredFixture = fileURLToPath(new URL('../fixtures/dsh-session-errored.jsonl', import.meta.url))

  it('prints the terminal kind and the engine reason, and carries them in --json', async () => {
    const w = workspace()
    const srv = await listener()
    // Same isolation as the passing case above: an absent env/secrets file plus the token in the
    // environment, so the secret resolves without touching anyone's real store.
    const dir = mkdtempSync(join(tmpdir(), 'saip-bridge-partial-'))
    const env = {
      ...process.env, SAIP_CONFIG: REPO_CONFIG, SAIP_LOOP_TEST_TOKEN: 'partial-token',
      SAIP_ENV_FILE: join(dir, 'none.env'), SAIP_SECRETS_FILE: join(dir, 'store.json'),
    }
    const r = piped(['bridge', 'dsh', erroredFixture, 'coding', '--url', `http://127.0.0.1:${srv.port}`,
      '--token-secret', 'SAIP_LOOP_TEST_TOKEN', '--json'], env as Record<string, string>, dir)
    const out = r.stdout + r.stderr
    expect(r.code, out.slice(-400)).toBe(0)              // export succeeded — the run reports, it does not hide
    expect(out, 'a partial transcript must announce itself').toMatch(/PARTIAL/)
    expect(out).toMatch(/flush on a closed handle/)
    // The machine-readable record carries it too, or a script cannot branch on it.
    const rec = r.stdout.split('\n').filter((l) => l.trim().startsWith('{'))
      .map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) as any[]
    // The --json envelope is { kind, level, text, data } — asserting on top-level keys would fail against
    // the real shape, which is exactly the "documented output shape vs program output" gap AGENTS.md
    // treats as an interface claim.
    const flagged = rec.find((x) => (x.data ?? x).incomplete === true)
    expect(flagged, `no record carried data.incomplete:true; got ${JSON.stringify(rec.map(x => Object.keys(x.data ?? {})))}`).toBeTruthy()
    expect(flagged.data.terminal.kind).toBe('error')
  })


})

/**
 * The documented `--json` payload, checked on the BUILT PROGRAM (#271).
 *
 * The existing `--json` case asserts the record shape of a dry run only as far as `kind`/`data`, so
 * `cli-reference.mdx`'s promise that `--json` carries `counts.skippedTypes` and `assistantIds` was true of
 * the library and false of the program: `bridge.ts` emitted neither on the POST path, and the §D loop
 * printed `counts undefined` for a real 13-message export. That is AGENTS.md's "documented output shape is
 * an interface claim" failure exactly — unit tests green, docs written, nobody ran the thing.
 *
 * Asserted through `--dry-run` because the dry-run path runs the same mapping and the same record builder
 * without needing a listener; a live-POST variant was attempted and blocked on secret-store unlock, so the
 * live shape is covered by the unit suite (`dsh-bridge.test.ts`) while the emitted FIELDS are checked here.
 */
describe('the program emits the documented record (#271)', () => {
  t('carries counts.skippedTypes and assistantIds in --json', () => {
    const w = workspace()
    const r = piped(['bridge', 'dsh', FIXTURE, 'coding', '--dry-run', '--json', '--url', 'http://127.0.0.1:1/'], w.env, w.dir)
    expect(r.code, r.stdout + r.stderr).toBe(0)
    const data = JSON.parse(r.stdout.trim().split('\n').at(-1)!).data
    expect(data.counts, '--json omits counts, contradicting cli-reference.mdx').toBeTruthy()
    expect(data.counts.skippedTypes, 'counts.skippedTypes is documented but never emitted').toBeTruthy()
    expect(data.counts.attempts, 'the attempt count is documented but never emitted').toBeTypeOf('number')
    expect(Array.isArray(data.assistantIds), 'assistantIds is documented but never emitted').toBe(true)
    expect(data.assistantIds.length, 'the fixture has assistant turns; an empty list is the #271 bug').toBeGreaterThan(0)
  })
})

/**
 * #303: the bridge must be able to export into the session a live verdict already referenced.
 *
 * A ↑ clicked inside dsh is written against dsh's own session id before any export exists. If the bridge
 * then mints `sess-YYYYMMDD-NNN`, that verdict is orphaned forever and `corrective_sft` resolves an empty
 * scope — the join the whole #294 design depends on. `--session-id` is the seam.
 */
describe('bridge --session-id joins live verdicts (#303)', () => {
  t('is a declared option, so it is discoverable and validated', () => {
    const w = workspace()
    const r = piped(['bridge', '--help'], w.env, w.dir)
    expect(r.stdout + r.stderr, '--session-id is not documented on the command').toContain('--session-id')
  })

  t('dry-run reports the id it would export into', () => {
    const w = workspace()
    const r = piped(['bridge', 'dsh', FIXTURE, 'coding', '--dry-run', '--session-id', 'sess-dsh-42',
      '--url', 'http://127.0.0.1:1/'], w.env, w.dir)
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(r.stdout + r.stderr).toMatch(/sess-dsh-42/)
  })

  t('rejects an id that would escape the storage key namespace', () => {
    const w = workspace()
    const r = piped(['bridge', 'dsh', FIXTURE, 'coding', '--dry-run', '--session-id', '../escape',
      '--url', 'http://127.0.0.1:1/'], w.env, w.dir)
    expect(r.code).not.toBe(0)
    expect(r.stdout + r.stderr).toMatch(/session-id/)
  })
})

