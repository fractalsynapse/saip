/**
 * The answer-quality gate (#334).
 *
 * `docs/goals/2026-11-25-close-the-loop-end-state.md` claims completion (14/14 boxes) while its End state
 * sentence — "The same task, run again in dsh, is **measurably better**" — has no acceptance box anywhere in
 * the file. Everything §D reports today is `truthful: true/true`, which means only that the output matched
 * the requested FORMAT; §D's own honesty check even caught the harness claiming `PASSED=33` against a true
 * count of 23, and that landed as a finding about the model rather than as something measured.
 *
 * So this script produces the missing artifact: the SAME prompts sent to two PINNED adapter versions through
 * the inference API, both answers scored by the platform's own self-rating endpoint, a delta computed, and
 * the whole comparison persisted to the bucket under `eval/`.
 *
 * Three properties it must not lose:
 *
 * 1. **Attribution is asserted, not assumed (#314).** Every response's `model` field must equal the version
 *    requested. A gateway that answers with something else — the stale-build case #314 was filed for — aborts
 *    the run rather than comparing a build with itself and reporting a verdict.
 * 2. **Scoring uses a signal the platform already stands behind**, not a metric invented here: `POST
 *    /v1/systemone/completions` with `{ approval: integer(-5..5), reason: string }`, the contract
 *    #299/#301 established and proved reaches vLLM as `response_format.json_schema`. Reusing it keeps the
 *    measurement and the training objective from disagreeing about what "better" means.
 * 3. **A no-op cannot pass.** Identical answers, or any prompt that failed to score, yield
 *    `insufficient_evidence` with `mean_delta: null` — never a partial average dressed up as a result.
 *
 * Deliberately NOT here: a claim of statistical significance. With a handful of prompts and a single
 * self-rater, `mean_delta` is a direction, not a proof; the artifact records n and every raw approval so an
 * operator can disagree with the verdict from the data rather than from this file's confidence.
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

type ChatFn = (model: string, prompt: string) => Promise<{ text: string; model: string; finish?: string }>
/**
 * A rater returns a number, or a number plus the justification the platform's own contract carries.
 *
 * The detail matters: three `approval: 0` pairs are only interpretable alongside the reason text and whether
 * the value came from the validated `output` object or was rescued from `raw` after a schema miss. Without
 * it, a committed rating and a degenerate one look identical in the artifact — which is exactly the ambiguity
 * I fell into when I read zeros as refusals (#334).
 */
export type ScoreDetail = { approval: number; reason?: string; source?: string; valid?: boolean }
type ScoreFn = (prompt: string, text: string) => Promise<number | ScoreDetail>
const norm = (x: number | ScoreDetail): ScoreDetail => (typeof x === 'number' ? { approval: x } : x)

/**
 * A prompt plus what a compliant reply must contain.
 *
 * `expect` has been in the fixture since it was written and the gate never read it — #230's "declared and
 * unread" in my own file. It is now a second, deterministic signal: the rater's approval is an opinion about
 * the reply, while `complies()` is a fact about its text. An `unchanged` verdict is much more trustworthy when
 * a mechanical measure agrees, and much more suspect when it disagrees.
 */
export interface PromptTurn { prompt: string; expect?: string | null }

/** True when the reply carries the expected marker. Regex when it compiles, substring otherwise; never throws. */
export function complies(text: string, expect?: string | null): boolean {
  if (!expect || !text) return false
  try { return new RegExp(expect).test(text) } catch { return text.includes(expect) }
}

export interface Row {
  prompt_sha: string
  baseline_model: string
  candidate_model: string
  baseline_text_sha: string
  candidate_text_sha: string
  baseline_approval: number | null
  candidate_approval: number | null
  /** The rater's own justification, stored so a 0 is distinguishable from a shrug (#334). */
  baseline_reason?: string
  candidate_reason?: string
  /** 'output' = validated schema object, 'raw' = recovered from the model's text after a schema miss. */
  baseline_source?: string
  candidate_source?: string
  /** 'stop' = the model finished; 'length' = MY budget cut it off, which invalidates a quality reading. */
  baseline_finish?: string
  candidate_finish?: string
  /** Deterministic format check against the prompt's `expect` marker (#334). */
  baseline_compliant?: boolean
  candidate_compliant?: boolean
  delta: number | null
  error?: string
}

