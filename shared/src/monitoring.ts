/**
 * Pluggable monitoring seam. Gateways emit counters/gauges/histograms through a
 * MetricsService that wraps a MonitoringProvider and NEVER throws — observation
 * is decoupled from operation, so a broken or absent sink can't take down serving
 * or training. NoopMonitoring is the default; a Prometheus exporter plugs in
 * behind the same interface later.
 */

import { Service } from 'cordis'

export type MetricTags = Record<string, string>

export interface MonitoringProvider {
  counter(name: string, tags?: MetricTags, value?: number): void
  gauge(name: string, tags?: MetricTags, value?: number): void
  /** Optional `buckets` set the boundaries for this series on its first observation (seconds by default). */
  histogram(name: string, tags?: MetricTags, value?: number, buckets?: readonly number[]): void
  /**
   * Pull-style exposition (#403). Optional: providers without a scrape surface (the noop) simply
   * omit it and MetricsService.exposition() answers empty. Prometheus is the first provider that
   * has one — the seam was built for exactly this plug-in point.
   */
  collect?(): string
}

/** Inert provider used by default and in tests. */
export class NoopMonitoring implements MonitoringProvider {
  counter(): void {}
  gauge(): void {}
  histogram(): void {}
}

/** Prometheus client default buckets (seconds-oriented); ms-scale series can declare their own later. */
const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]

const metricName = (n: string): string => n.replace(/[^a-zA-Z0-9_:]/g, '_')
const labelName = (n: string): string => n.replace(/[^a-zA-Z0-9_]/g, '_')
/** Exposition escaping: backslash, quote, newline — a raw newline would corrupt the line format. */
const labelValue = (v: string): string => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
const num = (n: number): string => (Number.isInteger(n) ? String(n) : String(Number(n.toPrecision(12))))

interface Sample { labels: Array<[string, string]>; value: number }
interface HistSample { labels: Array<[string, string]>; bounds: number[]; buckets: number[]; sum: number; count: number }

/**
 * In-memory Prometheus exposition (#403). Hand-rolled rather than a client dependency: the surface
 * is three metric kinds and one text format, and a dependency here would ship inside both gateways
 * and every compiled CLI binary for want of a `# TYPE` line.
 *
 * Cardinality is the caller's responsibility (same as any Prometheus client); the gateways emit
 * bounded tag sets (adapter names, route names, statuses), never request-scoped ids.
 */
export class PrometheusMonitoring implements MonitoringProvider {
  private readonly counters = new Map<string, Map<string, Sample>>()
  private readonly gauges = new Map<string, Map<string, Sample>>()
  private readonly histograms = new Map<string, Map<string, HistSample>>()

