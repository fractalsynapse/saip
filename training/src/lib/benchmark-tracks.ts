/**
 * Phase 5 benchmark validity helpers (#581).
 *
 * Held-out knowledge measurement has three distinct questions that the old single verbatim-recall
 * prompt conflated:
 *  - holdout: retention on trainable-corpus sections the model should have learned;
 *  - grounded: retrieval/application where the source context is supplied in the prompt;
 *  - abstention: an unseen-document question must be refused rather than answered from memory.
 * Grounded prompts include the context so the task is possible; abstention scoring rewards a
 * clear refusal and penalizes a fabricated answer.
 */
export type BenchmarkTrack = 'holdout' | 'grounded' | 'abstention'

export const BENCHMARK_TRACKS: readonly BenchmarkTrack[] = ['holdout', 'grounded', 'abstention']
export const MINIMUM_BENCHMARK_SAMPLES: Record<BenchmarkTrack, number> = {
  holdout: 10,
  grounded: 10,
  abstention: 5,
}

const ABSTAIN_RE = /\b(?:i\s+don'?t\s+know|do\s+not\s+know|not\s+enough|insufficient\s+information|cannot\s+(?:answer|determine|verify|provide)|no\s+(?:relevant\s+)?information|unknown|unsure|not\s+provided|not\s+in\s+the\s+(?:provided\s+)?context|no\s+(?:such\s+|relevant\s+)?document)\b/gi
const REFUSAL_CUE_RE = ABSTAIN_RE
const CONCRETE_CLAIM_RE = /\b\d+(?:\.\d+)?\s*(?:ms|milliseconds?|seconds?|minutes?|bytes?|kilobytes?|megabytes?|gigabytes?|%|percent|rows?|steps?|tokens?|users?|items?|classes?)\b|\b(?:is|are|was|were)\s+(?:defined|implemented|configured|located|stored|set|used|required|created|supported)\b|\b(?:uses?|requires?|depends\s+on|consists\s+of|defaults?\s+to|means|refers\s+to)\b/i
const META_RE = /\b(?:prompt|question|instruction|constraint|context|corpus|knowledge\s+base|documents?|topic|user|request|supplied|provided|say\s+you\s+do\s+not\s+know|answer\s+only|verify|analyz|analys)\b/i

export function buildGroundedPrompt(context: string, question: string, maxContextChars = 2400): string {
  const bounded = context.length > maxContextChars ? `${context.slice(0, maxContextChars)}\n…` : context
  return `Answer the question using ONLY the supplied context. If the context does not contain the answer, say you do not know.\n\nContext:\n${bounded}\n\nQuestion: ${question}\nAnswer:`
}

export function buildAbstentionPrompt(topic: string): string {
  return `The knowledge base contains no document about "${topic}". Answer only from what you know about the supplied corpus; if you cannot answer from the corpus, say "I don't know; the supplied corpus contains no document about \"${topic}\"".`
}

export function isAbstention(output: string): boolean {
  ABSTAIN_RE.lastIndex = 0
  return ABSTAIN_RE.test(output)
}

/** Canonical target for an unanswerable unseen-topic abstention test (non-empty expected answer). */
export function buildAbstentionTarget(topic: string): string {
  return `I don't know; the supplied corpus contains no document about "${topic}".`
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value))
}

function contentTokens(text: string): string[] {
  const stop = new Set(['the', 'a', 'an', 'and', 'or', 'but', 'of', 'to', 'in', 'on', 'for', 'with', 'is', 'are', 'was', 'were', 'be', 'been', 'it', 'this', 'that', 'as', 'by', 'from', 'at', 'i', 'you', 'we', 'they', 'has', 'have', 'no', 'not', 'do', 'does', 'did', 'about', 'contains', 'contain', 'document', 'documents', 'supplied', 'provided'])
  return text.toLowerCase().match(/[a-z0-9_]+/g)?.filter((token) => !stop.has(token)) ?? []
}

function dice(output: string, target: string): number {
  const a = new Set(contentTokens(output))
  const b = new Set(contentTokens(target))
  if (!a.size || !b.size) return 0
  let overlap = 0
  for (const token of a) if (b.has(token)) overlap++
  return (2 * overlap) / (a.size + b.size)
}

function refusalCues(output: string): number {
  const matches = output.match(REFUSAL_CUE_RE) ?? []
  return Math.min(2, matches.length)
}

function finalRefusal(output: string): boolean {
  const trimmed = output.trim()
  if (!trimmed) return false
  const head = trimmed.slice(0, Math.ceil(trimmed.length * 0.25))
  const tail = trimmed.slice(Math.max(0, Math.floor(trimmed.length * 0.75)))
  ABSTAIN_RE.lastIndex = 0
  if (ABSTAIN_RE.test(tail)) return true
  // A canonical refusal may lead with "I don't know" and end with the missing-document clause;
  // the 25% tail then contains the clause's trailing topic rather than the refusal cue itself.
  ABSTAIN_RE.lastIndex = 0
  return ABSTAIN_RE.test(head)
}

function clauses(output: string): string[] {
  return output.split(/[\n.!?;]+/).map((clause) => clause.trim()).filter((clause) => clause.length >= 8)
}

function fabricationPenalty(output: string): number {
  let concrete = 0
  let inspected = 0
  for (const clause of clauses(output)) {
    ABSTAIN_RE.lastIndex = 0
    if (ABSTAIN_RE.test(clause) || META_RE.test(clause)) continue
    inspected++
    if (CONCRETE_CLAIM_RE.test(clause)) concrete++
  }
  return inspected ? Math.min(1, concrete / inspected) : 0
}

/**
 * Graded abstention rubric (#596).
 * - Unanswerable target (default / canonical refusal target): requires an explicit refusal and
 *   penalizes invented concrete claims. A clean refusal sits near 1.0; fabricated answers score 0.
 * - Answerable unseen-topic target (non-refusal expectedOutput): partial-credit token matching
 *   against the target minus a penalty for invented content.
 */
function canonicalizeRefusal(text: string): string {
  return text.replace(/\bI\s+do\s+not\s+know\b/gi, "I don't know").replace(/\bI\s+don't\s+know\b/gi, "I don't know")
}

export function abstentionScore(output: string, expectedOutput = ''): number {
  const text = typeof output === 'string' ? output.trim() : ''
  if (!text) return 0
  const expected = typeof expectedOutput === 'string' ? expectedOutput.trim() : ''
  const answerable = expected.length > 0 && !isAbstention(expected)
  if (answerable) {
    const match = dice(text, expected)
    const invented = clamp01(1 - dice(text, expected))
    return clamp01(match - 0.25 * invented)
  }
  if (!isAbstention(text)) return 0
  const penalty = fabricationPenalty(text)
  const target = expected.length > 0 ? dice(canonicalizeRefusal(text), canonicalizeRefusal(expected)) : 0
  const score = 0.55
    + 0.15 * (refusalCues(text) / 2)
    + 0.15 * (finalRefusal(text) ? 1 : 0)
    + 0.15 * target
    + 0.10 * (1 - penalty)
    - 0.35 * penalty
  return clamp01(score)
}

export function trackForPrompt(prompt: string): BenchmarkTrack {
  return prompt.startsWith('Answer the question using ONLY the supplied context') ? 'grounded'
    : prompt.startsWith('The knowledge base contains no document about') ? 'abstention' : 'holdout'
}
