/**
 * `saip jobs` as a program (#355).
 *
 * The deferral line a VRAM-gated job writes ("needs 12000 MiB free, card reports 2304 MiB") is the answer
 * to "why is nothing training?" — and before this command it was only reachable by curling an
 * authenticated endpoint. AGENTS.md: anything users run as a program is tested as a program — built entry,
 * observed output, exit status — so these tests spawn `dist/bin.js` against a listener child process,
 * the shape bridge-command.test.ts established (an in-process http server once wedged the suite for 300s
 * via a keep-alive socket; a spawned listener cannot).
 */
import { describe, it, expect, beforeAll } from 'vitest'
import { existsSync, writeFileSync, mkdirSync, readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync, spawn } from 'node:child_process'

const here = dirname(fileURLToPath(import.meta.url))
const BIN = join(here, '..', 'dist', 'bin.js')
const REPO_CONFIG = fileURLToPath(new URL('../../saip.yaml', import.meta.url))
const built = existsSync(BIN)
beforeAll(() => { if (!built) console.log('jobs program tests skipped: dist entry not built') })
const t = built ? it : it.skip

const JOBS = [
  { id: 'train-20261205-aaa-1111', status: 'queued', adapter: 'coding', strategy: 'corrective_sft', caller: 'adrian', created_at: '2026-12-05T01:00:00Z', updated_at: '2026-12-05T01:00:05Z' },
  { id: 'train-20261205-bbb-2222', status: 'cancelled', adapter: 'preference', strategy: 'weighted_kto', caller: 'adrian', created_at: '2026-12-05T00:00:00Z', updated_at: '2026-12-05T00:30:00Z' },
]
const DETAIL = { ...JOBS[0], history: [
  { status: 'queued', at: '2026-12-05T01:00:00Z' },
  { status: 'queued', at: '2026-12-05T01:00:05Z', detail: 'deferred: insufficient_free_vram — needs 12000 MiB free, card reports 2304 MiB.' },
] }

/** Listener child: canned API responses, request log for auth/path assertions. */
async function listener() {
  const file = join(tmpdir(), `saip-jobs-${Math.random().toString(36).slice(2, 8)}.json`)
  writeFileSync(file, '[]')
  const child = spawn(process.execPath, ['-e', `
    const http = require('http'); const fs = require('fs');
    const log = ${JSON.stringify(file)};
    const JOBS = ${JSON.stringify(JOBS)};
    const DETAIL = ${JSON.stringify(DETAIL)};
    const s = http.createServer((q, r) => {
      const prev = JSON.parse(fs.readFileSync(log, 'utf8'));
      let b = ''; q.on('data', (c) => b += c);
      q.on('end', () => {
        prev.push({ path: q.url, method: q.method, auth: q.headers.authorization, body: b });
        fs.writeFileSync(log, JSON.stringify(prev));
        r.setHeader('content-type', 'application/json');
        if (q.url.split('?')[0] === '/v1/learning/jobs' && q.method === 'GET') {
          r.end(JSON.stringify({ entries: JOBS, total: JOBS.length, limit: 50, offset: 0 }));
        } else if (/^\\/v1\\/learning\\/jobs\\/[^/]+\\/cancel$/.test(q.url)) {
          if (!q.headers.authorization) { r.statusCode = 401; r.end(JSON.stringify({ error: { code: 'unauthorized' } })); return }
          r.end(JSON.stringify({ id: q.url.split('/')[4], status: 'cancelled' }));
        } else if (q.url.split('?')[0].startsWith('/v1/learning/jobs/') && q.method === 'GET') {
          r.end(JSON.stringify(DETAIL));
        } else { r.statusCode = 404; r.end(JSON.stringify({ error: { code: 'not_found' } })) }
      });
    });
    s.listen(0, '127.0.0.1', () => console.log('PORT ' + s.address().port));
    setTimeout(() => process.exit(0), 60000);
  `], { stdio: ['ignore', 'pipe', 'inherit'] })
  const port = await new Promise<number>((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('listener never reported a port')), 10_000)
    child.stdout.on('data', (c) => { const m = /PORT (\d+)/.exec(String(c)); if (m) { clearTimeout(to); resolve(Number(m[1])) } })
    child.on('exit', () => { clearTimeout(to); reject(new Error('listener exited early')) })
  })
  return { port, requests: () => JSON.parse(readFileSync(file, 'utf8')), stop: () => child.kill() }
}

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'saip-jobs-ws-'))
  mkdirSync(dir, { recursive: true })
  const env: Record<string, string> = {
    PATH: process.env.PATH!, HOME: dir,
    SAIP_CONFIG: REPO_CONFIG,
    SAIP_JOBS_TEST_TOKEN: 'jobs-bearer-value',
    SAIP_ENV_FILE: join(dir, 'none.env'),
    SAIP_SECRETS_FILE: join(dir, 'store.json'),
  }
  return { dir, env }
}

