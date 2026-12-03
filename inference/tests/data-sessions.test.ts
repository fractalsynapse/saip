import { describe, it, expect } from 'vitest'
import { fileURLToPath } from 'node:url'
import { MemoryStorage } from '../src/lib/backends.js'
import { bootAuthed } from './helpers/authed.js'

const repoConfig = fileURLToPath(new URL('../../saip.yaml', import.meta.url))

async function boot() {
  const { ctx, storage, app } = await bootAuthed()
  void ctx
  return { app, storage }
}

describe('Data API sessions', () => {
  it('POST stores a session conversation + manifest; GET lists and fetches by id', async () => {
    const { app, storage } = await boot()
    const res = await app.request('/v1/data/sessions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ caller: 'alice', adapter_id: 'coding@000018', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }] }),
    })
    expect(res.status).toBe(201)
    const created = await res.json()
    expect(created.id).toMatch(/^sess-/)
    expect(created.message_count).toBe(2)

    const list = await (await app.request('/v1/data/sessions')).json()
    expect(list.entries.map((e: any) => e.id)).toContain(created.id)

    const one = await app.request(`/v1/data/sessions/${created.id}`)
    expect(one.status).toBe(200)
    expect((await one.json()).caller).toBe('alice')
    expect(await storage.get(`sessions/${created.id}/conversation.jsonl`)).toBeTruthy()
  })
})

/**
 * #303: a live ↑/↓ verdict clicked inside an open dsh chat must share an identity with the session the
 * bridge will export. Today the platform mints `sess-YYYYMMDD-NNN` and offers no way to supply an id, so
 * a verdict posted with dsh's own id (`sess_1796299998215_31`) can never join anything.
 */
describe('caller-supplied session id (#303)', () => {
  const body = (over: Record<string, unknown> = {}) => JSON.stringify({
    caller: 'adrian', adapter_id: 'coding',
    messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }],
    ...over,
  })
  const post = (app: any, over: Record<string, unknown> = {}) => app.request('/v1/data/sessions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: body(over),
  })

  it('creates the exact id the caller supplied', async () => {
    const { app } = await boot()
    const res = await post(app, { session_id: 'sess_1796299998215_31' })
    expect(res.status).toBe(201)
    expect((await res.json()).id).toBe('sess_1796299998215_31')
  })

  it('stores the transcript under that id, so feedback can join it', async () => {
    const { app, storage } = await boot()
    await post(app, { session_id: 'sess-dsh-1' })
    const conv = await storage.get('sessions/sess-dsh-1/conversation.jsonl')
    expect(conv, 'the conversation was written somewhere other than the requested id').toContain('"hello"')
    const idx = JSON.parse((await storage.get('sessions/_index.json'))!)
    expect(Object.keys(idx.sessions)).toEqual(['sess-dsh-1'])
  })

  it('refuses to silently overwrite an existing session', async () => {
    const { app, storage } = await boot()
    await post(app, { session_id: 'sess-dup', messages: [{ role: 'user', content: 'first' }] })
    const again = await post(app, { session_id: 'sess-dup', messages: [{ role: 'user', content: 'second' }] })
    expect(again.status).toBe(409)
    expect((await again.json()).error.code).toBe('session_exists')
    // The refusal must be total: the original transcript is untouched.
    expect(await storage.get('sessions/sess-dup/conversation.jsonl')).toContain('first')
  })

  it.each([
    ['../escape', 'a key becomes an object path'],
    ['a/b', 'nested path'],
    ['', 'empty'],
    [String('x').repeat(129), 'absurd length'],
  ])('rejects session_id %s — %s', async (bad) => {
    const { app } = await boot()
    const res = await post(app, { session_id: bad })
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('invalid_request')
  })

  it('still generates an id when none is supplied', async () => {
    const { app } = await boot()
    const res = await post(app)
    expect(res.status).toBe(201)
    expect((await res.json()).id).toMatch(/^sess-\d{8}-\d{3}$/)
  })

  it('a verdict posted before export joins the session at read time', async () => {
    /**
     * The actual #294 flow, end to end at the storage boundary: a human clicks ↑ inside the chat, the
     * feedback row is written while no SAIP session exists yet, and the session is created afterwards
     * under that same id. `resolveScopes` must then see both.
     */
    const { app, storage } = await boot()
    await app.request('/v1/data/feedback', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'sess-live-1', message_id: 'a-1', reward: 3, source: 'human', pair_message_id: 'u-2' }),
    })
    await post(app, { session_id: 'sess-live-1' })
    const rows = await (await app.request('/v1/data/feedback?session_id=sess-live-1')).json()
    expect(rows.entries.length, 'the pre-export verdict was orphaned').toBe(1)
    expect(rows.entries[0].source).toBe('human')
  })
})
