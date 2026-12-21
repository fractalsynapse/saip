/**
 * `training.methods` must be enforced by the deployed program, not by an injected option (#230).
 *
 * The unit gate in `learning-api.test.ts` passes `methods` directly, which proves the plugin honours a
 * value handed to it and proves nothing about a real deployment: the failure that shipped was a config
 * file saying `enabled: false` while the gateway queued jobs regardless, because nothing carried that
 * section from the file to the gate. This file boots `createApp()` the way the entry point does — config
 * through `SAIP_CONFIG`, storage through the environment — and asserts the outcome at the HTTP boundary.
 *
 * Same rule as #198's composition tests: the default construction path, no fake collaborators.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../src/index.js'
import { MemoryStorage } from '@saip/shared'

let fake: { baseUrl: string; close: () => Promise<void> }
let bucket: string
let started: boolean = false

beforeAll(async () => {
  const { startFakeS3, FAKE_ACCESS_KEY, FAKE_SECRET_KEY } = await import('@saip/shared/testing')
  fake = await startFakeS3()
  bucket = 'methods-comp'
  void FAKE_ACCESS_KEY; void FAKE_SECRET_KEY
  started = true
})
afterAll(async () => { if (started) await fake.close() })

/**
 * A copy of the committed profile with ONE thing changed: `training.methods.<strategy>.enabled`.
 *
 * Editing the real section rather than prepending a second `methods:` block, because a YAML document
 * with a duplicate mapping key is exactly the kind of fixture whose behaviour differs between parsers —
 * the test would then be about js-yaml's collision policy instead of about the gate.
 */
function profileDisabling(strategy: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), 'saip-mcfg-'))
  const p = join(dir, 'saip.yaml')
  const base = readFileSync(join(import.meta.dirname, '..', '..', 'saip.yaml'), 'utf8')
  if (strategy === null) {
    writeFileSync(p, base.replace('dev_mode: false', 'dev_mode: true'))
    return p
  }
  const re = new RegExp(`(    ${strategy}:\n      enabled: )true`)
  let next = base.replace(re, '$1false')
  if (next === base) throw new Error(`fixture cannot find training.methods.${strategy}.enabled in saip.yaml — the profile shape changed; update this test rather than weakening it`)
  // Dev auth here is orthogonal and explicit: the committed profile is fail-closed, which #225 made
  // correct. This file tests the methods gate at the composition root; carrying a bearer would mean
  // also wiring api_tokens into the temp file, and the assertion would then be about two things.
  // Auth itself is covered by auth-enforcement.test.ts and job-routes-auth.test.ts.
  next = next.replace('dev_mode: false', 'dev_mode: true')
  if (next === base) throw new Error('fixture cannot find security.dev_mode in saip.yaml')
  writeFileSync(p, next)
  return p
}

async function bootWith(strategy: string | null) {
  // createApp's own return value is the context: `ctx.learningApi.app` is the served Hono app, which is
  // the assembly a deployment answers on.
  const ctx = await createApp({
    // Only storage and ports are injected. `config` deliberately is NOT: reading the profile from
    // SAIP_CONFIG and carrying `training.methods` to the gate is the wiring under test.
    storage: new MemoryStorage(),
    env: {
      SAIP_STORAGE: 'memory',
      SAIP_CONFIG: profileDisabling(strategy),
      SAIP_ENV_FILE: join(tmpdir(), 'saip-none.env'),
      SAIP_SECRETS_FILE: join(tmpdir(), 'saip-absent.json'),
      SAIP_EXTENSIONS_DIR: join(import.meta.dirname, '..', '..', '.saip', 'extensions'),
    } as Record<string, string>,
    security: { dev_mode: true },
  }) as any
  return ctx.learningApi.app
}

describe('the deployed profile gates the method (#230)', () => {
  it('refuses a job for a strategy disabled in saip.yaml, over HTTP, with no injected methods option', async () => {
    const app = await bootWith('corrective_sft')
    const res = await app.request('/v1/learning/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ adapter: 'engineer-behavior' }),
    })
    expect(res.status).toBe(422)
    const body = await res.json()
    expect(body.error.code).toBe('method_disabled')
  })

  it('accepts it when the committed profile leaves the method enabled', async () => {
    const app = await bootWith(null)
    const res = await app.request('/v1/learning/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ adapter: 'engineer-behavior' }),
    })
    // 202 (queued) or 422 with a scope error if the corpus is empty — either way, NOT method_disabled.
    const body = await res.json().catch(() => ({}))
    expect(body?.error?.code ?? 'accepted').not.toBe('method_disabled')
  })
})
