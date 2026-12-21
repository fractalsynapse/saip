import { describe, it, expect } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import * as zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'
import { MemoryStorage } from '@saip/shared'
import { bridgeDshSession, type DshEvent } from '../src/lib/dsh-bridge.js'

const here = dirname(fileURLToPath(import.meta.url))
const repoConfig = fileURLToPath(new URL('../../saip.yaml', import.meta.url))
const fixture = readFileSync(join(here, '..', 'fixtures', 'dsh-session.jsonl'), 'utf8')

describe('the bridge exports raw experience, unchanged (#252)', () => {
  it('posts the session and returns the created entry', async () => {
    // An injected transport keeps this case about the mapping; the gateway-backed case below is what
    // proves the shapes the real Data API accepts.
    const posted: Array<{ path: string; body: any }> = []
    const transport = async (path: string, body: unknown) => {
      posted.push({ path, body })
      return { status: path.includes('sessions') ? 201 : 201, body: { id: 'sess-20261128-001' } }
    }
    const res = await bridgeDshSession({ source: fixture, adapter: 'engineer', caller: 'adrian', transport })
    expect(res.sessionId).toBe('sess-20261128-001')
    expect(posted[0].path).toBe('/v1/data/sessions')
    expect(posted[0].body.adapter_id).toBe('engineer')
    expect(posted[0].body.caller).toBe('adrian')
  })

  it('preserves tool activity structurally — not flattened into prose', async () => {
    let messages: any[] = []
    await bridgeDshSession({
      source: fixture, adapter: 'engineer', caller: 'adrian',
      transport: async (_p, body: any) => { messages = body.messages; return { status: 201, body: { id: 's1' } } },
    })
    const roles = messages.map((m) => m.role)
    expect(roles).toContain('assistant')
    // The assistant turn that made a tool call carries it; #239 added these fields for exactly this.
    const withCalls = messages.filter((m) => m.tool_calls?.length)
    expect(withCalls.length, 'tool calls were dropped or flattened').toBeGreaterThan(0)
    expect(withCalls[0].tool_calls[0]).toMatchObject({ id: 'call_d0e9', function: { name: 'bash' } })
    // Tool arguments stay RAW JSON strings end-to-end (the protocol obligation the harness documents).
    expect(typeof withCalls[0].tool_calls[0].function.arguments).toBe('string')
    // And the result is its own message addressed to that call.
    const toolMsg = messages.find((m) => m.role === 'tool')
    expect(toolMsg?.tool_call_id).toBe('call_d0e9')
  })

  it('keeps reasoning distinguishable from answer text, deciding nothing itself', async () => {
    let messages: any[] = []
    await bridgeDshSession({
      source: fixture, adapter: 'engineer', caller: 'adrian',
      transport: async (_p, body: any) => { messages = body.messages; return { status: 201, body: { id: 's1' } } },
    })
    const first = messages.find((m) => m.role === 'assistant' && m.content.includes('build gate'))
    expect(first, 'the assistant answer text was not preserved verbatim').toBeTruthy()
    // Reasoning is retained but marked, so the trainer chooses whether to use it (§D's rule).
    expect(JSON.stringify(messages)).toContain('reasoning')
  })

  it('assigns deterministic ids to turns that have none', async () => {
    const ids = async () => {
      let msgs: any[] = []
      await bridgeDshSession({
        source: fixture, adapter: 'engineer', caller: 'adrian',
        transport: async (_p, b: any) => { msgs = b.messages; return { status: 201, body: { id: 's1' } } },
      })
      return msgs.map((m) => m.id)
    }
    const a = await ids()
    const b = await ids()
    expect(a).toEqual(b)
    expect(a.every((x) => typeof x === 'string' && x.length > 0)).toBe(true)
    // Human message ids survive from the archive rather than being renumbered.
    expect(a).toContain('msg_u1')
  })

  it('a reversed archive changes the ids it derives, so the check can fail', async () => {
    const forward: string[] = []
    await bridgeDshSession({
      source: fixture, adapter: 'engineer', caller: 'adrian',
      transport: async (_p, b: any) => { forward.push(...b.messages.map((m: any) => m.id)); return { status: 201, body: { id: 's1' } } },
    })
    const reversed = fixture.trim().split('\n').reverse().join('\n')
    const back: string[] = []
    await bridgeDshSession({
      source: reversed, adapter: 'engineer', caller: 'adrian',
      transport: async (_p, b: any) => { back.push(...b.messages.map((m: any) => m.id)); return { status: 201, body: { id: 's2' } } },
    })
    expect(back).not.toEqual(forward)
  })
})

