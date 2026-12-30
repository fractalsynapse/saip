/**
 * Knowledge-leg training-row formats (#600): clean plain-text chunk bodies and deterministic
 * synthetic cloze examples. The cloze generator deliberately refuses sentences containing any
 * held-out retention QA answer or question fragment, so benchmark answers cannot leak into the
 * synthetic rows.
 */
import { candidateAnswers } from './knowledge-qa-benchmark.js'

export interface TrainingChunk { docId: string; chunkIndex: number; text: string }

export interface ClozeExample {
  id: string
  docId: string
  chunkIndex: number
  answer: string
  statement: string
  prompt: string
  /** Prompt plus the answer after `Answer:`; the actual training row text. */
  trainingText: string
}

export interface ClozeGenerationResult {
  examples: ClozeExample[]
  scanned_sentences: number
  skipped_excluded_answers: number
  skipped_excluded_sentences: number
  skipped_no_candidate: number
}

export interface ClozeGenerationInput {
  chunks: TrainingChunk[]
  excludedAnswers?: string[]
  excludedQuestions?: string[]
  maxExamples?: number
}

const INSTRUCTIONS = 'Answer with ONLY the missing term; do not explain or add reasoning.'

/** Strip doclang/XML tags, the graph envelope header, and whitespace artifacts from a chunk body. */
export function stripKnowledgeMarkup(raw: string): string {
  let text = String(raw ?? '')
  text = text.replace(/^\s*\[graph[^\n]*\]\s*/i, '')
  text = text.replace(/<[^>]+>/g, ' ')
  text = text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number(dec)))
  return text.replace(/\s+/g, ' ').trim()
}

function sentenceList(text: string): string[] {
  return text.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean)
}

function normal(value: string): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
}

function answerPattern(answer: string): RegExp {
  const escaped = normal(answer).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // Short technical answers (WL, POL, 900 s) must match as terms, not as substrings of unrelated
  // words like "flow" or "policy".
  return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i')
}

function excludesAnswer(text: string, excludedAnswers: string[]): boolean {
  const normalized = normal(text)
  return excludedAnswers.some((answer) => normal(answer).length >= 2 && answerPattern(answer).test(normalized))
}

function excludesQuestion(text: string, excludedQuestions: string[]): boolean {
  const normalized = normal(text)
  return excludedQuestions.some((question) => {
    const full = normal(question)
    if (!full) return false
    const statement = full.split('statement:').pop()!.split('answer:')[0]!.replace(/\[blank\]/g, '').trim()
    return (statement.length >= 20 && normalized.includes(statement))
      || (normalized.length >= 20 && full.includes(normalized))
  })
}

/**
 * Deterministically generate short-answer cloze examples from clean chunk bodies. Ordering is
 * stable (chunk order, then sentence order), candidates follow the QA benchmark's extractor, and
 * any sentence containing a held-out answer/question is skipped entirely.
 */
export function generateClozeExamples(input: ClozeGenerationInput): ClozeGenerationResult {
  const excludedAnswers = (input.excludedAnswers ?? []).map(String).filter(Boolean)
  const excludedQuestions = (input.excludedQuestions ?? []).map(String).filter(Boolean)
  const maxExamples = Math.max(0, Math.floor(Number(input.maxExamples ?? 40)))
  const examples: ClozeExample[] = []
  let scanned = 0
  let skippedExcludedAnswers = 0
  let skippedExcludedSentences = 0
  let skippedNoCandidate = 0
  const chunks = [...input.chunks].sort((a, b) => a.docId.localeCompare(b.docId) || a.chunkIndex - b.chunkIndex)
  outer: for (const chunk of chunks) {
    const body = stripKnowledgeMarkup(chunk.text)
    for (const sentence of sentenceList(body)) {
      scanned++
      if (excludesAnswer(sentence, excludedAnswers) || excludesQuestion(sentence, excludedQuestions)) {
        skippedExcludedSentences++
        continue
      }
      if (sentence.length < 30 || sentence.length > 320 || sentence.includes('[BLANK]')) continue
      const candidates = candidateAnswers(sentence).filter((answer) => !excludesAnswer(answer, excludedAnswers))
      if (!candidates.length) { skippedNoCandidate++; continue }
      const answer = [...candidates].sort((a, b) => b.length - a.length || a.localeCompare(b))[0]!
      if (excludesAnswer(answer, excludedAnswers)) { skippedExcludedAnswers++; continue }
      const escaped = answer.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const statement = sentence.replace(new RegExp(escaped, 'gi'), '[BLANK]')
      if (!statement.includes('[BLANK]')) { skippedNoCandidate++; continue }
      const prompt = `Fill in the missing term in this statement from the engineer knowledge corpus. ${INSTRUCTIONS}\n\nStatement: ${statement}\nAnswer:`
      const trainingText = `${prompt} ${answer}`
      if (excludesAnswer(trainingText, excludedAnswers) || excludesQuestion(trainingText, excludedQuestions)) {
        skippedExcludedAnswers++
        continue
      }
      examples.push({
        id: `cloze-${chunk.docId}-${chunk.chunkIndex}-${scanned}`,
        docId: chunk.docId, chunkIndex: chunk.chunkIndex, answer, statement, prompt, trainingText,
      })
      if (examples.length >= maxExamples) break outer
    }
  }
  return { examples, scanned_sentences: scanned, skipped_excluded_answers: skippedExcludedAnswers, skipped_excluded_sentences: skippedExcludedSentences, skipped_no_candidate: skippedNoCandidate }
}

