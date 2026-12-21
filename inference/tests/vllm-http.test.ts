/**
 * HttpVllmBackend tests.
 *
 * These run against a real in-process HTTP server, not a mock of `fetch`, because the
 * failure modes worth pinning are wire-level: SSE frame parsing, chunk boundaries arriving
 * mid-frame, timeout aborts, and which errors are safe to retry. A stubbed fetch would
 * test our reading of the OpenAI SDK docs rather than our client.
 */
import { describe, it, expect, afterAll, afterEach, beforeEach } from 'vitest'
import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { HttpVllmBackend, VllmBackendError } from '../src/lib/vllm-http.js'
import type { VllmChatRequest } from '../src/lib/backends.js'

type Handler = (req: any, body: string, res: ServerResponse) => void

let server: Server | undefined
let port = 0
let handler: Handler = (_req, _body, res) => { res.end('{}') }
let requests: Array<{ path: string; body: any; headers: Record<string, unknown> }> = []

function start(h: Handler): Promise<string> {
  handler = h
  return new Promise((resolve) => {
    const create = () => {
      server = createServer((req, res) => {
        let raw = ''
        req.on('data', (c) => { raw += c })
        req.on('end', () => {
          requests.push({ path: req.url ?? '', body: raw ? JSON.parse(raw) : undefined, headers: req.headers })
          handler(req, raw, res)
        })
      })
      server!.listen(0, '127.0.0.1', () => {
        port = (server!.address() as AddressInfo).port
        resolve(`http://127.0.0.1:${port}/v1`)
      })
    }
    // #413: close the previous listener before binding a new one. start() used to reassign `server`
    // without closing the old one, leaking a listening socket per test; afterAll closed only the
    // last. Under shuffled order a leaked SSE handler answered a later JSON test → text/event-stream.
    if (server) server.close(() => create())
    else create()
  })
}

const json = (obj: unknown, status = 200) => (_req: any, _body: string, res: ServerResponse) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(obj))
}

