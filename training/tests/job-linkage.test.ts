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