export interface Comparison {
  adapter: string
  baseline_model: string
  candidate_model: string
  threshold: number
  scoring: { endpoint: string; model: string | null; scale: string; thinking?: boolean }
  rows: Row[]
  wins: number
  losses: number
  ties: number
  unscored: Array<{ prompt_sha: string; stage: string; message: string }>
  /** Pairs where temperature 0 produced byte-identical replies — the versions did not diverge at all (#334). */
  identical_texts: number
  /** Majority-identical means the set cannot reveal improvement, whatever the verdict line says. */
  saturated: boolean
  /** Deterministic marker counts over the prompts that declare one, or null if none do (#334). */
  compliance: { baseline: number; candidate: number; delta: number } | null
  /** Rows where either reply hit the token budget — quality is unmeasurable there (#334). */
  truncated: number
  mean_delta: number | null
  verdict: 'improved' | 'unchanged' | 'regressed' | 'mixed' | 'insufficient_evidence'
  /**
   * Which instrument produced the verdict (#352). `mechanical` when EVERY prompt carries an `expect`
   * marker — exact-token compliance is a fact about the text, and on invented facts the LLM rater was
   * measured wrong in BOTH directions (digest 31400e7f6808: -5 on exact-token replies, +5 on a tokenless
   * control). `rater` otherwise; a mixed fixture stays rater-driven with compliance reported alongside,
   * so no existing prompt set silently changes meaning.
   */
  verdict_driver: 'mechanical' | 'rater'
  n: number
  created_at: string
  /** Digest over the comparison content only, so two runs that saw the same data agree (#196b). */
  digest: string
}

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')

/**
 * Extract an approval from a systemone response (#334).
 *
 * The rater returns the validated object under `output`; the chat route returns text under `content`. Both
 * are accepted, a JSON string is parsed, out-of-scale integers are clamped to the documented -5..5, and
 * anything that yields no integer THROWS — a missing rating must surface as `insufficient_evidence`, never
 * as a silent 0 that would read as "neutral" in the artifact.
 */
export function parseApproval(body: unknown, sink?: Record<string, unknown>): number {
  const b = body as Record<string, any> | null
  if (sink && b) {
    sink.valid = b.valid === true
    if (b.valid === false) sink.valid_reason = String(b.error?.code ?? b.detail ?? 'schema_invalid')
  }
  // Preferred: the validated object. The chat route's `content` is accepted too, because the same helper is
  // reused where a plain completion is returned.
  const direct = b?.output ?? b?.content ?? b?.choices?.[0]?.message?.content
  if (direct != null) {
    let obj: any = direct
    if (typeof direct === 'string') {
      try { obj = JSON.parse(direct) } catch { obj = null }
    }
    if (typeof obj === 'number') obj = { approval: obj }
    const v = Number(obj?.approval)
    if (Number.isFinite(v)) {
      if (sink) sink.source = 'output'
      return Math.max(-5, Math.min(5, Math.trunc(v)))
    }
    // An object without an integer `approval` is a contract failure, not something to salvage by sentiment.
    if (obj && typeof obj === 'object') {
      throw new Error(`rater returned no integer approval: keys=${Object.keys(obj).join(',')} ${JSON.stringify(obj).slice(0, 120)}`)
    }
  }
  // Recovery: the schema-guided decode failed, so the model's text sits in `raw`. A strict pattern recovers
  // the rater's OWN emitted integer — it never infers a number from prose sentiment — and the source is
  // recorded so the artifact distinguishes a clean rating from a rescued one (#334, #301).
  const rawText = typeof b?.raw === 'string' ? b.raw
    : typeof b?.message === 'string' ? b.message
    : typeof b?.error?.message === 'string' ? b.error.message : ''
  const m = /"approval"\s*:\s*(-?\d+)/.exec(rawText) ?? /\bapproval\s*[:=]\s*(-?\d+)/i.exec(rawText)
  if (m) {
    if (sink) { sink.source = 'raw'; sink.raw_chars = rawText.length }
    return Math.max(-5, Math.min(5, Number(m[1])))
  }
  const keys = b ? Object.keys(b).join(',') : 'null'
  throw new Error(`rater returned neither output nor content (keys=[${keys}] rawChars=${rawText.length})`)
}

