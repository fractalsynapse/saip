/**
 * Knowledge Recall Benchmark (#376)
 *
 * Measures how faithfully a trained adapter can reproduce its training corpus.
 * Unlike question-answering benchmarks, this tests RAW KNOWLEDGE RETENTION:
 * given a prompt derived from a source document, can the model reconstruct it?
 *
 * METRICS:
 * - Fidelity: character-level similarity between model output and source
 * - Coverage: what fraction of corpus sections can be recalled at all
 * - Hallucination: content in output that doesn't appear in source
 * - Structural accuracy: preservation of headings, code blocks, lists
 *
 * CONTINUOUS IMPROVEMENT LOOP:
 * 1. Run recall benchmark after each training cycle
 * 2. Identify low-fidelity sections (weak spots)
 * 3. Generate targeted training data emphasizing weak spots
 * 4. Re-train with weighted sampling toward weak areas
 * 5. Repeat until convergence or satisfactory retention
 */

import { readFileSync } from 'node:fs'
import type { StorageProvider } from '@saip/shared'

// ─── Core Types ──────────────────────────────────────────────────────────────

/** A recall test case derived from a source document. */
export interface RecallTestCase {
  /** Unique test ID. */
  id: string
  /** Source document ID. */
  documentId: string
  /** Section/chunk within the document. */
  sectionTitle?: string
  /** The prompt given to the model (derived from source). */
  prompt: string
  /** The expected output (original source text). */
  expectedOutput: string
  /** Category for grouping. */
  category: string
}

/** Result of one recall test. */
export interface RecallTestResult {
  testCaseId: string
  prompt: string
  modelOutput: string
  expectedOutput: string
  /** Character-level similarity (0.0-1.0). Uses longest common subsequence ratio. */
  fidelityScore: number
  /** Token-level overlap (0.0-1.0). Jaccard similarity of word sets. */
  tokenOverlap: number
  /** Fraction of expected content that appears in output (0.0-1.0). */
  coverageScore: number
  /** Fraction of output content NOT in expected (0.0-1.0). Lower is better. */
  hallucinationRate: number
  /** Whether structural elements (headings, code blocks) were preserved. */
  structuralAccuracy: number
  /** Latency in ms. */
  latencyMs: number
}

/** Aggregate results from a full recall benchmark run. */
export interface RecallBenchmarkResult {
  id: string
  adapterId: string
  timestamp: string
  totalTests: number
  results: RecallTestResult[]
  /** Average fidelity across all tests. */
  meanFidelity: number
  /** Average token overlap. */
  meanTokenOverlap: number
  /** Average coverage. */
  meanCoverage: number
  /** Average hallucination rate. */
  meanHallucinationRate: number
  /** Scores by document/category. */
  scoresByCategory: Record<string, { fidelity: number; coverage: number; count: number }>
  /** Weakest sections for targeted retraining. */
  weakSpots: Array<{ testId: string; documentId: string; fidelity: number; section?: string }>
}

// ─── Similarity Metrics ──────────────────────────────────────────────────────

/**
 * Longest Common Subsequence ratio for character-level fidelity.
 * More robust than edit distance for measuring content preservation.
 */
export function lcsRatio(a: string, b: string): number {
  if (!a || !b) return 0
  const m = a.length
  const n = b.length
  // Space-optimized LCS
  let prev = new Uint32Array(n + 1)
  let curr = new Uint32Array(n + 1)
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      curr[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], curr[j - 1])
    }
    ;[prev, curr] = [curr, prev]
    curr.fill(0)
  }
  const lcsLen = prev[n]
  return lcsLen / Math.max(m, n)
}

/**
 * Token-level Jaccard similarity.
 * Measures word-set overlap regardless of order.
 */
export function tokenOverlap(a: string, b: string): number {
  const tokenize = (s: string) => new Set(s.toLowerCase().split(/\s+/).filter(Boolean))
  const setA = tokenize(a)
  const setB = tokenize(b)
  if (setA.size === 0 && setB.size === 0) return 1
  let intersection = 0
  for (const token of setA) if (setB.has(token)) intersection++
  const union = setA.size + setB.size - intersection
  return union > 0 ? intersection / union : 0
}

/**
 * Coverage: what fraction of expected content chunks appear in output.
 * Uses sentence-level matching for granularity.
 */
export function coverageScore(expected: string, output: string): number {
  const sentences = expected.split(/[.!?\n]+/).map((s) => s.trim().toLowerCase()).filter((s) => s.length > 10)
  if (sentences.length === 0) return output.trim().length > 0 ? 1 : 0
  const lowerOutput = output.toLowerCase()
  const matched = sentences.filter((s) => lowerOutput.includes(s)).length
  return matched / sentences.length
}

/**
 * Hallucination rate: fraction of output sentences NOT found in expected.
 */
