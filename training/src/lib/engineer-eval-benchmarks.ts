import { MINIMUM_BENCHMARK_SAMPLES, type BenchmarkTrack } from './benchmark-tracks.js'
/**
 * Held-out engineer leg benchmark providers (#422).
 *
 * These providers read only collections marked `evaluation: true`; training strategies are
 * forbidden from attaching those collections, so the measurements cannot see the training set.
 * The providers are deterministic given the model's outputs and record a digest of the exact
 * evaluation examples plus reviewer/version identity so paired profile gate decisions can be
 * attributed.
 */
import { createHash } from 'node:crypto'
import { resolveEvaluationScopes, type CollectionDefinition, type FeedbackRecord, type StorageProvider } from '@saip/shared'
import type { BenchmarkProvider, BenchmarkSample, BenchmarkTarget } from '@saip/extensions'

export interface EngineerEvalDeps {
  storage: StorageProvider
  collections: CollectionDefinition[]
  inferenceUrl: string
  authToken?: string
  fetchImpl?: typeof fetch
  /**
   * Recall evaluator supplied by the composition root (the pinned-version BenchmarkService path).
   * The provider only resolves and validates the held-out membership; the gateway performs the probes.
   */
  runRecall?: (target: BenchmarkTarget, params: Record<string, unknown>, members: string[]) => Promise<BenchmarkSample>
}

interface ChatMessage { role: string; content: string; id?: string }

interface EvalSample {
  id: string
  sessionId: string
  messages: Array<{ role: string; content: string }>
  reference: string
  rejected?: string
  weight: number
}

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex')
const asText = (value: unknown): string => (typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value))

