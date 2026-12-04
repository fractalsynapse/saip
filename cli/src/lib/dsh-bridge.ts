/**
 * dsh session → SAIP Data API (#252, goals §D "Bridge").
 *
 * §D's line is short and its second sentence is the constraint that shapes this file:
 *
 *   "Raw experience preserved unchanged; the trainer decides what becomes training data, the bridge never
 *    does."
 *
 * Which is why there is no classifier in here. A bridge that guessed "this user message is a correction,
 * score it -3" would be making a training-data decision at the least informed point in the pipeline, and
 * after #233 established that a *negative* row is excluded from SFT targets entirely, a wrong sign does not
 * weaken the dataset — it deletes rows from it. Corrections therefore arrive from a human-supplied list and
 * are validated against the ids this bridge actually exported; anything else is refused and reported.
 *
 * What IS preserved, deliberately and structurally:
 *
 * - **Tool activity** as `tool_calls` / `tool_call_id` messages. #239 added those fields to the gateway's
 *   `Message` shape precisely so a tool history could round-trip; flattening a call into prose would
 *   destroy the thing an agent actually did, which is the signal the platform has never had before §D.
 * - **Tool arguments as raw JSON strings**, end to end — the harness's own protocol obligation, and
 *   re-parsing them here would let a JSON-normalizing step corrupt an argument silently.
 * - **Reasoning blocks**, retained but typed distinctly from answer text, so the trainer can exclude them.
 *   The bridge keeps; it does not curate.
 *
 * Determinism: assistant turns in the archive carry `turn`/`step` but no id, while `feedback` records must
 * reference a `message_id`. Ids are therefore derived from `(turn, step, kind)` — stable across runs of the
 * same archive. A test pins that reversing the archive changes them, because a hash that can never differ is
 * not a check (#196's lesson, applied to identity rather than content).
 */

/** One parsed event from a `session.v4.jsonl` archive. */
interface DshEvent {
  type: string
  seq?: number
  time?: number
  data?: any
  /**
   * Present on surfaced events (e.g. `tool/result`), at the top level alongside `seq` — read off a real
   * archive rather than assumed, and kept on the interface so the mapping below is type-checked instead
   * of cast into silence.
   */
  sourceEventSeqs?: number[]
  surfaceOp?: unknown
}

export interface BridgeMessage {
  id: string
  role: 'user' | 'assistant' | 'tool'
  content: string
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
  tool_call_id?: string
  /** Retained verbatim so the trainer, not the bridge, decides what to use. */
  reasoning?: string
  meta?: Record<string, unknown> & { kind?: string; retries?: unknown[] }
}

/** One exported human verdict, shaped as the Data API's feedback record (#299 fields included). */
export interface BridgeFeedback {
  message_id: string
  reward: number
  source: 'human'
  confidence: number
  pair_message_id?: string
  feedback_text?: string
}

export interface Correction {
  message_id: string
  /** #299: who produced the verdict. Absent means 'human' at the API. */
  source?: 'human' | 'systemone'
  pair_message_id?: string
  reward: number
  confidence?: number
  feedback_text?: string
  dimensions?: Record<string, number>
}

export interface BridgeOptions {
  /** #303: export into this session id so verdicts clicked during the chat join the same record. */
  sessionId?: string
  /** The decoded JSONL text (see readSession for file/zstd sources). */
  source: string
  adapter: string
  caller: string
  /** Human-supplied annotations. Never inferred from message text. */
  corrections?: Correction[]
  /** Posts to the Data API. Injected so the CLI can use fetch and tests can assert the payloads. */
  transport: (path: string, body: unknown) => Promise<{ status: number; body: any }>
}

export interface BridgeResult {
  ok: boolean
  sessionId?: string
  feedbackCount: number
  messageCount: number
  /** Corrections that referenced nothing this session contains. */
  rejectedCorrections?: Array<{ messageId: string; reason: string }>
  /**
   * The session's terminal state, read from its final `turn/end` (#329). `kind: 'error'` means the run
   * died part-way — the transcript below is real but partial, and a verdict attached to its last turn
   * describes work the model never finished.
   */
  terminal?: { kind: string; message?: string; code?: string; turn?: number }
  /** Convenience for callers: true unless the session ended `completed` (or has no `turn/end` at all). */
  incomplete?: boolean
  /**
   * What the mapping actually produced, counted (#271). §D's demo needs "message and tool counts from the
   * archive, not a transcript quote", and `skippedTypes` exists so a partial export cannot be mistaken for
   * a complete one — the retried-session bug was precisely a silent omission.
   */
  counts?: {
    user: number
    assistant: number
    tool_calls: number
    tool_results: number
    reasoning: number
    attempts: number
    skippedTypes: Record<string, number>
  }
  /** Assistant ids present in the export, so a caller can attach feedback without re-deriving them (#271). */
  assistantIds?: string[]
  error?: { code: string; message: string }
}

