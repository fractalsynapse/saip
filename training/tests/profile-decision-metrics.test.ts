import { describe, it, expect } from 'vitest'
import { observeProfileDecision } from '../src/lib/lifecycle-metrics.js'
import type { MonitoringProvider } from '@saip/shared'

class Sink implements MonitoringProvider {
  counters: Array<{ name: string; tags: Record<string, string> }> = []
  gauges: Array<{ name: string; tags: Record<string, string>; value: number }> = []
  counter(name: string, tags: Record<string, string> = {}) { this.counters.push({ name, tags }) }
  gauge(name: string, tags: Record<string, string> = {}, value = 0) { this.gauges.push({ name, tags, value }) }
  histogram() {}
}

describe('profile gate metrics (#422)', () => {
  it('records committed decisions, paired aggregates and the promotion timestamp', () => {
    const sink = new Sink()
    observeProfileDecision(sink, {
      profile: 'engineer',
      decision: { decision: 'committed', candidate: { aggregate: 0.82 }, incumbent: { aggregate: 0.75 } },
    })
    expect(sink.counters).toContainEqual({ name: 'saip_profile_decisions_total', tags: { profile: 'engineer', verdict: 'committed' } })
    expect(sink.gauges).toContainEqual({ name: 'saip_profile_aggregate_score', tags: { profile: 'engineer', side: 'candidate' }, value: 0.82 })
    expect(sink.gauges).toContainEqual({ name: 'saip_profile_aggregate_score', tags: { profile: 'engineer', side: 'incumbent' }, value: 0.75 })
    expect(sink.gauges.some((entry) => entry.name === 'saip_profile_last_promotion_timestamp_seconds'
      && entry.tags.profile === 'engineer' && entry.value > 0)).toBe(true)
  })

  it('records deferred verdicts without claiming a promotion', () => {
    const sink = new Sink()
    observeProfileDecision(sink, {
      profile: 'engineer',
      decision: { decision: 'deferred', candidate: { aggregate: 0.74 }, incumbent: { aggregate: 0.75 } },
    })
    expect(sink.counters).toContainEqual({ name: 'saip_profile_decisions_total', tags: { profile: 'engineer', verdict: 'deferred' } })
    expect(sink.gauges.some((entry) => entry.name === 'saip_profile_last_promotion_timestamp_seconds')).toBe(false)
  })

  it('handles unmeasured decisions with no aggregate', () => {
    const sink = new Sink()
    observeProfileDecision(sink, { profile: 'engineer', decision: { decision: 'unmeasured', candidate: {}, incumbent: null } })
    expect(sink.counters).toContainEqual({ name: 'saip_profile_decisions_total', tags: { profile: 'engineer', verdict: 'unmeasured' } })
    expect(sink.gauges.filter((entry) => entry.name === 'saip_profile_aggregate_score')).toEqual([])
  })
})
