import { describe, it, expect } from 'vitest'
import { fileURLToPath } from 'node:url'
import { compileComposition } from '@saip/shared'
import { loadExtensions } from '../src/index.js'

const extensionRoot = fileURLToPath(new URL('../../.saip/extensions', import.meta.url))

const collections = [
  { name: 'engineer-knowledge', kind: 'knowledge' as const, sources: [{ type: 'uploads' as const }] },
  { name: 'fractalsynapse-projects', kind: 'knowledge' as const, sources: [{ type: 'uploads' as const }] },
  { name: 'arxiv-ml-methods', kind: 'knowledge' as const, sources: [{ type: 'uploads' as const }] },
  { name: 'engineer-knowledge-eval', kind: 'knowledge' as const, evaluation: true, sources: [{ type: 'uploads' as const }] },
  { name: 'engineer-sessions', kind: 'sessions' as const },
  { name: 'engineer-feedback', kind: 'feedback' as const },
  { name: 'engineer-sessions-eval', kind: 'sessions' as const, evaluation: true, selector: { session_ids: [] } },
  { name: 'engineer-feedback-eval', kind: 'feedback' as const, evaluation: true, selector: { session_ids: [] } },
]

describe('@saip/profile-engineer', () => {
  it('loads through the controlled extension root and compiles the engineer profile', async () => {
    const result = await loadExtensions({
      rootDir: extensionRoot,
      packages: ['@saip/profile-engineer'],
      existingDefinitions: { collections },
      existingSource: 'saip.yaml',
    })
    expect(result.errors).toEqual([])
    expect(result.valid).toBe(true)
    expect(result.extensions[0]).toMatchObject({
      packageName: '@saip/profile-engineer',
      packageVersion: '0.8.2',
      apiVersion: 1,
    })
    expect(result.definitions.strategies.map((strategy) => strategy.name)).toEqual([
      'engineer-knowledge', 'engineer-behavior', 'engineer-preference',
    ])
    expect(result.definitions.profiles.map((profile) => profile.name)).toEqual(['engineer'])
    expect(result.definitions.reviews.map((review) => [review.name, review.kind])).toEqual([
      ['engineer-success', 'success'],
      ['engineer-reaction', 'reaction'],
    ])
    expect(result.definitions.suites).toMatchObject([
      { id: 'engineer-knowledge-suite', benchmarks: [{ provider: 'knowledge-eval', params: { collection: 'engineer-knowledge-eval' } }] },
      { id: 'engineer-behavior-suite', benchmarks: [{ provider: 'behavior-eval', params: { sessions_collection: 'engineer-sessions-eval', feedback_collection: 'engineer-feedback-eval' } }] },
      { id: 'engineer-preference-suite', benchmarks: [{ provider: 'preference-eval', params: { sessions_collection: 'engineer-sessions-eval', feedback_collection: 'engineer-feedback-eval' } }] },
    ])

    const compiled = compileComposition({
      ...result.definitions,
      adapters: [],
      users: [],
    })
    expect(compiled.errors).toEqual([])
    expect(compiled.adapters.map((adapter) => adapter.name).sort()).toEqual([
      'engineer', 'engineer-behavior', 'engineer-knowledge', 'engineer-preference',
    ])
    const profile = compiled.adapters.find((adapter) => adapter.name === 'engineer')!
    expect(profile).toMatchObject({
      trainable: false,
      composite: {
        gain: 1,
        merge: 'weighted_linear',
        components: [
          { adapter: 'engineer-knowledge', weight: 0.5 },
          { adapter: 'engineer-behavior', weight: 0.3 },
          { adapter: 'engineer-preference', weight: 0.2 },
        ],
      },
      profile: {
        benchmarkWeights: {
          'engineer-knowledge': 0.4,
          'engineer-behavior': 0.35,
          'engineer-preference': 0.25,
        },
        benchmarkSuites: {
          'engineer-knowledge': 'engineer-knowledge-suite',
          'engineer-behavior': 'engineer-behavior-suite',
          'engineer-preference': 'engineer-preference-suite',
        },
      },
      promotion: { gate: 'profile-benchmark', margin: 0.02 },
    })
    const knowledge = compiled.adapters.find((adapter) => adapter.name === 'engineer-knowledge')!
    expect(knowledge.training).toMatchObject({
      strategy: 'knowledge_embedding',
      collections: ['engineer-knowledge', 'fractalsynapse-projects', 'arxiv-ml-methods'],
      params: { graph_context: true },
    })
    const behavior = compiled.adapters.find((adapter) => adapter.name === 'engineer-behavior')!
    expect(behavior.training).toMatchObject({
      strategy: 'corrective_sft',
      collections: ['engineer-sessions', 'engineer-feedback'],
    })
  })
})