  private key(tags?: MetricTags): { key: string; labels: Array<[string, string]> } {
    const entries = Object.entries(tags ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return {
      key: entries.map(([k, v]) => `${labelName(k)}=${labelValue(v)}`).join(','),
      labels: entries.map(([k, v]) => [labelName(k), labelValue(v)] as [string, string]),
    }
  }

  private bucketOf<f>(store: Map<string, Map<string, f>>, name: string): Map<string, f> {
    let m = store.get(name)
    if (!m) { m = new Map(); store.set(name, m) }
    return m
  }

  counter(name: string, tags?: MetricTags, value = 1): void {
    const { key, labels } = this.key(tags)
    const m = this.bucketOf(this.counters, name)
    const hit = m.get(key)
    if (hit) hit.value += value
    else m.set(key, { labels, value })
  }

  gauge(name: string, tags?: MetricTags, value = 0): void {
    const { key, labels } = this.key(tags)
    this.bucketOf(this.gauges, name).set(key, { labels, value })
  }

  histogram(name: string, tags?: MetricTags, value = 0, buckets?: readonly number[]): void {
    const { key, labels } = this.key(tags)
    const m = this.bucketOf(this.histograms, name)
    let hit = m.get(key)
    if (!hit) {
      // Bounds are fixed per series on its first observation: a histogram's buckets are part of its
      // identity, so a later call cannot reshape an already-exposed series. Training job durations
      // need minutes/hours (not the seconds default), and HTTP latency needs more headroom than
      // DEFAULT_BUCKETS' 10s ceiling — the caller declares both on first emit.
      const bounds = buckets && buckets.length ? [...buckets].sort((a, b) => a - b) : [...DEFAULT_BUCKETS]
      hit = { labels, bounds, buckets: bounds.map(() => 0), sum: 0, count: 0 }
      m.set(key, hit)
    }
    for (let i = 0; i < hit.bounds.length; i++) if (value <= hit.bounds[i]) hit.buckets[i] += 1
    hit.sum += value
    hit.count += 1
  }

  collect(): string {
    const out: string[] = []
    const labelStr = (labels: Array<[string, string]>) => (labels.length ? `{${labels.map(([k, v]) => `${k}="${v}"`).join(',')}}` : '')
    for (const [name, samples] of this.counters) {
      const n = metricName(name)
      out.push(`# HELP ${n} SAIP counter`, `# TYPE ${n} counter`)
      for (const s of samples.values()) out.push(`${n}${labelStr(s.labels)} ${num(s.value)}`)
    }
    for (const [name, samples] of this.gauges) {
      const n = metricName(name)
      out.push(`# HELP ${n} SAIP gauge`, `# TYPE ${n} gauge`)
      for (const s of samples.values()) out.push(`${n}${labelStr(s.labels)} ${num(s.value)}`)
    }
    for (const [name, samples] of this.histograms) {
      const n = metricName(name)
      out.push(`# HELP ${n} SAIP histogram`, `# TYPE ${n} histogram`)
      for (const s of samples.values()) {
        const base = s.labels.map(([k, v]) => `${k}="${v}"`).join(',')
        const withLe = (le: string) => `{${base ? `${base},` : ''}le="${le}"}`
        for (let i = 0; i < s.bounds.length; i++) {
          out.push(`${n}_bucket${withLe(num(s.bounds[i]))} ${s.buckets[i]}`)
        }
        out.push(`${n}_bucket${withLe('+Inf')} ${s.count}`)
        out.push(`${n}_sum${labelStr(s.labels)} ${num(s.sum)}`)
        out.push(`${n}_count${labelStr(s.labels)} ${s.count}`)
      }
    }
    return out.join('\n')
  }
}

/**
 * Provider selection (#403): opt-in by environment, noop otherwise — AGENTS.md's no-op default
 * stands, and an unrecognized value is NOT a silent prometheus (a typo must not change what a
 * deployment exposes).
 */
export function monitoringProviderFor(env: NodeJS.ProcessEnv = process.env): MonitoringProvider {
  return env.SAIP_MONITORING_PROVIDER === 'prometheus' ? new PrometheusMonitoring() : new NoopMonitoring()
}

declare module 'cordis' {
  interface Context { metrics?: MetricsService }
}

export const METRICS_SERVICE = 'metrics'

/** Safe wrapper: every sink call is guarded so emissions never throw outward. */
export class MetricsService extends Service {
  static readonly provide = METRICS_SERVICE
  private readonly provider: MonitoringProvider

  constructor(ctx: any, config: { provider?: MonitoringProvider } = {}) {
    super(ctx, METRICS_SERVICE)
    this.provider = config.provider ?? new NoopMonitoring()
  }

  /**
   * The provider's pull-style exposition for `GET /metrics` (#403). Empty for providers without a
   * collect surface (noop) and for any collect that throws — the observe-only contract holds in
   * both directions: emissions never throw outward, and a scrape never receives a half-render.
   */
  exposition(): string {
    let out = ''
    this.safe((p) => { out = p.collect?.() ?? '' })
    return out
  }

  private safe(fn: (p: MonitoringProvider) => void) {
    try { fn(this.provider) } catch { /* observe-only: swallow sink failures */ }
  }

  counter(name: string, tags?: MetricTags, value = 1): void { this.safe((p) => p.counter(name, tags, value)) }
  gauge(name: string, tags?: MetricTags, value?: number): void { this.safe((p) => p.gauge(name, tags, value)) }
  histogram(name: string, tags?: MetricTags, value?: number, buckets?: readonly number[]): void { this.safe((p) => p.histogram(name, tags, value, buckets)) }
}
