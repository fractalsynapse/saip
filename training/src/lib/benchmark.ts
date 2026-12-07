/**
 * SAIP Knowledge Benchmark System (#376)
 *
 * A reusable, Cordis-integrated benchmarking framework that measures whether
 * trained adapters actually learned from their training corpus. Designed for
 * longitudinal tracking across training cycles.
 *
 * DESIGN PRINCIPLES:
 * 1. Questions must be answerable ONLY from training data — not general knowledge
 * 2. Scoring must be automated and reproducible — no human judgment required
 * 3. Benchmarks are versioned and tied to specific corpus snapshots
 * 4. Results are comparable across adapter versions and training runs
 *
 * BENCHMARK TYPES:
 * - Factual recall: "What does function X do?" (exact answer matching)
 * - Structural understanding: "How are components A and B related?" (graph traversal)
 * - Conceptual synthesis: "Explain pattern X in terms of concept Y" (semantic matching)
 * - Code comprehension: "What would happen if..." (reasoning over code)
 */

import { Service } from 'cordis'

// ─── Core Types ──────────────────────────────────────────────────────────────

/** Difficulty level for benchmark questions. */
export type BenchmarkDifficulty = 'basic' | 'intermediate' | 'advanced'

/** Category of knowledge being tested. */
export type BenchmarkCategory =
  | 'codebase-architecture'    // How SAIP components relate
  | 'codebase-implementation' // Specific function/module behavior
  | 'codebase-api'            // API contracts and interfaces
  | 'ml-concepts'             // ML training concepts from papers
  | 'ml-methods'              // Specific ML methods (LoRA, DPO, etc.)
  | 'ml-architecture'         // Model architectures and designs
  | 'cross-domain'            // Questions requiring both SAIP + ML knowledge

/** A single benchmark question. */
export interface BenchmarkQuestion {
  /** Unique identifier, stable across versions. */
  id: string
  /** The question text. */
  question: string
  /** Category of knowledge being tested. */
  category: BenchmarkCategory
  /** Difficulty level. */
  difficulty: BenchmarkDifficulty
  /**
   * Expected answer patterns. Multiple acceptable forms.
   * Each entry can be:
   * - A string for substring matching
   * - A regex pattern for flexible matching
   * - A semantic key for embedding-based similarity (future)
   */
  expectedPatterns: Array<{
    type: 'substring' | 'regex' | 'semantic'
    value: string
    weight: number  // 0.0-1.0, how much this pattern contributes to score
  }>
  /** Tags for filtering and grouping. */
  tags: string[]
  /** Source documents this question was derived from (provenance). */
  sourceDocuments?: string[]
}

/** Result of evaluating one question. */
export interface QuestionResult {
  questionId: string
  response: string
  /** Score 0.0-1.0 based on pattern matching. */
  score: number
  /** Which patterns matched. */
  matchedPatterns: string[]
  /** Time to generate response in ms. */
  latencyMs: number
}

/** Result of a complete benchmark run. */
export interface BenchmarkRunResult {
  /** Unique run identifier. */
  id: string
  /** Adapter name and version tested. */
  adapterId: string
  /** Benchmark suite version. */
  suiteVersion: string
  /** ISO 8601 timestamp. */
  timestamp: string
  /** Individual question results. */
  results: QuestionResult[]
  /** Aggregate scores by category. */
  scoresByCategory: Record<string, number>
  /** Aggregate scores by difficulty. */
  scoresByDifficulty: Record<string, number>
  /** Overall score (weighted average). */
  overallScore: number
  /** Total questions asked. */
  totalQuestions: number
  /** Questions answered (non-zero score). */
  answeredCount: number
}

/** Configuration for a benchmark run. */
export interface BenchmarkConfig {
  /** Inference endpoint URL. */
  gatewayUrl: string
  /** Auth token. */
  authToken: string
  /** Adapter to test. */
  adapterId: string
  /** Categories to include (empty = all). */
  categories?: BenchmarkCategory[]
  /** Difficulties to include (empty = all). */
  difficulties?: BenchmarkDifficulty[]
  /** Max tokens per response. */
  maxTokens?: number
  /** Temperature for generation. */
  temperature?: number
}

// ─── Scoring Engine ──────────────────────────────────────────────────────────

/**
 * Score a response against expected patterns.
 * Returns 0.0-1.0 based on weighted pattern matches.
 */
