/**
 * api-chat — OpenAI-compatible POST /v1/chat/completions over the injected
 * VllmBackend. Resolves the caller's adapter to a concrete served version and
 * forwards it as vLLM's model selector; emits chat/request for the session
 * collector. Non-stream returns the documented JSON envelope; stream:true yields
 * SSE chat.completion.chunk lines ending with [DONE].
 */

import { Service } from 'cordis'
import { Hono } from 'hono'
import type { MiddlewareHandler } from 'hono'
import type { AdapterDefinition, UserEntry } from '@saip/shared'
import type { Message } from '../lib/config.js'
import type { VllmBackend, VllmStreamChunk } from '../lib/backends.js'
import { resolveAdapterForCaller } from '../lib/user-resolver.js'
import { serveVersionFor } from '../lib/serve-resolver.js'
import { mapBackendError } from '../lib/backend-error.js'

export interface ApiChatConfig {
  users: UserEntry[]
  adapters: AdapterDefinition[]
  vllm?: VllmBackend
  /** Latest promoted version per adapter name (from R2 index in prod). */
  latestVersion: (name: string) => number | undefined
  /** Optional auth middleware applied to the chat route (fail-closed enforcement). */
  authMiddleware?: MiddlewareHandler<any>
}

interface ChatBody {
  model?: string
  messages: Message[]
  temperature?: number
  max_tokens?: number
  /** Passed through to the engine; see `VllmChatRequest.chat_template_kwargs` (#342). */
  chat_template_kwargs?: Record<string, unknown>
  top_p?: number
  stop?: string | string[]
  stream?: boolean
  tools?: unknown[]
  tool_choice?: unknown
  presence_penalty?: number
  frequency_penalty?: number
  seed?: number
}

const pad = (n: number) => String(n).padStart(6, '0')

declare module 'cordis' {
  interface Context {
    apiChat?: ApiChatService
  }
}

export class ApiChatService extends Service {
  static readonly provide = 'apiChat'
  readonly app = new Hono()

  constructor(ctx: any, private cfg: ApiChatConfig) {
    super(ctx, 'apiChat')
    const mw = this.app as any
    if (cfg.authMiddleware) mw.use('/v1/chat/completions', cfg.authMiddleware)
    this.app.post('/v1/chat/completions', (c) => this.handle(c))
  }

  private callerId(header?: string): string | undefined {
    if (!header) return undefined
    const m = header.match(/^Bearer\s+(.+)$/i)
    return m ? m[1].trim() : undefined
  }