function requireString(params: Record<string, unknown>, key: string, provider: string): string {
  const value = params[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${provider}: params.${key} must name a collection`)
  }
  return value.trim()
}

function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9_]+/g) ?? []
}

/** F1 over distinct tokens: deterministic, dependency-free and insensitive to repetition. */
export function overlapScore(output: string, reference: string): number {
  const a = new Set(tokenize(output))
  const b = new Set(tokenize(reference))
  if (a.size === 0 || b.size === 0) return 0
  let intersection = 0
  for (const token of a) if (b.has(token)) intersection += 1
  return (2 * intersection) / (a.size + b.size)
}

export interface GradedResponseComponents {
  score: number
  overlap: number
  reference_coverage: number
  readability: number
  fabrication_penalty: number
}

/**
 * Graded behavior/preference response score (#596). Exact target match scores 1; a close but
 * complete response gets credit for overlap/coverage; invented content and long meta-reasoning
 * are penalized so two close responses are distinguishable instead of tying on token overlap.
 */
export function gradeResponse(output: string, reference: string): GradedResponseComponents {
  const text = typeof output === 'string' ? output.trim() : ''
  const target = typeof reference === 'string' ? reference.trim() : ''
  if (!text || !target) return { score: 0, overlap: 0, reference_coverage: 0, readability: 0, fabrication_penalty: target ? 1 : 0 }
  const outTokens = new Set(tokenize(text))
  const refTokens = new Set(tokenize(target))
  let intersection = 0
  for (const token of outTokens) if (refTokens.has(token)) intersection += 1
  const overlap = outTokens.size && refTokens.size ? (2 * intersection) / (outTokens.size + refTokens.size) : 0
  const referenceCoverage = refTokens.size ? intersection / refTokens.size : 0
  const precision = outTokens.size ? intersection / outTokens.size : 0
  const lengthFit = Math.min(text.length, target.length) / Math.max(text.length, target.length)
  const reasoningPenalty = /thinking\s+process|<think>|^\s*\d+\.\s+\*\*/i.test(text) ? 0.5 : 1
  const readability = lengthFit * reasoningPenalty
  const fabrication = 1 - precision
  const score = Math.max(0, Math.min(1,
    0.55 * overlap + 0.25 * referenceCoverage + 0.12 * readability + 0.08 * precision - 0.10 * fabrication,
  ))
  return { score, overlap, reference_coverage: referenceCoverage, readability, fabrication_penalty: fabrication }
}

export function gradedResponseScore(output: string, reference: string): number {
  return gradeResponse(output, reference).score
}

/** Pairwise preference score: relative graded match to chosen vs rejected response (0..1). */
export function pairwisePreferenceScore(output: string, chosen: string, rejected?: string): number {
  const text = TokenNormalizer(output)
  const chosenText = TokenNormalizer(chosen)
  const rejectedText = rejected ? TokenNormalizer(rejected) : ''
  if (chosenText && text === chosenText) return 1
  if (rejectedText && text === rejectedText) return 0
  const chosenScore = gradeResponse(output, chosen).score
  if (!rejected || !rejected.trim()) return chosenScore
  const rejectedScore = gradeResponse(output, rejected).score
  const total = chosenScore + rejectedScore
  if (total <= 1e-9) return 0
  return Math.max(0, Math.min(1, chosenScore / total))
}

function TokenNormalizer(value: string): string {
  return String(value ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim()
}

function sampleEvenly<T>(items: T[], size: number): T[] {
  if (size <= 0 || items.length <= size) return items
  const out: T[] = []
  const step = items.length / size
  for (let i = 0; i < size; i++) out.push(items[Math.floor(i * step)])
  return out
}

async function resolveEvalKeys(
  deps: EngineerEvalDeps,
  name: string,
  kind: 'sessions' | 'feedback',
  provider: string,
): Promise<string[]> {
  const definition = deps.collections.find((collection) => collection.name === name)
  if (!definition) throw new Error(`${provider}: unknown collection "${name}"`)
  if (definition.kind !== kind) throw new Error(`${provider}: collection "${name}" is ${definition.kind}, expected ${kind}`)
  if (definition.evaluation !== true) {
    throw new Error(`${provider}: collection "${name}" is not an evaluation collection (evaluation: true required)`)
  }
  const resolution = await resolveEvaluationScopes([name], deps.storage, deps.collections)
  if (!resolution.ok) throw new Error(`${provider}: collection "${name}" has no usable members (${resolution.error.code}: ${resolution.error.message})`)
  const keys = resolution.scopes.flatMap((scope) => scope.keys)
  if (keys.length === 0) throw new Error(`${provider}: evaluation collection "${name}" has no members`)
  return keys
}

async function loadFeedback(storage: StorageProvider, keys: string[]): Promise<FeedbackRecord[]> {
  const records: FeedbackRecord[] = []
  for (const key of keys) {
    const raw = await storage.get(key)
    if (!raw) continue
    try {
      const parsed = JSON.parse(raw) as FeedbackRecord
      if (parsed && typeof parsed === 'object' && typeof parsed.session_id === 'string') records.push(parsed)
    } catch { /* unreadable record: skipped, the digest and sample count expose its absence */ }
  }
  return records.sort((a, b) => a.id.localeCompare(b.id))
}

function parseConversation(raw: string): ChatMessage[] {
  const out: ChatMessage[] = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line) as { role?: unknown; content?: unknown; id?: unknown }
      if (typeof parsed.role !== 'string') continue
      out.push({
        role: parsed.role,
        content: asText(parsed.content),
        ...(typeof parsed.id === 'string' ? { id: parsed.id } : {}),
      })
    } catch { /* malformed line */ }
  }
  return out
}

async function findTarget(
  deps: EngineerEvalDeps,
  record: FeedbackRecord,
  cache: Map<string, ChatMessage[]>,
): Promise<{ messages: ChatMessage[]; index: number } | undefined> {
  const key = `sessions/${record.session_id}/conversation.jsonl`
  let messages = cache.get(key)
  if (!messages) {
    const raw = await deps.storage.get(key)
    if (!raw) return undefined
    messages = parseConversation(raw)
    cache.set(key, messages)
  }
  let index = -1
  if (typeof record.message_index === 'number') {
    index = record.message_index
  } else if (typeof record.message_id === 'string') {
    index = messages.findIndex((message) => message.id === record.message_id && message.role === 'assistant')
  } else {
    const assistants = messages.map((message, i) => message.role === 'assistant' ? i : -1).filter((i) => i >= 0)
    if (assistants.length === 1) index = assistants[0]
  }
  if (index < 0 || index >= messages.length || messages[index].role !== 'assistant') return undefined
  return { messages, index }
}

function promptBefore(messages: ChatMessage[], index: number): Array<{ role: string; content: string }> {
  return messages.slice(0, index).map((message) => ({ role: message.role, content: message.content }))
}

function sessionIdFromKey(key: string): string | undefined {
  return key.startsWith('sessions/') ? key.split('/')[1] : undefined
}

async function generate(deps: EngineerEvalDeps, target: BenchmarkTarget, sample: EvalSample, params: Record<string, unknown>): Promise<string> {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new Error('engineer eval: no fetch implementation available')
  const model = `${target.adapter}@${String(target.version).padStart(6, '0')}`
  const maxTokens = Number(params.max_tokens ?? 256)
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (deps.authToken) headers.authorization = `Bearer ${deps.authToken}`
  const res = await fetchImpl(`${deps.inferenceUrl.replace(/\/+$/, '')}/v1/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      messages: sample.messages,
      max_tokens: Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 256,
      temperature: 0,
      chat_template_kwargs: { enable_thinking: false },
    }),
  })
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new Error(`engineer eval inference failed with ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`)
  }
  const body = await res.json() as { choices?: Array<{ message?: { content?: unknown } }> }
  const content = body?.choices?.[0]?.message?.content
  if (typeof content !== 'string') throw new Error('engineer eval inference response has no assistant content')
  return content
}

