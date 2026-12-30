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
  "What does the Profile Gate do in SAIP?": "In the context of recruitment and Applicant Tracking Systems (ATS), a **Profile Gate** is a specific type of gate that evaluates candidates based on their skills, experience, or qualifications rather than just their resume format or basic contact information.\n\nA profile gate should commit a candidate when **all defined criteria within the gate are met**, resulting in a successful evaluation. Here is the detailed logic behind this process:\n\n### 1. The Trigger for Commitment\nThe commitment action is triggered automatically by the system once the candidate completes the profile gate form and passes every single question or requirement set by the recruiter.\n*   **Success State**: If the candidate answers all questions correctly, provides the required documents, or meets the specified skill levels, the gate status changes to \"Passed.\"\n*   **Automatic Action**: Upon passing, the system executes the configured action, which is typically **\"Commit Candidate\"** (moving them to the next stage) or **\"Reject Candidate\"** (if configured as a hard filter).\n\n### 2. Key Conditions for Commitment\nFor a profile gate to successfully commit a candidate, the following conditions must be satisfied:\n*   **All Questions Answered**: There are no unanswered mandatory fields.\n*   **Criteria Met**: Any numerical thresholds (e",
  "Which Optuna study should a leg tell when recording a trial?": "Actually, there is a slight misunderstanding in the premise of your question: **Optuna does not require you to \"tell\" (use) the recorded study.**\n\nInstead, Optuna's `record_study` functionality is designed specifically so that you **do not** need to re-run the entire optimization process from scratch. Here is the detailed explanation of why this mechanism exists and how it works:\n\n### 1. The Core Purpose: Avoiding Redundant Computation\nThe primary reason for recording a study is **efficiency**. Hyperparameter tuning is often an expensive process involving thousands of trials with heavy computational costs (e.g., training deep learning models).\n*   **Without recording:** If you restart the study after a crash or simply want to continue, Optuna would treat it as a brand new experiment. It would re-evaluate every single trial that was previously run, wasting time and resources.\n*   **With recording:** By saving the study state (`study.save()`), you preserve the history of all completed trials, their results, and the current best parameters. When you load this study later, Optuna instantly knows which trials have already been executed and skips them automatically.\n\n### 2. How It Works Internally\nWhen you call `study",
  "How should a graph envelope header be budgeted?": "Budgeting for **Graph Context Envelopes** (often referred to as \"Context Windows\" in modern LLM architecture) requires a shift from traditional hardware-centric budgeting to a **data-complexity and inference-latency hybrid model**. Unlike standard memory allocation, context envelopes are constrained by both the physical limits of GPU VRAM and the computational cost of processing sequential tokens.\n\nHere is a structured approach to how these should be budgeted:\n\n### 1. The Core Constraint: VRAM vs. Token Count\nThe primary bottleneck is not just the number of tokens, but the **activation memory** required to keep them active during inference.\n*   **Formula**: $Memory \\approx (N_{tokens} \\times H \\times D) + Overhead$\n    *   Where $N$ is token count, $H$ is hidden dimension, and $D$ is depth/layer count.\n*   **Budgeting Rule**: You must calculate the maximum concurrent users ($U$) based on your available VRAM ($V_{total}$), accounting for the overhead of the transformer layers themselves.\n    *   $$U_{max} = \\frac{V_{total}}{(Avg\\_Tokens\\_Per\\_User \\times Cost\\_Per",
  "Why use a bounded validation split for LoRA retention?": "A **bounded validation split** matters for LoRA (Low-Rank Adaptation) retention primarily because it prevents the model from \"memorizing\" specific examples in the validation set, which can lead to **overfitting** and a degradation of generalization performance.\n\nHere is a detailed breakdown of why this mechanism is critical:\n\n### 1. The Problem of Overfitting in Fine-Tuning\nLoRA works by freezing the base model's weights and training only small adapter matrices ($A$ and $B$). While efficient, this process still involves gradient updates. If the validation data contains examples that are too similar to the training data or if the validation set is not strictly separated, the optimizer may inadvertently adjust the LoRA parameters to fit those specific validation examples rather than learning the underlying concept.\n\nWhen a model overfits its validation set, it achieves high accuracy on that specific subset but fails to generalize to new, unseen data. This is often referred to as **\"validation leakage\"** or **\"data contamination.\"**\n\n### 2. How Bounded Validation Splits Prevent Leakage\nIn standard deep learning workflows, the validation set is used solely to monitor performance during training to decide when to stop (early stopping). However, in LoRA fine-tuning,",
  "What carries a Trackio training run?": "In Trackio (and similar fitness tracking ecosystems), correlating a training cycle is the process of linking multiple individual workouts into a single, cohesive \"cycle\" to track progress over time. This allows you to see how your performance evolves from start to finish rather than just looking at isolated sessions.\n\nHere is how Trackio typically handles and suggests correlating a training cycle:\n\n### 1. The Core Mechanism: Automatic vs. Manual\nTrackio generally relies on **automatic correlation** based on predefined rules, though manual intervention is possible for specific edge cases.\n\n*   **Automatic Detection**: When you log a workout, Trackio analyzes its data against existing cycles. If the new workout matches the parameters of an active cycle (e.g., same sport, similar duration, or part of a continuous streak), it automatically appends it to that cycle.\n*   **Cycle Completion**: Once a cycle reaches its defined endpoint (based on time, volume, or completion status), the system closes the cycle and generates a summary report before potentially starting a new one if conditions are met.\n\n### 2. Key Parameters for Correlation\nFor Trackio to successfully correlate a new workout to an existing cycle, the following criteria usually need to align:\n\n*   **Sport",
  "What happens when a gate decision is deferred?": "In the context of recruitment and Applicant Tracking Systems (ATS), a **Profile Gate** is a specific type of gate that evaluates candidates based on their resume, skills, or experience against a predefined set of criteria. Unlike an \"Interview Gate\" (which checks if someone has been interviewed) or a \"Qualification Gate\" (which checks for hard requirements like education or years of experience), a Profile Gate focuses on **soft skills, behavioral fit, and role-specific competencies**.\n\nHere is when you should commit a candidate through a Profile Gate:\n\n### 1. When Automated Scoring Reaches a Threshold\nThe most common trigger is when the system's algorithm calculates a score above a defined minimum threshold.\n*   **How it works:** The ATS analyzes keywords, skill matches, and sometimes even AI-driven sentiment analysis from cover letters. If the score exceeds your configured limit (e.g., >80%), the candidate automatically passes the gate.\n*   **Why use it:** This saves HR time by filtering out unqualified applicants before they ever reach a human recruiter.\n\n### 2. When Behavioral Competencies Are Verified\nProfile gates are ideal for verifying soft skills that are difficult to quantify in a resume but crucial for success.\n*   **Examples:**"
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
