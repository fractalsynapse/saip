import { describe, it, expect } from 'vitest'
import { fileURLToPath } from 'node:url'
import { createApp } from '../src/index.js'
import { MemoryStorage } from '../src/lib/backends.js'
import type { VllmBackend, VllmChatRequest, VllmChatResponse } from '../src/lib/backends.js'

const repoConfig = fileURLToPath(new URL('../../saip.yaml', import.meta.url))

class FakeVllm implements VllmBackend {
  async chat(req: VllmChatRequest): Promise<VllmChatResponse> {
    return { id: 'sys-fake', created: 1, model: req.model, choices: [{ index: 0, message: { role: 'assistant', content: '{"person":"John","organization":"Acme Corp"}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }
  }
}

async function boot(enabled: boolean) {
  const cfg = (await import('../src/lib/config.js')).loadConfig(repoConfig)
  cfg.inference.systemone.enabled = enabled
  // systemone behavior tests run under explicit dev mode (auth covered separately).
  cfg.security = { dev_mode: true, api_tokens: [] }
  const ctx = (await createApp({ storage: new MemoryStorage(), config: cfg, configPath: repoConfig, vllm: new FakeVllm(), latestVersion: (n) => ({ engineer: 3, 'engineer-knowledge': 42, 'engineer-behavior': 18 }[n]) })) as any
  return ctx
}

describe('POST /v1/systemone/completions', () => {
  it('returns structured output when enabled', async () => {
    const ctx = await boot(true)
    const res = await ctx.apiSystemOne.app.request('/v1/systemone/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'extract' }], schema: { type: 'object' } }),
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.object).toBe('systemone.completion')
    expect(body.valid).toBe(true)
    expect(body.output).toEqual({ person: 'John', organization: 'Acme Corp' })
  })

  it('is not registered when disabled (404)', async () => {
    const ctx = await boot(false)
    // apiSystemOne app has no route mounted → falls through to 404
    const res = await ctx.apiSystemOne.app.request('/v1/systemone/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'x' }], schema: {} }),
    })
    expect(res.status).toBe(404)
  })
})

/**
 * #301: `schema` is required by the route and never reached the engine.
 *
 * The fake above always answers with valid JSON, which is precisely why this stayed invisible: the test
 * asserted the handler parsed a response, not that the handler **asked for** a constrained one. On real
 * hardware the model thinks out loud first (`content: 'Thinking Process:\n\n1. **Analyze the Request:** …'`),
 * so `output: null, valid: false` is the norm — the operator's −5..+5 self-rating (#294) had nothing to
 * record. Verified on this box: adding `response_format: {type:'json_schema'}` to the engine request makes
 * v0.31.0 return schema-conforming JSON.
 */
describe('the schema is forwarded to the engine (#301)', () => {
  class RecordingVllm implements VllmBackend {
    last: VllmChatRequest | undefined
    content = '{ "approval": 4, "reason": "useful" }'
    async chat(req: VllmChatRequest): Promise<VllmChatResponse> {
      this.last = req
      return { id: 'rec', created: 1, model: req.model, choices: [{ index: 0, message: { role: 'assistant', content: this.content } as never, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }
    }
  }

  async function bootWith(vllm: RecordingVllm) {
    const cfg = (await import('../src/lib/config.js')).loadConfig(repoConfig)
    cfg.inference.systemone.enabled = true
    cfg.security = { dev_mode: true, api_tokens: [] }
    return await createApp({ storage: new MemoryStorage(), config: cfg, configPath: repoConfig, vllm: vllm as never, latestVersion: (n: string) => ({ engineer: 3, 'engineer-knowledge': 42, 'engineer-behavior': 18 })[n] }) as any
  }

  const schema = { type: 'object', properties: { approval: { type: 'integer' }, reason: { type: 'string' } }, required: ['approval'] }

  it('sends response_format with the caller schema', async () => {
    const vllm = new RecordingVllm()
    const ctx = await bootWith(vllm)
    const res = await ctx.apiSystemOne.app.request('/v1/systemone/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'rate it' }], schema }),
    })
    expect(res.status, await res.clone().text()).toBe(200)
    const rf: any = vllm.last?.response_format
    expect(rf, 'the schema never reached the backend — the engine produced free-form text').toBeTruthy()
    expect(rf.type).toBe('json_schema')
    expect(rf.json_schema.schema).toEqual(schema)
    expect(rf.json_schema.strict).toBe(true)
    expect(rf.json_schema.name).toBeTruthy()
  })

  it('reports valid:true when the engine conforms', async () => {
    const vllm = new RecordingVllm()
    const ctx = await bootWith(vllm)
    const body = await (await ctx.apiSystemOne.app.request('/v1/systemone/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'rate it' }], schema }),
    })).json()
    expect(body.valid).toBe(true)
    expect(body.output.approval).toBe(4)
  })

  it('does not fabricate output when the model rambles — valid:false, raw kept', async () => {
    /**
     * The realistic failure this issue is about: a reasoning model prepending `Thinking Process:`. The
     * contract must be a truthful `valid: false` with the raw text available for diagnosis, never a
     * silently-empty object that a caller mistakes for a rating of zero.
     */
    const vllm = new RecordingVllm()
    vllm.content = 'Thinking Process:\n\n1. **Analyze:** the turn looks fine.\napproval: 5'
    const ctx = await bootWith(vllm)
    const body = await (await ctx.apiSystemOne.app.request('/v1/systemone/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'rate it' }], schema }),
    })).json()
    expect(body.valid).toBe(false)
    expect(body.output).toBeNull()
    expect(String(body.raw ?? '')).toContain('Thinking Process')
  })
})

/**
 * #342 — a structured rater gets an answer, not a monologue.
 *
 * #301 established the symptom (`valid: false` on every reasoning-model turn because the model prepends
 * `Thinking Process:`); #334's quality gate paid 3× training cost grading truncated traces. The live engine
 * measurement (117 tokens of narration vs 3 tokens of answer for the same prompt) makes suppression the
 * correct DEFAULT for this route, since every caller here asks for a schema-constrained value. Chat stays
 * opt-in: an operator watching reasoning in dsh is a different need.
 */
describe('systemone suppresses the reasoning trace by default (#342)', () => {
  it('sends enable_thinking:false unless the caller asks for thinking', async () => {
    const seen: any[] = []
    const vllm = {
      async chat(req: any) {
        seen.push(req)
        return { id: 'x', created: 1, model: req.model,
          choices: [{ index: 0, message: { role: 'assistant', content: '{"approval":3,"reason":"ok"}' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }
      },
      async loadLora() {},
    }
    const { createApp } = await import('../src/index.js')
    const { MemoryStorage } = await import('../src/lib/backends.js')
    const { loadConfig } = await import('../src/lib/config.js')
    const base = loadConfig(repoConfig)
    const ctx = await createApp({
      storage: new MemoryStorage(),
      config: { ...base, security: { dev_mode: true, api_tokens: [] } } as never,
      vllm: vllm as never,
      latestVersion: (n: string) => ({ engineer: 1, 'engineer-behavior': 1 }[n]),
      configPath: repoConfig,
    } as never) as any
    const app = ctx.apiSystemOne.app
    const body = (thinking?: boolean) => JSON.stringify({
      model: 'engineer-behavior', messages: [{ role: 'user', content: 'rate this' }],
      schema: { type: 'object', properties: { approval: { type: 'integer' }, reason: { type: 'string' } }, required: ['approval', 'reason'] },
      ...(thinking === undefined ? {} : { thinking }),
    })
    const res = await app.request('/v1/systemone/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: body() })
    expect(res.status, JSON.stringify(await res.json().catch(() => null))).toBe(200)
    expect(seen[0]?.chat_template_kwargs, 'the rater still asks for a reasoning trace (#301, #342)')
      .toEqual({ enable_thinking: false })
    await app.request('/v1/systemone/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: body(true) })
    expect(seen[1]?.chat_template_kwargs).toEqual({ enable_thinking: true })
  })
})
