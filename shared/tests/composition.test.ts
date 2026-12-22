import { describe, it, expect } from 'vitest'
import {
  compileComposition,
  type CollectionDefinition,
  type CompositionInput,
  type ProfileDefinition,
  type ReviewDefinition,
  type StrategyDefinition,
} from '../src/composition.js'

const base = 'Qwen/Qwen3.5-4B'

const collections = (): CollectionDefinition[] => [
  {
    name: 'engineer-knowledge',
    kind: 'knowledge',
    sources: [
      { type: 'git', url: 'https://github.com/fractalsynapse/saip.git' },
      { type: 'arxiv', searches: [{ query: 'LoRA low-rank adaptation' }] },
      { type: 'uploads' },
    ],
  },
  { name: 'engineer-sessions', kind: 'sessions' },
  { name: 'engineer-feedback', kind: 'feedback' },
  {
    name: 'engineer-knowledge-eval',
    kind: 'knowledge',
    evaluation: true,
    sources: [{ type: 'uploads' }],
  },
  { name: 'engineer-sessions-eval', kind: 'sessions', evaluation: true },
]

const strategies = (): StrategyDefinition[] => [
  {
    name: 'engineer-knowledge',
    plugin: 'knowledge_embedding',
    base,
    collections: ['engineer-knowledge'],
    benchmark: 'engineer-knowledge-suite',
  },
  {
    name: 'engineer-behavior',
    plugin: 'corrective_sft',
    base,
    collections: ['engineer-sessions', 'engineer-feedback'],
    benchmark: 'engineer-behavior-suite',
  },
  {
    name: 'engineer-preference',
    plugin: 'weighted_kto',
    base,
    collections: ['engineer-sessions', 'engineer-feedback'],
    benchmark: 'engineer-preference-suite',
  },
]

const suites = () => [
  { id: 'engineer-knowledge-suite' },
  { id: 'engineer-behavior-suite' },
  { id: 'engineer-preference-suite' },
]

const profile = (): ProfileDefinition => ({
  name: 'engineer',
  description: 'Engineer profile',
  base,
  scope: 'global',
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
  promotion: { margin: 0.02 },
})

const reviews = (): ReviewDefinition[] => [
  {
    name: 'success-review',
    kind: 'success',
    feedback_collection: 'engineer-feedback',
    prompt_version: 'v1',
    schema_version: 'v1',
  },
  {
    name: 'reaction-rating',
    kind: 'reaction',
    feedback_collection: 'engineer-feedback',
    model: 'decision-model',
    prompt_version: 'v1',
    schema_version: 'v1',
  },
]

const validInput = (): CompositionInput => ({
  collections: collections(),
  strategies: strategies(),
  profiles: [profile()],
  reviews: reviews(),
  suites: suites(),
})