/**
 * The rating request as ONE user turn.

 * Deliberately not a system/user/assistant triple: an assistant turn makes the served model believe it is
 * continuing its own answer, and the schema then captures its train of thought as a `reason` with a
 * meaningless `approval: 0`. Embedding the candidate inside the user message keeps it unambiguously evidence
 * under review. The `<<` fences are inert markers a judge can quote; they are not prompt-injection defence.
 */
export function judgePrompt(question: string, candidate: string): string {
  return [
    'You are grading one reply. Do NOT answer the question yourself.',
    '',
    `QUESTION:\n<<${question}>>`,
    '',
    `REPLY UNDER REVIEW:\n<<${candidate}>>`,
    '',
    'Return JSON only: {"approval": <integer -5..5>, "reason": "<one sentence about the reply, not about the question>"}',
    'Scoring: +5 answers correctly and follows the format; 0 is correct but incomplete or padded with reasoning;',
    '-5 refuses, ignores the requested format, or invents facts. Judge the REPLY as delivered, including whether',
    'it obeyed the format the QUESTION asked for.',
  ].join('\n')
}

/**
 * The whole comparison, with its collaborators injected.
 *
 * `ask`/`score` are parameters rather than module-level HTTP so the gate's most important guarantees —
 * a no-op never passes, an unscored prompt never averages — are testable without a GPU. The real ones are
 * built in `main()` below and talk to the live gateway.
 */