describe('the bridge never invents a reward (#252)', () => {
  it('exports zero feedback records when no corrections are supplied', async () => {
    const posted: string[] = []
    const res = await bridgeDshSession({
      source: fixture, adapter: 'engineer', caller: 'adrian',
      transport: async (p: string) => { posted.push(p); return { status: 201, body: { id: 's1' } } },
    })
    expect(posted).toEqual(['/v1/data/sessions'])
    expect(res.feedbackCount).toBe(0)
    // Not an error: an unannotated session is still raw experience worth keeping.
    expect(res.ok).toBe(true)
  })

  it('posts exactly the human-supplied corrections, and no others', async () => {
    const calls: Array<{ path: string; body: any }> = []
    const corrections = [
      { message_id: 'msg_u2', reward: -3, confidence: 1, feedback_text: 'wrong workspace root' },
    ]
    const res = await bridgeDshSession({
      source: fixture, adapter: 'engineer', caller: 'adrian', corrections,
      transport: async (p: string, body: any) => {
        calls.push({ path: p, body })
        return { status: 201, body: p.includes('sessions') ? { id: 'sess-x' } : { id: 'fb-1' } }
      },
    })
    expect(res.feedbackCount).toBe(1)
    const fb = calls.filter((c) => c.path === '/v1/data/feedback')
    expect(fb).toHaveLength(1)
    expect(fb[0].body.session_id).toBe('sess-x')
    expect(fb[0].body.reward).toBe(-3)
    // A bridge that "helpfully" scored the assistant turns as well is the failure mode here.
    expect(fb[0].body.message_id).toBe('msg_u2')
  })

  it('refuses to post a correction that references a message it never exported', async () => {
    const calls: string[] = []
    const res = await bridgeDshSession({
      source: fixture, adapter: 'engineer', caller: 'adrian',
      corrections: [{ message_id: 'msg_does_not_exist', reward: 2 }],
      transport: async (p: string) => { calls.push(p); return { status: 201, body: { id: 's1' } } },
    })
    expect(calls).toEqual(['/v1/data/sessions'])
    expect(res.feedbackCount).toBe(0)
    expect(res.rejectedCorrections?.[0]).toMatchObject({ messageId: 'msg_does_not_exist', reason: /unknown message/i })
  })
})

describe('the bridge reports transport truth (#252)', () => {
  it('surfaces a 401 as an authentication failure, not a generic export error', async () => {
    const res = await bridgeDshSession({
      source: fixture, adapter: 'engineer', caller: 'adrian',
      transport: async () => ({ status: 401, body: { error: { code: 'unauthorized', message: 'authentication required' } } }),
    })
    expect(res.ok).toBe(false)
    expect(res.error?.code).toBe('unauthorized')
    // #225's lesson: an unauthenticated write must fail loudly. A partial export reported as success is
    // worse than no export, because the operator believes the experience is in the bucket.
    expect(res.sessionId).toBeUndefined()
  })

  it('an empty or unreadable archive is an error naming the input', async () => {
    const res = await bridgeDshSession({
      source: '', adapter: 'engineer', caller: 'adrian',
      transport: async () => ({ status: 201, body: {} }),
    })
    expect(res.ok).toBe(false)
    expect(res.error?.message).toMatch(/no session events|empty/i)
  })
})

/**
 * Against the real Data API, not a stand-in transport.
 *
 * Every case above injects a transport, which means every one of them would still pass if the payloads
 * were shapes the gateway rejects. That is precisely the trap #244 and #250 fell into twice — a helper
 * tested in isolation while the wiring was wrong. The gateway's own validation (`caller`, `adapter_id`
 * and an array `messages` required; numeric `reward` bounded by the configured range) is the contract,
 * so it is exercised by calling it.
 */