/**
 * Derive a stable id for an assistant-side event.
 *
 * `turn`/`step` are the archive's own ordering and are present on every assistant and tool event, so the id
 * is reproducible without inventing content-based hashing (which would change if the model's wording
 * changed, and a feedback record must survive a re-export of the same session).
 */
function deriveId(kind: string, data: any, seq?: number): string {
  if (typeof data?.id === 'string' && data.id) return data.id
  if (data?.callId && kind === 'tool') return `tool-${data.callId}`
  if (data?.turn !== undefined && data?.step !== undefined) return `a-${data.turn}-${data.step}-${kind}`
  return `seq-${seq ?? 0}-${kind}`
}

/** Concatenate typed content blocks of one kind, preserving order and text exactly. */
function collectText(content: unknown, type: string): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b: any) => b?.type === type && typeof b.text === 'string')
    .map((b: any) => b.text)
    .join('\n')
}

/** Parse the archive into the ordered message list the Data API expects. */
export interface MappedSession {
  messages: BridgeMessage[]
  /** Event types the mapping did not turn into messages, counted (#271). */
  skippedTypes: Record<string, number>
  /** Retry records not attached to any attempt (retry before any attempt was recorded). */
  retries: Array<Record<string, unknown>>  /**
   * Human verdicts recorded by dsh itself (#305).
   *
   * `client/ui-message-feedback` renders the per-message rating control and persists the choice as a
   * `feedback/message-put` session event (`feedback/message-feedback/src/index.ts:96`), so the verdict is
   * already in the archive the bridge reads. Before this, that event type fell through to `skippedTypes`:
   * the human's judgement was exported as nothing, and a trainer never saw a single arrow click.
   */
  feedback: BridgeFeedback[]
  /** The archive's terminal state (#329); undefined when the archive carries no `turn/end`. */
  terminal?: { kind: string; message?: string; code?: string; turn?: number }
}