const CHAT_OK = {
  id: 'chatcmpl-1', object: 'chat.completion', created: 1700000000,
  model: 'general@42',
  choices: [{ index: 0, message: { role: 'assistant', content: 'hi from engine' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 },
}

const reqOf = (over: Partial<VllmChatRequest> = {}): VllmChatRequest => ({
  model: 'general@42', messages: [{ role: 'user', content: 'hello' }], ...over,
})

// #413: guarantee teardown of EVERY listener after each test, not just the last at afterAll.
afterEach(async () => {
  await new Promise<void>((r) => { if (server) server.close(() => r()); else r() })
  server = undefined
  port = 0
})
afterAll(async () => { await new Promise<void>((r) => { if (server) server.close(() => r()); else r() }) })
beforeEach(() => { requests = [] })

describe('HttpVllmBackend.chat', () => {
  it('POSTs to /chat/completions and returns the normalized shape', async () => {
    const base = await start(json(CHAT_OK))
    const backend = new HttpVllmBackend({ baseUrl: base })
    const res = await backend.chat(reqOf({ temperature: 0.2, max_tokens: 50 }))

    expect(requests[0].path).toBe('/v1/chat/completions')
    expect(requests[0].body.model).toBe('general@42')
    expect(requests[0].body.messages).toEqual([{ role: 'user', content: 'hello' }])
    expect(requests[0].body.temperature).toBe(0.2)
    expect(res.choices[0].message.content).toBe('hi from engine')
    expect(res.usage).toEqual({ prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 })
    await backend.close?.()
  })

  it('passes the resolved adapter as `model` — vLLM serves a loaded LoRA by name', async () => {
    const base = await start(json(CHAT_OK))
    const backend = new HttpVllmBackend({ baseUrl: base })
    await backend.chat(reqOf({ model: 'coding@18' }))
    expect(requests[0].body.model).toBe('coding@18')
    await backend.close?.()
  })

  it('accepts a base URL with or without a trailing slash and with or without /v1', async () => {
    // #413: set up THIS test's own JSON server. It used to reuse the module-level port/handler left
    // by whichever test ran before it — under shuffle that was an SSE handler, so the chat call got
    // text/event-stream and failed. Order-independent now.
    await start(json(CHAT_OK))
    for (const form of [`http://127.0.0.1:${port}/v1/`, `http://127.0.0.1:${port}/v1`, `http://127.0.0.1:${port}`]) {
      requests = []
      const backend = new HttpVllmBackend({ baseUrl: form })
      await backend.chat(reqOf())
      expect(requests[0].path).toBe('/v1/chat/completions')
      await backend.close?.()
    }
  })

  it('sends a bearer token only when configured', async () => {
    const base = await start(json(CHAT_OK))
    await new HttpVllmBackend({ baseUrl: base }).chat(reqOf())
    expect(requests[0].headers.authorization).toBeUndefined()

    const b2 = new HttpVllmBackend({ baseUrl: base, apiKey: 'sk-engine' })
    await b2.chat(reqOf())
    expect(requests[1].headers.authorization).toBe('Bearer sk-engine')
    await b2.close?.()
  })
})

describe('HttpVllmBackend failure mapping', () => {
  it('maps an engine error status to a VllmBackendError with the engine message forwarded', async () => {
    const base = await start(json({ error: { message: 'CUDA out of memory' } }, 500))
    const backend = new HttpVllmBackend({ baseUrl: base })
    const err = await backend.chat(reqOf()).catch((e) => e as VllmBackendError)
    expect(err).toBeInstanceOf(VllmBackendError)
    expect(err.status).toBe(500)
    expect(err.kind).toBe('backend_error')
    expect(err.message).toContain('CUDA out of memory')
    await backend.close?.()
  })

  it('does NOT retry a 4xx/5xx — resending a generation can duplicate sessions', async () => {
    const base = await start(json({ error: { message: 'no such model' } }, 404))
    const backend = new HttpVllmBackend({ baseUrl: base, retries: 3 })
    await backend.chat(reqOf()).catch(() => undefined)
    expect(requests).toHaveLength(1)
    await backend.close?.()
  })

  it('retries a connection refusal up to the configured bound', async () => {
    // Point at a port nothing listens on: a socket-level failure, not an HTTP status.
    const backend = new HttpVllmBackend({ baseUrl: 'http://127.0.0.1:1/v1', retries: 2 })
    const err = await backend.chat(reqOf()).catch((e) => e as VllmBackendError)
    expect(err.kind).toBe('backend_unavailable')
    await backend.close?.()
  })

  it('surfaces a slow engine as a timeout, distinct from an error', async () => {
    const base = await start((_req, _body, res) => { /* never respond */ })
    const backend = new HttpVllmBackend({ baseUrl: base, timeoutMs: 120 })
    const err = await backend.chat(reqOf()).catch((e) => e as VllmBackendError)
    expect(err).toBeInstanceOf(VllmBackendError)
    expect(err.kind).toBe('backend_timeout')
    await backend.close?.()
  })

  it('reports a malformed engine body as a backend error, not a crash', async () => {
    const base = await start((_req, _body, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('<html>proxy error</html>') })
    const backend = new HttpVllmBackend({ baseUrl: base })
    const err = await backend.chat(reqOf()).catch((e) => e as VllmBackendError)
    expect(err.kind).toBe('backend_error')
    expect(err.message).toMatch(/expected json|malformed/i)
    await backend.close?.()
  })
})

describe('HttpVllmBackend.stream', () => {
  /** Write SSE frames with deliberate split points to exercise buffering. */
  const sse = (frames: string[], chunkDelay = 0) => async (_req: any, _body: string, res: ServerResponse) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const f of frames) {
      // Split each frame across writes to prove the parser buffers partial reads.
      const half = Math.ceil(f.length / 2)
      res.write(f.slice(0, half))
      if (chunkDelay) await new Promise((r) => setTimeout(r, chunkDelay))
      res.write(f.slice(half))
      if (chunkDelay) await new Promise((r) => setTimeout(r, chunkDelay))
    }
    res.end()
  }

  it('parses OpenAI SSE chunks into objects and stops at [DONE]', async () => {
    const frames = [
      'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"He"}}]}\n\n',
      ': keepalive comment\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"llo"}}]}\n\n',
      'data: [DONE]\n\n',
    ]
    const base = await start(sse(frames, 1))
    const backend = new HttpVllmBackend({ baseUrl: base })
    const chunks: any[] = []
    for await (const c of backend.stream!(reqOf({ stream: true as never }))) chunks.push(c)

    expect(chunks.map((c) => c.choices[0].delta.content)).toEqual(['He', 'llo'])
    // The [DONE] sentinel is consumed, never forwarded as a chunk.
    expect(chunks.some((c) => String(c).includes('[DONE]'))).toBe(false)
    await backend.close?.()
  })

  it('marks the final chunk with the engine finish_reason', async () => {
    const frames = [
      'data: {"id":"c2","choices":[{"index":0,"delta":{"content":"x"},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ]
    const base = await start(sse(frames, 1))
    const backend = new HttpVllmBackend({ baseUrl: base })
    const chunks: any[] = []
    for await (const c of backend.stream!(reqOf())) chunks.push(c)
    expect(chunks[0].choices[0].finish_reason).toBe('stop')
    await backend.close?.()
  })

  it('maps an error status arriving before any chunk to a backend error', async () => {
    const base = await start((_req, _body, res) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'engine exploded' } }))
    })
    const backend = new HttpVllmBackend({ baseUrl: base })
    const err = await (async () => { try { for await (const _c of backend.stream!(reqOf())) { /* noop */ } } catch (e) { return e as VllmBackendError } })()
    expect(err).toBeInstanceOf(VllmBackendError)
    expect(err.message).toContain('engine exploded')
    await backend.close?.()
  })

  it('aborts a stalled stream on timeout', async () => {
    const base = await start((_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"id":"s","choices":[{"index":0,"delta":{"content":"a"}}]}\n\n')
      // then hang forever
    })
    const backend = new HttpVllmBackend({ baseUrl: base, timeoutMs: 150 })
    const seen: any[] = []
    let caught: VllmBackendError | undefined
    try {
      for await (const c of backend.stream!(reqOf())) seen.push(c)
    } catch (e) { caught = e as VllmBackendError }
    expect(seen).toHaveLength(1)          // first chunk delivered before the stall
    expect(caught?.kind).toBe('backend_timeout')
    await backend.close?.()
  })
})