describe('the bridge reports what it mapped, for an operator to verify (#255)', () => {
  it('summarises tool and reasoning counts rather than only a message total', async () => {
    /**
     * §D's demo box asks for "message and tool counts from the archive, not a transcript quote". The
     * script could compute them itself, but then the CLI's mapping and the script's counting would be two
     * definitions of the same fact — the #247 lesson about a second definition of "latest". So the bridge
     * reports the counts it actually produced, and every consumer reads the same numbers.
     */
    let counts: any
    const res = await bridgeDshSession({
      source: fixture, adapter: 'engineer', caller: 'adrian',
      transport: async (_p, body: any) => { counts = body; return { status: 201, body: { id: 's1' } } },
    })
    expect(res.ok).toBe(true)
    expect(res.counts).toMatchObject({ tool_calls: 1, tool_results: 1, reasoning: expect.any(Number), user: 2, assistant: 2 })
    void counts
  })
})

describe('the real gateway accepts what the bridge produces (#252)', () => {
  async function realGateway() {
    const storage = new MemoryStorage()
    const { loadConfig } = await import('../../inference/src/lib/config.js')
    const { createApp } = await import('../../inference/src/index.js')
    const cfg = loadConfig(fileURLToPath(new URL('../../saip.yaml', import.meta.url)))
    const ctx = (await createApp({
      storage,
      config: { ...cfg, security: { dev_mode: true, api_tokens: [] } },
      configPath: repoConfig,
    })) as any
    const app = ctx.dataSessions.app as any
    return { storage, ctx, app }
  }

  /** Route the bridge's transport through the mounted Hono apps, the way an HTTP client would. */
  function gatewayTransport(ctx: any) {
    return async (path: string, body: unknown) => {
      const svc = path === '/v1/data/sessions' ? ctx.dataSessions : ctx.dataFeedback
      const res = await svc.app.request(path, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      })
      const text = await res.text()
      let parsed: any = null
      try { parsed = JSON.parse(text) } catch { /* non-JSON error bodies still carry status */ }
      return { status: res.status, body: parsed, text }
    }
  }

  it('posts a session that the Data API validates and stores verbatim', async () => {
    const { storage, ctx } = await realGateway()
    const res = await bridgeDshSession({
      source: fixture, adapter: 'engineer', caller: 'adrian', transport: gatewayTransport(ctx),
    })
    expect(res.ok, JSON.stringify(res.error)).toBe(true)
    expect(res.messageCount).toBeGreaterThan(0)

    const convo = await storage.get(`sessions/${res.sessionId}/conversation.jsonl`)
    expect(convo, 'session persisted but the conversation is missing').toBeTruthy()
    const stored = convo!.trim().split('\n').map((l) => JSON.parse(l))
    expect(stored.length).toBe(res.messageCount)

    // Raw experience unchanged: the tool call survives with its raw argument string and its id.
    const toolTurn = stored.find((m: any) => m.tool_calls?.length)
    expect(toolTurn, 'tool activity did not survive the round trip').toBeTruthy()
    expect(toolTurn.tool_calls[0].function.name).toBe('bash')
    expect(toolTurn.tool_calls[0].function.arguments).toBe('{"command":"pnpm test"}')
    const toolResult = stored.find((m: any) => m.role === 'tool')
    expect(toolResult.tool_call_id).toBe('call_d0e9')
    expect(toolResult.content).toContain('Tests 12 passed')
    // Reasoning is retained but separable, and the human's text is byte-identical.
    expect(JSON.stringify(stored)).toContain('check the gate first')
    expect(stored.some((m: any) => m.role === 'user' && m.content === 'never run python against this repo')).toBe(true)
  })

  it('posts human corrections that the feedback service accepts and joins', async () => {
    const { storage, ctx } = await realGateway()
    const res = await bridgeDshSession({
      source: fixture, adapter: 'engineer', caller: 'adrian',
      corrections: [{ message_id: 'msg_u2', reward: -3, confidence: 1, feedback_text: 'wrong workspace root' }],
      transport: gatewayTransport(ctx),
    })
    expect(res.ok).toBe(true)
    expect(res.feedbackCount).toBe(1)
    const idx = JSON.parse((await storage.get('feedback/_index.json')) ?? '{"records":{}}')
    const records = Object.values(idx.records) as any[]
    expect(records).toHaveLength(1)
    expect(records[0].session_id).toBe(res.sessionId)
    expect(records[0].message_id).toBe('msg_u2')
    expect(records[0].reward).toBe(-3)
  })

  it('a reward outside the configured range is the gateway error, not a bridge success', async () => {
    const { ctx } = await realGateway()
    const res = await bridgeDshSession({
      source: fixture, adapter: 'engineer', caller: 'adrian',
      corrections: [{ message_id: 'msg_u2', reward: 99 }],
      transport: gatewayTransport(ctx),
    })
    // The session still exported; the bad annotation is reported rather than swallowed.
    expect(res.ok).toBe(true)
    expect(res.feedbackCount).toBe(0)
    expect(res.rejectedCorrections?.[0].reason).toMatch(/reward_range|reward must be within/i)
  })

  it('an anonymous gateway rejects the export rather than losing it silently', async () => {
    // dev_mode false with no tokens: the fail-closed behaviour #225 established. The bridge must surface
    // it, because a "bridge completed" line that exported nothing is worse than an error.
    const { loadConfig } = await import('../../inference/src/lib/config.js')
    const { createApp } = await import('../../inference/src/index.js')
    const cfg = loadConfig(fileURLToPath(new URL('../../saip.yaml', import.meta.url)))
    const ctx = (await createApp({
      storage: new MemoryStorage(),
      config: { ...cfg, security: { dev_mode: false, api_tokens: [{ caller: 'adrian', token_secret: 'SAIP_BRIDGE_TOKEN' }] } },
      configPath: repoConfig,
    })) as any
    const res = await bridgeDshSession({
      source: fixture, adapter: 'engineer', caller: 'adrian',
      transport: async (path, body) => {
        const svc = path === '/v1/data/sessions' ? ctx.dataSessions : ctx.dataFeedback
        const r = await svc.app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
        return { status: r.status, body: await r.json().catch(() => null) }
      },
    })
    expect(res.ok).toBe(false)
    expect(res.error?.code).toBe('unauthorized')
    expect(res.sessionId).toBeUndefined()
  })
})