export function toMessages(events: DshEvent[]): MappedSession {
  const out: BridgeMessage[] = []
  const skippedTypes: Record<string, number> = {}
  /** The session's terminal state, from its final `turn/end` (#329). Undefined when the archive has none,
   * which is itself a signal: a truncated archive ends without the event. */
  let terminal: { kind: string; message?: string; code?: string; turn?: number } | undefined
  const retries: Array<Record<string, unknown>> = []
  // Rating events keyed by the assistant message they judge, last write wins (dsh's own CAS semantics:
  // every material create or update replaces the item's version).
  const verdicts = new Map<string, { rating: string; note?: string }>()
  const deletes = new Set<string>()
  // Tool calls accumulate onto the assistant message for the same (turn, step): OpenAI's shape puts the
  // call on the assistant turn that requested it, and the gateway's #239 contract replays exactly that.
  const byAssistant = new Map<string, BridgeMessage>()

  for (const e of events) {
    const d = e.data ?? {}
    switch (e.type) { // eslint-disable-line no-fallthrough
      case 'user/message': {
        out.push({
          id: deriveId('user', d, e.seq),
          role: 'user',
          content: collectText(d.content, 'text'),
          meta: { source: d.source, seq: e.seq, time: e.time },
        })
        break
      }
      case 'assistant/message': {
        const text = collectText(d.message?.content, 'text')
        const reasoning = collectText(d.message?.content, 'reasoning')
        const key = `${d.turn}-${d.step}`
        const msg: BridgeMessage = {
          id: deriveId('assistant', d, e.seq),
          role: 'assistant',
          content: text,
          ...(reasoning ? { reasoning } : {}),
          meta: { turn: d.turn, step: d.step, usage: d.usage, seq: e.seq, time: e.time },
        }
        out.push(msg)
        byAssistant.set(key, msg)
        break
      }
      case 'tool/call': {
        const host = byAssistant.get(`${d.turn}-${d.step}`)
        const call = { id: d.callId, type: 'function' as const, function: { name: d.name, arguments: d.arguments } }
        if (host) {
          host.tool_calls = [...(host.tool_calls ?? []), call]
        } else {
          // A call with no assistant message at that turn/step (truncated archive, or a tool issued
          // outside a model turn). Kept as its own assistant message rather than dropped: losing tool
          // activity is the specific thing this bridge exists to prevent.
          out.push({ id: deriveId('assistant', d, e.seq), role: 'assistant', content: '', tool_calls: [call], meta: { synthesized: true, seq: e.seq } })
        }
        break
      }
      case 'tool/result': {
        // The archive nests this the way every other surfaced event does: `data.message` carries the
        // OpenAI-shaped record (`toolCallId`, `content[]`), not `data` itself. Discovered against a real
        // 1.8 MB archive — my hand-written fixture had used `data.callId`, which is why both the fixture
        // and this mapping were wrong, and why the fixture's `tool_call_id` assertion proved nothing.
        const msg = d.message ?? d
        const callId = msg.toolCallId ?? msg.callId ?? d.callId
        const content = msg.content
        out.push({
          id: deriveId('tool', { ...msg, turn: d.turn, step: d.step }, e.seq),
          role: 'tool',
          tool_call_id: callId,
          // Result content is text or typed blocks; either way it goes through unchanged.
          content: typeof content === 'string' ? content : collectText(content, 'text') || JSON.stringify(content ?? null),
          meta: {
            name: msg.name ?? d.name,
            source: msg.source,
            turn: d.turn, step: d.step,
            seq: e.seq, time: e.time,
            sourceEventSeqs: e.sourceEventSeqs ?? d.sourceEventSeqs,
          },
        })
        break
      }
      case 'assistant/attempt': {
        // A retried turn records each generation as `assistant/attempt` carrying a `stream` of chunks,
        // and a session that never settled has NO `assistant/message` at all. Mapping only
        // `assistant/message` therefore exported such sessions as user-only text with a success exit
        // (#271), which is #239's silent-drop shape inside the component whose stated contract is raw
        // preservation. Attempts are kept and marked, so a trainer can distinguish them from a settled
        // answer rather than discover the difference by reading this file.
        const chunks = Array.isArray(d.stream) ? d.stream : []
        const text = chunks.map((c: any) => (c?.chunk?.type === 'text' ? String(c.chunk.text ?? '') : '')).join('')
        const reasoning = chunks.map((c: any) => (c?.chunk?.type === 'reasoning' ? String(c.chunk.text ?? '') : '')).join('')
        const key = `${d.turn}-${d.step}-attempt`
        const msg: BridgeMessage = {
          id: deriveId('assistant', d, e.seq),
          role: 'assistant',
          content: text,
          ...(reasoning ? { reasoning } : {}),
          meta: { turn: d.turn, step: d.step, seq: e.seq, time: e.time, kind: 'attempt' },
        }
        out.push(msg)
        byAssistant.set(key, msg)
        break
      }
      case 'llm/retry':
      case 'llm/retry-started': {
        // Retry metadata is the single most diagnostic fact about a session that produced no answer
        // (provider, reason such as EMPTY_RESPONSE, attempt count). Attaching it to the matching
        // attempt/turn keeps it in the export instead of in the bin.
        const host = byAssistant.get(`${d.turn}-${d.step}-attempt`) ?? byAssistant.get(`${d.turn}-${d.step}`)
        const record = { retryId: d.retryId, reason: d.reason, provider: d.provider, attempt: d.attempt, seq: e.seq }
        if (host) host.meta = { ...(host.meta ?? {}), retries: [...((host.meta?.retries as unknown[]) ?? []), record] }
        else retries.push(record)
        break
      }
      case 'feedback/message-put': {
        // Shape from `putSchema`: { sessionId, item: { messageId, rating, note?, version, … } }.
        const item = (d.item ?? {}) as { messageId?: string; rating?: string; note?: string }
        if (typeof item.messageId === 'string' && (item.rating === 'positive' || item.rating === 'negative')) {
          verdicts.set(item.messageId, { rating: item.rating, ...(item.note ? { note: item.note } : {}) })
        } else {
          // An unrecognised rating is counted, never defaulted: inventing approval the human did not give
          // is exactly the conflation #299 was added to prevent.
          skippedTypes[e.type] = (skippedTypes[e.type] ?? 0) + 1
        }
        break
      }
      case 'feedback/message-delete': {
        const item = (d.item ?? d) as { messageId?: string }
        if (typeof item.messageId === 'string') deletes.add(item.messageId)
        break
      }
      default:
        // Sequencing, permission, sandbox, title and request-envelope events describe the harness run
        // rather than the conversation. They are skipped — but counted and named, because a partial
        // export must not be mistaken for a complete one (#271).
        // #329: `turn/end` carries the session's terminal reason, so counting it as "not conversation"
        // and discarding it let a session that DIED mid-run export as a finished one. Observed on this
        // machine with dsh 0.2.2-rc.5: after 53 steps the last event was
        //   {"type":"turn/end","data":{"reason":{"kind":"error","error":{…}}}}
        // and `ARCHIVE_COPIED` still succeeded, so a truncated transcript reached training looking
        // complete — and a verdict could attach to a turn that never finished. The event stays out of
        // `messages` (it is not conversation) but its meaning is now carried out.
        if (e.type === 'turn/end') {
          const kind = String(d?.reason?.kind ?? d?.reason ?? 'unknown')
          const err = d?.reason?.error
          terminal = {
            kind,
            ...(err?.message ? { message: String(err.message) } : {}),
            ...(err?.code ? { code: String(err.code) } : {}),
            turn: d?.turn,
          }
          // Falls through to the counter on purpose (#271): `turn/end` is genuinely not conversation, so
          // it stays in `skippedTypes` whether or not it completed. An earlier version returned early on
          // `completed` and silently removed the count — a pre-existing test caught it, which is exactly
          // what that test exists for. Capturing the reason must never cost the visibility.
        }
        skippedTypes[e.type] = (skippedTypes[e.type] ?? 0) + 1
        break
    }
  }
  // Pair each verdict with the human message that followed the rated turn (#299's pair_message_id):
  // the design analyses a reply against what the user said next, and without the link the judgement is
  // an orphan number. Headless single-prompt sessions resolve to no pair, which is honest, not a gap.
  const feedback: BridgeFeedback[] = []
  for (const [messageId, v] of verdicts) {
    if (deletes.has(messageId)) continue
    const at = out.findIndex((m) => m.id === messageId)
    if (at < 0) continue // rated a message that was not exported (deleted/never mapped): skip, never invent
    const pair = out.slice(at + 1).find((m) => m.role === 'user')
    feedback.push({
      message_id: messageId,
      reward: v.rating === 'positive' ? 3 : -3,
      source: 'human',
      confidence: 1,
      ...(pair ? { pair_message_id: pair.id } : {}),
      ...(v.note ? { feedback_text: v.note } : {}),
    })
  }

  return { messages: out, skippedTypes, retries, feedback, ...(terminal ? { terminal } : {}) }
}

