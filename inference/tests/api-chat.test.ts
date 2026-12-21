import { describe, it, expect } from 'vitest'
import { fileURLToPath } from 'node:url'
import { createApp } from '../src/index.js'
import { MemoryStorage } from '../src/lib/backends.js'
import type { VllmBackend, VllmChatRequest, VllmChatResponse } from '../src/lib/backends.js'

const repoConfig = fileURLToPath(new URL('../../saip.yaml', import.meta.url))

class FakeVllm implements VllmBackend {
  public last?: VllmChatRequest
  /** Override the reply for cases that need one (tool calls, truncation); default below. */
  public response?: VllmChatResponse
  async chat(req: VllmChatRequest): Promise<VllmChatResponse> {
    this.last = req
    if (this.response) return this.response
    return {
      id: 'chatcmpl-fake',
      created: 1705312200,
      model: req.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'hello there' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 42, completion_tokens: 128, total_tokens: 170 },
    }
  }
}

async function boot(vllm: VllmBackend, _opts: Record<string, unknown> = {}) {
  // These tests exercise chat behavior, not auth → run under explicit dev mode.
  const base = (await import('../src/lib/config.js')).loadConfig(repoConfig)
  const ctx = (await createApp({
    storage: new MemoryStorage(),
    config: { ...base, security: { dev_mode: true, api_tokens: [] } }, configPath: repoConfig,
    vllm,
    latestVersion: (n) => ({ engineer: 3, 'engineer-knowledge': 42, 'engineer-behavior': 18 }[n]),
  })) as any
  return ctx.apiChat.app
}

describe('tool calling is carried through the gateway (#239)', () => {
  /**
   * A harness is a tool-calling agent, so these fields are what §D needs. Asserted at the wire boundary
   * (what the backend was actually asked for) because before #239 the route never read them and the
   * caller got a cheerful 200 of prose about a tool the model was never offered. A status-only test would
   * have passed the entire time the feature was missing — the same lesson as #225's auth and #238's usage.
   */
  it('forwards tools and tool_choice to the engine', async () => {
    const tools = [{ type: 'function', function: { name: 'get_time', description: 'now', parameters: { type: 'object', properties: {} } } }]
    const vllm = new FakeVllm()
    vllm.response = {
      id: 'c1', created: 1, model: 'engineer-behavior@000018',
      choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_time', arguments: '{}' } }] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
    } as any
    const app = await boot(vllm, { tools, tool_choice: 'required' })
    const res = await app.request('/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'engineer-behavior', messages: [{ role: 'user', content: 'time?' }], tools, tool_choice: 'required' }),
    })
    expect(vllm.last?.tools, 'tools never reached the backend').toEqual(tools)
    expect((vllm.last as any)?.tool_choice).toBe('required')
    const body = await res.json()
    expect(body.choices[0].message.tool_calls?.[0]?.function?.name).toBe('get_time')
    expect(body.choices[0].finish_reason).toBe('tool_calls')
  })

  it('replays an assistant tool_calls turn and its tool result without loss', async () => {
    const messages = [
      { role: 'user', content: 'time?' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_time', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: '12:00' },
    ]
    const vllm = new FakeVllm()
    const app = await boot(vllm)
    await app.request('/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'engineer-behavior', messages }),
    })
    // Nothing may be stripped: an agent that cannot replay its own tool history cannot continue a task.
    expect(vllm.last?.messages).toEqual(messages)
    expect((vllm.last!.messages[1] as any).tool_calls).toHaveLength(1)
    expect((vllm.last!.messages[2] as any).tool_call_id).toBe('call_1')
    expect(vllm.last!.messages[1].content).toBeNull()
  })

  it('refuses tool_choice with no tools instead of quietly ignoring it', async () => {
    const vllm = new FakeVllm()
    const app = await boot(vllm)
    const res = await app.request('/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'engineer-behavior', messages: [{ role: 'user', content: 'x' }], tool_choice: 'required' }),
    })
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('unsupported_option')
    expect(body.error.message).toMatch(/tools/)
    expect(vllm.last, 'the engine must not be called for a request that was refused').toBeUndefined()
  })

  it('forwards tool-call deltas on the streaming path untouched', async () => {
    // vLLM splits a call across chunks by index; reassembling server-side would lose fragments the
    // client needs and duplicate what OpenAI's own protocol already defines.
    const tools = [{ type: 'function', function: { name: 'get_time', parameters: {} } }]
    const app = await boot({
      async chat() { throw new Error('stream path must not call chat') },
      async * stream() {
        yield { id: 's1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'get_time', arguments: '' } }] } }] } as any
        yield { id: 's1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"x":1}' } }] } }] } as any
        yield { id: 's1', choices: [], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } } as any
      },
    })
    const res = await app.request('/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'engineer-behavior', messages: [{ role: 'user', content: 'x' }], stream: true, tools }),
    })
    const text = await res.text()
    expect(text).toContain('call_1')
    expect(text).toContain('total_tokens')
    expect(text.trim().endsWith('data: [DONE]')).toBe(true)
  })
})