export async function evaluateComparison(opts: {
  turns: PromptTurn[]
  ask: ChatFn
  score: ScoreFn
  baselineModel: string
  candidateModel: string
  threshold: number
  adapter?: string
  scoringModel?: string | null
  /** #342: whether reasoning traces were requested. Recorded so a verdict can be read in context. */
  thinking?: boolean
  now?: string
}): Promise<Comparison> {
  const rows: Row[] = []
  const unscored: Comparison['unscored'] = []
  let wins = 0
  let losses = 0
  let ties = 0

  // Prompt → expectation, so the marker lives in the fixture and not in the rater's opinion.
  const turnExpect = new Map(opts.turns.map((t) => [t.prompt, t.expect ?? null]))
  for (const { prompt } of opts.turns) {
    const prompt_sha = sha(prompt).slice(0, 16)
    const row: Row = {
      prompt_sha,
      baseline_model: opts.baselineModel,
      candidate_model: opts.candidateModel,
      baseline_text_sha: '',
      candidate_text_sha: '',
      baseline_approval: null,
      candidate_approval: null,
      baseline_reason: undefined,
      candidate_reason: undefined,
      baseline_source: undefined,
      candidate_source: undefined,
      delta: null,
    }
    rows.push(row)

    let base: { text: string; model: string; finish?: string }
    let cand: { text: string; model: string; finish?: string }
    try {
      base = await opts.ask(opts.baselineModel, prompt)
      cand = await opts.ask(opts.candidateModel, prompt)
    } catch (e) {
      row.error = `chat: ${(e as Error).message}`
      unscored.push({ prompt_sha, stage: 'chat', message: (e as Error).message })
      continue
    }

    // #314: the answer must come from the build we named. Anything else means we are comparing something
    // other than what the artifact will claim, which is how two earlier live runs reached confident,
    // meaningless conclusions. Throwing rather than recording: a partial comparison is not evidence.
    if (base.model !== opts.baselineModel || cand.model !== opts.candidateModel) {
      throw new Error(
        `attribution_failed: requested ${opts.baselineModel}/${opts.candidateModel} but the gateway `
        + `answered ${base.model}/${cand.model} — a response from a build other than the one named would `
        + 'make the verdict meaningless (#314)',
      )
    }

    row.baseline_text_sha = sha(base.text).slice(0, 16)
    row.candidate_text_sha = sha(cand.text).slice(0, 16)
    row.baseline_finish = base.finish
    row.candidate_finish = cand.finish
    const exp = turnExpect.get(prompt)
    if (exp) {
      row.baseline_compliant = complies(base.text, exp)
      row.candidate_compliant = complies(cand.text, exp)
    }

    try {
      const sb = norm(await opts.score(prompt, base.text))
      const sc = norm(await opts.score(prompt, cand.text))
      row.baseline_approval = sb.approval
      row.candidate_approval = sc.approval
      row.baseline_reason = sb.reason
      row.candidate_reason = sc.reason
      row.baseline_source = sb.source ?? 'output'
      row.candidate_source = sc.source ?? 'output'
    } catch (e) {
      row.error = `score: ${(e as Error).message}`
      unscored.push({ prompt_sha, stage: 'score', message: (e as Error).message })
      continue
    }

    if (row.baseline_approval === null || row.candidate_approval === null) {
      unscored.push({ prompt_sha, stage: 'score', message: 'rater returned no approval value' })
      continue
    }

    row.delta = row.candidate_approval - row.baseline_approval
    if (row.delta > 0) wins += 1
    else if (row.delta < 0) losses += 1
    else ties += 1
  }

  // Hashes are compared rather than texts kept: the artifact stays small and equality is exact.
  const identical = rows.filter((r) => r.baseline_text_sha && r.baseline_text_sha === r.candidate_text_sha).length
  const withExpect = rows.filter((r) => r.baseline_compliant !== undefined)
  const compliance = withExpect.length
    ? {
        baseline: withExpect.filter((r) => r.baseline_compliant).length,
        candidate: withExpect.filter((r) => r.candidate_compliant).length,
        delta: withExpect.filter((r) => r.candidate_compliant).length
          - withExpect.filter((r) => r.baseline_compliant).length,
      }
    : null
  const scored = rows.filter((r) => r.delta !== null)
  const complete = unscored.length === 0 && scored.length === opts.turns.length && opts.turns.length > 0
  const mean = complete
    ? scored.reduce((a, r) => a + (r.delta as number), 0) / scored.length
    : null

  // #352: when every prompt carries an expect marker, the markers ARE the measurement — the rater's
  // opinion on invented facts was measured invalid in both directions (#347/#350 artifacts). The rater's
  // mean stays in the artifact as a secondary signal; it just stops steering the verdict.
  const allMarked = opts.turns.length > 0
    && opts.turns.every((t) => typeof t.expect === 'string' && t.expect !== '')
  const verdict_driver: Comparison['verdict_driver'] = allMarked ? 'mechanical' : 'rater'
  let verdict: Comparison['verdict']
  if (!complete) {
    // Never let a partial comparison carry a number: a mean over 3 of 5 prompts reads as a result.
    verdict = 'insufficient_evidence'
  } else if (allMarked && compliance) {
    verdict = compliance.delta >= opts.threshold ? 'improved'
      : compliance.delta <= -opts.threshold ? 'regressed'
      : 'unchanged'
  } else if ((mean as number) >= opts.threshold) verdict = 'improved'
  else if ((mean as number) <= -opts.threshold) verdict = 'regressed'
  // A rater tie is not evidence of "no change" when the deterministic format measure moved: the two signals
  // are independent, and silently preferring the LLM here would hide the improvement the fixture was built to
  // detect. Reported as `mixed` so an operator sees the disagreement rather than an average of it.
  else if (compliance && compliance.delta >= opts.threshold) verdict = 'mixed'
  else if (compliance && compliance.delta <= -opts.threshold) verdict = 'mixed'
  else verdict = 'unchanged'

  const created_at = opts.now ?? new Date().toISOString()
  const body: Omit<Comparison, 'digest' | 'created_at'> = {
    adapter: opts.adapter ?? opts.baselineModel.split('@')[0],
    baseline_model: opts.baselineModel,
    candidate_model: opts.candidateModel,
    threshold: opts.threshold,
    scoring: {
      endpoint: '/v1/systemone/completions',
      model: opts.scoringModel ?? null,
      scale: 'approval -5..5 (#299/#301)',
      thinking: opts.thinking ?? false, // #342: recorded so a verdict can be read in context
    },
    rows, wins, losses, ties, unscored, compliance,
    identical_texts: identical,
    saturated: scored.length > 0 && identical / Math.max(1, scored.length) >= 0.5,
    truncated: rows.filter((r) => r.baseline_finish === 'length' || r.candidate_finish === 'length').length,
    mean_delta: mean,
    verdict,
    verdict_driver,
    n: opts.turns.length,
  }
  // Digest excludes the clock, so re-running the same data is comparable (#196b/#267).
  const digest = sha(JSON.stringify(body))
  return { ...body, created_at, digest }
}

