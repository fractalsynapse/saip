/**
 * Knowledge recall benchmarks (#376 Phase 5a).
 *
 * Per-specialist evaluation framework that measures whether trained adapters
 * can answer questions grounded in their training corpus. Tracks improvement
 * across training cycles to validate the learning loop.
 *
 * Each specialist type (engineer, scientist, analyst) has its own benchmark
 * suite with domain-specific questions. After each training cycle, the adapter
 * is evaluated against the suite and scores are recorded for trend analysis.
 */

/** A single recall question for evaluation. */
export interface RecallQuestion {
  /** Unique question identifier. */
  id: string
  /** The question text. */
  question: string
  /** Keywords expected in a correct answer (case-insensitive matching). */
  expectedKeywords: string[]
  /** Category for grouping and filtering. */
  category: string
}

/** A scored response to a recall question. */
export interface ScoredResponse {
  questionId: string
  response: string
  score: number // 0.0 to 1.0
}

/** A benchmark run recording. */
export interface BenchmarkRun {
  /** Unique run identifier. */
  id: string
  /** Adapter version tested. */
  adapterVersion: string
  /** ISO 8601 timestamp. */
  timestamp: string
  /** Individual question results. */
  results: ScoredResponse[]
  /** Average score across all questions. */
  averageScore: number
}

/** Serializable benchmark suite data. */
export interface BenchmarkSuiteData {
  name: string
  specialistType: string
  questions: RecallQuestion[]
  runs: BenchmarkRun[]
}

/**
 * A recall benchmark suite for a specific specialist type.
 * Manages questions, scoring, and run history.
 */
export class RecallBenchmarkSuite {
  readonly name: string
  readonly specialistType: string
  private _questions: RecallQuestion[] = []
  private _runs: BenchmarkRun[] = []

  constructor(name: string, specialistType: string) {
    this.name = name
    this.specialistType = specialistType
  }

  get questions(): RecallQuestion[] { return this._questions }

  /** Add a question to the suite. */
  addQuestion(q: RecallQuestion): void {
    this._questions.push(q)
  }

  /**
   * Score a response against a question's expected keywords.
   * Returns keyword match rate (0.0–1.0), or undefined if question not found.
   */
  scoreResponse(questionId: string, response: string): number | undefined {
    const q = this._questions.find((q) => q.id === questionId)
    if (!q) return undefined

    const lowerResponse = response.toLowerCase()
    const matches = q.expectedKeywords.filter((kw) => lowerResponse.includes(kw.toLowerCase())).length
    return q.expectedKeywords.length > 0 ? matches / q.expectedKeywords.length : 0
  }

  /** Record a benchmark run. Returns the run ID. */
  recordRun(adapterVersion: string, results: ScoredResponse[]): string {
    const avg = results.length > 0
      ? results.reduce((sum, r) => sum + r.score, 0) / results.length
      : 0
    const run: BenchmarkRun = {
      id: `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      adapterVersion,
      timestamp: new Date().toISOString(),
      results,
      averageScore: Number(avg.toFixed(4)),
    }
    this._runs.push(run)
    return run.id
  }

  /** Get all recorded runs in chronological order. */
  getHistory(): BenchmarkRun[] {
    return [...this._runs]
  }

  /** Export suite data for serialization. */
  export(): BenchmarkSuiteData {
    return {
      name: this.name,
      specialistType: this.specialistType,
      questions: [...this._questions],
      runs: [...this._runs],
    }
  }

  /** Import suite data from serialized form. */
  static import(data: BenchmarkSuiteData): RecallBenchmarkSuite {
    const suite = new RecallBenchmarkSuite(data.name, data.specialistType)
    suite._questions = [...data.questions]
    suite._runs = [...data.runs]
    return suite
  }
}