function sampleDigest(samples: EvalSample[]): string {
  return sha256(JSON.stringify(samples.map((sample) => ({
    id: sample.id,
    sessionId: sample.sessionId,
    prompt: sha256(JSON.stringify(sample.messages)),
    reference: sha256(sample.reference),
    weight: sample.weight,
  }))))
}

async function collectSamples(
  deps: EngineerEvalDeps,
  params: Record<string, unknown>,
  provider: string,
  select: (record: FeedbackRecord, messages: ChatMessage[], index: number) => { reference: string; weight: number } | undefined,
): Promise<EvalSample[]> {
  const sessionsName = requireString(params, 'sessions_collection', provider)
  const feedbackName = requireString(params, 'feedback_collection', provider)
  const sessionKeys = await resolveEvalKeys(deps, sessionsName, 'sessions', provider)
  const feedbackKeys = await resolveEvalKeys(deps, feedbackName, 'feedback', provider)
  const heldOut = new Set(sessionKeys.map(sessionIdFromKey).filter((id): id is string => !!id))
  const records = (await loadFeedback(deps.storage, feedbackKeys))
    .filter((record) => heldOut.has(record.session_id) && record.review_kind !== undefined)
  const cache = new Map<string, ChatMessage[]>()
  const samples: EvalSample[] = []
  for (const record of records) {
    const target = await findTarget(deps, record, cache)
    if (!target) continue
    const chosen = select(record, target.messages, target.index)
    if (!chosen || !chosen.reference.trim()) continue
    const messages = promptBefore(target.messages, target.index)
    if (messages.length === 0) continue
    samples.push({
      id: record.id,
      sessionId: record.session_id,
      messages,
      reference: chosen.reference,
      weight: chosen.weight,
    })
  }
  if (samples.length === 0) {
    throw new Error(`${provider}: no usable held-out examples in "${sessionsName}"/"${feedbackName}"`)
  }
  return samples
}

