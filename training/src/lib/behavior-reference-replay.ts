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
    answer: 'A bounded validation split holds out trainable rows for checkpoint selection, and retention probes compare baseline against candidate scores to bound forgetting.',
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