/** Parse a decoded JSONL archive; malformed lines are counted, never silently dropped. */
export function parseArchive(text: string): { events: DshEvent[]; malformed: number } {
  const events: DshEvent[] = []
  let malformed = 0
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (!t) continue
    try {
      const e = JSON.parse(t)
      if (e?.type) events.push(e)
      else malformed += 1
    } catch {
      malformed += 1
    }
  }
  return { events, malformed }
}

export async function bridgeDshSession(opts: BridgeOptions): Promise<BridgeResult> {
  const { events, malformed } = parseArchive(opts.source ?? '')
  const experiences = events.filter((e) => ['user/message', 'assistant/message', 'tool/call', 'tool/result'].includes(e.type))
  if (!experiences.length) {
    return {
      ok: false, feedbackCount: 0, messageCount: 0,
      error: {
        code: 'empty_session',
        message: `no session events found in the archive (${events.length} lines read, ${malformed} malformed) — refusing to post an empty session`,
      },
    }
  }

  const mapped = toMessages(events)
  const messages = mapped.messages
  const created = await opts.transport('/v1/data/sessions', {
    // #329: stored with the transcript so the record itself says whether the run finished. Without this
    // a truncated archive and a complete one are identical in the bucket, and any later job (or human)
    // reading it has no way to know the last turn was never settled.
    caller: opts.caller,
    adapter_id: opts.adapter,
    // Absent means the gateway mints `sess-YYYYMMDD-NNN` as before (#303).
    ...(opts.sessionId ? { session_id: opts.sessionId } : {}),
    ...(mapped.terminal ? { terminal: mapped.terminal } : {}),
    // The gateway persists messages verbatim (#225's Data API), so ids must ride along for feedback to
    // have anything to point at.
    messages,
  })
  // 2xx-with-an-id is the contract, not the literal 201. The gateway does answer 201 today, but a
  // load balancer or a future API revision returning 200 Created-adjacent would be a valid answer, and
  // failing there would report "export failed" for an export that succeeded — the inverse of the #239
  // error (a plausible success over nothing) and equally wrong.
  const createdOk = created.status >= 200 && created.status < 300 && Boolean(created.body?.id)
  if (!createdOk) {
    return {
      ok: false, feedbackCount: 0, messageCount: messages.length,
      error: {
        code: created.body?.error?.code ?? 'export_failed',
        message: created.body?.error?.message ?? `session export failed with HTTP ${created.status}`,
      },
    }
  }
  const sessionId = created.body.id as string

  const known = new Set(messages.map((m) => m.id))
  const rejected: Array<{ messageId: string; reason: string }> = []
  let posted = 0
  // Verdicts dsh recorded itself (#305) ride the same validated path as `--corrections`: the orphan check
  // below must apply to both, or an arrow click on a message that was not exported becomes feedback nothing
  // can join. An explicit `--corrections` entry for the same message wins — a deliberate operator override
  // outranks an event read from the archive — and that precedence is reported rather than silent.
  const explicit = new Set((opts.corrections ?? []).map((c) => c.message_id))
  const allCorrections: Correction[] = [...(opts.corrections ?? [])]
  for (const f of mapped.feedback ?? []) {
    if (explicit.has(f.message_id)) {
      // Stated in the report rather than dropped quietly: a click that an override replaced is a fact
      // an operator needs in order to trust which judgement trained the model.
      rejected.push({ messageId: f.message_id, reason: 'recorded verdict superseded by --corrections' })
      continue
    }
    allCorrections.push({ message_id: f.message_id, reward: f.reward, confidence: f.confidence,
      ...(f.pair_message_id ? { pair_message_id: f.pair_message_id } : {}),
      ...(f.feedback_text ? { feedback_text: f.feedback_text } : {}),
      dimensions: { human_verdict: f.reward }, source: 'human' } as Correction)
  }
  for (const c of allCorrections) {
    if (!known.has(c.message_id)) {
      // Referencing a turn that was not exported would create an orphan feedback record that the
      // strategy's join (#196b: session_id + message_id) can never resolve. Silently dropping it would
      // lose a human's judgement; silently posting it would corrupt the dataset. Neither: report it.
      rejected.push({ messageId: c.message_id, reason: `unknown message id — not present in the exported session (ids: ${[...known].slice(0, 6).join(', ')}…)` })
      continue
    }
    const res = await opts.transport('/v1/data/feedback', {
      session_id: sessionId,
      message_id: c.message_id,
      reward: c.reward,
      ...(c.confidence !== undefined ? { confidence: c.confidence } : {}),
      ...(c.feedback_text !== undefined ? { feedback_text: c.feedback_text } : {}),
      ...(c.dimensions !== undefined ? { dimensions: c.dimensions } : {}),
      // Provenance and pairing (#299/#305). `source` is what lets weighted KTO tell a human arrow from a
      // model self-rating, and `pair_message_id` is what lets corrective analysis read the verdict against
      // what the user said next; both were silently absent.
      ...(c.source !== undefined ? { source: c.source } : {}),
      ...(c.pair_message_id !== undefined ? { pair_message_id: c.pair_message_id } : {}),
    })
    if (res.status >= 200 && res.status < 300) posted += 1
    else rejected.push({ messageId: c.message_id, reason: res.body?.error?.message ?? `HTTP ${res.status}` })
  }

  const counts = {
    user: messages.filter((m) => m.role === 'user').length,
    assistant: messages.filter((m) => m.role === 'assistant' && m.meta?.kind !== 'attempt').length,
    tool_calls: messages.reduce((n, m) => n + (m.tool_calls?.length ?? 0), 0),
    tool_results: messages.filter((m) => m.role === 'tool').length,
    reasoning: messages.filter((m) => m.reasoning).length,
    attempts: messages.filter((m) => m.meta?.kind === 'attempt').length,
    skippedTypes: mapped.skippedTypes,
  }
  return {
    ok: true,
    sessionId,
    feedbackCount: posted,
    messageCount: messages.length,
    counts,
    assistantIds: messages.filter((m) => m.role === 'assistant').map((m) => m.id),
    ...(rejected.length ? { rejectedCorrections: rejected } : {}),
    // #329: reported even though the export succeeded — a partial transcript is legitimate evidence,
    // but only when it says so. `incomplete` is explicit rather than left for callers to derive:
    // an archive with NO turn/end is also incomplete (it ended before the harness wrote one).
    ...(mapped.terminal ? { terminal: mapped.terminal } : {}),
    incomplete: mapped.terminal?.kind !== 'completed',
  }
}