export function createKnowledgeEvalProvider(deps: EngineerEvalDeps): BenchmarkProvider {
  return {
    name: 'knowledge-eval',
    async run(target, params) {
      const name = requireString(params, 'collection', 'knowledge-eval')
      const definition = deps.collections.find((collection) => collection.name === name)
      if (!definition) throw new Error(`knowledge-eval: unknown collection "${name}"`)
      if (definition.kind !== 'knowledge') throw new Error(`knowledge-eval: collection "${name}" is ${definition.kind}, expected knowledge`)
      if (definition.evaluation !== true) {
        throw new Error(`knowledge-eval: collection "${name}" is not an evaluation collection (evaluation: true required)`)
      }
      const raw = await deps.storage.get(`collections/${name}/manifest.json`)
      if (!raw) throw new Error(`knowledge-eval: evaluation collection "${name}" has no materialized manifest`)
      let members: string[] = []
      try {
        const manifest = JSON.parse(raw) as { members?: unknown }
        members = Array.isArray(manifest.members) ? manifest.members.filter((m): m is string => typeof m === 'string' && m.length > 0) : []
      } catch {
        throw new Error(`knowledge-eval: evaluation collection "${name}" manifest is not readable JSON`)
      }
      if (members.length === 0) throw new Error(`knowledge-eval: evaluation collection "${name}" has no members`)
      if (!deps.runRecall) throw new Error('knowledge-eval: recall evaluator is not installed')
      const requestedTracks = Array.isArray(params.tracks) ? params.tracks.map(String) : [String(params.track ?? 'holdout')]
      const tracks = [...new Set(requestedTracks.filter((track): track is BenchmarkTrack => ['holdout', 'grounded', 'abstention'].includes(track)))]
      if (!tracks.length) throw new Error('knowledge-eval: no valid benchmark track requested (holdout, grounded, abstention)')
      const minSamples = Number(params.min_samples ?? params.minSamples ?? 0)
      if (tracks.length === 1 && tracks[0] === 'holdout') {
        const sample = await deps.runRecall(target, { ...params, track: 'holdout' }, members)
        const samples = Number(sample.components?.samples ?? 0)
        const minimum = Math.max(MINIMUM_BENCHMARK_SAMPLES.holdout, Number.isFinite(minSamples) ? minSamples : 0)
        if (Number.isFinite(samples) && samples > 0 && samples < minimum) {
          throw new Error(`benchmark_insufficient_samples: holdout evaluated ${samples} samples; requires at least ${minimum}`)
        }
        return {
          score: sample.score,
          ...(sample.tests?.length ? { tests: sample.tests } : {}),
          ...(sample.components ? { components: { ...sample.components, evaluation_members: members.length } } : {}),
          identity: {
            ...(sample.identity ?? {}),
            version: 'knowledge-eval-v1',
            reviewer: sample.identity?.reviewer ?? 'knowledge-eval',
          },
        }
      }
      const components: Record<string, number> = { evaluation_members: members.length }
      let weighted = 0
      let totalWeight = 0
      const digests: string[] = []
      const tests: Array<{ id: string; score: number; [key: string]: unknown }> = []
      for (const track of tracks) {
        const sample = await deps.runRecall(target, { ...params, track }, members)
        const samples = Number(sample.components?.samples ?? 0)
        const minimum = Math.max(MINIMUM_BENCHMARK_SAMPLES[track], Number.isFinite(minSamples) ? minSamples : 0)
        if (Number.isFinite(samples) && samples > 0 && samples < minimum) {
          throw new Error(`benchmark_insufficient_samples: ${track} evaluated ${samples} samples; requires at least ${minimum}`)
        }
        const weight = track === 'abstention' ? 0.25 : track === 'grounded' ? 0.4 : 0.35
        weighted += sample.score * weight
        totalWeight += weight
        components[`${track}_score`] = sample.score
        if (Number.isFinite(samples)) components[`${track}_samples`] = samples
        for (const [key, value] of Object.entries(sample.components ?? {})) {
          if (key !== 'samples') components[`${track}_${key}`] = value
        }
        if (sample.identity?.testSetDigest) digests.push(sample.identity.testSetDigest)
        for (const test of sample.tests ?? []) tests.push({ ...test, track: test.track ?? track })
      }
      return {
        score: totalWeight > 0 ? weighted / totalWeight : 0,
        ...(tests.length ? { tests } : {}),
        components,
        identity: {
          version: 'knowledge-eval-v2-split',
          ...(digests.length ? { testSetDigest: digests.join('+') } : {}),
          reviewer: 'knowledge-eval',
          ...(tracks.length === 3 ? { tracks: 'holdout+grounded+abstention' } : {}),
        },
      }
    },
  }
}

