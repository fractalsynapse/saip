/**
 * HttpVllmBackend tests.
 *
 * These run against a real in-process HTTP server, not a mock of `fetch`, because the
 * failure modes worth pinning are wire-level: SSE frame parsing, chunk boundaries arriving
 * mid-frame, timeout aborts, and which errors are safe to retry. A stubbed fetch would
 * test our reading of the OpenAI SDK docs rather than our client.
 */
import { describe, it, expect, afterAll, beforeEach } from 'vitest'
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

afterAll(async () => { await new Promise<void>((r) => server?.close(() => r())) })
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