const piped = (args: string[], env: Record<string, string>, cwd: string) =>
  spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', cwd, env, timeout: 25_000 })

describe('saip jobs runs as a program (#355)', () => {
  t('lists jobs with status, adapter and age, sending the resolved credential', async () => {
    const srv = await listener()
    const w = workspace()
    try {
      const r = piped(['jobs', '--url', `http://127.0.0.1:${srv.port}`, '--token-secret', 'SAIP_JOBS_TEST_TOKEN'], w.env, w.dir)
      const out = r.stdout + r.stderr
      expect(r.status, out.slice(-400)).toBe(0)
      expect(out).toContain('train-20261205-aaa-1111')
      expect(out).toContain('queued')
      expect(out).toContain('cancelled')
      expect(out).toContain('corrective_sft')
      const reqs = srv.requests()
      expect(reqs.length, 'no request reached the gateway').toBeGreaterThan(0)
      expect(reqs[0].path, 'the list request must page newest-first (#365)').toContain('order=desc')
      expect(reqs[0].auth, 'the bearer never arrived — the token name was not resolved (#198)').toBe('Bearer jobs-bearer-value')
      expect(out, 'a credential value leaked into output').not.toContain('jobs-bearer-value')
    } finally { srv.stop(); rmSync(w.dir, { recursive: true, force: true }) }
  })

  t('shows one job with the history detail — the deferral line is the point', async () => {
    const srv = await listener()
    const w = workspace()
    try {
      const r = piped(['jobs', 'train-20261205-aaa-1111', '--url', `http://127.0.0.1:${srv.port}`, '--token-secret', 'SAIP_JOBS_TEST_TOKEN'], w.env, w.dir)
      const out = r.stdout + r.stderr
      expect(r.status, out.slice(-400)).toBe(0)
      expect(out, 'the deferral reason must be visible without curl').toContain('insufficient_free_vram')
      expect(out).toContain('2304 MiB')
    } finally { srv.stop(); rmSync(w.dir, { recursive: true, force: true }) }
  })

  t('cancel posts to the API and reports the outcome', async () => {
    const srv = await listener()
    const w = workspace()
    try {
      const r = piped(['jobs', 'cancel', 'train-20261205-aaa-1111', '--url', `http://127.0.0.1:${srv.port}`, '--token-secret', 'SAIP_JOBS_TEST_TOKEN'], w.env, w.dir)
      const out = r.stdout + r.stderr
      expect(r.status, out.slice(-400)).toBe(0)
      expect(out).toContain('cancelled')
      const cancel = srv.requests().find((q: any) => q.method === 'POST' && q.path.endsWith('/cancel'))
      expect(cancel, 'no cancel POST was made').toBeTruthy()
    } finally { srv.stop(); rmSync(w.dir, { recursive: true, force: true }) }
  })

  t('a refused cancel exits non-zero and names the refusal', async () => {
    const srv = await listener()
    const w = workspace()
    // 409 path: point at the listener's cancel route with a missing auth header → 401 stands in for
    // "gateway said no"; the command must surface the refusal, not swallow it.
    try {
      const r = piped(['jobs', 'cancel', 'train-x', '--url', `http://127.0.0.1:${srv.port}`], w.env, w.dir)
      const out = r.stdout + r.stderr
      expect(r.status, 'a refused cancel exited 0').not.toBe(0)
      expect(out).toMatch(/unauthorized|token|401/i)
    } finally { srv.stop(); rmSync(w.dir, { recursive: true, force: true }) }
  })

  t('--json emits one parseable record per line', async () => {
    const srv = await listener()
    const w = workspace()
    try {
      const r = piped(['jobs', '--url', `http://127.0.0.1:${srv.port}`, '--token-secret', 'SAIP_JOBS_TEST_TOKEN', '--json'], w.env, w.dir)
      expect(r.status, (r.stdout + r.stderr).slice(-400)).toBe(0)
      const records = r.stdout.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
      expect(records.length, 'no structured records').toBeGreaterThan(0)
      expect(records.some((x) => JSON.stringify(x).includes('train-20261205-aaa-1111'))).toBe(true)
    } finally { srv.stop(); rmSync(w.dir, { recursive: true, force: true }) }
  })
})
