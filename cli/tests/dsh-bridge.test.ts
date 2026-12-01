import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import * as zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'
import { MemoryStorage } from '@saip/shared'
import { bridgeDshSession } from '../src/lib/dsh-bridge.js'

const here = dirname(fileURLToPath(import.meta.url))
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
    const res = await bridgeDshSession({ source: fixture, adapter: 'coding', caller: 'adrian', transport })
    expect(res.sessionId).toBe('sess-20261128-001')
    expect(posted[0].path).toBe('/v1/data/sessions')
    expect(posted[0].body.adapter_id).toBe('coding')
    expect(posted[0].body.caller).toBe('adrian')
  })

  it('preserves tool activity structurally — not flattened into prose', async () => {
    let messages: any[] = []
    await bridgeDshSession({
      source: fixture, adapter: 'coding', caller: 'adrian',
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
      source: fixture, adapter: 'coding', caller: 'adrian',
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
        source: fixture, adapter: 'coding', caller: 'adrian',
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
      source: fixture, adapter: 'coding', caller: 'adrian',
      transport: async (_p, b: any) => { forward.push(...b.messages.map((m: any) => m.id)); return { status: 201, body: { id: 's1' } } },
    })
    const reversed = fixture.trim().split('\n').reverse().join('\n')
    const back: string[] = []
    await bridgeDshSession({
      source: reversed, adapter: 'coding', caller: 'adrian',
      transport: async (_p, b: any) => { back.push(...b.messages.map((m: any) => m.id)); return { status: 201, body: { id: 's2' } } },
    })
    expect(back).not.toEqual(forward)
  })
})

describe('the bridge never invents a reward (#252)', () => {
  it('exports zero feedback records when no corrections are supplied', async () => {
    const posted: string[] = []
    const res = await bridgeDshSession({
      source: fixture, adapter: 'coding', caller: 'adrian',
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
      source: fixture, adapter: 'coding', caller: 'adrian', corrections,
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
      source: fixture, adapter: 'coding', caller: 'adrian',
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
      source: fixture, adapter: 'coding', caller: 'adrian',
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
      source: '', adapter: 'coding', caller: 'adrian',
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
describe('the real gateway accepts what the bridge produces (#252)', () => {
  async function realGateway() {
    const storage = new MemoryStorage()
    const { loadConfig } = await import('../../inference/src/lib/config.js')
    const { createApp } = await import('../../inference/src/index.js')
    const cfg = loadConfig(fileURLToPath(new URL('../../saip.yaml', import.meta.url)))
    const ctx = (await createApp({
      storage,
      config: { ...cfg, security: { dev_mode: true, api_tokens: [] } },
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
      source: fixture, adapter: 'coding', caller: 'adrian', transport: gatewayTransport(ctx),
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
      source: fixture, adapter: 'coding', caller: 'adrian',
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
      source: fixture, adapter: 'coding', caller: 'adrian',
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
    })) as any
    const res = await bridgeDshSession({
      source: fixture, adapter: 'coding', caller: 'adrian',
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

    /**
     * Correction to the claim this test originally made (#268): I asserted the whole-buffer call truncates
     * to frame 1, and reproduced that once on a real harness archive (`.h4.zst`: 1 event whole-buffer, 20
     * by frame walking) — but the archive was deleted, and a synthetic concatenated stream decodes fully
     * through `zlib.zstdDecompressSync`. So the *mechanism* I described is not established, and an
     * assertion that depends on it would be a claim about Node's decoder rather than about this code.
     *
     * What is verified and asserted instead: frame walking returns every event for a multi-frame stream
     * (the behaviour this function must guarantee, whichever decoder path a given input takes), and a
     * stream whose frame cannot be decoded is reported as an error rather than yielding a partial read.
     * The walker stays because it is strictly more general, not because the old story was right.
     */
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
      source: (decoded as { text: string }).text, adapter: 'coding', caller: 'adrian',
      transport: async (_p, body: any) => { posted = body.messages; return { status: 201, body: { id: 's' } } },
    })
    expect(res.ok).toBe(true)
    expect(posted.length, 'events beyond the first frame were dropped before export').toBe(2)
    // No assistant message preceded the call, so the mapping gives it its own (documented behaviour: a
    // tool call is never dropped). Asserting `posted[0]` would assert a different rule than the one shipped.
    expect(posted.some((m: any) => m.tool_calls?.length === 1), 'the tool call was lost').toBe(true)
  })

  it('an undecodable frame is an error, never a short read (#268)', async () => {
    const { decodeZstdFrames } = await import('../src/commands/bridge.js')
    const good = frame('{"type":"user/message","seq":1,"data":{"id":"u","content":[{"type":"text","text":"x"}]}}\n')
    const mangled = Buffer.concat([good, Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.from('this is not a zstd frame body')])
    const r = decodeZstdFrames(mangled)
    expect(r.ok, 'a corrupt trailing frame must not be reported as success with lost data').toBe(false)
    expect((r as { error: string }).error).toMatch(/frame 1/)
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
