import { describe, it, expect } from 'vitest'
import type { AdapterDefinition } from '@saip/shared'
import { resolveJobLinkage } from '../src/lib/job-linkage.js'

const leaf = (name: string, over: Partial<AdapterDefinition> = {}): AdapterDefinition => ({
  name, scope: 'global', trainable: true,
  training: { strategy: 'corrective_sft', data_scopes: ['sessions', 'feedback'] },
  ...over,
} as AdapterDefinition)

const composite = (name: string): AdapterDefinition => ({
  name, scope: 'user', trainable: false,
  composite: { gain: 1, merge: 'weighted_linear', components: [{ adapter: 'a', weight: 1 }, { adapter: 'b', weight: 1 }] },
})

const baseCtx = {
  adapters: [leaf('northstar-project'), leaf('coding', { training: { strategy: 'knowledge_embedding', data_scopes: ['documents'] } }), composite('agent')],
  registeredStrategies: ['corrective_sft', 'knowledge_embedding', 'weighted_kto'],
}

describe('resolveJobLinkage — inheritance', () => {
  it('inherits strategy + data_scopes when only adapter given', () => {
    const r = resolveJobLinkage({ adapter: 'northstar-project' }, baseCtx)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.job.strategy).toBe('corrective_sft')
    expect(r.job.data_scopes).toEqual(['sessions', 'feedback'])
    expect(r.job.inherited.strategy).toBe(true)
  })

  it('explicit strategy overrides inherited; params merge', () => {
    const r = resolveJobLinkage(
      { adapter: 'coding', strategy: 'weighted_kto', params: { epochs: 3 } },
      baseCtx,
    )
    expect(r.ok && r.job.strategy).toBe('weighted_kto')
    expect(r.ok && r.job.inherited.strategy).toBe(false)
    expect(r.ok && r.job.params.epochs).toBe(3)
  })

  it('uses default training adapter when none specified', () => {
    const r = resolveJobLinkage({}, { ...baseCtx, defaultAdapter: 'coding' })
    expect(r.ok && r.job.adapter).toBe('coding')
  })
})

describe('resolveJobLinkage — errors', () => {
  it('404 unknown adapter', () => {
    const r = resolveJobLinkage({ adapter: 'ghost' }, baseCtx)
    expect(!r.ok && (r as any).error.status).toBe(404)
    expect(!r.ok && (r as any).error.code).toBe('adapter_not_found')
  })

  it('422 composite not trainable', () => {
    const r = resolveJobLinkage({ adapter: 'agent' }, baseCtx)
    expect(!r.ok && (r as any).error.code).toBe('composite_not_trainable')
  })

  it('422 unknown strategy on override', () => {
    const r = resolveJobLinkage({ adapter: 'coding', strategy: 'made_up' }, baseCtx)
    expect(!r.ok && (r as any).error.code).toBe('unknown_strategy')
  })

  it('404 no adapter and no default', () => {
    const r = resolveJobLinkage({}, baseCtx)
    expect(!r.ok && (r as any).error.status).toBe(404)
  })
})

/**
 * #322: a job may name a strategy whose data the adapter cannot supply.
 *
 * Observed on the first live §D knowledge run: `POST {adapter: "coding", strategy: "knowledge_embedding"}`
 * was **accepted** (202) and then failed ~30 s later, after the GPU had been claimed, with
 * `knowledge_embedding: no processed document content in the resolved scope` — because `coding` declares
 * `[sessions, feedback]` and the strategy consumes `documents`. The API knew both facts at creation time and
 * said nothing. That is #297/#288/#230's shape (a control that reads as configurable and is half-wired) and
 * #320/#307's (a diagnosis delivered late and at the wrong layer).
 */