describe('streaming usage and truncation (#238)', () => {
  /**
   * vLLM only emits a final usage chunk on a stream when the request carries
   * `stream_options: { include_usage: true }`. Nothing in SAIP sent it, so every streamed
   * generation reported no token counts — which the harness needs for cost/telemetry and the gateway's
   * own session recording already claims to store. Asserted on the wire because the parse side was
   * already tested and this half was simply absent.
   */
  it('asks the engine for usage in the stream', async () => {
    const base = await start(async (_req, _raw, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
    })
    const backend = new HttpVllmBackend({ baseUrl: base })
    for await (const _c of backend.stream!({ model: 'coding@000001', messages: [{ role: 'user', content: 'x' }], stream: true } as any)) { /* drain */ }
    const sent = requests[requests.length - 1].body
    expect(sent.stream).toBe(true)
    expect(sent.stream_options).toEqual({ include_usage: true })
    await backend.close?.()
  })

  it('passes a usage-only final chunk through instead of dropping it', async () => {
    // vLLM's usage chunk has no choices; a parser that requires delta/choices silently loses the counts.
    const frames = [
      'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n',
      'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":11,"completion_tokens":5,"total_tokens":16}}\n\n',
      'data: [DONE]\n\n',
    ]
    const base = await start(async (_req, _raw, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const f of frames) res.write(f)
      res.end()
    })
    const backend = new HttpVllmBackend({ baseUrl: base })
    const seen: any[] = []
    for await (const c of backend.stream!({ model: 'coding', messages: [{ role: 'user', content: 'x' }], stream: true } as any)) seen.push(c)
    expect(seen.some((c) => c.usage?.total_tokens === 16), `usage chunk dropped: ${JSON.stringify(seen.map((c) => Object.keys(c)))}`).toBe(true)
    await backend.close?.()
  })
})

describe('the response projection preserves tool calls (#239)', () => {
  /**
   * `chat()` rebuilds each choice field by field. The first version kept only role/content, so a real
   * vLLM tool response arrived with `finish_reason: tool_calls` and the calls themselves gone — observed
   * on hardware, invisible in every unit test because the fakes returned a finished message object and
   * skipped this projection entirely. Testing the parser, not the route, is what closes that gap.
   */
  it('keeps tool_calls and a null content from the engine', async () => {
    const base = await start(json({
      id: 'chatcmpl-t', object: 'chat.completion', created: 1, model: 'coding@000002',
      choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_time', arguments: '{}' } }] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 268, completion_tokens: 27, total_tokens: 295 },
    }))
    const backend = new HttpVllmBackend({ baseUrl: base })
    const res = await backend.chat({ model: 'coding@000002', messages: [{ role: 'user', content: 'time?' }] })
    const msg = res.choices[0].message as any
    expect(msg.tool_calls, 'the engine offered tool calls and the projection dropped them').toHaveLength(1)
    expect(msg.tool_calls[0].function.name).toBe('get_time')
    expect(msg.content, 'null content must stay null, not become an empty string').toBeNull()
    expect(res.choices[0].finish_reason).toBe('tool_calls')
    await backend.close?.()
  })

  it('preserves a tool result message identity when replaying history', async () => {
    // Outbound direction: the request body is serialized wholesale, but a tool result must survive the
    // route's own message handling too — asserted here so a future "normalization" cannot strip it.
    const base = await start(json(CHAT_OK))
    const backend = new HttpVllmBackend({ baseUrl: base })
    await backend.chat({
      model: 'coding@000002',
      messages: [
        { role: 'user', content: 'x' } as any,
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] } as any,
        { role: 'tool', tool_call_id: 'c1', content: 'ok' } as any,
      ],
    })
    const sent = requests[requests.length - 1].body
    expect(sent.messages[1].tool_calls).toHaveLength(1)
    expect(sent.messages[2].tool_call_id).toBe('c1')
    expect(sent.messages[1].content).toBeNull()
    await backend.close?.()
  })
})

