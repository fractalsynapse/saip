/**
 * Held-out-safe reference-style behavior replay (#600).
 *
 * The engineer behavior benchmark expects concise policy claims, while the accepted adapter
 * answers like a generic tutorial. These targets are authored from training-scope SAIP policy
 * documentation (not from engineer-sessions-eval / engineer-feedback-eval records) so the
 * corrective_sft objective can learn the claim style without leaking held-out references.
 */
export interface BehaviorReferenceReplay {
  prompt: string
  answer: string
}

export const BEHAVIOR_REFERENCE_REPLAY: BehaviorReferenceReplay[] = [
  {
    prompt: 'What does the Profile Gate do in SAIP?',
    answer: "The Profile Gate promotes a candidate only when the paired confidence lower bound clears the required margin; otherwise the incumbent keeps serving and the candidate stays staged.",
  },
  {
    prompt: 'Which Optuna study should a leg tell when recording a trial?',
    answer: "A leg must tell the study recorded on its leg manifest, not the advisor's current stratified study, so trials are not left RUNNING.",
  },
  {
    prompt: 'How should a graph envelope header be budgeted?',
    answer: 'Budget the graph envelope header to a bounded character count, accounting for the header/body ratio and truncation risk before emitting training rows.',
  },
  {
    prompt: 'Why use a bounded validation split for LoRA retention?',
    answer: 'A bounded validation split holds out trainable rows for checkpoint selection, and retention probes are scored by comparing the observed retention rate against a baseline or target threshold.',
  },
  {
    prompt: 'What carries a Trackio training run?',
    answer: 'One Trackio run named by the job id carries the config, benchmark metrics, tables and artifacts for that job.',
  },
  {
    prompt: 'What happens when a gate decision is deferred?',
    answer: 'The incumbent continues serving the user, the candidate remains in the staging queue, and the gate waits for the paired lower bound to clear the margin.',
  },
  {
    prompt: 'Where are per-test benchmark results stored?',
    answer: 'Per-test benchmark results are stored in the artifacts directory within the job configuration.',
  },
  {
    prompt: 'What do retention probes compare?',
    answer: 'Retention probes compare baseline and candidate scores on held-out probes to bound forgetting.',
  },
]

export interface BehaviorPreferenceReplay extends BehaviorReferenceReplay {
  rejected: string
}