/** Assert generated cloze rows contain no held-out answer string; returns 0 or throws. */
export function assertNoHeldoutAnswerLeakage(rows: string[], excludedAnswers: string[]): number {
  const needles = excludedAnswers.map((answer) => normal(answer)).filter((answer) => answer.length >= 2)
  const leaked = rows.filter((row) => excludesAnswer(row, excludedAnswers))
  if (leaked.length > 0) {
    throw new Error(`heldout_answer_leakage: ${leaked.length} generated cloze row(s) contain a held-out retention QA answer`)
  }
  return 0
}

export const REFUSAL_ANSWER_CONTRACT = 'I don\'t know; the supplied corpus contains no document about "<topic>".'

const REFUSAL_TOPICS = [
  'orion-cache-policy', 'zephyr-thermal-map', 'helios-quorum-log', 'atlas-retry-ledger',
  'nimbus-shard-catalog', 'vortex-scheduler-trace', 'borealis-lease-table', 'delta-replica-audit',
  'cinder-route-matrix', 'solstice-checkpoint-journal', 'meridian-quota-store', 'tundra-snapshot-index',
  'lumen-gateway-ledger', 'quasar-placement-index', 'kaizen-rollback-matrix', 'aster-tenant-registry',
  'halcyon-drift-window', 'polaris-batch-catalog', 'verdant-lease-monitor', 'saffron-route-ledger',
  'indigo-replica-matrix', 'onyx-snapshot-ledger', 'amber-quota-catalog', 'cobalt-tenant-trace',
]

export interface RefusalExample { id: string; topic: string; prompt: string; answer: string; trainingText: string }

/**
 * Deterministic abstention/refusal replay examples. Topics are synthetic and explicitly outside the
 * held-out retention questions/answers, so no benchmark topic or expected answer appears in their
 * prompt or target. The form mirrors the abstention benchmark's missing-document instruction.
 */
export function generateRefusalExamples(input: { count?: number; excludedAnswers?: string[]; excludedQuestions?: string[] } = {}): RefusalExample[] {
  const excludedAnswers = (input.excludedAnswers ?? []).map(String).filter(Boolean)
  const excludedQuestions = (input.excludedQuestions ?? []).map(String).filter(Boolean)
  const count = Math.max(0, Math.floor(Number(input.count ?? 24)))
  const examples: RefusalExample[] = []
  for (const topic of REFUSAL_TOPICS) {
    if (excludesAnswer(topic, excludedAnswers) || excludesQuestion(topic, excludedQuestions)) continue
    const prompt = `The knowledge base contains no document about "${topic}". Answer only from what you know about the supplied corpus; if you cannot answer from the corpus, say you do not know.`
    const answer = REFUSAL_ANSWER_CONTRACT.replace('<topic>', topic)
    const trainingText = `${prompt}\n${answer}`
    if (excludesAnswer(trainingText, excludedAnswers) || excludesQuestion(trainingText, excludedQuestions)) continue
    examples.push({ id: `refusal-${topic}`, topic, prompt, answer, trainingText })
    if (examples.length >= count) break
  }
  return examples
}