describe('loadLora idempotence (#240)', () => {
  /**
   * The gateway remembers what it registered per **process**; vLLM remembers per **engine lifetime**.
   * Those two states diverge every time the gateway restarts while the engine keeps running — the
   * normal sequence after `saip sleep`/`awake`, a config change, or a crash-restart. The loader then
   * re-sends a registration the engine answers with HTTP 400 `has already been loaded`, and the naive
   * "engine refused" path fails every subsequent request for a adapter that is in fact loaded and usable.
   *
   * Confirmed against the live engine during #238's verification: a manual `/v1/load_lora_adapter`
   * followed by a gateway request produced exactly that 400. Resolution is by the engine's own model
   * list, not by matching its error text, because vendor message wording is not an interface.
   */
  it('treats an already-loaded adapter as success when the engine lists it', async () => {
    let calls = 0
    const base = await start(async (req, _raw, res) => {
      calls++
      if ((req.url ?? '').endsWith('/load_lora_adapter')) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: "The lora adapter 'coding@000002' has already been loaded." } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'coding@000002' }, { id: 'saip-instruct' }] }))
    })
    const backend = new HttpVllmBackend({ baseUrl: base })
    await expect(backend.loadLora!('coding@000002', '/adapters/coding/v000002')).resolves.toBeUndefined()
    expect(calls, 'the model list was not consulted, so refusal was decided from the error alone').toBeGreaterThanOrEqual(2)
    await backend.close?.()
  })

  it('still fails when the engine refused AND does not list the adapter', async () => {
    const base = await start(async (req, _raw, res) => {
      if ((req.url ?? '').endsWith('/load_lora_adapter')) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'lora_magnitude_vector is unsupported LoRA weight' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'saip-instruct' }] }))
    })
    const backend = new HttpVllmBackend({ baseUrl: base })
    let caught: VllmBackendError | undefined
    try { await backend.loadLora!('bad@000001', '/adapters/bad/v000001') } catch (e) { caught = e as VllmBackendError }
    expect(caught?.kind).toBe('backend_error')
    // The engine's reason survives, because that one points at the compiler.
    expect(caught?.message).toContain('lora_magnitude_vector')
    await backend.close?.()
  })
})

describe('loadLora request shape (#233)', () => {
  /**
   * The wire contract, asserted rather than assumed.
   *
   * The first implementation sent `{ lora_name, local_path }`. Every unit test passed, because they all
   * stubbed the backend — and the real vLLM 0.31.0 answered `HTTP 400 {loc: 'body.lora_path', msg: 'Field
   * required'}` on the first hardware run. Nothing in the suite could have seen it, which is the entire
   * argument for the serve-proof script existing. This test is the cheap permanent version of that
   * lesson: the body's field names are part of the interface, so they are pinned at the HTTP boundary.
   */
  it('posts lora_name and lora_path to /v1/load_lora_adapter', async () => {
    const received: Array<{ url: string; body: any }> = []
    const fetchImpl = (async (url: any, init: any) => {
      received.push({ url: String(url), body: JSON.parse(String(init.body)) })
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch

    const backend = new HttpVllmBackend({ baseUrl: 'http://127.0.0.1:9/v1', fetchImpl })
    await backend.loadLora!('coding@000012', '/adapters/coding/v000012')

    expect(received).toHaveLength(1)
    expect(received[0].url).toBe('http://127.0.0.1:9/v1/load_lora_adapter')
    expect(received[0].body).toEqual({ lora_name: 'coding@000012', lora_path: '/adapters/coding/v000012' })
    // The name that was wrong, asserted absent, so it cannot come back as a "harmless alias".
    expect(received[0].body).not.toHaveProperty('local_path')
    await backend.close?.()
  })

  it('a 400 refusal carries the engine message and is classified as backend_error', async () => {
    // Classification matters: `backend_error` means "the engine reached back and said no" (→ 502, look at
    // the adapter), whereas connectivity failures must stay `backend_unavailable` (→ 503, look at the
    // container). Collapsing them sends operators to the wrong component.
    const fetchImpl = (async () => new Response('{"error":{"message":"unsupported LoRA weight"}}', {
      status: 400, headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch
    const backend = new HttpVllmBackend({ baseUrl: 'http://127.0.0.1:9/v1', fetchImpl })
    let caught: VllmBackendError | undefined
    try { await backend.loadLora!('coding@000001', '/adapters/coding/v000001') } catch (e) { caught = e as VllmBackendError }
    expect(caught?.kind).toBe('backend_error')
    expect(caught?.message).toContain('unsupported LoRA weight')
    expect(caught?.status).toBe(400)
    await backend.close?.()
  })
})