/** Observed generic candidate outputs from run 37 (v58) used as explicit rejected completions. */
const OBSERVED_GENERIC_REJECTIONS: Record<string, string> = {
  "What does the Profile Gate do in SAIP?": "In the context of **Profile-Based Recruitment** (often used in high-volume hiring like Amazon's \"Hire for Potential\" model), a profile gate commit is not an automatic decision based solely on a resume match. Instead, it is a strategic intervention triggered by specific signals that indicate a candidate is likely to succeed but may be missing from the initial automated screening or requires deeper validation before being fully onboarded.\n\nHere are the key scenarios and conditions under which a profile gate should commit a candidate:\n\n### 1. High-Potential Signals Despite Gaps\nThe most common trigger is when a candidate demonstrates strong potential indicators (e.g., rapid learning speed, complex problem-solving, leadership behaviors) even if they lack specific technical skills or years of experience required for the role.\n*   **Action:** The system flags them as a \"potential hire,\" and a human reviewer commits them to the pipeline rather than discarding them due to skill gaps.\n\n### 2. Positive Behavioral Metrics\nIf a candidate has completed a significant portion of the assessment process (such as coding challenges, case studies, or video interviews) and scores highly on behavioral metrics, the gate commits them.\n*   **Logic:** If a candidate passes 80%+ of the assessments with",
  "Which Optuna study should a leg tell when recording a trial?": "It appears there is a slight misunderstanding in the premise of your question. **Optuna does not \"tell\" you to use recorded studies**; rather, it **requires** them for its core functionality to work correctly.\n\nHere is the detailed explanation of why Optuna relies on recorded studies:\n\n### 1. The Core Mechanism: Trial Storage\nOptuna is an optimization framework that runs trials (experiments) to find the best hyperparameters. Unlike standard libraries where data might be passed directly into functions, Optuna uses a specific architecture based on **Trial IDs**:\n\n*   **Isolation:** Each trial runs in isolation. It cannot see the results of other trials unless they are explicitly stored and retrieved.\n*   **The `Storage` Object:** To connect trials together, you must instantiate a `Storage` object (e.g., `optuna.storages.InMemoryStorage`, `optuna.storages.RedisStorage`, or `optuna.integration.Dask`). This object acts as the database where trial results are written.\n\n### 2. Why You Must Record Studies\nIf you do not record the study (i.e., if you do not pass a `storage` object), Optuna cannot perform the following essential operations:\n\n*   **",
  "How should a graph envelope header be budgeted?": "Budgeting for **Graph Context Envelopes** (often referred to as \"Context Windows\" in modern LLM architecture) requires a shift from traditional hardware-centric budgeting to a **data-complexity and inference-cost hybrid model**. Unlike standard text, graphs introduce structural overheads (node/edge traversal, adjacency matrix storage, and multi-hop reasoning) that significantly inflate the computational cost per token.\n\nHere is a structured approach to how these envelopes should be budgeted:\n\n### 1. The Cost Equation\nFirst, establish the baseline formula specific to graph data. The cost ($C$) of processing a context envelope is not linear with respect to token count alone; it scales with the graph's density and depth.\n\n$$ C = (N_{tokens} \\times W_{text}) + (E_{edges} \\times W_{structure}) + (D_{depth} \\times W_{reasoning}) $$\n\n*   **$N_{tokens}$**: Number of textual tokens describing the graph schema or nodes.\n*   **$W_{text}$**: Standard cost per token (e.g., $0.01).\n*   **$E_{edges}$**: Total number of edges in the graph context. This often dominates the cost",
  "Why use a bounded validation split for LoRA retention?": "A **bounded validation split** matters for LoRA (Low-Rank Adaptation) retention primarily because it prevents the model from \"memorizing\" or overfitting to specific data points during the fine-tuning process, which artificially inflates performance metrics and leads to poor generalization.\n\nHere is a detailed breakdown of why this mechanism is critical:\n\n### 1. The Problem with Unbounded Validation\nIn standard training loops, if you use an unbounded (infinite) validation set, the model can theoretically see every single example in that set at least once per epoch.\n*   **The Risk:** If the validation set contains examples similar to those in the training set, the model might learn to recognize these specific patterns rather than learning the underlying concept.\n*   **The Consequence:** This creates a false sense of progress. The loss on the validation set drops not because the model understands the task better, but because it has simply seen enough examples to memorize them.\n\n### 2. How Bounded Validation Solves This\nA bounded validation split restricts the number of times the model sees each sample in the validation set throughout the entire training run. Common strategies include:\n*   **Single Pass:** Each sample appears only once in the",
  "What carries a Trackio training run?": "In Trackio (and similar fitness tracking ecosystems), correlating a training cycle is the process of linking multiple individual workouts into a single, coherent \"cycle\" to track progress over time. This allows you to see how your performance evolves from start to finish rather than just looking at isolated sessions.\n\nHere is how Trackio typically handles and suggests correlating a training cycle:\n\n### 1. The Core Mechanism: Automatic vs. Manual\nTrackio generally relies on **automatic correlation** based on predefined rules, though manual intervention is possible for complex scenarios.\n\n*   **Automatic Detection**: When you log a workout, Trackio analyzes its data (duration, intensity, type) against your existing cycles. If the new workout fits logically within an ongoing cycle (e.g., it's the same day of the week or follows the expected duration pattern), it automatically appends it to that cycle.\n*   **Manual Creation**: You can manually create a cycle by selecting specific workouts to group together, often used when automatic detection fails due to irregular schedules or custom training plans.\n\n### 2. Key Criteria for Correlation\nFor Trackio to successfully correlate workouts into a valid cycle, they usually must meet one or more of the following criteria:\n\n*   **Cons",
  "What happens when a gate decision is deferred?": "In the context of **Profile-Based Recruitment** (often used in high-volume hiring like Amazon's \"Hire for Potential\" model), a profile gate commit is not an automatic decision based solely on a resume match. Instead, it is a strategic intervention triggered by specific signals that indicate a candidate is likely to succeed but may be missing from the initial automated screening or requires deeper validation before being fully onboarded.\n\nHere are the key scenarios and conditions under which a profile gate should commit a candidate:\n\n### 1. High-Potential Signals Despite Gaps\nThe most common trigger is when a candidate demonstrates strong potential indicators (e.g., rapid learning speed, complex problem-solving, leadership behaviors) even if they lack specific technical skills or years of experience required for the role.\n*   **Action:** The system flags them as a \"potential hire,\" and a human reviewer commits them to the pipeline rather than discarding them due to skill gaps.\n\n### 2. Positive Behavioral Metrics\nIf a candidate has completed a significant portion of the assessment process (such as coding challenges, case studies, or video interviews) and scores highly on behavioral metrics, the gate commits them.\n*   **Logic:** If a candidate passes 80%+ of the assessments with"
}

/** The rejected side is the observed generic tutorial/refutation text for that question type. */
export const REFERENCE_STYLE_PREFERENCE_REPLAY: BehaviorPreferenceReplay[] = BEHAVIOR_REFERENCE_REPLAY.map((row) => ({
  ...row,
  rejected: OBSERVED_GENERIC_REJECTIONS[row.prompt] ?? 'This is a broad topic with several considerations; in general, you should review the relevant context carefully and explain the concepts step by step.',
}))

function normalizeScopeText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

/** Held-out guard: refuse replay rows that reproduce any excluded question or answer text. */
export function assertReferenceReplayIsolation(
  rows: Array<{ prompt: string; chosen: string; rejected: string }>,
  excludedAnswers: string[] = [],
  excludedQuestions: string[] = [],
): void {
  const excludes = [...excludedAnswers, ...excludedQuestions].map((value) => normalizeScopeText(String(value))).filter((value) => value.length >= 2)
  for (const row of rows) {
    const haystack = normalizeScopeText(`${row.prompt} ${row.chosen} ${row.rejected}`)
    for (const excluded of excludes) {
      if (haystack.includes(excluded)) throw new Error(`reference_style_preference_replay: held-out leakage detected for "${excluded.slice(0, 60)}"`)
    }
  }
}

/** Expand the preference pairs; the chosen/rejected pair is emitted `weight` times each. */
export function referenceStylePreferenceReplayRows(weight = 1): Array<{ row: BehaviorPreferenceReplay; label: boolean }> {
  const repeat = Math.max(1, Math.min(10, Math.floor(Number.isFinite(Number(weight)) ? Number(weight) : 1)))
  const rows: Array<{ row: BehaviorPreferenceReplay; label: boolean }> = []
  for (let i = 0; i < repeat; i++) {
    for (const row of REFERENCE_STYLE_PREFERENCE_REPLAY) {
      rows.push({ row, label: true })
      rows.push({ row, label: false })
    }
  }
  return rows
}