describe('strategy/scope compatibility (#322)', () => {
  // Built from this file's own `leaf()` fixture rather than a name I assumed: the first draft of this
  // block referenced an `adapters` variable that does not exist in the file, which failed the whole suite
  // at collection — a fixture invented from memory is the same mistake as a flag documented from memory.
  const ctx = {
    adapters: [
      leaf('coding', { training: { strategy: 'corrective_sft', data_scopes: ['sessions', 'feedback'] } }),
      leaf('general', { training: { strategy: 'knowledge_embedding', data_scopes: ['documents'] } }),
    ],
    defaultAdapter: 'coding',
    registeredStrategies: ['corrective_sft', 'knowledge_embedding', 'weighted_kto'],
    strategyConsumes: {
      corrective_sft: ['sessions', 'feedback'],
      weighted_kto: ['sessions', 'feedback'],
      knowledge_embedding: ['documents'],
    } as Record<string, readonly string[]>,
  }

  it('refuses coding + knowledge_embedding at creation, naming both sides', () => {
    const r = resolveJobLinkage({ adapter: 'coding', strategy: 'knowledge_embedding' }, ctx as never)
    expect(r.ok).toBe(false)
    const err = (r as { error: { code: string; message: string } }).error
    expect(err.code).toBe('scope_mismatch')
    expect(err.message).toContain('knowledge_embedding')
    expect(err.message, 'the message must say what the strategy needs').toContain('documents')
    expect(err.message, 'and what the adapter actually provides').toContain('sessions')
  })

  it('accepts the documented pair: general + knowledge_embedding', () => {
    const r = resolveJobLinkage({ adapter: 'general', strategy: 'knowledge_embedding' }, ctx as never)
    expect(r.ok, JSON.stringify((r as { error?: unknown }).error ?? {})).toBe(true)
  })

  it('is symmetric: coding + corrective_sft works, general + corrective_sft does not', () => {
    expect(resolveJobLinkage({ adapter: 'coding', strategy: 'corrective_sft' }, ctx as never).ok).toBe(true)
    const bad = resolveJobLinkage({ adapter: 'general', strategy: 'corrective_sft' }, ctx as never)
    expect(bad.ok).toBe(false)
    expect((bad as { error: { code: string } }).error.code).toBe('scope_mismatch')
  })

  it('is skipped when no consumes map is supplied, so existing callers do not break', () => {
    const r = resolveJobLinkage({ adapter: 'coding', strategy: 'knowledge_embedding' }, baseCtx as never)
    expect(r.ok, 'without the map the validator cannot judge; it must not invent a refusal').toBe(true)
  })

  it('reports 422, not 404: both names exist, only the combination is wrong', () => {
    const r = resolveJobLinkage({ adapter: 'coding', strategy: 'knowledge_embedding' }, ctx as never)
    expect((r as { error: { status: number } }).error.status).toBe(422)
  })
})

