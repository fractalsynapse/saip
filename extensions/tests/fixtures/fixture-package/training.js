export default function register(context) {
  context.add('strategy', 'fixture_strategy', {
    name: 'fixture_strategy',
    consumes: ['documents'],
    format: 'fixture-format',
    async build() {
      return [{
        role: 'assistant',
        content: 'fixture completion',
        label: 'correct',
        provenance: { session_id: 'fixture-session' },
        created_at: '2026-01-01T00:00:00Z',
      }]
    },
  })
  context.add('benchmark-provider', 'fixture-benchmark', {
    name: 'fixture-benchmark',
    async run() {
      return {
        score: 1,
        components: { fixture: 1 },
        identity: { version: 'fixture-benchmark-v1', testSetDigest: 'fixture-test-set', reviewer: 'fixture-reviewer' },
      }
    },
  })
  context.add('metric-plugin', 'fixture-metrics', {
    id: 'fixture-metrics',
    workflows: ['training'],
    descriptors: [{
      name: 'saip_training_fixture_total',
      kind: 'counter',
      workflow: 'training',
      description: 'Fixture training observations.',
    }],
    install(api) {
      api.onObservation((observation) => {
        api.emitMetric('saip_training_fixture_total', {}, observation.measures.value ?? 1)
      })
    },
  })
}
