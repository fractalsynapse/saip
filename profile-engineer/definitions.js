const BASE = 'Qwen/Qwen3.5-4B'

/**
 * Engineer profile definitions (#422).
 *
 * Deployment-owned collection sources (Git URLs, arxiv saved searches and upload settings) stay in
 * `saip.yaml` under the named collections this package references. The package contributes only the
 * reusable model profile, its three strategy legs, benchmark suite declarations and review tasks.
 */
export default {
  strategies: [
    {
      name: 'engineer-knowledge',
      description: 'Knowledge leg: continued pretraining over the engineer knowledge collections',
      plugin: 'knowledge_embedding',
      base: BASE,
      collections: ['machine-learning', 'fractalsynapse-projects'],
      benchmark: 'engineer-knowledge-suite',
      params: {
        chunk_chars: 1600,
        // Larger live export window for the #594 advancement attempt; max_steps still bounds
        // optimizer steps and the 16 GB worker budget is validated by a short probe.
        min_selection_rows: 128,
        max_selection_rows: 128,
        num_epochs: 1,
        // The graph envelope is large: at sequence_len 4096 the 48,144-row live corpus OOMs the
        // 16 GB RTX 3080 at step 3. 2048 fits (measured 9.35 GiB active / 10.76 GiB reserved); max_steps
        // caps this card's experiment without changing the exported dataset, manifest or graph sidecar.
        max_steps: 500,
        sequence_len: 2048,
        micro_batch_size: 1,
        warm_start: true,
        // Deterministic replay window: every bounded cycle trains unseen/changed chunks plus this
        // fraction of previously-seen rows so the accepted parent's knowledge is not forgotten.
        replay_fraction: 0.2,
        learning_rate: 0.000016,
        lora_r: 32,
        lora_alpha: 64,
        code_weight: 2,
        graph_context: true,
      },
    },
    {
      name: 'engineer-behavior',
      description: 'Behavior leg: corrective SFT over imported sessions and reviewed feedback',
      plugin: 'corrective_sft',
      base: BASE,
      collections: ['engineer-sessions', 'engineer-feedback'],
      benchmark: 'engineer-behavior-suite',
      params: {
        num_epochs: 2,
        min_rows: 50,
        min_reviews: 20,
        learning_rate: 0.000016,
        lora_r: 32,
        lora_alpha: 64,
      },
    },
    {
      name: 'engineer-preference',
      description: 'Preference leg: weighted KTO over sessions and decision-model reaction ratings',
      plugin: 'weighted_kto',
      base: BASE,
      collections: ['engineer-sessions', 'engineer-feedback'],
      benchmark: 'engineer-preference-suite',
      params: {
        num_epochs: 1,
        min_rows: 50,
        min_reviews: 20,
        learning_rate: 0.000005,
        lora_r: 32,
        lora_alpha: 64,
        include_improved_response: true,
      },
    },
  ],
  profiles: [
    {
      name: 'engineer',
      description: 'Single engineer profile composed from knowledge, behavior and preference legs',
      base: BASE,
      strategies: [
        { strategy: 'engineer-knowledge', weight: 0.5 },
        { strategy: 'engineer-behavior', weight: 0.3 },
        { strategy: 'engineer-preference', weight: 0.2 },
      ],
      merge: { gain: 1, merge: 'weighted_linear' },
      benchmarkWeights: {
        'engineer-knowledge': 0.4,
        'engineer-behavior': 0.35,
        'engineer-preference': 0.25,
      },
      // #600: confidence-based promotion; no fixed 0.02 point margin. The profile gate uses
      // per-test paired bootstrap evidence with a noise-based 95% CI lower bound.
      promotion: { gate: 'profile-benchmark' },
    },
  ],
  reviews: [
    {
      name: 'engineer-success',
      description: 'Structured success review for every eligible assistant turn',
      kind: 'success',
      feedback_collection: 'engineer-feedback',
      prompt_version: 'v2',
      schema_version: 'v2',
    },
    {
      name: 'engineer-reaction',
      description: 'Decision-model reaction rating using the human next message',
      kind: 'reaction',
      model: 'engineer@latest',
      feedback_collection: 'engineer-feedback',
      prompt_version: 'v2',
      schema_version: 'v2',
    },
  ],
  suites: [
    {
      id: 'engineer-knowledge-suite',
      repeats: 1,
      benchmarks: [
        {
          provider: 'knowledge-qa-eval',
          weight: 1,
          params: { collection: 'engineer-knowledge-eval', sampleSize: 10, max_tokens: 128, tracks: ['holdout', 'grounded', 'abstention'], min_samples: 5, holdout_documents: ['doc-20261221-001', 'doc-20261222-1312', 'doc-20261222-1359', 'doc-20261222-1451', 'doc-20261222-1498', 'doc-20261222-1546'] },
        },
      ],
    },
    {
      id: 'engineer-behavior-suite',
      repeats: 1,
      benchmarks: [
        {
          provider: 'behavior-eval',
          weight: 1,
          params: {
            sessions_collection: 'engineer-sessions-eval',
            feedback_collection: 'engineer-feedback-eval',
            sampleSize: 8,
            min_samples: 5,
          },
        },
      ],
    },
    {
      id: 'engineer-preference-suite',
      repeats: 1,
      benchmarks: [
        {
          provider: 'preference-eval',
          weight: 1,
          params: {
            sessions_collection: 'engineer-sessions-eval',
            feedback_collection: 'engineer-feedback-eval',
            sampleSize: 8,
            min_samples: 5,
          },
        },
      ],
    },
  ],
}