export function scoreResponse(response: string, patterns: BenchmarkQuestion['expectedPatterns']): { score: number; matched: string[] } {
  const lowerResponse = response.toLowerCase()
  let totalWeight = 0
  let matchedWeight = 0
  const matched: string[] = []

  for (const pattern of patterns) {
    totalWeight += pattern.weight
    let isMatch = false

    switch (pattern.type) {
      case 'substring':
        isMatch = lowerResponse.includes(pattern.value.toLowerCase())
        break
      case 'regex':
        try {
          isMatch = new RegExp(pattern.value, 'i').test(response)
        } catch { /* invalid regex = no match */ }
        break
      case 'semantic':
        // Future: embedding-based similarity
        // For now, fall back to substring
        isMatch = lowerResponse.includes(pattern.value.toLowerCase())
        break
    }

    if (isMatch) {
      matchedWeight += pattern.weight
      matched.push(pattern.value)
    }
  }

  return {
    score: totalWeight > 0 ? matchedWeight / totalWeight : 0,
    matched,
  }
}

// ─── SAIP + ML Benchmark Suite ──────────────────────────────────────────────

/**
 * Generate the benchmark question suite for the SAIP + ML training corpus.
 * Questions are designed to test knowledge that could ONLY come from the
 * training data, not from general pretraining knowledge.
 */
