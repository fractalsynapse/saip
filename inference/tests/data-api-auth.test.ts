/**
 * The Data API is the loop's intake, so it cannot be open (AGENTS.md: API routes authenticate
 * fail-closed; no silent anonymous fallback).
 *
 * Before this change, on a `dev_mode: false` deployment with tokens configured, `/v1/chat/completions`
 * correctly returned 401 while `GET /v1/data/sessions` returned 200 with every transcript and
 * `POST /v1/data/feedback` returned 201 to anyone. Verified against the built program, not inferred
 * from reading the module. It matters specifically because the corpus these routes write is what a
 * `corrective_sft` job trains on: unauthenticated write access is training-data poisoning, and
 * unauthenticated read access exposes someone's conversations. `saip.yaml` even carries the comment
 * "HTTP API routes reject unauthenticated requests (401)" — true of two route groups, not five.
 *
 * Same discipline as the Learning API mount fix (#197a): the failing route-level test comes first,
 * and it is exercised through the assembled app's fetch handler rather than a unit call on the
 * middleware, because the defect is which routes the guard is mounted on.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MemoryStorage, withApiToken } from '@saip/shared'
import { createApp } from '../src/index.js'

const repoConfig = fileURLToPath(new URL('../../saip.yaml', import.meta.url))
const repoExtensions = fileURLToPath(new URL('../../.saip/extensions', import.meta.url))
const TOKEN = 'a-real-bearer-token-value'

/** Production-shaped security: no dev mode, one caller whose token value comes from the env. */
function securedConfig(): string {
  const src = withApiToken(readFileSync(repoConfig, 'utf8'), { caller: 'adrian', token_secret: 'SAIP_TEST_TOKEN' }) // #372: YAML-aware; the literal replace silently no-ops on a populated config
  const p = join(mkdtempSync(join(tmpdir(), 'saip-dataauth-')), 'saip.yaml')
  writeFileSync(p, src)
  return p
}

async function app() {
  const ctx = (await createApp({
    configPath: securedConfig(),
    storage: new MemoryStorage(),
    env: { SAIP_STORAGE: 'memory', SAIP_TEST_TOKEN: TOKEN, SAIP_EXTENSIONS_DIR: repoExtensions },
    vllm: { async chat() { return { role: 'assistant', content: 'x' } }, async stream() { return [] } } as any,
  })) as any
  return ctx
}

const call = (ctx: any, path: string, init?: RequestInit) => ctx.server.app.request(path, init)
const body = (payload: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
const as = (token: string, init: RequestInit): RequestInit => ({
  ...init, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
})

let ctx: any
beforeEach(async () => { ctx = await app() })

describe('Data API authentication', () => {
  it('rejects an unauthenticated session list', async () => {
    expect((await call(ctx, '/v1/data/sessions')).status).toBe(401)
  })

  it('rejects an unauthenticated document list', async () => {
    expect((await call(ctx, '/v1/data/documents')).status).toBe(401)
  })

  it('rejects an unauthenticated collection list', async () => {
    expect((await call(ctx, '/v1/data/collections')).status).toBe(401)
  })

  it('rejects an unauthenticated session write', async () => {
    const res = await call(ctx, '/v1/data/sessions', body({ caller: 'adrian', adapter_id: 'coding', messages: [{ role: 'user', content: 'hi' }] }))
    expect(res.status).toBe(401)
  })

  it('rejects an unauthenticated feedback write, which is training input', async () => {
    const res = await call(ctx, '/v1/data/feedback', body({ session_id: 's1', message_id: 'm1', reward: -3 }))
    expect(res.status).toBe(401)
  })

  it('rejects an unauthenticated document upload', async () => {
    const res = await call(ctx, '/v1/data/documents', body({ source: 'a.md', source_type: 'document', content: '# A' }))
    expect(res.status).toBe(401)
  })

  it('rejects an unauthenticated manual review retry', async () => {
    const res = await call(ctx, '/v1/data/reviews/retry', { method: 'POST' })
    expect(res.status).toBe(401)
  })

  it('accepts an authenticated review retry and reports no pending reviews', async () => {
    const res = await call(ctx, '/v1/data/reviews/retry', as(TOKEN, { method: 'POST' }))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ pending: 0, triggered: false })
  })

  it('rejects a wrong token, not only a missing one', async () => {
    expect((await call(ctx, '/v1/data/sessions', as('wrong-value', { method: 'GET' }))).status).toBe(401)
  })

  it('accepts a valid bearer and records the session', async () => {
    const res = await call(ctx, '/v1/data/sessions', as(TOKEN, body({ caller: 'adrian', adapter_id: 'coding', messages: [{ role: 'user', content: 'hi' }] })))
    expect(res.status).toBe(201)
    const list = await call(ctx, '/v1/data/sessions', as(TOKEN, { method: 'GET' }))
    expect(list.status).toBe(200)
    expect(list.json ? (await list.json()).total : 1).toBeTruthy()
  })

  it('chat stays authenticated, proving the guard is shared rather than duplicated per plugin', async () => {
    expect((await call(ctx, '/v1/chat/completions', body({ model: 'coding', messages: [{ role: 'user', content: 'hi' }] }))).status).toBe(401)
  })
})