describe('a streamed response carries the engine\'s real outcome (#238)', () => {
  /**
   * When the backend has no `stream()`, api-chat synthesizes an SSE body from the single response it
   * got. The first version hardcoded `finish_reason: 'stop'` and dropped `usage`, so a generation
   * truncated by `max_tokens` reported a clean stop over SSE and the truth over JSON — one answer, two
   * endings depending on transport. A harness consumer reading the stream is the one that gets misled.
   */
  it('forwards a length-truncated finish_reason through the synthesized stream', async () => {
    const app = await boot({
      async chat() {
        return {
          id: 'cmpl-1', object: 'chat.completion', created: 1, model: 'engineer-behavior@000018',
          choices: [{ index: 0, message: { role: 'assistant', content: 'cut off' }, finish_reason: 'length' }],
          usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
        } as any
      },
    })
    const res = await app.request('/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'engineer-behavior', messages: [{ role: 'user', content: 'x' }], stream: true, max_tokens: 3 }),
    })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).toContain('"finish_reason":"length"')
    expect(text).not.toContain('"finish_reason":"stop"')
    expect(text.trim().endsWith('data: [DONE]')).toBe(true)
  })

  it('carries usage into the synthesized stream when the backend reports it', async () => {
    const app = await boot({
      async chat() {
        return {
          id: 'cmpl-2', object: 'chat.completion', created: 1, model: 'engineer-behavior@000018',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 7, completion_tokens: 9, total_tokens: 16 },
        } as any
      },
    })
    const res = await app.request('/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'engineer-behavior', messages: [{ role: 'user', content: 'x' }], stream: true }),
    })
    const text = await res.text()
    expect(text, 'the synthesized stream dropped usage; a streaming consumer sees zero cost').toContain('total_tokens')
  })
})

describe('POST /v1/chat/completions', () => {
  it('returns an OpenAI envelope with the resolved concrete adapter as model', async () => {
    const vllm = new FakeVllm()
    const app = await boot(vllm)
    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer whoever' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.object).toBe('chat.completion')
    expect(body.choices[0].message.content).toBe('hello there')
    expect(body.usage.total_tokens).toBe(170)
    // default user → engineer composite; served id is the compiled artifact version
    expect(body.model).toMatch(/^engineer@/)
    expect(vllm.last?.model).toMatch(/^engineer@/)
  })

  it('resolves to the default user when no Authorization header is present (never 401)', async () => {
    const app = await boot(new FakeVllm())
    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.model).toMatch(/@/)
  })

  it('honors an explicit model override in the request body', async () => {
    const vllm = new FakeVllm()
    const app = await boot(vllm)
    await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'engineer-behavior@latest', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(vllm.last?.model).toBe('engineer-behavior@000018')
  })

  it('streams SSE chunks ending with [DONE]', async () => {
    const app = await boot(new FakeVllm())
    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    const text = await res.text()
    expect(text).toContain('data:')
    expect(text).toContain('[DONE]')
  })
})

/**
 * #342 — the gateway must be able to ask the engine for an answer without a reasoning trace.
 *
 * Measured against the live vLLM v0.31.0 engine on this machine, same prompt at `temperature: 0`:
 *   without `chat_template_kwargs` → 117 completion tokens, content `"Thinking Process:\n\n1. **Analyze…"`
 *   with `{enable_thinking: false}` → **3 tokens, content `"PONG"`**
 * The trace is why a 12-prompt adapter comparison cost more than 3× the training job it evaluated, and why
 * the first quality runs scored `-5` for truncation that was entirely mine. A passthrough at the seam is the
 * smallest change that reaches the engine, so the platform stops deciding this for its callers.
 */
describe('chat_template_kwargs passthrough (#342)', () => {
  const headers = { 'content-type': 'application/json' }
  it('forwards the field to the engine when the caller sends one', async () => {
    const backend = new FakeVllm()
    const app = await boot(backend)
    const res = await app.request('/v1/chat/completions', {
      method: 'POST', headers,
      body: JSON.stringify({ model: 'engineer-behavior', messages: [{ role: 'user', content: 'PONG' }],
        chat_template_kwargs: { enable_thinking: false } }),
    })
    expect(res.status).toBe(200)
    expect(backend.last?.chat_template_kwargs, 'accepted at the route and dropped before the engine (#230)')
      .toEqual({ enable_thinking: false })
  })

  it('sends nothing when the caller does not ask, so chatting is unaffected', async () => {
    const backend = new FakeVllm()
    const app = await boot(backend)
    await app.request('/v1/chat/completions', {
      method: 'POST', headers,
      body: JSON.stringify({ model: 'engineer-behavior', messages: [{ role: 'user', content: 'PONG' }] }),
    })
    expect(backend.last?.chat_template_kwargs, 'chat must not suppress reasoning by default').toBeUndefined()
  })
})