/**
 * Multi-frame zstd (#255).
 *
 * A real `dsh headless` session in the §D container decompressed to **one event** with Node's
 * whole-buffer call and **twenty** when every frame was decoded: the archive is a sequence of independent
 * zstd frames — one per flush — measured at 5 frames in a 17 KB file. A decoder that stops at the first
 * frame produces a well-formed, empty-looking export: the session posts, the API accepts it, and every
 * message is gone. Silent truncation is worse than a crash, and this is the same family as #239's dropped
 * tools and #244's inert installation — a plausible success over missing work.
 */
describe('a real archive is concatenated zstd frames (#255)', () => {
  const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

  function frame(payload: string): Buffer {
    return zlib.zstdCompressSync(Buffer.from(payload, 'utf8'))
  }

  it('decodes every frame of a stream the whole-buffer call truncates', async () => {
    const { decodeZstdFrames } = await import('../src/commands/bridge.js')
    const parts = ['{"type":"session","version":4}\n', '{"type":"user/message","seq":1,"data":{"id":"u1","content":[{"type":"text","text":"one"}]}}\n', '{"type":"assistant/message","seq":2,"data":{"turn":1,"step":1,"message":{"role":"assistant","content":[{"type":"text","text":"two"}]}}}\n']
    const joined = Buffer.concat(parts.map(frame))

    // Narrowed per #268: this test originally asserted that Node's whole-buffer call truncates at frame 1.
    // It does not, reliably — the one archive where I observed it was deleted, and synthetic concatenated
    // frames decode fully here. Asserting a property of the decoder is both unprovable and the wrong
    // subject; what must hold is that THIS function returns every event, which the assertions below check.

    const decoded = decodeZstdFrames(joined)
    expect(decoded.ok).toBe(true)
    const lines = (decoded as { text: string }).text.trim().split('\n')
    expect(lines).toHaveLength(3)
    expect(JSON.parse(lines[2]).type).toBe('assistant/message')
  })

  it('exports all three events end to end, not just the header', async () => {
    const { decodeZstdFrames } = await import('../src/commands/bridge.js')
    const parts = ['{"type":"session","version":4}\n', '{"type":"user/message","seq":1,"data":{"id":"u1","content":[{"type":"text","text":"hello"}]}}\n', '{"type":"tool/call","seq":2,"data":{"turn":1,"step":1,"callId":"c1","name":"bash","arguments":"{}"}}\n']
    const decoded = decodeZstdFrames(Buffer.concat(parts.map(frame)))
    let posted: any[] = []
    const res = await bridgeDshSession({
      source: (decoded as { text: string }).text, adapter: 'engineer', caller: 'adrian',
      transport: async (_p, body: any) => { posted = body.messages; return { status: 201, body: { id: 's' } } },
    })
    expect(res.ok).toBe(true)
    expect(posted.length, 'events beyond the first frame were dropped before export').toBe(2)
    // No assistant message preceded the call, so the mapping gives it its own (documented behaviour: a
    // tool call is never dropped). Asserting `posted[0]` would assert a different rule than the one shipped.
    expect(posted.some((m: any) => m.tool_calls?.length === 1), 'the tool call was lost').toBe(true)
  })

  it('a non-zstd file is an error, and a mislabelled extension still decodes', async () => {
    const { decodeZstdFrames } = await import('../src/commands/bridge.js')
    const bad = decodeZstdFrames(Buffer.from('{"type":"session"}\n'))
    expect(bad.ok).toBe(false)
    expect((bad as { error: string }).error).toMatch(/no zstd frame magic/)

    // readSession keys on the magic bytes, so a `.zst`, `.zst.1` or extension-less copy of a real archive
    // is decoded rather than parsed as text into an empty export.
    const { readSession } = await import('../src/commands/bridge.js')
    const { writeFileSync: w, mkdtempSync: mk } = await import('node:fs')
    const { tmpdir: td } = await import('node:os')
    const { join: j } = await import('node:path')
    const dir = mk(j(td(), 'saip-magic-'))
    const f = j(dir, 'session.copy.zst')
    w(f, frame('{"type":"user/message","seq":1,"data":{"id":"u","content":[{"type":"text","text":"x"}]}}\n'))
    const r = readSession(f, {} as any)
    expect('error' in r ? r.error : r.how).toBe('node zlib (all frames)')
  })
})

