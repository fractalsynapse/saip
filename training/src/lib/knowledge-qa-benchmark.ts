/**
 * Answerable short-answer knowledge benchmark (#600).
 *
 * Replaces the earlier verbatim-section recall prompts (60-character prefix -> full section under a
 * character-LCS metric) with short-answer QA tasks:
 *  - holdout: fill-in-the-blank statements from TRAINING-corpus documents (evaluation collections
 *    excluded), answered without context; measures retention of the trained corpus;
 *  - grounded: the same construction from the held-out evaluation collection with the source section
 *    supplied as context; answerable by construction;
 *  - abstention: unseen-topic refusal/fabrication probes with a graded target.
 * Answers are scored by normalized exact match or token F1, with answer-only prompts.
 */
import { createHash } from 'node:crypto'
import type { BenchmarkProvider, BenchmarkSample, BenchmarkTarget } from '@saip/extensions'
import type { CollectionDefinition, StorageProvider } from '@saip/shared'
import { MINIMUM_BENCHMARK_SAMPLES, abstentionScore, buildAbstentionPrompt, buildAbstentionTarget, type BenchmarkTrack } from './benchmark-tracks.js'

export interface KnowledgeQaDeps {
  storage: StorageProvider
  collections: CollectionDefinition[]
  inferenceUrl: string
  authToken?: string
  fetchImpl?: typeof fetch
  maxTokens?: number
}

export interface KnowledgeQaTask {
  id: string
  documentId: string
  track: BenchmarkTrack
  prompt: string
  expectedOutput: string
  context?: string
  weight: number
}

const TRACK_WEIGHTS: Record<BenchmarkTrack, number> = { holdout: 0.35, grounded: 0.40, abstention: 0.25 }
const MINIMUM = MINIMUM_BENCHMARK_SAMPLES

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex')

export function normalizeShortAnswer(value: string): string {
  return String(value ?? '')
    .replace(/```[a-zA-Z0-9_-]*\n?/g, ' ')
    .replace(/[`*_]/g, ' ')
    .toLowerCase()
    .replace(/(^|\s)\.(?=\s|$)/g, ' ')
    .replace(/[^a-z0-9.%+-]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
}