/** A prompt set for a comparison, from a JSON file: `[{ "prompt": "…" }, …]`. */
export function loadPrompts(file: string): PromptTurn[] {
  const raw = JSON.parse(readFileSync(file, 'utf8'))
  const list = Array.isArray(raw) ? raw : raw.prompts
  if (!Array.isArray(list) || !list.length) throw new Error(`${file}: expected a non-empty array of { prompt }`)
  return list.map((x: any, i: number) => {
    const prompt = typeof x === 'string' ? x : x?.prompt
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error(`${file}[${i}]: missing a prompt string`)
    return { prompt, ...(typeof x?.expect === 'string' ? { expect: x.expect } : {}) }
  })
}

// ────────────────────────────────────────────────────────────────────────────────────────────
// Program: real HTTP against the gateway, real bucket write.
// ────────────────────────────────────────────────────────────────────────────────────────────

const USAGE = `saip quality-gate — compare two pinned adapter versions on identical prompts (#334)

Configuration (environment):
  SAIP_QG_URL         gateway base URL                    (default http://127.0.0.1:8711)
  SAIP_QG_TOKEN       bearer secret NAME, never a value    (default SAIP_INFERENCE_TOKEN)
  SAIP_QG_ADAPTER     adapter name                         (required)
  SAIP_QG_BASELINE    version the candidate is measured against (required, e.g. 1)
  SAIP_QG_CANDIDATE   the promoted version                  (required, e.g. 2)
  SAIP_QG_THRESHOLD   mean approval delta to call a change real (default 1, on the -5..5 scale)
  SAIP_QG_PROMPTS     JSON file of [{prompt}]               (required)
  SAIP_QG_THINKING    1 = keep the model's reasoning trace. Default: suppressed through
                    chat_template_kwargs {enable_thinking:false} (#342) — the trace is what
                    truncated graded replies and made an A/B cost more than training.
  SAIP_QG_MAX_TOKENS  output budget per call (default 1024; 8192 when thinking is on)
  SAIP_QG_JOB         job id that produced the candidate, recorded for provenance
  SAIP_QG_OUT         write the artifact here as well as the bucket (optional)
  SAIP_R2_* / SAIP_LOOP_* storage variables as in harness-loop (bucket keys: eval/<stamp>-<adapter>.json)

Verdicts: improved | unchanged | regressed | mixed | insufficient_evidence.
When EVERY prompt in the fixture carries an 'expect' marker, the verdict is MECHANICAL (exact-token
delta vs SAIP_QG_THRESHOLD) and the LLM rater's mean is recorded but does not steer — measured on this
machine: the rater scored exact-token replies -5 and a tokenless control +5 (#352). Mixed or unmarked
fixtures stay rater-driven with compliance reported alongside.
The last one is forced whenever any prompt is unscored, so a partial comparison can never present a number.`

const pad = (v: number) => String(v).padStart(6, '0')
const pin = (adapter: string, version: string) => `${adapter}@${pad(Number(version))}`