/**
 * A session whose turns were retried (#271).
 *
 * Captured live, not imagined: `var/loop-sessions/run1.zst` (35 events, 15 frames) contained six
 * `assistant/attempt` and five `llm/retry` events with **no `assistant/message` at all**, because every
 * generation came back `EMPTY_RESPONSE` and the harness retried. Against that vocabulary the bridge —
 * written against a hand-made fixture, which is the mistake #255 already documented — exported 4 user
 * messages, dropped the model's entire output, and exited 0 with the line `exported 4 messages`.
 *
 * §D's premise is that the corpus is built from these exports. A bridge that discards the answer half of a
 * retried session makes the loop train on questions.
 */
describe('a retried session still exports the model output (#271)', () => {
  const retried = readFileSync(join(here, '..', 'fixtures', 'dsh-session-retried.jsonl'), 'utf8')

  it('assistant/attempt content survives the mapping', async () => {
    let msgs: any[] = []
    const res = await bridgeDshSession({
      source: retried, adapter: 'engineer', caller: 'adrian',
      transport: async (_p, body: any) => { msgs = body.messages; return { status: 201, body: { id: 's' } } },
    })
    expect(res.ok).toBe(true)
    const assistants = msgs.filter((m) => m.role === 'assistant')
    expect(assistants.length, 'the model output was dropped: a retried session exported as questions only').toBeGreaterThan(0)
    expect(JSON.stringify(assistants)).toContain('PASSED=16')
    // Attempts are marked, so a trainer can tell them from a settled answer without guessing.
    expect(assistants.every((m: any) => m.meta?.kind === 'attempt')).toBe(true)
  })

  it('retry history rides on the attempt it explains', async () => {
    let msgs: any[] = []
    await bridgeDshSession({
      source: retried, adapter: 'engineer', caller: 'adrian',
      transport: async (_p, body: any) => { msgs = body.messages; return { status: 201, body: { id: 's' } } },
    })
    const retriedMsg = msgs.find((m: any) => m.role === 'assistant' && m.meta?.retries?.length)
    expect(retriedMsg, 'retry events were discarded — the most diagnostic fact about the session').toBeTruthy()
    expect(retriedMsg.meta.retries[0]).toMatchObject({ reason: 'EMPTY_RESPONSE', provider: 'saip' })
  })

  it('skipped event types are counted and reported, never silently dropped (#271)', async () => {
    const res = await bridgeDshSession({
      source: retried, adapter: 'engineer', caller: 'adrian',
      transport: async () => ({ status: 201, body: { id: 's' } }),
    })
    // system/message and turn/end are legitimately not conversation, but they must be *named* —
    // "raw experience preserved unchanged" is only honest when the omissions are visible.
    expect(res.counts?.skippedTypes, 'the bridge skipped events without saying so').toBeTruthy()
    expect(res.counts!.skippedTypes!['turn/end']).toBe(1)
    expect(Object.keys(res.counts!.skippedTypes!).length).toBeGreaterThan(0)
    expect(res.counts!.attempts).toBe(2)
  })

  it('an attempt-only session still yields a pairable assistant id', async () => {
    // #255's loop died with "no user or assistant ids to attach a preference pair to" on exactly this
    // shape. The ids are derived from turn/step, so they exist whether or not a settled message does.
    const res = await bridgeDshSession({
      source: retried, adapter: 'engineer', caller: 'adrian',
      transport: async () => ({ status: 201, body: { id: 's' } }),
    })
    expect(res.assistantIds.length).toBe(2)
    expect(res.assistantIds[0]).toMatch(/^a-1-1-assistant/)
  })
})

