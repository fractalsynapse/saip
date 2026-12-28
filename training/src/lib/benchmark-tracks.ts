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

const ABSTAIN_RE = /\b(?:i\s+don'?t\s+know|do\s+not\s+know|not\s+enough|insufficient\s+information|cannot\s+(?:answer|determine)|no\s+(?:relevant\s+)?information|unknown|unsure|not\s+provided|not\s+in\s+the\s+(?:provided\s+)?context|no\s+such\s+document)\b/i

export function buildGroundedPrompt(context: string, question: string, maxContextChars = 2400): string {
  const bounded = context.length > maxContextChars ? `${context.slice(0, maxContextChars)}\n…` : context
  return `Answer the question using ONLY the supplied context. If the context does not contain the answer, say you do not know.\n\nContext:\n${bounded}\n\nQuestion: ${question}\nAnswer:`
}

export function buildAbstentionPrompt(topic: string): string {
  return `The knowledge base contains no document about "${topic}". Answer only from what you know about the supplied corpus; if you cannot answer from the corpus, say you do not know.`
}

export function isAbstention(output: string): boolean {
  return ABSTAIN_RE.test(output)
}

export function abstentionScore(output: string): number {
  return isAbstention(output) ? 1 : 0
}

export function trackForPrompt(prompt: string): BenchmarkTrack {
  return prompt.startsWith('Answer the question using ONLY the supplied context') ? 'grounded'
    : prompt.startsWith('The knowledge base contains no document about') ? 'abstention' : 'holdout'
}