export function createBehaviorEvalProvider(deps: EngineerEvalDeps): BenchmarkProvider {
  return {
    name: 'behavior-eval',
    async run(target, params) {
      const samples = await collectSamples(deps, params, 'behavior-eval', (record, messages, index) => {
        // Only successful reviews are valid behaviour references; labelled failures are not gold targets.
        if (record.review_kind !== 'success' || record.success !== true) return undefined
        const reference = typeof record.improved_response === 'string' && record.improved_response.trim()
          ? record.improved_response
          : messages[index].content
        return { reference, weight: 1 }
      })
      const selected = sampleEvenly(samples, Number(params.sample_size ?? params.sampleSize ?? 20))
      const minSamples = Number(params.min_samples ?? params.minSamples ?? 0)
      if (selected.length < Math.max(1, minSamples)) {
        throw new Error(`benchmark_insufficient_samples: behavior-eval evaluated ${selected.length} samples; requires at least ${Math.max(1, minSamples)}`)
      }
      const scores: number[] = []
      const tests: Array<{ id: string; score: number; session_id: string; overlap: number; model_output: string; reference: string; reference_coverage: number; readability: number; fabrication_penalty: number }> = []
      for (const sample of selected) {
        const output = await generate(deps, target, sample, params)
        const grade = gradeResponse(output, sample.reference)
        scores.push(grade.score)
        tests.push({
          id: sample.id, score: grade.score, session_id: sample.sessionId, overlap: grade.overlap,
          model_output: output, reference: sample.reference, reference_coverage: grade.reference_coverage,
          readability: grade.readability, fabrication_penalty: grade.fabrication_penalty,
        })
      }
      const mean = scores.reduce((sum, value) => sum + value, 0) / scores.length
      return {
        score: mean,
        tests,
        components: { samples: selected.length, mean_overlap: mean },
        identity: { version: 'behavior-eval-v1', testSetDigest: sampleDigest(selected), reviewer: 'behavior-eval' },
      }
    },
  }
}

export function createPreferenceEvalProvider(deps: EngineerEvalDeps): BenchmarkProvider {
  return {
    name: 'preference-eval',
    async run(target, params) {
      const samples = await collectSamples(deps, params, 'preference-eval', (record, messages, index) => {
        if (record.review_kind !== 'reaction' || typeof record.rating !== 'number' || record.rating === 0) return undefined
        const improved = typeof record.improved_response === 'string' && record.improved_response.trim()
          ? record.improved_response
          : undefined
        const original = messages[index].content
        // Pairwise preference: positive rating prefers the original answer; negative rating prefers the
        // review's improved completion and requires it. The opposite response is the rejected target.
        const chosen = record.rating > 0 ? original : improved
        const rejected = record.rating > 0 ? improved : original
        if (!chosen || !chosen.trim()) return undefined
        return { reference: chosen, ...(rejected && rejected.trim() ? { rejected: rejected.trim() } : {}), weight: Math.min(5, Math.abs(record.rating)) / 5 }
      })
      const selected = sampleEvenly(samples, Number(params.sample_size ?? params.sampleSize ?? 20))
      const minSamples = Number(params.min_samples ?? params.minSamples ?? 0)
      if (selected.length < Math.max(1, minSamples)) {
        throw new Error(`benchmark_insufficient_samples: preference-eval evaluated ${selected.length} samples; requires at least ${Math.max(1, minSamples)}`)
      }
      let weighted = 0
      let totalWeight = 0
      const tests: Array<{ id: string; score: number; session_id: string; weight: number; overlap: number; model_output: string; reference: string; reference_coverage: number; readability: number; fabrication_penalty: number }> = []
      for (const sample of selected) {
        const output = await generate(deps, target, sample, params)
        const grade = gradeResponse(output, sample.reference)
        const score = sample.rejected === undefined ? grade.score : pairwisePreferenceScore(output, sample.reference, sample.rejected)
        weighted += score * sample.weight
        totalWeight += sample.weight
        tests.push({
          id: sample.id, score, session_id: sample.sessionId, weight: sample.weight, overlap: grade.overlap,
          model_output: output, reference: sample.reference, ...(sample.rejected !== undefined ? { rejected_reference: sample.rejected } : {}),
          reference_coverage: grade.reference_coverage, readability: grade.readability, fabrication_penalty: grade.fabrication_penalty,
        })
      }
      const mean = totalWeight > 0 ? weighted / totalWeight : 0
      return {
        score: mean,
        tests,
        components: { samples: selected.length, weighted_overlap: mean },
        identity: { version: 'preference-eval-v1', testSetDigest: sampleDigest(selected), reviewer: 'preference-eval' },
      }
    },
  }
}