export function createSaipMlBenchmarkSuite(): BenchmarkQuestion[] {
  return [
    // ─── SAIP Codebase Architecture ───────────────────────────────────────
    {
      id: 'saip-arch-001',
      question: 'What are the two main gateway services in SAIP and what is the handoff mechanism between them?',
      category: 'codebase-architecture',
      difficulty: 'basic',
      expectedPatterns: [
        { type: 'substring', value: 'inference', weight: 0.3 },
        { type: 'substring', value: 'training', weight: 0.3 },
        { type: 'substring', value: 'R2', weight: 0.2 },
        { type: 'substring', value: 'storage', weight: 0.2 },
      ],
      tags: ['architecture', 'gateway'],
      sourceDocuments: ['docs/src/content/docs/explanation/architecture.mdx'],
    },
    {
      id: 'saip-arch-002',
      question: 'How does SAIP\'s scope resolution system work? What scopes are supported?',
      category: 'codebase-architecture',
      difficulty: 'intermediate',
      expectedPatterns: [
        { type: 'substring', value: 'resolveScopes', weight: 0.2 },
        { type: 'substring', value: 'sessions', weight: 0.15 },
        { type: 'substring', value: 'feedback', weight: 0.15 },
        { type: 'substring', value: 'documents', weight: 0.15 },
        { type: 'substring', value: 'library', weight: 0.15 },
        { type: 'substring', value: 'StorageProvider', weight: 0.2 },
      ],
      tags: ['architecture', 'scopes'],
      sourceDocuments: ['shared/src/scopes.ts'],
    },
    {
      id: 'saip-arch-003',
      question: 'What is the Cordis plugin model and how does SAIP use it for service composition?',
      category: 'codebase-architecture',
      difficulty: 'intermediate',
      expectedPatterns: [
        { type: 'substring', value: 'Cordis', weight: 0.2 },
        { type: 'substring', value: 'plugin', weight: 0.2 },
        { type: 'substring', value: 'Service', weight: 0.2 },
        { type: 'substring', value: 'Context', weight: 0.2 },
        { type: 'substring', value: 'inject', weight: 0.2 },
      ],
      tags: ['architecture', 'cordis'],
    },

    // ─── SAIP Implementation Details ──────────────────────────────────────
    {
      id: 'saip-impl-001',
      question: 'How does the chunker registry work in SAIP? What is the default chunking strategy?',
      category: 'codebase-implementation',
      difficulty: 'intermediate',
      expectedPatterns: [
        { type: 'substring', value: 'chunker', weight: 0.2 },
        { type: 'substring', value: 'paragraph', weight: 0.2 },
        { type: 'substring', value: 'registry', weight: 0.2 },
        { type: 'substring', value: 'sequence_len', weight: 0.2 },
        { type: 'substring', value: 'reassembly', weight: 0.2 },
      ],
      tags: ['implementation', 'chunking'],
      sourceDocuments: ['training/src/lib/chunker.ts'],
    },
    {
      id: 'saip-impl-002',
      question: 'What is the structure sidecar and how does it relate to document processing?',
      category: 'codebase-implementation',
      difficulty: 'advanced',
      expectedPatterns: [
        { type: 'substring', value: 'structure.json', weight: 0.25 },
        { type: 'substring', value: 'heading', weight: 0.2 },
        { type: 'substring', value: 'edges', weight: 0.2 },
        { type: 'substring', value: 'processed.md', weight: 0.15 },
        { type: 'substring', value: 'derived', weight: 0.2 },
      ],
      tags: ['implementation', 'structure'],
      sourceDocuments: ['inference/src/lib/structure-extractor.ts'],
    },
    {
      id: 'saip-impl-003',
      question: 'How does incremental processing work in SAIP\'s ingestion pipeline?',
      category: 'codebase-implementation',
      difficulty: 'intermediate',
      expectedPatterns: [
        { type: 'substring', value: 'hash', weight: 0.25 },
        { type: 'substring', value: 'IncrementalTracker', weight: 0.25 },
        { type: 'substring', value: 'unchanged', weight: 0.2 },
        { type: 'substring', value: 'snapshot', weight: 0.15 },
        { type: 'substring', value: 'SHA', weight: 0.15 },
      ],
      tags: ['implementation', 'incremental'],
      sourceDocuments: ['inference/src/lib/incremental-processing.ts'],
    },

    // ─── SAIP API Contracts ───────────────────────────────────────────────
    {
      id: 'saip-api-001',
      question: 'What is the DocProcessor interface contract? What changed in Phase 1d?',
      category: 'codebase-api',
      difficulty: 'advanced',
      expectedPatterns: [
        { type: 'substring', value: 'DocProcessor', weight: 0.2 },
        { type: 'substring', value: 'async', weight: 0.2 },
        { type: 'substring', value: 'Uint8Array', weight: 0.2 },
        { type: 'substring', value: 'Promise', weight: 0.2 },
        { type: 'substring', value: 'binary', weight: 0.2 },
      ],
      tags: ['api', 'processor'],
      sourceDocuments: ['inference/src/lib/doc-processors.ts'],
    },
    {
      id: 'saip-api-002',
      question: 'What strategies are available for training in SAIP and what data scopes do they consume?',
      category: 'codebase-api',
      difficulty: 'basic',
      expectedPatterns: [
        { type: 'substring', value: 'knowledge_embedding', weight: 0.2 },
        { type: 'substring', value: 'corrective_sft', weight: 0.2 },
        { type: 'substring', value: 'weighted_kto', weight: 0.2 },
        { type: 'substring', value: 'documents', weight: 0.15 },
        { type: 'substring', value: 'sessions', weight: 0.15 },
        { type: 'substring', value: 'feedback', weight: 0.1 },
      ],
      tags: ['api', 'strategy'],
    },

    // ─── ML Concepts from Papers ──────────────────────────────────────────
    {
      id: 'ml-concept-001',
      question: 'What is DPO (Direct Preference Optimization) and how does it differ from RLHF?',
      category: 'ml-concepts',
      difficulty: 'intermediate',
      expectedPatterns: [
        { type: 'substring', value: 'DPO', weight: 0.15 },
        { type: 'substring', value: 'preference', weight: 0.2 },
        { type: 'substring', value: 'RLHF', weight: 0.15 },
        { type: 'substring', value: 'reward model', weight: 0.2 },
        { type: 'substring', value: 'alignment', weight: 0.15 },
        { type: 'substring', value: 'policy', weight: 0.15 },
      ],
      tags: ['ml', 'dpo', 'alignment'],
    },
    {
      id: 'ml-concept-002',
      question: 'Explain the difference between LoRA and QLoRA for parameter-efficient fine-tuning.',
      category: 'ml-concepts',
      difficulty: 'basic',
      expectedPatterns: [
        { type: 'substring', value: 'LoRA', weight: 0.15 },
        { type: 'substring', value: 'QLoRA', weight: 0.15 },
        { type: 'substring', value: 'low-rank', weight: 0.2 },
        { type: 'substring', value: 'quantiz', weight: 0.2 },
        { type: 'substring', value: 'adapter', weight: 0.15 },
        { type: 'substring', value: 'frozen', weight: 0.15 },
      ],
      tags: ['ml', 'lora', 'fine-tuning'],
    },
    {
      id: 'ml-concept-003',
      question: 'What is knowledge distillation and how is it used in model compression?',
      category: 'ml-concepts',
      difficulty: 'intermediate',
      expectedPatterns: [
        { type: 'substring', value: 'distillation', weight: 0.2 },
        { type: 'substring', value: 'teacher', weight: 0.2 },
        { type: 'substring', value: 'student', weight: 0.2 },
        { type: 'substring', value: 'compress', weight: 0.15 },
        { type: 'substring', value: 'soft label', weight: 0.15 },
        { type: 'regex', value: 'logits|probabilit', weight: 0.1 },
      ],
      tags: ['ml', 'distillation'],
    },

    // ─── ML Methods from Papers ───────────────────────────────────────────
    {
      id: 'ml-method-001',
      question: 'What is Ultra-DPO and how does it reimagine LLM alignment?',
      category: 'ml-methods',
      difficulty: 'advanced',
      expectedPatterns: [
        { type: 'substring', value: 'Ultra-DPO', weight: 0.2 },
        { type: 'substring', value: 'semi-supervised', weight: 0.3 },
        { type: 'substring', value: 'alignment', weight: 0.2 },
        { type: 'substring', value: 'preference', weight: 0.15 },
        { type: 'substring', value: 'unlabeled', weight: 0.15 },
      ],
      tags: ['ml', 'dpo', 'paper'],
      sourceDocuments: ['arxiv/Ultra-DPO'],
    },
    {
      id: 'ml-method-002',
      question: 'What is TLRS-DPO and how does token-level risk scoring improve preference optimization?',
      category: 'ml-methods',
      difficulty: 'advanced',
      expectedPatterns: [
        { type: 'substring', value: 'TLRS', weight: 0.2 },
        { type: 'substring', value: 'token-level', weight: 0.25 },
        { type: 'substring', value: 'risk', weight: 0.2 },
        { type: 'substring', value: 'DPO', weight: 0.15 },
        { type: 'substring', value: 'scoring', weight: 0.2 },
      ],
      tags: ['ml', 'dpo', 'token-level', 'paper'],
    },

    // ─── Cross-Domain Questions ───────────────────────────────────────────
    {
      id: 'cross-001',
      question: 'How does SAIP\'s knowledge_embedding strategy relate to continued pretraining in the ML literature?',
      category: 'cross-domain',
      difficulty: 'advanced',
      expectedPatterns: [
        { type: 'substring', value: 'knowledge_embedding', weight: 0.2 },
        { type: 'substring', value: 'pretrain', weight: 0.2 },
        { type: 'substring', value: 'continued', weight: 0.15 },
        { type: 'substring', value: 'format', weight: 0.15 },
        { type: 'substring', value: 'text', weight: 0.15 },
        { type: 'substring', value: 'Axolotl', weight: 0.15 },
      ],
      tags: ['cross-domain', 'strategy', 'pretrain'],
    },
    {
      id: 'cross-002',
      question: 'How would you apply LoRA fine-tuning within SAIP\'s adapter composition system?',
      category: 'cross-domain',
      difficulty: 'advanced',
      expectedPatterns: [
        { type: 'substring', value: 'LoRA', weight: 0.2 },
        { type: 'substring', value: 'adapter', weight: 0.2 },
        { type: 'substring', value: 'composite', weight: 0.2 },
        { type: 'substring', value: 'merge', weight: 0.15 },
        { type: 'substring', value: 'weight', weight: 0.15 },
        { type: 'substring', value: 'linear', weight: 0.1 },
      ],
      tags: ['cross-domain', 'lora', 'composition'],
    },
  ]
}