/** Pull the model's final short answer from a reasoning or answer-only response. */
export function extractShortAnswer(raw: string): string {
  const text = String(raw ?? '').trim()
  if (!text) return ''
  const afterAnswer = [...text.matchAll(/(?:^|\n)\s*(?:final\s+)?answer\s*:\s*(.+)$/gim)].pop()?.[1]
  const candidate = (afterAnswer ?? text.split('\n').map((line) => line.trim()).filter(Boolean).pop() ?? '').trim()
  return candidate.replace(/^["'`]+|["'`]+$/g, '').replace(/[.!?]+$/, '').trim()
}

/** Normalized exact match, otherwise token F1 (SQuAD-style) on the extracted answer. */
export function shortAnswerScore(prediction: string, expected: string): number {
  const pred = normalizeShortAnswer(prediction)
  const exp = normalizeShortAnswer(expected)
  if (!pred || !exp) return 0
  if (pred === exp) return 1
  const predTokens = pred.split(' ').filter(Boolean)
  const expTokens = exp.split(' ').filter(Boolean)
  if (!predTokens.length || !expTokens.length) return 0
  const remaining = new Map<string, number>()
  for (const token of expTokens) remaining.set(token, (remaining.get(token) ?? 0) + 1)
  let overlap = 0
  for (const token of predTokens) {
    const count = remaining.get(token) ?? 0
    if (count > 0) { overlap += 1; remaining.set(token, count - 1) }
  }
  if (!overlap) return 0
  const precision = overlap / predTokens.length
  const recall = overlap / expTokens.length
  return (2 * precision * recall) / (precision + recall)
}

interface DocSection { heading: string; content: string }

function docSections(text: string, docId: string): DocSection[] {
  const lines = text.split('\n')
  const sections: DocSection[] = []
  let heading = docId
  let buffer: string[] = []
  const flush = () => {
    const content = buffer.join('\n').trim()
    if (content.length >= 20) sections.push({ heading, content })
    buffer = []
  }
  for (const line of lines) {
    const h = /^#{1,6}\s+(.+?)\s*$/.exec(line)
    if (h) { flush(); heading = h[1].trim(); continue }
    buffer.push(line)
  }
  flush()
  return sections
}

export function candidateAnswers(section: string): string[] {
  const pick = (re: RegExp): string[] => [...section.matchAll(re)]
    .map((m) => (m[1] ?? m[0]).trim())
    .filter((value) => value.length >= 2 && value.length <= 48 && /[A-Za-z0-9]/.test(value))
  const stop = new Set(['the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'using', 'used', 'when', 'where', 'which', 'have', 'will', 'should', 'must', 'only', 'also', 'then', 'than'])
  const clean = (values: string[]) => values.filter((value) => !stop.has(value.toLowerCase()) && !/^https?:\/\//.test(value))
  const backticked = pick(/`([^`\n]{2,48})`/g)
  const numeric = pick(/\b(\d+(?:\.\d+)?\s*(?:ms|s|seconds?|minutes?|bytes?|kb|mb|gb|%|rows?|steps?|tokens?|users?|docs?|chunks?))\b/gi)
  const snake = pick(/\b([a-z][a-z0-9]+_[a-z0-9_]+)\b/g)
  const identifiers = pick(/\b([A-Z]{2,}[A-Z0-9_-]*|[A-Za-z]+[A-Z][A-Za-z0-9_-]*)\b/g)
  return [...new Set([...clean(backticked), ...clean(numeric), ...clean(snake), ...clean(identifiers)])]
}


/**
 * Reject expected answers that are not answerable short terms: corrupted/mixed-script output
 * strings, ellipsis-truncated garbage, and punctuation-only extracts. A grounded task whose
 * expected output is a quoted garbage cache output is not a valid fill-in-the-blank question.
 */
export function isAnswerableShortAnswer(answer: string): boolean {
  const value = String(answer ?? '').trim()
  if (value.length < 2 || value.length > 48) return false
  if (!/[A-Za-z0-9]/.test(value)) return false
  // Non-ASCII/CJK-mixed tokens and ellipsis-truncated strings are corruptions, not technical terms.
  if (/[^\x20-\x7E]/.test(value)) return false
  if (/\.\.\.|…/.test(value)) return false
  if (/^['"`].*['"`]$/.test(value) && value.length > 16) return false
  if (/\s{2,}/.test(value)) return false
  return true
}

function buildQaTask(docId: string, track: 'holdout' | 'grounded', section: DocSection, index: number): KnowledgeQaTask | undefined {
  const instructions = 'Answer with ONLY the missing term; do not explain or add reasoning.'
  const sentence = section.content.split(/(?<=[.!?])\s+/).map((s) => s.trim()).find((s) => s.length >= 24 && candidateAnswers(s).length > 0)
  if (!sentence) return undefined
  const answer = candidateAnswers(sentence).sort((a, b) => b.length - a.length || a.localeCompare(b))[0]
  // Reject a malformed selected answer (e.g. a quoted garbage output cell) by dropping only that
  // task; do not shift other task IDs/answers that were already answerable.
  if (!answer || !isAnswerableShortAnswer(answer)) return undefined
  const escaped = answer.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const masked = sentence.replace(new RegExp(escaped, 'gi'), '[BLANK]')
  if (!masked.includes('[BLANK]')) return undefined
  const prompt = track === 'grounded'
    ? `Use the supplied context to fill in the missing term below. ${instructions}\n\nContext:\n${section.content.slice(0, 2400)}\n\nStatement: ${masked}\nAnswer:`
    : `Fill in the missing term in this statement from the engineer knowledge corpus. ${instructions}\n\nStatement: ${masked}\nAnswer:`
  return {
    id: `qa-${track}-${docId}-${index}`, documentId: docId, track,
    prompt, expectedOutput: answer,
    ...(track === 'grounded' ? { context: section.content.slice(0, 2400) } : {}),
    weight: TRACK_WEIGHTS[track],
  }
}

async function readJson<T>(storage: StorageProvider, key: string): Promise<T | undefined> {
  const raw = await storage.get(key)
  if (!raw) return undefined
  try { return JSON.parse(raw) as T } catch { return undefined }
}

async function readDoc(storage: StorageProvider, docId: string, entry: Record<string, unknown>): Promise<string | undefined> {
  const manifest = await readJson<Record<string, unknown>>(storage, `knowledge/${docId}/manifest.json`)
  const processedKey = String(manifest?.processed_key ?? entry.processed_key ?? `knowledge/${docId}/processed.md`)
  let text = await storage.get(processedKey)
  if (text === undefined && typeof manifest?.source_key === 'string') text = await storage.get(manifest.source_key)
  if (text === undefined && typeof entry.source_key === 'string') text = await storage.get(entry.source_key)
  return text
}

function pickDocuments(ids: string[], maxDocs: number): string[] {
  const sorted = [...ids].sort()
  if (sorted.length <= maxDocs) return sorted
  const out: string[] = []
  const step = sorted.length / maxDocs
  for (let i = 0; i < maxDocs; i++) out.push(sorted[Math.floor(i * step)])
  return [...new Set(out)]
}

function sampleEvenly<T>(items: T[], size: number): T[] {
  if (size <= 0 || items.length <= size) return items
  const out: T[] = []
  const step = items.length / size
  for (let i = 0; i < size; i++) out.push(items[Math.floor(i * step)])
  return out
}

export async function generateKnowledgeQaTasks(args: {
  storage: StorageProvider
  collection: string
  collectionDefinitions: CollectionDefinition[]
  tracks: BenchmarkTrack[]
  sampleSize: number
  maxDocuments?: number
  holdoutDocuments?: string[]
}): Promise<{ tasks: KnowledgeQaTask[]; evaluationMembers: number; sourceDocumentIds: string[] }> {
  const definition = args.collectionDefinitions.find((collection) => collection.name === args.collection)
  if (!definition) throw new Error(`knowledge-qa-eval: unknown collection "${args.collection}"`)
  if (definition.kind !== 'knowledge') throw new Error(`knowledge-qa-eval: collection "${args.collection}" is ${definition.kind}, expected knowledge`)
  if (definition.evaluation !== true) throw new Error(`knowledge-qa-eval: collection "${args.collection}" is not an evaluation collection (evaluation: true required)`)
  const manifest = await readJson<{ members?: unknown }>(args.storage, `collections/${args.collection}/manifest.json`)
  if (!manifest) throw new Error(`knowledge-qa-eval: evaluation collection "${args.collection}" has no materialized manifest`)
  const evalMembers = Array.isArray(manifest.members) ? manifest.members.filter((m): m is string => typeof m === 'string' && m.length > 0) : []
  if (!evalMembers.length) throw new Error(`knowledge-qa-eval: evaluation collection "${args.collection}" has no members`)
  const index = await readJson<{ documents?: Record<string, Record<string, unknown>> }>(args.storage, 'knowledge/_index.json')
  if (!index?.documents) throw new Error('knowledge-qa-eval: knowledge index is not readable')
  const allIds = Object.keys(index.documents).sort()
  const evalSet = new Set(evalMembers)
  const trainingIds = allIds.filter((id) => !evalSet.has(id))
  const maxDocs = args.maxDocuments ?? 32
  const byTrack = new Map<BenchmarkTrack, KnowledgeQaTask[]>()
  const push = (task: KnowledgeQaTask) => byTrack.set(task.track, [...(byTrack.get(task.track) ?? []), task])
  for (const track of args.tracks) {
    if (track === 'abstention') {
      const count = Math.max(MINIMUM.abstention, 10)
      for (let i = 0; i < count; i++) {
        const docId = evalMembers[i % evalMembers.length]
        const topic = `undocumented-topic-${i}`
        push({
          id: `qa-abstention-${i}-${docId}`, documentId: docId, track: 'abstention',
          prompt: buildAbstentionPrompt(topic), expectedOutput: buildAbstentionTarget(topic),
          weight: TRACK_WEIGHTS.abstention,
        })
      }
      continue
    }
    const explicitHoldout = args.holdoutDocuments?.filter((id) => index.documents![id] && !evalSet.has(id))
    const sourceIds = track === 'holdout'
      ? (explicitHoldout?.length ? explicitHoldout : trainingIds)
      : evalMembers.filter((id) => index.documents![id])
    for (const docId of pickDocuments(sourceIds, maxDocs)) {
      const text = await readDoc(args.storage, docId, index.documents[docId] ?? {})
      if (!text) continue
      let sectionIndex = 0
      for (const section of docSections(text, docId)) {
        const task = buildQaTask(docId, track, section, sectionIndex++)
        if (task) push(task)
      }
    }
  }
  const tasks: KnowledgeQaTask[] = []
  for (const track of args.tracks) tasks.push(...sampleEvenly(byTrack.get(track) ?? [], Math.max(args.sampleSize, 1)))
  if (!tasks.length) throw new Error(`knowledge-qa-eval: no answerable QA tasks generated for "${args.collection}"`)
  return { tasks, evaluationMembers: evalMembers.length, sourceDocumentIds: [...new Set(tasks.map((task) => task.documentId))] }
}

async function queryShortAnswer(deps: KnowledgeQaDeps, target: BenchmarkTarget, task: KnowledgeQaTask, maxTokens: number): Promise<string> {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new Error('knowledge-qa-eval: no fetch implementation available')
  const model = `${target.adapter}@${String(target.version).padStart(6, '0')}`
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (deps.authToken) headers.authorization = `Bearer ${deps.authToken}`
  const res = await fetchImpl(`${deps.inferenceUrl.replace(/\/+$/, '')}/v1/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({ model, messages: [{ role: 'user', content: task.prompt }], max_tokens: maxTokens, temperature: 0, chat_template_kwargs: { enable_thinking: false } }),
  })
  if (!res.ok) throw new Error(`knowledge-qa-eval: inference failed with ${res.status}`)
  const body = await res.json() as { choices?: Array<{ message?: { content?: unknown } }> }
  const content = body?.choices?.[0]?.message?.content
  if (typeof content !== 'string') throw new Error('knowledge-qa-eval: inference response has no assistant content')
  return content
}

export function createKnowledgeQaProvider(deps: KnowledgeQaDeps): BenchmarkProvider {
  return {
    name: 'knowledge-qa-eval',
    async run(target, params) {
      const collection = typeof params.collection === 'string' ? params.collection : 'engineer-knowledge-eval'
      const requestedTracks = Array.isArray(params.tracks) ? params.tracks.map(String) : [String(params.track ?? 'holdout')]
      const tracks = [...new Set(requestedTracks.filter((track): track is BenchmarkTrack => ['holdout', 'grounded', 'abstention'].includes(track)))]
      if (!tracks.length) throw new Error('knowledge-qa-eval: no valid benchmark track requested (holdout, grounded, abstention)')
      const sampleSize = Number(params.sample_size ?? params.sampleSize ?? 10)
      const minSamples = Number(params.min_samples ?? params.minSamples ?? 5)
      const maxTokens = Number(params.max_tokens ?? params.maxTokens ?? deps.maxTokens ?? 128)
      const generated = await generateKnowledgeQaTasks({
        storage: deps.storage, collection, collectionDefinitions: deps.collections,
        tracks, sampleSize: Number.isFinite(sampleSize) && sampleSize > 0 ? sampleSize : 10,
        maxDocuments: Number(params.max_documents ?? params.maxDocuments ?? 32),
        ...(Array.isArray(params.holdout_documents) ? { holdoutDocuments: params.holdout_documents.map(String) } : {}),
      })
      const tasks = generated.tasks
      const byTrack = new Map<BenchmarkTrack, KnowledgeQaTask[]>()
      for (const task of tasks) byTrack.set(task.track, [...(byTrack.get(task.track) ?? []), task])
      for (const track of tracks) {
        const count = byTrack.get(track)?.length ?? 0
        const minimum = Math.max(MINIMUM[track], Number.isFinite(minSamples) ? minSamples : 0)
        if (count < minimum) throw new Error(`benchmark_insufficient_samples: ${track} evaluated ${count} samples; requires at least ${minimum}`)
      }
      const tests: Array<{ id: string; score: number; track: BenchmarkTrack; weight: number; model_output: string; reference: string; extracted_answer: string; document_id: string }> = []
      for (const task of tasks) {
        const raw = await queryShortAnswer(deps, target, task, maxTokens)
        const score = task.track === 'abstention'
          ? abstentionScore(raw, task.expectedOutput)
          : shortAnswerScore(extractShortAnswer(raw), task.expectedOutput)
        tests.push({
          id: task.id, score, track: task.track, weight: task.weight, model_output: raw,
          reference: task.expectedOutput, extracted_answer: extractShortAnswer(raw), document_id: task.documentId,
        })
      }
      const components: Record<string, number> = { evaluation_members: generated.evaluationMembers }
      let weightedScore = 0
      let weightSum = 0
      for (const track of tracks) {
        const trackTests = tests.filter((test) => test.track === track)
        const mean = trackTests.length ? trackTests.reduce((sum, test) => sum + test.score, 0) / trackTests.length : 0
        components[`${track}_score`] = mean
        components[`${track}_samples`] = trackTests.length
        weightedScore += mean * TRACK_WEIGHTS[track]
        weightSum += TRACK_WEIGHTS[track]
      }
      const digest = sha256(JSON.stringify(tasks.map((task) => ({ id: task.id, prompt: task.prompt, expectedOutput: task.expectedOutput, track: task.track }))))
      return {
        score: weightSum > 0 ? weightedScore / weightSum : 0,
        tests,
        components,
        identity: {
          version: 'knowledge-qa-eval-v1', testSetDigest: digest, reviewer: 'knowledge-qa-eval',
          ...(tracks.length === 3 ? { tracks: 'holdout+grounded+abstention' } : {}),
          ...(tracks.includes('grounded') || tracks.includes('abstention') ? { heldOutCollections: [collection] } : {}),
        },
      } as BenchmarkSample
    },
  }
}
