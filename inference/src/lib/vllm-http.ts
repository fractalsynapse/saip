/**
 * HttpVllmBackend — the real vLLM client behind the `VllmBackend` seam.
 *
 * Talks to any OpenAI-compatible engine. Per-user adapters are addressed through the
 * standard `model` field, because vLLM exposes each loaded LoRA adapter as a model name —
 * which keeps the engine a plain OpenAI server and the gateway free of vLLM-specific
 * request plumbing.
 *
 * Failure taxonomy is the point of this file. An engine on a laptop GPU fails in ways the
 * caller must distinguish: still loading, OOM, wedged, or genuinely answering "no". They map
 * to 503 / 502 / 504 so an operator knows whether to restart the container or file a bug.
 * Errors are typed as `VllmBackendError` and the routes translate `kind` to a status.
 *
 * Nothing here retries an HTTP error status. Resending a generation request can duplicate a
 * recorded session and burn a minute of a small GPU's time; a socket-level failure before
 * any response is safe to retry and is.
 */

import type {
  VllmBackend,
  VllmChatRequest,
  VllmChatResponse,
  VllmStreamChunk,
} from './backends.js'

export type VllmErrorKind = 'backend_error' | 'backend_timeout' | 'backend_unavailable'

/** An engine failure, already classified. `status` is the ENGINE's status, not ours. */
export class VllmBackendError extends Error {
  readonly kind: VllmErrorKind
  /** Status returned by the engine, when it returned one at all. */
  readonly status?: number

  constructor(message: string, init: { kind: VllmErrorKind; status?: number }) {
    super(message)
    this.name = 'VllmBackendError'
    this.kind = init.kind
    this.status = init.status
  }
}

export interface HttpVllmBackendOptions {
  /** OpenAI base URL including the version path, e.g. `http://vllm:8000/v1`. */
  baseUrl: string
  apiKey?: string
  /**
   * Ceiling for a non-streaming request, and the INACTIVITY ceiling for a stream (time
   * between chunks). A stream that keeps producing tokens is not stalled, so it is not cut
   * off at this bound however long generation runs.
   */
  timeoutMs?: number
  /** Retries for socket-level failures only. HTTP error statuses are never retried. */
  retries?: number
  /** Injectable for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch
}

const DEFAULT_TIMEOUT_MS = 180_000
const DEFAULT_RETRIES = 1

/** Normalize to a base ending in `/v1` with no trailing slash. */
function normalizeBase(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) throw new Error('SAIP_VLLM_BASE_URL is empty')
  return /\/v\d+$/.test(trimmed) ? trimmed : `${trimmed}/v1`
}

/** Extract the engine's own error message from an OpenAI-shaped error body. */
function engineMessage(text: string, fallback: string): string {
  try {
    const parsed = JSON.parse(text)
    const m = parsed?.error?.message ?? parsed?.message
    if (typeof m === 'string' && m.trim()) return m.trim()
  } catch {
    /* not JSON — fall through */
  }
  const snippet = text.trim().slice(0, 200)
  return snippet ? `${fallback}: ${snippet}` : fallback
}

export class HttpVllmBackend implements VllmBackend {
  private readonly base: string
  private readonly timeoutMs: number
  private readonly retries: number
  private readonly fetchImpl: typeof fetch
  private readonly apiKey?: string
  private readonly closedControllers = new Set<AbortController>()
  private closed = false

  constructor(opts: HttpVllmBackendOptions) {
    this.base = normalizeBase(opts.baseUrl)
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.retries = Math.max(0, opts.retries ?? DEFAULT_RETRIES)
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch
    this.apiKey = opts.apiKey
  }

  /** Abort any in-flight request. Idempotent. */
  async close(): Promise<void> {
    this.closed = true
    for (const c of this.closedControllers) c.abort()
    this.closedControllers.clear()
  }