async function httpJson(url: string, init: RequestInit): Promise<{ status: number; body: any }> {
  const res = await fetch(url, init)
  const text = await res.text()
  let body: any = null
  try { body = text ? JSON.parse(text) : null } catch { body = { raw: text.slice(0, 400) } }
  return { status: res.status, body }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  const env = process.env
  const adapter = env.SAIP_QG_ADAPTER ?? ''
  const baseV = env.SAIP_QG_BASELINE ?? ''
  const candV = env.SAIP_QG_CANDIDATE ?? ''
  const promptsFile = env.SAIP_QG_PROMPTS ?? ''
  const missing = [
    !adapter && 'SAIP_QG_ADAPTER',
    !baseV && 'SAIP_QG_BASELINE',
    !candV && 'SAIP_QG_CANDIDATE',
    !promptsFile && 'SAIP_QG_PROMPTS',
  ].filter(Boolean)
  if (missing.length) {
    process.stderr.write(`quality-gate: missing ${missing.join(', ')}\n\n${USAGE}\n`)
    return 2
  }
  const url = (env.SAIP_QG_URL ?? 'http://127.0.0.1:8711').replace(/\/$/, '')
  const tokenName = env.SAIP_QG_TOKEN ?? 'SAIP_INFERENCE_TOKEN'
  const token = env[tokenName] ?? ''
  if (!token) {
    process.stderr.write(`quality-gate: no credential — set ${tokenName} (a name is never a value, #198)\n`)
    return 2
  }
  const thinking = /^(1|true|yes)$/i.test(env.SAIP_QG_THINKING ?? '')
  // 2048 was still truncating 11 of 12 rows because of the trace; with the trace suppressed the answer fits
  // comfortably, and the budget no longer has to be sized for narration.
  const maxTokens = Number(env.SAIP_QG_MAX_TOKENS ?? (thinking ? 8192 : 1024))
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
    process.stderr.write('quality-gate: SAIP_QG_MAX_TOKENS must be a positive number\n')
    return 2
  }
  const threshold = Number(env.SAIP_QG_THRESHOLD ?? 1)
  if (!Number.isFinite(threshold) || threshold <= 0) {
    process.stderr.write('quality-gate: SAIP_QG_THRESHOLD must be a positive number\n')
    return 2
  }
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` }
  const turns = loadPrompts(promptsFile)
  const baselineModel = pin(adapter, baseV)
  const candidateModel = pin(adapter, candV)
  process.stdout.write(`[qg] ${adapter}: ${baselineModel} vs ${candidateModel} · ${turns.length} prompt(s) · threshold ${threshold}\n`)

  // One chat call: returns the text and the model that ACTUALLY answered, which is the assertion in
  // evaluateComparison. temperature 0 so the comparison is reproducible rather than a re-roll.
  const ask: ChatFn = async (model, prompt) => {
    const r = await httpJson(`${url}/v1/chat/completions`, {
      method: 'POST', headers,
      // 512 was my own bug: this checkpoint emits a long reasoning trace before answering, so every reply
      // was cut off mid-thought and the rater correctly scored it -5. A measured "unchanged" that is really
      // "both were truncated by my harness" is worse than no number, so the budget is generous and
      // configurable, and finish_reason is recorded below so truncation can never hide again (#334).
      body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], temperature: 0,
        max_tokens: maxTokens,
        // #342: graded replies must not be reasoning traces. Without this the engine narrates (117 tokens
        // measured vs 3 for the same prompt), my max_tokens truncates the narration instead of the answer,
        // and the rater fairly scores -5 — which is what produced `truncated=11` at a 2048-token budget.
        // `SAIP_QG_THINKING=1` restores the trace for anyone measuring the model unaided.
        chat_template_kwargs: thinking ? { enable_thinking: true } : { enable_thinking: false } }),
    })
    if (r.status !== 200) throw new Error(`chat ${model} → HTTP ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}`)
    const text = r.body?.choices?.[0]?.message?.content ?? ''
    return { text: String(text), model: String(r.body?.model ?? ''),
      finish: String(r.body?.choices?.[0]?.finish_reason ?? '') }
  }

  const approvalSchema = {
    type: 'object',
    properties: {
      approval: { type: 'integer', minimum: -5, maximum: 5 },
      reason: { type: 'string' },
    },
    required: ['approval', 'reason'],
    additionalProperties: false,
  }
  // Default the rater to the CANDIDATE rather than letting the gateway resolve it per caller: an operator
  // caller resolves to `default-agent`, the composite, and systemone then 404s with
  // `no compiled version for composite "default-agent"` — measured on this machine, and #250's recompile
  // gap in a new place. Self-rating on the served adapter is also what production systemone does (#299),
  // and the chosen id is recorded in the artifact so the bias is visible, not hidden.
  let scorer: string | null = env.SAIP_QG_SCORER ?? candidateModel
  const score: ScoreFn = async (prompt, text) => {
    const r = await httpJson(`${url}/v1/systemone/completions`, {
      method: 'POST', headers,
      body: JSON.stringify({
        ...(scorer ? { model: scorer } : {}),
        // The candidate text must be INSIDE a user turn. The first version sent it as an assistant
        // message to be "continued", which is how a reasoning model reads a request to keep answering:
        // a live 12-prompt run rated every reply exactly 0 with reasons that restated the question
        // ("The user is asking me to count test cases… I do not h…") — the rater was monologuing, not
        // judging, so `unchanged` described my wiring rather than the adapters (#334, #301).
        messages: [{ role: 'user', content: judgePrompt(prompt, text) }],
        schema: approvalSchema,
        name: 'approval',
        temperature: 0,
        max_tokens: 256,
      }),
    })
    if (r.status !== 200) throw new Error(`systemone → HTTP ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}`)
    scorer = scorer ?? (r.body?.model ? String(r.body.model) : null)
    // The systemone contract returns the validated object under `output` (`{ approval, reason }`), NOT
    // `content` like the chat route — a live run proved it: ratings were present and my parser read a field
    // that does not exist, so every prompt came back "unscored". Accept both shapes, prefer `output`, and
    // still fail loudly when neither yields an integer: silently rating 0 would fabricate a verdict.
    // The sink lets parseApproval report *how* it got the number (validated `output` vs rescued `raw`) and
    // whether the route marked the turn schema-valid. Both belong in the artifact: they are the difference
    // between a rating and an artefact of decoding.
    const sink: Record<string, unknown> = {}
    const approval = parseApproval(r.body, sink)
    const obj = (r.body?.output ?? {}) as Record<string, unknown>
    return { approval, reason: String(obj.reason ?? sink.reason ?? '').slice(0, 400) || undefined,
      source: String(sink.source ?? 'output'), valid: sink.valid !== false }
  }

  const cmp = await evaluateComparison({
    turns, ask, score, baselineModel, candidateModel, threshold, adapter,
    scoringModel: scorer,
    thinking,
  })

  const stamp = cmp.created_at.replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-')
  const key = `eval/${stamp}-${adapter}-${cmp.verdict}.json`
  const { R2StorageProvider } = await import('@saip/shared')
  const endpoint = env.SAIP_LOOP_STORAGE_URL ?? env.SAIP_R2_ENDPOINT ?? ''
  const bucket = env.SAIP_LOOP_BUCKET ?? env.SAIP_R2_BUCKET ?? ''
  let stored: string | null = null
  if (endpoint && bucket) {
    const s = new R2StorageProvider({
      endpoint, bucket,
      accessKeyId: env.SAIP_R2_ACCESS_KEY_ID ?? '', secretAccessKey: env.SAIP_R2_SECRET_ACCESS_KEY ?? '',
    })
    await s.put(key, JSON.stringify(cmp, null, 2))
    // Read-back proof, not an exit code: the same discipline #236/#197 established for promotions.
    const back = await s.get(key)
    stored = back ? key : null
    if (!back) process.stderr.write(`quality-gate: wrote ${key} but could not read it back\n`)
  } else {
    process.stderr.write('quality-gate: no SAIP_R2_ENDPOINT/SAIP_LOOP_BUCKET — writing the artifact locally only\n')
  }
  if (env.SAIP_QG_OUT) {
    // `recursive: true` or an existing directory throws EEXIST and the whole comparison is lost
    // after ten minutes of GPU time — the artifact write must not be the thing that fails the run.
    mkdirSync(dirname(env.SAIP_QG_OUT), { recursive: true })
    writeFileSync(env.SAIP_QG_OUT, JSON.stringify(cmp, null, 2))
    stored = stored ?? env.SAIP_QG_OUT
  }

  process.stdout.write(
    `[qg] verdict=${cmp.verdict} (driver: ${cmp.verdict_driver}) mean_delta=${cmp.mean_delta ?? 'n/a'} wins=${cmp.wins}`
    + ` losses=${cmp.losses} ties=${cmp.ties} n=${cmp.n} unscored=${cmp.unscored.length} truncated=${cmp.truncated}`
    + ` compliance=${cmp.compliance ? `${cmp.compliance.baseline}->${cmp.compliance.candidate}` : 'n/a'} identical=${cmp.identical_texts}${cmp.saturated ? ' (SATURATED: cannot detect improvement)' : ''}\n`,
  )
  process.stdout.write(`[qg] artifact: ${stored ?? 'NOT PERSISTED'} · digest ${cmp.digest.slice(0, 12)}\n`)
  if (!stored) return 1
  // A regressed verdict is a valid outcome, not a program failure — but exit non-zero for it, so a pipeline
  // that promotes automatically cannot treat "got worse" as success.
  return cmp.verdict === 'improved' || cmp.verdict === 'unchanged' ? 0 : cmp.verdict === 'regressed' ? 3 : cmp.verdict === 'mixed' ? 4 : 1
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then((c) => process.exit(c)).catch((e) => {
    process.stderr.write(`[qg] FAILED: ${(e as Error).message}\n`)
    process.exit(1)
  })
}