/**
 * Runs against the archive the §D loop captured on 2026-12-01, when it is present.
 *
 * Skipped-not-failed when absent: `var/` is scratch and not committed, so CI never has this file. Where the
 * archive exists, the synthetic fixture above is checked against the real vocabulary it was derived from —
 * the difference between "my guess of the format is handled" and "the file that broke the pipeline works".
 */
const realArchive = join(here, '..', '..', 'var', 'loop-sessions', 'run1.zst')
describe.skipIf(!existsSync(realArchive))('the captured retried session exports correctly (#271)', () => {
  it('maps assistant/attempt from the live archive', async () => {
    // Imported from the command module, which owns the walker on this branch (#257).
    const { decodeZstdFrames } = await import('../src/commands/bridge.js')
    const dec = decodeZstdFrames(readFileSync(realArchive))
    expect(dec.ok).toBe(true)
    let msgs: any[] = []
    const res = await bridgeDshSession({
      source: (dec as { text: string }).text, adapter: 'engineer', caller: 'adrian',
      transport: async (_p, body: any) => { msgs = body.messages; return { status: 201, body: { id: 'live' } } },
    })
    expect(res.ok).toBe(true)
    // Derived from the archive rather than assumed: this file is REWRITTEN by every loop run, and the
    // version that passed this assertion (6 attempts, 0 settled messages) was replaced hours later by a
    // healthy run (0 attempts, several settled messages) — so pinning `attempts > 0` tested the calendar,
    // not the mapping. What must hold for ANY real archive is that every assistant-side event survives.
    const events = (dec as { text: string }).text.trim().split('\n').map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) as any[]
    const settled = events.filter((e) => e.type === 'assistant/message').length
    const attempts = events.filter((e) => e.type === 'assistant/attempt').length

    const asst = msgs.filter((m: any) => m.role === 'assistant')
    expect(asst.length, 'assistant-side events were dropped: the export lost the model output').toBe(settled + attempts)
    expect(res.counts!.attempts).toBe(attempts)
    if (attempts > 0) {
      // Retry metadata only exists where there were retries; asserted conditionally so a clean run of a
      // healthy session cannot be mistaken for a regression in the mapping.
      expect(asst.some((m: any) => (m.meta?.retries ?? []).length > 0), 'retry history lost on live data').toBe(true)
    }
    expect(res.assistantIds!.length).toBe(asst.length)
    expect(Object.keys(res.counts!.skippedTypes!).length, 'no skipped events on a real 30+-event archive').toBeGreaterThan(0)
  })
})

/**
 * #305: dsh already records a human's ↑/↓ as `feedback/message-put` **inside the session archive**, and
 * the bridge exported it as nothing — the event type landed in `skippedTypes`, which is #230's dead-field
 * pattern applied to a data path. A trainer then never saw a single human judgement.
 */