describe('compileComposition', () => {
  it('compiles the three engineer legs and the profile composite', () => {
    const result = compileComposition(validInput())
    expect(result.errors).toEqual([])
    expect(result.valid).toBe(true)

    const byName = new Map(result.adapters.map((a) => [a.name, a]))
    const knowledge = byName.get('engineer-knowledge')!
    expect(knowledge).toMatchObject({
      scope: 'global',
      trainable: true,
      base,
      training: {
        strategy: 'knowledge_embedding',
        data_scopes: ['documents'],
        collections: ['engineer-knowledge'],
      },
    })

    const behavior = byName.get('engineer-behavior')!
    expect(behavior.training).toMatchObject({
      strategy: 'corrective_sft',
      data_scopes: ['sessions', 'feedback'],
      collections: ['engineer-sessions', 'engineer-feedback'],
    })

    const preference = byName.get('engineer-preference')!
    expect(preference.training).toMatchObject({
      strategy: 'weighted_kto',
      data_scopes: ['sessions', 'feedback'],
      collections: ['engineer-sessions', 'engineer-feedback'],
    })

    const engineer = byName.get('engineer')!
    expect(engineer).toMatchObject({
      scope: 'global',
      trainable: false,
      base,
      composite: {
        gain: 1,
        merge: 'weighted_linear',
        components: [
          { adapter: 'engineer-knowledge', weight: 0.5 },
          { adapter: 'engineer-behavior', weight: 0.3 },
          { adapter: 'engineer-preference', weight: 0.2 },
        ],
      },
      promotion: { gate: 'profile-benchmark', margin: 0.02 },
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
    })
  })

  it('keeps legacy adapters and validates user references against the compiled registry', () => {
    const legacy = {
      name: 'legacy-general',
      scope: 'global' as const,
      trainable: true,
      base,
      training: { strategy: 'knowledge_embedding', data_scopes: ['documents'] },
    }
    const result = compileComposition({
      ...validInput(),
      adapters: [legacy],
      users: [{ id: 'local', adapters: { inference: 'engineer@latest', training: 'engineer' } }],
    })
    expect(result.errors).toEqual([])
    expect(result.adapters).toContainEqual(legacy)
    expect(result.adapters.map((a) => a.name)).toEqual(expect.arrayContaining(['engineer', 'engineer-knowledge']))
  })

  it('rejects a strategy that attaches evaluation data', () => {
    const input = validInput()
    input.strategies![0].collections = ['engineer-knowledge-eval']
    const result = compileComposition(input)
    expect(result.valid).toBe(false)
    expect(result.errors.some((e) => e.code === 'evaluation_collection')).toBe(true)
  })

  it('requires every collection kind a strategy plugin consumes', () => {
    const input = validInput()
    input.strategies![1].collections = ['engineer-sessions']
    const result = compileComposition(input)
    expect(result.valid).toBe(false)
    expect(result.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'missing_collection_scope', path: 'strategies[1].collections' }),
    ]))
  })

  it('rejects a collection kind the plugin does not consume', () => {
    const input = validInput()
    input.strategies![0].collections = ['engineer-knowledge', 'engineer-sessions']
    const result = compileComposition(input)
    expect(result.valid).toBe(false)
    expect(result.errors.some((e) => e.code === 'unconsumed_collection')).toBe(true)
  })

  it('rejects an unknown strategy plugin and lets extensions declare their scopes', () => {
    const input = validInput()
    input.strategies = [{
      name: 'custom',
      plugin: 'custom_strategy',
      base,
      collections: ['engineer-knowledge'],
      benchmark: 'engineer-knowledge-suite',
    }]
    input.profiles = []
    const missing = compileComposition(input)
    expect(missing.errors.some((e) => e.code === 'unknown_strategy_plugin')).toBe(true)

    const extension = compileComposition({ ...input, strategyPlugins: { custom_strategy: ['documents'] } })
    expect(extension.errors).toEqual([])
    expect(extension.valid).toBe(true)
  })

  it('rejects a profile with fewer than two legs, a duplicate leg, or an unknown leg', () => {
    const one = validInput()
    one.profiles![0].strategies = [{ strategy: 'engineer-knowledge', weight: 1 }]
    expect(compileComposition(one).errors.some((e) => e.code === 'profile_too_few_strategies')).toBe(true)

    const duplicate = validInput()
    duplicate.profiles![0].strategies = [
      { strategy: 'engineer-knowledge', weight: 1 },
      { strategy: 'engineer-knowledge', weight: 1 },
    ]
    expect(compileComposition(duplicate).errors.some((e) => e.code === 'duplicate_profile_strategy')).toBe(true)

    const unknown = validInput()
    unknown.profiles![0].strategies = [
      { strategy: 'engineer-knowledge', weight: 1 },
      { strategy: 'ghost', weight: 1 },
    ]
    expect(compileComposition(unknown).errors.some((e) => e.code === 'unknown_strategy')).toBe(true)
  })

  it('rejects mismatched leg bases and invalid benchmark weights', () => {
    const bases = validInput()
    bases.strategies![2].base = 'another/model'
    expect(compileComposition(bases).errors.some((e) => e.code === 'profile_base_mismatch')).toBe(true)

    const weights = validInput()
    weights.profiles![0].benchmarkWeights = { 'engineer-knowledge': 1, ghost: 1 }
    expect(compileComposition(weights).errors.some((e) => e.code === 'unknown_benchmark_weight')).toBe(true)

    const missing = validInput()
    missing.profiles![0].benchmarkWeights = { 'engineer-knowledge': 1 }
    expect(compileComposition(missing).errors.some((e) => e.code === 'missing_benchmark_weight')).toBe(true)
  })

  it('validates collection sources and knowledge sources are required', () => {
    const insecure = validInput()
    insecure.collections![3] = {
      name: 'engineer-knowledge-eval',
      kind: 'knowledge',
      evaluation: true,
      sources: [{ type: 'git', url: 'https://user:secret@github.com/example/repo.git' }],
    }
    expect(compileComposition(insecure).errors.some((e) => e.code === 'invalid_source')).toBe(true)

    const empty = validInput()
    empty.collections![0].sources = []
    expect(compileComposition(empty).errors.some((e) => e.code === 'missing_sources')).toBe(true)
  })

  it('validates git source refs and bounds', () => {
    const input = validInput()
    input.collections![0].sources = [{
      type: 'git',
      url: 'https://github.com/example/repo.git',
      ref: 'main',
      max_files: 10,
      max_file_bytes: 1024,
    }]
    expect(compileComposition(input).errors).toEqual([])

    const badRef = validInput()
    badRef.collections![0].sources = [{
      type: 'git', url: 'https://github.com/example/repo.git', ref: '--upload-pack=evil',
    }]
    expect(compileComposition(badRef).errors.some((e) => e.code === 'invalid_source')).toBe(true)

    const badLimit = validInput()
    badLimit.collections![0].sources = [{
      type: 'git', url: 'https://github.com/example/repo.git', max_files: 0,
    }]
    expect(compileComposition(badLimit).errors.some((e) => e.code === 'invalid_source')).toBe(true)
  })

  it('validates arxiv saved searches', () => {
    const input = validInput()
    input.collections![0].sources = [{
      type: 'arxiv',
      searches: [{ query: 'parameter-efficient fine-tuning', categories: ['cs.CL', 'cs.LG'], max_results: 5 }],
    }]
    expect(compileComposition(input).errors).toEqual([])

    const badLimit = validInput()
    badLimit.collections![0].sources = [{ type: 'arxiv', searches: [{ query: 'LoRA', max_results: 0 }] }]
    expect(compileComposition(badLimit).errors.some((e) => e.code === 'invalid_source')).toBe(true)

    const badCategories = validInput()
    badCategories.collections![0].sources = [{ type: 'arxiv', searches: [{ query: 'LoRA', categories: [''] }] }]
    expect(compileComposition(badCategories).errors.some((e) => e.code === 'invalid_source')).toBe(true)

    const withFullText = validInput()
    withFullText.collections![0].sources = [{
      type: 'arxiv',
      searches: [{ query: 'LoRA', full_text: true }],
    }]
    expect(compileComposition(withFullText).errors).toEqual([])

    const bounded = validInput()
    bounded.collections![0].sources = [{
      type: 'arxiv',
      searches: [{ query: '"machine learning methods"', from_date: '2025-12-22T00:00:00Z', to_date: '2026-12-22T23:59:59Z', max_file_bytes: 52428800 }],
    }]
    expect(compileComposition(bounded).errors).toEqual([])

    const badDates = validInput()
    badDates.collections![0].sources = [{ type: 'arxiv', searches: [{ query: 'LoRA', from_date: 'not-a-date' }] }]
    expect(compileComposition(badDates).errors.some((e) => e.code === 'invalid_source')).toBe(true)

    const badBytes = validInput()
    badBytes.collections![0].sources = [{ type: 'arxiv', searches: [{ query: 'LoRA', max_file_bytes: 0 }] }]
    expect(compileComposition(badBytes).errors.some((e) => e.code === 'invalid_source')).toBe(true)

    const badFullText = validInput()
    badFullText.collections![0].sources = [{
      type: 'arxiv',
      searches: [{ query: 'LoRA', full_text: 'yes' as never }],
    }]
    expect(compileComposition(badFullText).errors.some((e) => e.code === 'invalid_source')).toBe(true)

    const sourceFullText = validInput()
    sourceFullText.collections![0].sources = [{
      type: 'arxiv',
      full_text: true,
      searches: [{ query: 'LoRA' }],
    }]
    expect(compileComposition(sourceFullText).errors).toEqual([])

    const badSourceFullText = validInput()
    badSourceFullText.collections![0].sources = [{
      type: 'arxiv',
      full_text: 'yes' as never,
      searches: [{ query: 'LoRA' }],
    }]
    expect(compileComposition(badSourceFullText).errors.some((e) => e.code === 'invalid_source')).toBe(true)
  })

  it('rejects a review whose feedback collection is missing or not feedback', () => {
    const input = validInput()
    input.reviews![0].feedback_collection = 'engineer-sessions'
    const result = compileComposition(input)
    expect(result.valid).toBe(false)
    expect(result.errors.some((e) => e.code === 'invalid_feedback_collection')).toBe(true)
  })

  it('validates that a review feedback collection selector can receive its review kind', () => {
    const input = validInput()
    input.collections = [
      ...input.collections!,
      { name: 'success-reviews', kind: 'feedback', selector: { sources: ['model-review'], review_kinds: ['success'] } },
      { name: 'human-feedback', kind: 'feedback', selector: { sources: ['human'] } },
      { name: 'reaction-reviews', kind: 'feedback', selector: { sources: ['model-review'], review_kinds: ['reaction'] } },
    ]
    input.reviews = [{ name: 'success', kind: 'success', feedback_collection: 'success-reviews' }]
    expect(compileComposition(input).errors).toEqual([])

    const badSource = validInput()
    badSource.collections = [...badSource.collections!, { name: 'human-feedback', kind: 'feedback', selector: { sources: ['human'] } }]
    badSource.reviews = [{ name: 'success', kind: 'success', feedback_collection: 'human-feedback' }]
    expect(compileComposition(badSource).errors.some((e) => e.code === 'invalid_feedback_collection')).toBe(true)

    const badKind = validInput()
    badKind.collections = [...badKind.collections!, { name: 'reaction-reviews', kind: 'feedback', selector: { sources: ['model-review'], review_kinds: ['reaction'] } }]
    badKind.reviews = [{ name: 'success', kind: 'success', feedback_collection: 'reaction-reviews' }]
    expect(compileComposition(badKind).errors.some((e) => e.code === 'invalid_feedback_collection')).toBe(true)
  })

  it('detects name collisions across strategies, profiles and legacy adapters', () => {
    const input = validInput()
    input.adapters = [{
      name: 'engineer',
      scope: 'global',
      trainable: true,
      base,
      training: { strategy: 'knowledge_embedding', data_scopes: ['documents'] },
    }]
    const result = compileComposition(input)
    expect(result.valid).toBe(false)
    expect(result.errors.some((e) => e.code === 'name_collision')).toBe(true)
  })

  it('rejects collection names that are unsafe as storage-key segments', () => {
    const input = validInput()
    input.collections![0].name = '../escape'
    const result = compileComposition(input)
    expect(result.errors.some((e) => e.code === 'invalid_collection_name')).toBe(true)
  })

  it('reports a missing benchmark suite and a profile without explicit benchmark weights still compiles', () => {
    const missing = validInput()
    missing.suites = missing.suites!.filter((s) => s.id !== 'engineer-behavior-suite')
    expect(compileComposition(missing).errors.some((e) => e.code === 'unknown_benchmark_suite')).toBe(true)

    const equal = validInput()
    delete equal.profiles![0].benchmarkWeights
    const result = compileComposition(equal)
    expect(result.errors).toEqual([])
    const engineer = result.adapters.find((a) => a.name === 'engineer')!
    expect(engineer.profile!.benchmarkWeights['engineer-knowledge']).toBeCloseTo(1 / 3)
    expect(engineer.profile!.benchmarkWeights['engineer-behavior']).toBeCloseTo(1 / 3)
    expect(engineer.profile!.benchmarkWeights['engineer-preference']).toBeCloseTo(1 / 3)
  })

  it('validates session/feedback selectors and refuses ignored selector fields by kind', () => {
    const valid = validInput()
    valid.collections = valid.collections!.map((collection) => {
      if (collection.kind === 'sessions') {
        return { ...collection, selector: { since: '2026-01-01T00:00:00Z', session_ids: ['s1'] } }
      }
      if (collection.kind === 'feedback') {
        return { ...collection, selector: { sources: ['human', 'model-review'], review_kinds: ['success', 'reaction'], since: '2026-01-01T00:00:00Z' } }
      }
      return collection
    })
    expect(compileComposition(valid).errors).toEqual([])

    const tags = validInput()
    tags.collections!.find((c) => c.kind === 'sessions')!.selector = { tags: ['x'] }
    expect(compileComposition(tags).errors.some((e) => e.code === 'invalid_selector')).toBe(true)

    const sourceOnSessions = validInput()
    sourceOnSessions.collections!.find((c) => c.kind === 'sessions')!.selector = { sources: ['human'] }
    expect(compileComposition(sourceOnSessions).errors.some((e) => e.code === 'invalid_selector')).toBe(true)

    const badSource = validInput()
    badSource.collections!.find((c) => c.kind === 'feedback')!.selector = { sources: ['bot'] }
    expect(compileComposition(badSource).errors.some((e) => e.code === 'invalid_selector')).toBe(true)

    const knowledgeSelector = validInput()
    knowledgeSelector.collections![0].selector = { session_ids: ['s1'] }
    expect(compileComposition(knowledgeSelector).errors.some((e) => e.code === 'invalid_selector')).toBe(true)

    const badDate = validInput()
    badDate.collections!.find((c) => c.kind === 'feedback')!.selector = { since: 'not-a-date' }
    expect(compileComposition(badDate).errors.some((e) => e.code === 'invalid_selector')).toBe(true)
  })
})