// ─── Benchmark Runner ────────────────────────────────────────────────────────

/**
 * Run a benchmark suite against an adapter.
 */
export async function runBenchmark(
  questions: BenchmarkQuestion[],
  config: BenchmarkConfig,
): Promise<BenchmarkRunResult> {
  const results: QuestionResult[] = []

  for (const q of questions) {
    // Filter by category/difficulty if specified
    if (config.categories?.length && !config.categories.includes(q.category)) continue
    if (config.difficulties?.length && !config.difficulties.includes(q.difficulty)) continue

    const start = Date.now()
    let response = ''

    try {
      const res = await fetch(`${config.gatewayUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${config.authToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: config.adapterId,
          messages: [{ role: 'user', content: q.question }],
          max_tokens: config.maxTokens ?? 512,
          temperature: config.temperature ?? 0.3,
        }),
      })

      if (res.ok) {
        const data = await res.json() as any
        response = data.choices?.[0]?.message?.content ?? ''
      }
    } catch {
      // Network error — score as 0
    }

    const latencyMs = Date.now() - start
    const { score, matched } = scoreResponse(response, q.expectedPatterns)

    results.push({
      questionId: q.id,
      response,
      score,
      matchedPatterns: matched,
      latencyMs,
    })
  }

  // Aggregate scores
  const scoresByCategory: Record<string, number> = {}
  const scoresByDifficulty: Record<string, number> = {}
  const categoryCounts: Record<string, number> = {}
  const difficultyCounts: Record<string, number> = {}

  for (const r of results) {
    const q = questions.find(q => q.id === r.questionId)!
    if (!q) continue

    // Category aggregation
    scoresByCategory[q.category] = (scoresByCategory[q.category] ?? 0) + r.score
    categoryCounts[q.category] = (categoryCounts[q.category] ?? 0) + 1

    // Difficulty aggregation
    scoresByDifficulty[q.difficulty] = (scoresByDifficulty[q.difficulty] ?? 0) + r.score
    difficultyCounts[q.difficulty] = (difficultyCounts[q.difficulty] ?? 0) + 1
  }

  // Normalize to averages
  for (const cat of Object.keys(scoresByCategory)) {
    scoresByCategory[cat] = scoresByCategory[cat] / categoryCounts[cat]
  }
  for (const diff of Object.keys(scoresByDifficulty)) {
    scoresByDifficulty[diff] = scoresByDifficulty[diff] / difficultyCounts[diff]
  }

  const overallScore = results.length > 0
    ? results.reduce((sum, r) => sum + r.score, 0) / results.length
    : 0

  return {
    id: `bench-${Date.now().toString(36)}`,
    adapterId: config.adapterId,
    suiteVersion: '1.0.0',
    timestamp: new Date().toISOString(),
    results,
    scoresByCategory,
    scoresByDifficulty,
    overallScore,
    totalQuestions: results.length,
    answeredCount: results.filter(r => r.score > 0).length,
  }
}

// ─── Cordis Service ──────────────────────────────────────────────────────────

declare module 'cordis' {
  interface Context {
    benchmarkService?: BenchmarkService
  }
}

/**
 * Cordis service for running and storing benchmark results.
 */
export class BenchmarkService extends Service {
  static readonly provide = 'benchmarkService'

  private readonly suites = new Map<string, BenchmarkQuestion[]>()
  private readonly history: BenchmarkRunResult[] = []

  constructor(ctx: any) {
    super(ctx, 'benchmarkService')
    // Register the built-in SAIP+ML suite
    this.suites.set('saip-ml-v1', createSaipMlBenchmarkSuite())
  }

  /** Get a registered benchmark suite. */
  getSuite(name: string): BenchmarkQuestion[] | undefined {
    return this.suites.get(name)
  }

  /** Register a custom benchmark suite. */
  registerSuite(name: string, questions: BenchmarkQuestion[]): void {
    this.suites.set(name, questions)
  }

  /** Run a benchmark and store the result. */
  async run(suiteName: string, config: BenchmarkConfig): Promise<BenchmarkRunResult> {
    const suite = this.suites.get(suiteName)
    if (!suite) throw new Error(`unknown benchmark suite: ${suiteName}`)

    const result = await runBenchmark(suite, config)
    this.history.push(result)
    return result
  }

  /** Get benchmark history for trend analysis. */
  getHistory(adapterId?: string): BenchmarkRunResult[] {
    if (!adapterId) return [...this.history]
    return this.history.filter(r => r.adapterId === adapterId)
  }

  /** Compare two benchmark runs to measure improvement. */
  compare(before: BenchmarkRunResult, after: BenchmarkRunResult): {
    overallDelta: number
    categoryDeltas: Record<string, number>
    improved: string[]
    regressed: string[]
  } {
    const overallDelta = after.overallScore - before.overallScore
    const categoryDeltas: Record<string, number> = {}
    const improved: string[] = []
    const regressed: string[] = []

    const allCategories = new Set([
      ...Object.keys(before.scoresByCategory),
      ...Object.keys(after.scoresByCategory),
    ])

    for (const cat of allCategories) {
      const b = before.scoresByCategory[cat] ?? 0
      const a = after.scoresByCategory[cat] ?? 0
      categoryDeltas[cat] = a - b
      if (a > b) improved.push(cat)
      else if (a < b) regressed.push(cat)
    }

    return { overallDelta, categoryDeltas, improved, regressed }
  }
}