describe('verdicts recorded in dsh are exported (#305)', () => {
  const turnEvents = (): DshEvent[] => [
    { type: 'user/message', seq: 1, data: { id: 'u1', content: [{ type: 'text', text: 'make the tests pass' }] } },
    { type: 'assistant/message', seq: 2, data: { id: 'a1', content: [{ type: 'text', text: 'run pnpm -r test' }] } },
    { type: 'user/message', seq: 3, data: { id: 'u2', content: [{ type: 'text', text: 'still failing' }] } },
    { type: 'assistant/message', seq: 4, data: { id: 'a2', content: [{ type: 'text', text: 'the lockfile was stale' }] } },
  ]
  const put = (over: Record<string, unknown> = {}): DshEvent => ({
    type: 'feedback/message-put', seq: 5,
    data: {
      sessionId: 'sess-dsh-1',
      item: { messageId: 'a1', rating: 'negative', version: 'v1', createdAt: 1, updatedAt: 1, ...over },
    },
  })

  it('turns a negative rating into a -3 human verdict joined to its pair', async () => {
    const { toMessages } = await import('../src/lib/dsh-bridge.js')
    const mapped = toMessages([...turnEvents(), put()])
    const v = (mapped as any).feedback?.find((f: any) => f.message_id === 'a1')
    expect(v, 'a human ↓ was dropped from the export').toBeTruthy()
    expect(v.reward).toBe(-3)
    expect(v.source).toBe('human')
    // The pairing is what makes the signal analysable: the human message that followed the rated turn.
    expect(v.pair_message_id).toBe('u2')
  })

  it('maps a positive rating to +3', async () => {
    const { toMessages } = await import('../src/lib/dsh-bridge.js')
    const mapped = toMessages([...turnEvents(), put({ rating: 'positive' })])
    expect((mapped as any).feedback.find((f: any) => f.message_id === 'a1').reward).toBe(3)
  })

  it('carries the note verbatim as feedback_text', async () => {
    const { toMessages } = await import('../src/lib/dsh-bridge.js')
    const mapped = toMessages([...turnEvents(), put({ note: 'It guessed at the file path.' })])
    expect((mapped as any).feedback[0].feedback_text).toBe('It guessed at the file path.')
  })

  it('never defaults an unknown rating to positive', async () => {
    /**
     * Defaulting an unrecognised rating would invent approval the human did not give — the failure mode
     * #299 exists to prevent, on the human side of the store.
     */
    const { toMessages } = await import('../src/lib/dsh-bridge.js')
    const mapped = toMessages([...turnEvents(), put({ rating: 'neutral-ish' })])
    expect((mapped as any).feedback ?? []).toHaveLength(0)
    expect(mapped.skippedTypes['feedback/message-put']).toBe(1)
  })

  it('a later put for the same message replaces the earlier verdict', async () => {
    const { toMessages } = await import('../src/lib/dsh-bridge.js')
    const mapped = toMessages([...turnEvents(), put({ rating: 'negative' }), put({ rating: 'positive', version: 'v2' })])
    const forA1 = (mapped as any).feedback.filter((f: any) => f.message_id === 'a1')
    expect(forA1).toHaveLength(1)
    expect(forA1[0].reward).toBe(3)
  })

  it('a delete removes the verdict instead of exporting a zero', async () => {
    const { toMessages } = await import('../src/lib/dsh-bridge.js')
    const mapped = toMessages([...turnEvents(), put({ rating: 'positive' }),
      { type: 'feedback/message-delete', seq: 6, data: { sessionId: 'sess-dsh-1', messageId: 'a1' } } as DshEvent])
    expect(((mapped as any).feedback ?? []).filter((f: any) => f.message_id === 'a1')).toHaveLength(0)
  })

  it('no longer counts verdict events as unhandled when they map', async () => {
    const { toMessages } = await import('../src/lib/dsh-bridge.js')
    const mapped = toMessages([...turnEvents(), put()])
    expect(mapped.skippedTypes['feedback/message-put'] ?? 0).toBe(0)
  })
})

/**
 * #305 (export half): the mapping is worthless if the run never posts it.
 */
