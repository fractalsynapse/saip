export default {
  collections: [
    { name: 'fixture-knowledge', kind: 'knowledge', sources: [{ type: 'uploads' }] },
    { name: 'fixture-sessions', kind: 'sessions' },
    { name: 'fixture-feedback', kind: 'feedback' },
  ],
  strategies: [
    {
      name: 'fixture_knowledge',
      plugin: 'fixture_strategy',
      base: 'fixture/base',
      collections: ['fixture-knowledge'],
      benchmark: 'fixture-suite',
    },
    {
      name: 'fixture_behavior',
      plugin: 'corrective_sft',
      base: 'fixture/base',
      collections: ['fixture-sessions', 'fixture-feedback'],
      benchmark: 'fixture-suite',
    },
  ],
  profiles: [
    {
      name: 'fixture-profile',
      base: 'fixture/base',
      strategies: [
        { strategy: 'fixture_knowledge', weight: 0.5 },
        { strategy: 'fixture_behavior', weight: 0.5 },
      ],
    },
  ],
  reviews: [
    { name: 'fixture-review', kind: 'success', feedback_collection: 'fixture-feedback' },
  ],
  strategyPlugins: {
    fixture_strategy: ['documents'],
  },
  suites: [{ id: 'fixture-suite', benchmarks: [{ provider: 'fixture-benchmark' }] }],
}