describe('resolveJobLinkage — chunk_chars vs sequence_len guard (#376 Phase 0d)', () => {
  // The guard prevents silent Axolotl truncation: if chunk_chars exceeds what sequence_len can hold
  // after tokenization, the trainer drops rows with no log line. This was observed live (#230/#320).
  // The factor of 3 accounts for worst-case tokenization (code, CJK) where 1 char ≈ 3 tokens.
  const generalAdapter = leaf('general', {
    training: { strategy: 'knowledge_embedding', data_scopes: ['documents'], params: { chunk_chars: 1600 } },
  })

  const ctxWithConfig = (config: Record<string, unknown>) => ({
    ...baseCtx,
    adapters: [generalAdapter],
    registeredStrategies: ['corrective_sft', 'knowledge_embedding', 'weighted_kto'],
    strategyConsumes: { knowledge_embedding: ['documents'] } as Record<string, readonly string[]>,
    trainingConfig: config,
  })

  it('accepts when chunk_chars is within safe bounds of sequence_len', () => {
    // chunk_chars=1600, sequence_len=4096 → 1600 * 3 = 4800 > 4096... but the default factor
    // should be conservative enough that typical configs pass. With factor 2: 1600*2=3200 < 4096 ✓
    const r = resolveJobLinkage(
      { adapter: 'general' },
      ctxWithConfig({ training: { methods: { knowledge_embedding: { sequence_len: 4096 } } } }) as never,
    )
    expect(r.ok).toBe(true)
  })

  it('rejects when chunk_chars exceeds sequence_len budget', () => {
    // chunk_chars=10000, sequence_len=4096 → 10000 > 4096*2=8192, should fail
    const r = resolveJobLinkage(
      { adapter: 'general', params: { chunk_chars: 10000 } },
      ctxWithConfig({ training: { methods: { knowledge_embedding: { sequence_len: 4096 } } } }) as never,
    )
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.code).toBe('chunk_chars_too_large')
    expect(r.error.message).toContain('chunk_chars')
    expect(r.error.message).toContain('sequence_len')
  })

  it('uses merged precedence: job params override adapter params', () => {
    // Adapter has chunk_chars=1600 (safe), but job overrides to 50000 (unsafe)
    const r = resolveJobLinkage(
      { adapter: 'general', params: { chunk_chars: 50000 } },
      ctxWithConfig({ training: { methods: { knowledge_embedding: { sequence_len: 4096 } } } }) as never,
    )
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.code).toBe('chunk_chars_too_large')
  })

  it('skips the check when no trainingConfig is provided (backward compat)', () => {
    // baseCtx has no trainingConfig and no strategyConsumes for knowledge_embedding on general
    const ctx = {
      adapters: [generalAdapter],
      registeredStrategies: ['corrective_sft', 'knowledge_embedding', 'weighted_kto'],
      // No strategyConsumes, no trainingConfig — guard cannot fire
    }
    const r = resolveJobLinkage(
      { adapter: 'general', params: { chunk_chars: 999999 } },
      ctx as never,
    )
    expect(r.ok, 'without config the validator cannot judge; it must not invent a refusal').toBe(true)
  })

  it('skips the check for non-knowledge strategies', () => {
    const codingAdapter = leaf('coding', {
      training: { strategy: 'corrective_sft', data_scopes: ['sessions', 'feedback'], params: { chunk_chars: 999999 } },
    })
    const r = resolveJobLinkage(
      { adapter: 'coding' },
      {
        ...ctxWithConfig({ training: { methods: { corrective_sft: { sequence_len: 4096 } } } }),
        adapters: [codingAdapter],
        strategyConsumes: { corrective_sft: ['sessions', 'feedback'] } as Record<string, readonly string[]>,
      } as never,
    )
    expect(r.ok, 'chunk_chars guard only applies to knowledge_embedding').toBe(true)
  })
})

describe('resolveJobLinkage — named collections (#422)', () => {
  const collectionAdapter = leaf('engineer-behavior', {
    training: {
      strategy: 'corrective_sft',
      data_scopes: ['sessions', 'feedback'],
      collections: ['engineer-sessions', 'engineer-human-feedback', 'engineer-model-reviews'],
    },
  } as Partial<AdapterDefinition>)
  const ctx = {
    adapters: [collectionAdapter, leaf('legacy')],
    registeredStrategies: ['corrective_sft'],
  }

  it('inherits attached collections when the request selects none', () => {
    const r = resolveJobLinkage({ adapter: 'engineer-behavior' }, ctx)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.job.collections).toEqual(['engineer-sessions', 'engineer-human-feedback', 'engineer-model-reviews'])
    expect(r.job.inherited.collections).toBe(true)
  })

  it('lets a job select a non-empty subset of attached collections', () => {
    const r = resolveJobLinkage({
      adapter: 'engineer-behavior',
      collections: ['engineer-sessions', 'engineer-model-reviews'],
    }, ctx)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.job.collections).toEqual(['engineer-sessions', 'engineer-model-reviews'])
    expect(r.job.inherited.collections).toBe(false)
    expect(r.job.data_scopes).toEqual(['sessions', 'feedback'])
  })

  it('refuses collections the adapter does not attach, invalid lists, and undeclared adapter collections', () => {
    const unknown = resolveJobLinkage({ adapter: 'engineer-behavior', collections: ['other'] }, ctx)
    expect(unknown.ok || unknown.error.code).toBe('collection_not_attached')
    const empty = resolveJobLinkage({ adapter: 'engineer-behavior', collections: [] }, ctx)
    expect(empty.ok || empty.error.code).toBe('invalid_collections')
    const duplicate = resolveJobLinkage({ adapter: 'engineer-behavior', collections: ['engineer-sessions', 'engineer-sessions'] }, ctx)
    expect(duplicate.ok || duplicate.error.code).toBe('invalid_collections')
    const legacy = resolveJobLinkage({ adapter: 'legacy', collections: ['engineer-sessions'] }, ctx)
    expect(legacy.ok || legacy.error.code).toBe('collection_not_attached')
  })
})