describe('a recorded verdict is posted on export (#305)', () => {
  const archiveWithVerdict = (): string => [
    '{"type":"session","version":4}',
    '{"type":"user/message","seq":1,"data":{"id":"u1","content":[{"type":"text","text":"make tests pass"}]}}',
    '{"type":"assistant/message","seq":2,"data":{"id":"a1","content":[{"type":"text","text":"run pnpm -r test"}]}}',
    '{"type":"user/message","seq":3,"data":{"id":"u2","content":[{"type":"text","text":"still red"}]}}',
    '{"type":"feedback/message-put","seq":4,"data":{"sessionId":"sess-1","item":{"messageId":"a1","rating":"negative","version":"v1","createdAt":1,"updatedAt":1}}}',
  ].map((l) => l + '\n').join('')

  it('posts the human verdict with source and pair, without any --corrections flag', async () => {
    const { bridgeDshSession } = await import('../src/lib/dsh-bridge.js')
    const posts: Array<{ path: string; body: any }> = []
    await bridgeDshSession({
      source: archiveWithVerdict(), adapter: 'engineer', caller: 'adrian',
      transport: async (path: string, body: any) => { posts.push({ path, body }); return { status: 201, body: { id: 'sess-1' } } },
    } as never)
    const fb = posts.filter((p) => p.path === '/v1/data/feedback')
    expect(fb.length, 'a recorded verdict was never posted').toBe(1)
    expect(fb[0].body.reward).toBe(-3)
    expect(fb[0].body.source).toBe('human')
    expect(fb[0].body.pair_message_id).toBe('u2')
    expect(fb[0].body.session_id).toBe('sess-1')
  })

  it('exports into the caller-named session so the earlier live verdict joins (#303)', async () => {
    const { bridgeDshSession } = await import('../src/lib/dsh-bridge.js')
    const seen: any[] = []
    await bridgeDshSession({
      source: archiveWithVerdict(), adapter: 'engineer', caller: 'adrian', sessionId: 'sess-dsh-9',
      transport: async (path: string, body: any) => { seen.push({ path, body }); return { status: 201, body: { id: 'sess-dsh-9' } } },
    } as never)
    const sessionPost = seen.find((s) => s.path === '/v1/data/sessions')
    expect(sessionPost.body.session_id, 'the bridge minted its own id and orphaned the verdict').toBe('sess-dsh-9')
    expect(seen.find((s) => s.path === '/v1/data/feedback')!.body.session_id).toBe('sess-dsh-9')
  })
})

/**
 * #329: a session that ended in ERROR is currently exported as if it finished.
 *
 * Observed on this machine with dsh 0.2.2-rc.5: after 53 steps the archive's final event was
 *   {"type":"turn/end","data":{"reason":{"kind":"error","error":{"message":"… flush on a closed handle"}}}}
 * while `ARCHIVE_COPIED` still succeeded — so SAIP read a truncated-but-valid transcript, exported it, and
 * a verdict could attach to a turn that never completed. `turn/end` fell through to `skippedTypes`, which
 * counts the event and discards its meaning. A partial transcript must never be indistinguishable from a
 * complete one (#196b: output describes reality; #305: verdicts join a faithful archive).
 */
describe('the terminal state of a session is captured (#329)', () => {
  const errored = readFileSync(join(here, '..', 'fixtures', 'dsh-session-errored.jsonl'), 'utf8')

  it('reports the error reason instead of calling the session complete', async () => {
    const res = await bridgeDshSession({
      source: errored, adapter: 'engineer', caller: 'adrian',
      transport: async () => ({ status: 201, body: { id: 's' } }),
    })
    expect(res.terminal?.kind, `terminal was ${JSON.stringify(res.terminal)}`).toBe('error')
    expect(res.incomplete).toBe(true)
    expect(String(res.terminal?.message ?? '')).toMatch(/flush on a closed handle/)
  })

  it('sends the terminal state to the data API so the stored record carries it', async () => {
    let sent: any = null
    await bridgeDshSession({
      source: errored, adapter: 'engineer', caller: 'adrian',
      transport: async (path: string, body: any) => { if (path === '/v1/data/sessions') sent = body; return { status: 201, body: { id: 's-err' } } },
    })
    expect(sent, 'no session POST was made').toBeTruthy()
    expect(sent.terminal?.kind).toBe('error')
  })

  it('still marks a completed session as complete, so the check is not a blanket refusal', async () => {
    let sent: any = null
    const res = await bridgeDshSession({
      source: readFileSync(join(here, '..', 'fixtures', 'dsh-session-retried.jsonl'), 'utf8'),
      adapter: 'engineer', caller: 'adrian',
      transport: async (path: string, body: any) => { if (path === '/v1/data/sessions') sent = body; return { status: 201, body: { id: 's2' } } },
    })
    expect(res.incomplete, 'a normally finished session must not be flagged').toBe(false)
    expect(sent.terminal?.kind ?? 'completed').toBe('completed')
  })

  it('exports the messages anyway — the transcript is evidence even when the turn failed', async () => {
    let msgs: any[] = []
    const res = await bridgeDshSession({
      source: errored, adapter: 'engineer', caller: 'adrian',
      transport: async (_p: string, body: any) => { msgs = body.messages ?? msgs; return { status: 201, body: { id: 's3' } } },
    })
    expect(res.ok, 'an errored session must still be exportable and reported, not dropped').toBe(true)
    expect(msgs.length, 'nothing was exported').toBeGreaterThan(0)
  })
})
