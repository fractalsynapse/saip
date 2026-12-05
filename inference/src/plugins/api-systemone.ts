/**
 * api-systemone — structured-output endpoint over the VllmBackend, mounted only
 * when inference.systemone.enabled. Returns a systemone.completion with parsed
 * JSON `output` and a `valid` flag (schema conformance is best-effort here: we
 * parse the model's JSON; full grammar-constrained decoding is a vLLM concern).
 */

import { Service } from 'cordis'
import { Hono } from 'hono'
import type { MiddlewareHandler } from 'hono'
import type { AdapterDefinition, UserEntry } from '@saip/shared'
import type { Message } from '../lib/config.js'
import type { VllmBackend } from '../lib/backends.js'
import { resolveAdapterForCaller } from '../lib/user-resolver.js'
import { serveVersionFor } from '../lib/serve-resolver.js'
import { mapBackendError } from '../lib/backend-error.js'

export interface ApiSystemOneConfig {
  enabled: boolean
  users: UserEntry[]
  adapters: AdapterDefinition[]
  vllm?: VllmBackend
  latestVersion: (name: string) => number | undefined
  authMiddleware?: MiddlewareHandler<any>
}

declare module 'cordis' {
  interface Context {
    apiSystemOne?: ApiSystemOneService
  }
}

export class ApiSystemOneService extends Service {
  static readonly provide = 'apiSystemOne'
  readonly app = new Hono()

  constructor(ctx: any, private cfg: ApiSystemOneConfig) {
    super(ctx, 'apiSystemOne')
    if (!cfg.enabled) return // route intentionally absent → 404
    if (cfg.authMiddleware) (this.app as any).use('/v1/systemone/completions', cfg.authMiddleware)
    this.app.post('/v1/systemone/completions', async (c) => {
      if (!this.cfg.vllm) return c.json({ error: { message: 'no backend', code: 'backend_unavailable' } }, 503)
      let body: any
      try { body = await c.req.json() } catch { return c.json({ error: { message: 'invalid JSON', code: 'invalid_request' } }, 400) }
      if (body.grammar && !body.schema) {
        // `grammar` was accepted and then never forwarded — the same dead-field defect as #301's schema.
        // Rather than keep promising it, refuse with the reason and the supported alternative.
        return c.json({ error: {
          message: 'grammar output control is not implemented; send `schema` (mapped to vLLM response_format json_schema)',
          code: 'unsupported_grammar',
        } }, 501)
      }
      if (!Array.isArray(body.messages) || !body.schema) {
        return c.json({ error: { message: 'messages and schema required', code: 'invalid_request' } }, 400)
      }
      const principal = (c as any).get?.('principal') as { callerId?: string } | undefined
      const caller = principal?.callerId ?? ((c.req.header('authorization') || '').replace(/^Bearer\s+/i, '').trim() || undefined)
      let serveId: string
      try {
        const ref = body.model ?? resolveAdapterForCaller(this.cfg.users, caller).adapterRef
        if (!ref) return c.json({ error: { message: 'no adapter resolved', code: 'unresolvable' } }, 400)
        serveId = serveVersionFor(ref, this.cfg.adapters, this.cfg.latestVersion)
      } catch (e: any) {
        return c.json({ error: { message: e.message, code: 'resolution_failed' } }, 404)
      }
      // Engine failures map to 502/503/504 exactly as in chat, so one outage looks the same
      // on both endpoints.
      let resp: Awaited<ReturnType<NonNullable<VllmBackend['chat']>>>
      try {
        resp = await this.cfg.vllm.chat({
          model: serveId,
          messages: body.messages as Message[],
          // #342: a structured rater has no use for a reasoning trace, and the trace is what made
          // systemone turns fail schema validity in the first place (#301: the model prepends
          // `Thinking Process:` and the parse failed). Suppressed here by DEFAULT because every caller
          // of this route asks for a schema-constrained value; `thinking: true` in the body restores it
          // for anyone measuring what the model does unaided. Same treatment on /v1/chat/completions is
          // opt-in only — an operator chatting in dsh may legitimately want the reasoning.
          chat_template_kwargs: (body.thinking ?? false)
            ? { enable_thinking: true }
            : { enable_thinking: false },
          // #301: the schema must reach the engine. Requiring it and then dropping it is why `valid` was
          // false on every reasoning-model turn — the model prepends `Thinking Process:` and the parse
          // failed. vLLM v0.31.0 honours `response_format: {type:'json_schema'}` (verified on this box).
          ...(body.schema ? {
            response_format: {
              type: 'json_schema',
              json_schema: {
                name: String(body.name ?? 'structured_output'),
                strict: true,
                schema: body.schema,
              },
            },
          } : {}),
          ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
          ...(typeof body.max_tokens === 'number' ? { max_tokens: body.max_tokens } : {}),
        })
      } catch (err) {
        const mapped = mapBackendError(err)!
        return c.json(mapped.body, mapped.status as 502)
      }
      const raw = resp.choices[0]?.message.content ?? ''
      let output: unknown = null
      let valid = false
      // A failed parse leaves output null rather than an empty object: a caller that reads
      // "no JSON" as "rating of zero" would poison the KTO signal (#294).
      try { output = JSON.parse(raw); valid = true } catch { output = null; valid = false }
      // `raw` joins the response (#301): with `valid: false` the caller otherwise cannot tell a
      // reasoning preamble from an empty completion, and this text is what a feedback record
      // stores. Capped because it is rendered in status output and persisted on records.
      return c.json({
        id: resp.id, object: 'systemone.completion', created: resp.created, model: serveId,
        output, valid,
        raw: raw.length > 2000 ? `${raw.slice(0, 2000)}\u2026` : raw,
      }, 200)
    })
  }
}
