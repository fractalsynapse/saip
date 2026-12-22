/**
 * Prometheus provider behind the MonitoringProvider seam (#403, monitoring phase 1).
 *
 * The seam shipped provider-free in the October foundations round: MetricsService swallows every
 * sink error and NoopMonitoring is the default, so observation can never take down serving or
 * training. These tests pin the PROMETHEUS half of that contract — exposition format, label
 * escaping, histogram semantics, and the rule that a provider failure still cannot escape the
 * service — because a metrics endpoint that lies about format or throws into a request handler
 * would break scrapers and the observe-only guarantee at once.
 */
import { describe, it, expect } from 'vitest'
import { Context } from 'cordis'
import { PrometheusMonitoring, MetricsService, NoopMonitoring, monitoringProviderFor } from '../src/monitoring.js'

describe('PrometheusMonitoring — exposition format', () => {
  it('counters accumulate per label set and render TYPE counter', () => {
    const p = new PrometheusMonitoring()
    p.counter('chat_requests', { adapter: 'ml-engineer' })
    p.counter('chat_requests', { adapter: 'ml-engineer' }, 2)
    p.counter('chat_requests', { adapter: 'general' })
    const out = p.collect()
    expect(out).toContain('# TYPE chat_requests counter')
    expect(out).toMatch(/chat_requests\{adapter="ml-engineer"\} 3/)
    expect(out).toMatch(/chat_requests\{adapter="general"\} 1/)
  })

  it('gauges set, not accumulate', () => {
    const p = new PrometheusMonitoring()
    p.gauge('jobs_running', {}, 4)
    p.gauge('jobs_running', {}, 2)
    expect(p.collect()).toMatch(/jobs_running 2/)
  })

  it('untagged samples render without braces', () => {
    const p = new PrometheusMonitoring()
    p.counter('saip_learning_jobs_queued_total')
    expect(p.collect()).toMatch(/^saip_learning_jobs_queued_total 1$/m)
  })

  it('a histogram may declare its own buckets on the first observation (job durations are minutes, not seconds)', () => {
    const p = new PrometheusMonitoring()
    p.histogram('job_seconds', { state: 'succeeded' }, 42, [1, 10, 60, 300, 3600])
    p.histogram('job_seconds', { state: 'succeeded' }, 7, [1, 10, 60, 300, 3600])
    const out = p.collect()
    expect(out).toMatch(/job_seconds_bucket\{state="succeeded",le="10"\} 1/)
    expect(out).toMatch(/job_seconds_bucket\{state="succeeded",le="60"\} 2/)
    expect(out).not.toContain('job_seconds_bucket{state="succeeded",le="0.005"}')
  })

  it('histograms expose cumulative buckets, +Inf, _sum and _count', () => {
    const p = new PrometheusMonitoring()
    p.histogram('request_seconds', { route: '/v1/chat' }, 0.03)
    p.histogram('request_seconds', { route: '/v1/chat' }, 7)
    const out = p.collect()
    expect(out).toContain('# TYPE request_seconds histogram')
    // 0.03 lands in the 0.05 bucket and everything above; cumulative from there
    expect(out).toMatch(/request_seconds_bucket\{route="\/v1\/chat",le="0.05"\} 1/)
    expect(out).toMatch(/request_seconds_bucket\{route="\/v1\/chat",le="\+Inf"\} 2/)
    expect(out).toMatch(/request_seconds_bucket\{route="\/v1\/chat",le="0.01"\} 0/)
    expect(out).toMatch(/request_seconds_sum\{route="\/v1\/chat"\} 7.03/)
    expect(out).toMatch(/request_seconds_count\{route="\/v1\/chat"\} 2/)
  })

  it('label values are escaped (quotes, backslash, newline) and names sanitized', () => {
    const p = new PrometheusMonitoring()
    p.counter('weird_metric', { 'tag name': 'a"b\\c\nd', 'ok': 'v' })
    const out = p.collect()
    expect(out).toContain('tag_name')
    expect(out).toContain('a\\"b\\\\c\\nd')
    // a raw newline inside a label value would corrupt the exposition line-wise
    expect(out.split('\n').some((l) => l.startsWith('weird_metric{') && l.includes('a"b\\c\nd'))).toBe(false)
  })

  it('metric names are sanitized to the Prometheus grammar', () => {
    const p = new PrometheusMonitoring()
    p.counter('not-a.valid!name')
    expect(p.collect()).toMatch(/^not_a_valid_name 1$/m)
  })

  it('collect is stable across calls and empty before any emission', () => {
    const p = new PrometheusMonitoring()
    expect(p.collect()).toBe('')
    p.counter('x')
    expect(p.collect()).toBe(p.collect())
  })
})

describe('provider selection and the never-throw contract', () => {
  it('monitoringProviderFor: noop by default, prometheus on opt-in', () => {
    expect(monitoringProviderFor({})).toBeInstanceOf(NoopMonitoring)
    expect(monitoringProviderFor({ SAIP_MONITORING_PROVIDER: 'prometheus' })).toBeInstanceOf(PrometheusMonitoring)
    // an unknown value is not a silent prometheus: the default stands
    expect(monitoringProviderFor({ SAIP_MONITORING_PROVIDER: 'datadog' })).toBeInstanceOf(NoopMonitoring)
  })

  it('MetricsService.exposition returns the provider render', () => {
    const svc = new MetricsService(new Context({}) as any, { provider: new PrometheusMonitoring() })
    svc.counter('from_service', { via: 'test' })
    expect(svc.exposition()).toMatch(/from_service\{via="test"\} 1/)
  })

  it('noop provider exposes an empty exposition, not an error', () => {
    const svc = new MetricsService(new Context({}) as any, {})
    svc.counter('ignored')
    expect(svc.exposition()).toBe('')
  })

  it('a throwing provider can neither escape emissions nor the exposition', () => {
    const boom = {
      counter() { throw new Error('sink down') },
      gauge() { throw new Error('sink down') },
      histogram() { throw new Error('sink down') },
      collect() { throw new Error('sink down') },
    }
    const svc = new MetricsService(new Context({}) as any, { provider: boom as any })
    expect(() => svc.counter('x')).not.toThrow()
    expect(() => svc.gauge('x', {}, 1)).not.toThrow()
    expect(() => svc.histogram('x', {}, 1)).not.toThrow()
    expect(svc.exposition()).toBe('')
  })
})
