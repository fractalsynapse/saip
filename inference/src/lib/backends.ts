/**
 * Injectable backend seams for the inference gateway.
 *
 * External systems (object storage, the vLLM engine) are reached only through these interfaces so
 * plugins never import a concrete client. Fake implementations make every endpoint testable
 * without a GPU or network. Object storage is the exception to the rule below: its contract is
 * shared with the training gateway rather than declared here, see `@saip/shared/storage`.
 */

import type { Message } from './config.js'

/**
 * The storage contract lives in `@saip/shared/storage` (#198) because training reads exactly the
 * keys inference writes: two independently-declared interfaces drift, and drift here means a
 * training job that silently sees nothing. `MemoryStorage` moved with it — it is a test double and
 * an explicit `SAIP_STORAGE=memory` opt-in, not a production default.
 *
 * Re-exported so no import site in this package had to change.
 */
export type { StorageProvider } from '@saip/shared/storage'
export { MemoryStorage, storageProviderFor } from '@saip/shared/storage'

// ─── vLLM backend seam ────────────────────────────────────────

export interface VllmChatRequest {
  model: string
  messages: Message[]
  temperature?: number
  max_tokens?: number
  top_p?: number
  stop?: string | string[]
  /**
   * OpenAI function-tool definitions, passed through to the engine unchanged (#239). Shaped as
   * `unknown[]` on purpose: SAIP is a proxy here, and restating vLLM's tool schema would create a second
   * definition to keep in sync while rejecting fields this gateway does not consume.
   */
  tools?: unknown[]
  /**
   * Forwarded verbatim to vLLM's `chat_template_kwargs` (#342).
   *
   * Measured against the running engine on this machine, same prompt, `temperature: 0`:
   *   without it → 117 completion tokens, content begins `"Thinking Process:\n\n1. **Analyze the Request:**"`
   *   `{enable_thinking: false}` → **3 tokens**, content `"PONG"`
   * That difference is the whole reason evaluation cost 3–4× the training job it validated: the served
   * checkpoint narrates before answering, and the gate was paying for the narration on every reply on both
   * sides. Deliberately typed as an open record rather than a restatement of vLLM's options — this gateway is
   * a proxy, and inventing a schema here would be #230's "declared, unread" in a new costume.
   */
  chat_template_kwargs?: Record<string, unknown>
  /** Selection policy for `tools` (`"auto" | "none" | "required"` or a forced-call object). */
  tool_choice?: unknown
  /**
   * Structured-output constraint forwarded to vLLM (#301).
   *
   * `POST /v1/systemone/completions` has always *required* a schema and then discarded it, forwarding only
   * `messages` — so `valid` was whatever `JSON.parse` happened to accept. On a reasoning model that is
   * almost never: measured on this box, the turn came back `Thinking Process:\n\n1. **Analyze…`, giving
   * `output: null, valid: false`, which left #294's −5..+5 self-rating with nothing to store. vLLM
   * v0.31.0 honours `response_format: {type: 'json_schema'}` (verified against the pinned image, not
   * recalled — re-verify after any engine bump).
   */
  response_format?: Record<string, unknown>
  /** Sampling penalties and seed a caller may set; forwarded when present (#239). */
  presence_penalty?: number
  frequency_penalty?: number
  seed?: number
}

export interface VllmChatResponse {
  id: string
  created: number
  model: string
  choices: Array<{ index: number; message: Message; finish_reason: string }>
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
}

/** One parsed `chat.completion.chunk` from the engine. */
export interface VllmStreamChunk {
  id?: string
  object?: string
  created?: number
  model?: string
  choices: Array<{
    index: number
    delta?: { role?: string; content?: string; tool_calls?: unknown }
    message?: Message
    finish_reason?: string | null
  }>
  usage?: VllmChatResponse['usage'] | null
}

export interface VllmBackend {
  chat(req: VllmChatRequest): Promise<VllmChatResponse>
  /**
   * Optional streaming. Yields parsed chunk OBJECTS; the route serializes them into SSE
   * frames, so an implementation must not pre-format `data:` lines — that would
   * double-encode. The engine's `[DONE]` sentinel ends the iteration and is never yielded;
   * the caller emits it.
   */
  stream?(req: VllmChatRequest): AsyncIterable<VllmStreamChunk>
  /**
   * Optional runtime LoRA registration (#233).
   *
   * vLLM exposes each loaded adapter as a model name, and `VLLM_ALLOW_RUNTIME_LORA_UPDATING` is already
   * set on the engine in `inference/docker-compose.yml` — but until #233 nothing ever called it, so a
   * promoted adapter existed only in the bucket and every request naming it was answered by base weights
   * while looking like a success. Implementations must throw when the engine refuses (DoRA,
   * `embed_tokens`/`lm_head`, no free LoRA slot) rather than reporting a no-op: the caller treats a
   * failure as a failed request precisely so it cannot silently fall back.
   *
   * `localPath` is the path **as the engine sees it** — not the gateway's mount of the same volume.
   */
  loadLora?(name: string, localPath: string): Promise<void>
}