  /**
   * Register a LoRA adapter with the running engine (#233).
   *
   * `POST {base}/load_lora_adapter` with `{ lora_name, local_path }`; vLLM then answers for `lora_name`
   * as a model. `local_path` is resolved **inside the engine container**, so the caller must pass the
   * engine's mount of the shared volume (`/adapters/...`), never the gateway's `/app/adapters/...` — the
   * mapping lives in `lib/adapter-paths.ts`.
   *
   * Two deliberate differences from `chat`:
   *
   * - **No retry.** A load is not idempotent in the way a read is: the engine may have accepted the
   *   adapter and dropped the response, and re-POSTing under `max_loras` pressure can evict a different
   *   adapter to make room for one it already has. One attempt, and the caller treats failure as a
   *   failed request.
   * - **The engine's reason is preserved verbatim.** vLLM rejects DoRA (`lora_magnitude_vector is
   *   unsupported LoRA weight`) and adapters carrying `embed_tokens`/`lm_head` modules
   *   (`hardware-profiles.md:257`). Swallowing that into "load failed" sends an operator to the wrong
   *   component — the fix is in the compiler, not the engine's config.
   */
  async loadLora(name: string, localPath: string): Promise<void> {
    if (this.closed) throw new VllmBackendError('backend has been closed', { kind: 'backend_unavailable' })
    const controller = new AbortController()
    this.closedControllers.add(controller)
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    let res: Response
    try {
      res = await this.fetchImpl(`${this.base.replace(/\/v1$/, '')}/v1/load_lora_adapter`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
        },
        // `lora_path`, not `local_path`: the live engine rejects the latter with
        // `{loc: 'body.lora_path', msg: 'Field required'}`. Verified against vLLM 0.31.0 itself rather than
        // from memory or docs prose — which is the whole point of #233's hardware step finding this.
        body: JSON.stringify({ lora_name: name, lora_path: localPath }),
        signal: controller.signal,
      })
    } catch (err) {
      clearTimeout(timer)
      throw new VllmBackendError(
        `cannot reach the engine to load adapter "${name}" at ${localPath}: ${(err as Error)?.message ?? 'connection failed'}`,
        { kind: 'backend_unavailable' },
      )
    }
    clearTimeout(timer)
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      // A refusal is not automatically a failure. The gateway's "already registered" memory is per
      // process while the engine's is per engine lifetime, so every gateway restart against a live
      // engine re-sends a registration vLLM answers with 400 `has already been loaded` — and treating
      // that as fatal would make #234's loader break serving on the restart it exists to survive (#240).
      //
      // Resolved by asking the engine which models it actually serves, not by matching its error text:
      // vendor wording is not an interface and can change without warning. If the name is listed, the
      // desired state already holds and the load succeeded for every purpose. If it is not, the original
      // refusal stands and its message is preserved, because a real rejection (DoRA, embed/lm_head, no
      // free slot) points at the compiler and must stay legible.
      if (await this.servesModel(name)) return
      throw new VllmBackendError(
        `engine refused to load "${name}" from ${localPath}: HTTP ${res.status} ${detail.slice(0, 240)}`.trim(),
        { kind: 'backend_error', status: res.status },
      )
    }
  }

  /**
   * Is `name` among the models the engine currently serves?
   *
   * Deliberately conservative: an unreachable list endpoint returns false, so a transient failure can
   * only ever turn into the original refusal rather than a false "it is loaded after all".
   */
  private async servesModel(name: string): Promise<boolean> {
    try {
      const res = await this.fetchImpl(`${this.base}/models`, { method: 'GET' })
      if (!res.ok) return false
      const body = await res.json().catch(() => null)
      const ids: string[] = Array.isArray(body?.data) ? body.data.map((m: any) => String(m?.id ?? '')) : []
      return ids.includes(name)
    } catch {
      return false
    }
  }

  async chat(req: VllmChatRequest): Promise<VllmChatResponse> {
    const res = await this.open({ ...req, stream: false }, 'chat completion')
    let text: string
    try {
      text = await res.text()
    } catch (err) {
      throw new VllmBackendError(`failed reading engine response: ${(err as Error).message}`, { kind: 'backend_unavailable' })
    }
    if (!res.ok) {
      throw new VllmBackendError(engineMessage(text, `engine returned HTTP ${res.status}`), { kind: 'backend_error', status: res.status })
    }
    let parsed: VllmChatResponse
    try {
      parsed = JSON.parse(text) as VllmChatResponse
    } catch {
      throw new VllmBackendError(
        `expected JSON from ${this.base}/chat/completions but got a malformed body (content-type: ${res.headers.get('content-type') ?? 'unknown'})`,
        { kind: 'backend_error', status: res.status },
      )
    }
    if (!parsed?.choices?.length) {
      throw new VllmBackendError('engine returned no choices', { kind: 'backend_error', status: res.status })
    }
    return {
      id: parsed.id ?? `chatcmpl-${Date.now()}`,
      created: parsed.created ?? Math.floor(Date.now() / 1000),
      model: parsed.model ?? req.model,
      choices: parsed.choices.map((ch, i) => ({
        index: ch?.index ?? i,
        // Rebuilt field by field from the engine's message, preserving what a tool-calling turn needs.
        // The previous version kept only `role` and `content`, coercing a null content to '' — so a real
        // vLLM `finish_reason: tool_calls` response reached the caller with the calls deleted, and the
        // agent could not see what it had been asked to do. Found on hardware: the unit fakes returned
        // a message object directly and so never exercised this projection (#239).
        message: {
          role: ch?.message?.role ?? 'assistant',
          // `null` is meaningful: an assistant turn that only called tools has no text.
          content: ch?.message?.content ?? null,
          ...(ch?.message?.tool_calls !== undefined ? { tool_calls: ch.message.tool_calls } : {}),
          ...(ch?.message?.tool_call_id !== undefined ? { tool_call_id: ch.message.tool_call_id } : {}),
          ...(ch?.message?.name !== undefined ? { name: ch.message.name } : {}),
        },
        finish_reason: ch?.finish_reason ?? 'stop',
      })),
      usage: parsed.usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }
  }

  /**
   * Stream the engine's SSE frames as parsed chunk objects. The `[DONE]` sentinel ends the
   * iteration and is never yielded; `api-chat` emits it when the iterator completes.
   */
  async *stream(req: VllmChatRequest): AsyncIterable<VllmStreamChunk> {
    const res = await this.open({ ...req, stream: true }, 'streaming chat completion')
    if (!res.ok) {
      let text = ''
      try { text = await res.text() } catch { /* status is enough */ }
      throw new VllmBackendError(engineMessage(text, `engine returned HTTP ${res.status}`), { kind: 'backend_error', status: res.status })
    }
    if (!res.body) {
      throw new VllmBackendError('engine returned an empty stream body', { kind: 'backend_error', status: res.status })
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    // Streams are governed by an inactivity deadline, re-armed on every chunk: a long
    // generation is healthy, a wedged engine is not, and only the second should die.
    let timer: ReturnType<typeof setTimeout> | undefined
    let stalled = false
    const arm = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => { stalled = true; void reader.cancel().catch(() => undefined) }, this.timeoutMs)
    }
    arm()

    try {
      for (;;) {
        let done = false
        let value: Uint8Array | undefined
        try {
          const next = await reader.read()
          done = next.done
          value = next.value
        } catch (err) {
          if (stalled) throw new VllmBackendError(`engine stream idle past ${this.timeoutMs}ms`, { kind: 'backend_timeout' })
          throw new VllmBackendError(`engine stream failed: ${(err as Error).message}`, { kind: 'backend_unavailable' })
        }
        // Cancel resolves a pending read as {done:true} rather than rejecting, so a stalled
        // stream must be detected on the done branch too — otherwise the caller sees a clean
        // early end and a truncated generation looks like a finished one.
        if (done) {
          if (stalled) {
            throw new VllmBackendError(`engine stream idle past ${this.timeoutMs}ms`, { kind: 'backend_timeout' })
          }
          break
        }
        arm()
        if (!value) continue

        buffer += decoder.decode(value, { stream: true })
        // SSE frames are blank-line separated; tolerate CRLF.
        let sep: number
        while ((sep = buffer.search(/\r?\n\r?\n/)) !== -1) {
          const frame = buffer.slice(0, sep)
          buffer = buffer.slice(sep).replace(/^\r?\n\r?\n/, '')
          const dataLine = frame.split(/\r?\n/).find((l) => l.startsWith('data:'))
          if (!dataLine) continue // comment/keepalive frame
          const payload = dataLine.slice(5).trim()
          if (payload === '[DONE]') return
          if (!payload) continue
          let chunk: VllmStreamChunk
          try {
            chunk = JSON.parse(payload) as VllmStreamChunk
          } catch {
            throw new VllmBackendError(`engine emitted a non-JSON SSE frame: ${payload.slice(0, 120)}`, { kind: 'backend_error' })
          }
          yield chunk
        }
      }
      // A stream that ends without [DONE] still flushed a trailing frame with no separator.
      const tail = buffer.trim()
      if (tail.startsWith('data:') && tail.slice(5).trim() !== '[DONE]') {
        try { yield JSON.parse(tail.slice(5).trim()) as VllmStreamChunk } catch { /* ignore partial tail */ }
      }
    } finally {
      if (timer) clearTimeout(timer)
      void reader.cancel().catch(() => undefined)
    }
  }

  /** Issue the POST, retrying only socket-level failures, mapping timeout/unavailability. */
  private async open(payload: VllmChatRequest & { stream: boolean }, label: string): Promise<Response> {
    if (this.closed) throw new VllmBackendError('backend has been closed', { kind: 'backend_unavailable' })
    const controller = new AbortController()
    this.closedControllers.add(controller)
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: payload.stream ? 'text/event-stream' : 'application/json',
    }
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`

    let lastErr: unknown
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      const timer = setTimeout(() => controller.abort(), this.timeoutMs)
      try {
        const res = await this.fetchImpl(`${this.base}/chat/completions`, {
          method: 'POST',
          headers,
          // vLLM omits token usage from a stream unless the caller asks for the final
          // `usage` chunk (`stream_options.include_usage`). Without it every streamed generation
          // reported no token counts, which the session recorder and any cost view then stored as
          // zero rather than unknown. Only sent when streaming, because non-stream responses
          // already carry usage.
          body: JSON.stringify(payload.stream
            ? { ...payload, stream_options: { include_usage: true } }
            : payload),
          signal: controller.signal,
        })
        clearTimeout(timer)
        this.closedControllers.delete(controller)
        return res
      } catch (err) {
        clearTimeout(timer)
        lastErr = err
        // A stream already handed to the caller must not be re-issued.
        if (controller.signal.aborted) {
          this.closedControllers.delete(controller)
          throw new VllmBackendError(
            this.closed ? `backend closed during ${label}` : `engine did not answer within ${this.timeoutMs}ms`,
            { kind: this.closed ? 'backend_unavailable' : 'backend_timeout' },
          )
        }
        if (attempt < this.retries) continue
      }
    }
    this.closedControllers.delete(controller)
    throw new VllmBackendError(
      `cannot reach the inference engine at ${this.base}: ${(lastErr as Error)?.message ?? 'connection failed'}`,
      { kind: 'backend_unavailable' },
    )
  }
}