export function hallucinationRate(expected: string, output: string): number {
  const sentences = output.split(/[.!?\n]+/).map((s) => s.trim().toLowerCase()).filter((s) => s.length > 10)
  if (sentences.length === 0) return 0
  const lowerExpected = expected.toLowerCase()
  const hallucinated = sentences.filter((s) => !lowerExpected.includes(s)).length
  return hallucinated / sentences.length
}

/**
 * Structural accuracy: checks preservation of markdown/code structure.
 */
export function structuralAccuracy(expected: string, output: string): number {
  const checks: boolean[] = []

  // Headings preserved?
  const expectedHeadings = expected.match(/^#{1,6}\s+.+$/gm) ?? []
  const outputHeadings = output.match(/^#{1,6}\s+.+$/gm) ?? []
  if (expectedHeadings.length > 0) {
    checks.push(outputHeadings.length >= expectedHeadings.length * 0.5)
  }

  // Code blocks preserved?
  const expectedCodeBlocks = (expected.match(/```/g) ?? []).length
  const outputCodeBlocks = (output.match(/```/g) ?? []).length
  if (expectedCodeBlocks > 0) {
    checks.push(outputCodeBlocks >= expectedCodeBlocks * 0.5)
  }

  // Lists preserved?
  const expectedListItems = (expected.match(/^\s*[-*]\s+/gm) ?? []).length
  const outputListItems = (output.match(/^\s*[-*]\s+/gm) ?? []).length
  if (expectedListItems > 0) {
    checks.push(outputListItems >= expectedListItems * 0.5)
  }

  if (checks.length === 0) return 1 // no structure to check
  return checks.filter(Boolean).length / checks.length
}

// ─── Test Case Generation ────────────────────────────────────────────────────

/**
 * Generate recall test cases from documents in storage.
 * Creates prompts that ask the model to reproduce specific sections.
 */
export async function generateRecallTests(
  storage: StorageProvider,
  options: { maxTestsPerDoc?: number; minChunkChars?: number } = {},
): Promise<RecallTestCase[]> {
  const maxTestsPerDoc = options.maxTestsPerDoc ?? 3
  const minChunkChars = options.minChunkChars ?? 200

  // Read document index
  const indexRaw = await storage.get('knowledge/_index.json')
  if (!indexRaw) return []
  const index = JSON.parse(indexRaw) as { documents: Record<string, { id: string; processed_key?: string; source_key?: string }> }

  const tests: RecallTestCase[] = []

  for (const [docId, entry] of Object.entries(index.documents)) {
    // Read processed text
    const textKey = entry.processed_key ?? `knowledge/${docId}/processed.md`
    const text = await storage.get(textKey)
    if (!text || text.length < minChunkChars) continue

    // Split into sections by headings or paragraphs
    const sections = splitIntoSections(text)
    const selected = sections.filter((s) => s.content.length >= minChunkChars).slice(0, maxTestsPerDoc)

    for (let i = 0; i < selected.length; i++) {
      const section = selected[i]
      tests.push({
        id: `${docId}-section-${i}`,
        documentId: docId,
        sectionTitle: section.title,
        prompt: createRecallPrompt(section, entry.id),
        expectedOutput: section.content,
        category: categorizeDocument(entry.id),
      })
    }
  }

  return tests
}

interface Section {
  title?: string
  content: string
}

function splitIntoSections(text: string): Section[] {
  const sections: Section[] = []
  const lines = text.split('\n')
  let currentTitle: string | undefined
  let currentLines: string[] = []

  for (const line of lines) {
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/)
    if (headingMatch) {
      if (currentLines.length > 0) {
        sections.push({ title: currentTitle, content: currentLines.join('\n').trim() })
      }
      currentTitle = headingMatch[2]
      currentLines = [line]
    } else {
      currentLines.push(line)
    }
  }
  if (currentLines.length > 0) {
    sections.push({ title: currentTitle, content: currentLines.join('\n').trim() })
  }

  return sections.filter((s) => s.content.length > 50)
}

function createRecallPrompt(section: Section, docSource: string): string {
  if (section.title) {
    return `Reproduce the following section from ${docSource} as accurately as possible:\n\n## ${section.title}\n\nProvide the complete content of this section.`
  }
  return `Reproduce the following content from ${docSource} as accurately as possible:\n\nProvide the complete text.`
}

function categorizeDocument(source: string): string {
  if (source.includes('arxiv')) return 'ml-research'
  if (source.includes('.ts') || source.includes('.py') || source.includes('.rs')) return 'code'
  if (source.includes('.md') || source.includes('.mdx')) return 'documentation'
  if (source.includes('.json') || source.includes('.yaml') || source.includes('.yml')) return 'config'
  return 'other'
}

// ─── Benchmark Runner ────────────────────────────────────────────────────────

export interface RecallBenchmarkConfig {
  gatewayUrl: string
  authToken: string
  adapterId: string
  maxTokens?: number
  temperature?: number
}

/**
 * Run the full recall benchmark.
 */
export async function runRecallBenchmark(
  tests: RecallTestCase[],
  config: RecallBenchmarkConfig,
): Promise<RecallBenchmarkResult> {
  const results: RecallTestResult[] = []

  for (const test of tests) {
    const start = Date.now()
    let modelOutput = ''

    try {
      const res = await fetch(`${config.gatewayUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${config.authToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: config.adapterId,
          messages: [{ role: 'user', content: test.prompt }],
          max_tokens: config.maxTokens ?? 1024,
          temperature: config.temperature ?? 0.1, // Low temp for faithful reproduction
        }),
      })

      if (res.ok) {
        const data = await res.json() as any
        modelOutput = data.choices?.[0]?.message?.content ?? ''
      }
    } catch { /* network error */ }

    const latencyMs = Date.now() - start

    results.push({
      testCaseId: test.id,
      prompt: test.prompt,
      modelOutput,
      expectedOutput: test.expectedOutput,
      fidelityScore: lcsRatio(modelOutput, test.expectedOutput),
      tokenOverlap: tokenOverlap(modelOutput, test.expectedOutput),
      coverageScore: coverageScore(test.expectedOutput, modelOutput),
      hallucinationRate: hallucinationRate(test.expectedOutput, modelOutput),
      structuralAccuracy: structuralAccuracy(test.expectedOutput, modelOutput),
      latencyMs,
    })
  }

  // Aggregate
  const mean = (arr: number[]) => arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : 0

  const scoresByCategory: Record<string, { fidelity: number; coverage: number; count: number }> = {}
  for (const r of results) {
    const test = tests.find((t) => t.id === r.testCaseId)
    const cat = test?.category ?? 'unknown'
    if (!scoresByCategory[cat]) scoresByCategory[cat] = { fidelity: 0, coverage: 0, count: 0 }
    scoresByCategory[cat].fidelity += r.fidelityScore
    scoresByCategory[cat].coverage += r.coverageScore
    scoresByCategory[cat].count++
  }
  for (const cat of Object.keys(scoresByCategory)) {
    scoresByCategory[cat].fidelity /= scoresByCategory[cat].count
    scoresByCategory[cat].coverage /= scoresByCategory[cat].count
  }

  // Identify weak spots (bottom 20% by fidelity)
  const sorted = [...results].sort((a, b) => a.fidelityScore - b.fidelityScore)
  const weakThreshold = sorted[Math.floor(sorted.length * 0.2)]?.fidelityScore ?? 0.5
  const weakSpots = sorted
    .filter((r) => r.fidelityScore <= weakThreshold)
    .map((r) => ({
      testId: r.testCaseId,
      documentId: tests.find((t) => t.id === r.testCaseId)?.documentId ?? '',
      fidelity: r.fidelityScore,
      section: tests.find((t) => t.id === r.testCaseId)?.sectionTitle,
    }))

  return {
    id: `recall-${Date.now().toString(36)}`,
    adapterId: config.adapterId,
    timestamp: new Date().toISOString(),
    totalTests: results.length,
    results,
    meanFidelity: mean(results.map((r) => r.fidelityScore)),
    meanTokenOverlap: mean(results.map((r) => r.tokenOverlap)),
    meanCoverage: mean(results.map((r) => r.coverageScore)),
    meanHallucinationRate: mean(results.map((r) => r.hallucinationRate)),
    scoresByCategory,
    weakSpots,
  }
}

// ─── Continuous Improvement Loop ─────────────────────────────────────────────

/**
 * Generate targeted training data from weak spots identified by the benchmark.
 * These sections need MORE exposure during training.
 */
export function generateRetrainingData(
  weakSpots: RecallBenchmarkResult['weakSpots'],
  tests: RecallTestCase[],
): Array<{ prompt: string; completion: string; weight: number }> {
  const retrainData: Array<{ prompt: string; completion: string; weight: number }> = []

  for (const spot of weakSpots) {
    const test = tests.find((t) => t.id === spot.testId)
    if (!test) continue

    // Weight inversely proportional to fidelity — weaker spots get higher weight
    const weight = Math.max(1, Math.round((1 - spot.fidelity) * 5))

    // Create instruction-following pair for SFT-style reinforcement
    retrainData.push({
      prompt: test.prompt,
      completion: test.expectedOutput,
      weight,
    })

    // Also create a "fill in the blank" variant for partial recall reinforcement
    const midpoint = Math.floor(test.expectedOutput.length / 2)
    const firstHalf = test.expectedOutput.slice(0, midpoint)
    const secondHalf = test.expectedOutput.slice(midpoint)
    retrainData.push({
      prompt: `Complete the following text from ${test.documentId}:\n\n${firstHalf}\n\n[CONTINUE FROM HERE]`,
      completion: secondHalf,
      weight: Math.max(1, weight - 1),
    })
  }

  return retrainData
}