  private async handle(c: any) {
    let body: ChatBody
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: { message: 'invalid JSON body', code: 'invalid_request' } }, 400)
    }
    return this.respond(c, body)
  }

  private async respond(c: any, body: ChatBody) {
    if (!this.cfg.vllm) return c.json({ error: { message: 'no vLLM backend configured', code: 'backend_unavailable' } }, 503)
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return c.json({ error: { message: 'messages is required', code: 'invalid_request' } }, 400)
    }
    // `tool_choice` without `tools` cannot be honoured by anything downstream — there is no tool to
    // choose — and the pre-#239 behaviour was worse than an error: the request was accepted, the field
    // dropped, and the model answered in prose about a tool it was never given. A caller that asked for
    // a tool call would read that as the model declining. Refusing names the problem instead.
    if (body.tool_choice !== undefined && (body.tools === undefined || !body.tools.length)) {
      return c.json({
        error: {
          message: 'tool_choice requires a non-empty tools array',
          code: 'unsupported_option',
        },
      }, 400)
    }

    // Prefer the authenticated principal (set by auth middleware); fall back to
    // the raw bearer only when no auth provider is attached.
    const principal = c.get?.('principal') as { callerId?: string } | undefined
    const caller = principal?.callerId ?? this.callerId(c.req.header('authorization'))
    let serveId: string
    try {
      if (body.model) {
        serveId = serveVersionFor(body.model, this.cfg.adapters, this.cfg.latestVersion)
      } else {
        const { adapterRef } = resolveAdapterForCaller(this.cfg.users, caller)
        if (!adapterRef) return c.json({ error: { message: 'no adapter resolved for caller', code: 'unresolvable' } }, 400)
        serveId = serveVersionFor(adapterRef, this.cfg.adapters, this.cfg.latestVersion)
      }
    } catch (err: any) {
      return c.json({ error: { message: err.message, code: 'resolution_failed' } }, 404)
    }

    // Session collection hook point.
    this.ctx.emit('chat/request', { caller: caller ?? null, adapter: serveId, messages: body.messages })

    const req = {
      model: serveId,
      messages: body.messages,
      temperature: body.temperature,
      max_tokens: body.max_tokens,
      top_p: body.top_p,
      stop: body.stop,
      // Forwarded only when the caller sent them, so an absent field stays absent rather than becoming
      // an explicit null the engine may read as "no tools" instead of "unspecified" (#239).
      ...(body.tools !== undefined ? { tools: body.tools } : {}),
      ...(body.chat_template_kwargs !== undefined ? { chat_template_kwargs: body.chat_template_kwargs } : {}),
      ...(body.tool_choice !== undefined ? { tool_choice: body.tool_choice } : {}),
      ...(body.presence_penalty !== undefined ? { presence_penalty: body.presence_penalty } : {}),
      ...(body.frequency_penalty !== undefined ? { frequency_penalty: body.frequency_penalty } : {}),
      ...(body.seed !== undefined ? { seed: body.seed } : {}),
    }

    if (body.stream && this.cfg.vllm.stream) {
      const iterator = this.cfg.vllm.stream(req)[Symbol.asyncIterator]()
      // Pull the first chunk BEFORE committing to an event-stream response. Once headers are
      // sent, an engine failure can only surface as a truncated body a client reads as a
      // successful empty generation; priming turns it into a real 502/504.
      let first: IteratorResult<VllmStreamChunk | undefined>
      try {
        first = await iterator.next()
      } catch (err) {
        const mapped = mapBackendError(err)!
        return c.json(mapped.body, mapped.status as 502)
      }
      c.header('Content-Type', 'text/event-stream')
      c.header('Cache-Control', 'no-cache')
      const encoder = new TextEncoder()
      let primed: IteratorResult<VllmStreamChunk | undefined> | undefined = first
      return c.body(new ReadableStream({
        async pull(controller) {
          try {
            const next = primed ?? await iterator.next()
            primed = undefined
            if (next.done || !next.value) { controller.enqueue(encoder.encode('data: [DONE]\n\n')); controller.close(); return }
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(next.value)}\n\n`))
          } catch (err) {
            // Mid-stream failure: headers are already out, so the best honest signal is an
            // explicit SSE error frame rather than a silent close.
            const mapped = mapBackendError(err)!
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(mapped.body)}\n\n`))
            controller.close()
          }
        },
        async cancel() { await iterator.return?.() },
      }))
    }

    let resp
    try {
      resp = await this.cfg.vllm.chat(req)
    } catch (err) {
      const mapped = mapBackendError(err)!
      return c.json(mapped.body, mapped.status as 502)
    }
    if (body.stream) {
      // Backend without streaming: synthesize one chunk + [DONE].
      //
      // The synthesized chunk must carry what the engine actually reported, not a plausible default.
      // Hardcoding `finish_reason: 'stop'` made a `max_tokens` truncation look like a clean completion
      // over SSE while the same request over JSON reported `length` — one answer, two endings depending
      // on transport, and the streaming caller is the one that gets misled (#238). Dropping `usage` had
      // the same shape: a consumer accounting tokens read zero instead of unknown.
      c.header('Content-Type', 'text/event-stream'); c.header('Cache-Control', 'no-cache')
      const chunk = {
        id: resp.id,
        object: 'chat.completion.chunk',
        created: resp.created,
        model: resp.model,
        choices: [{
          index: 0,
          delta: { role: 'assistant', content: resp.choices[0]?.message.content ?? '' },
          // Real reason when the engine gave one; `stop` only as the genuine default for a complete answer.
          finish_reason: resp.choices[0]?.finish_reason ?? 'stop',
        }],
        ...(resp.usage ? { usage: resp.usage } : {}),
      }
      return c.body(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
    }
    // Wrap the backend result in the OpenAI chat.completion envelope.
    return c.json({
      id: resp.id,
      object: 'chat.completion',
      created: resp.created,
      model: resp.model,
      choices: resp.choices.map((ch) => ({ index: ch.index, message: ch.message, finish_reason: ch.finish_reason })),
      usage: resp.usage,
    }, 200)
  }
}
