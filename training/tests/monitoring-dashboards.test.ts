/**
 * Perses provisioning drift guard (#403 phase 3).
 *
 * Dashboards rot quietly: a panel whose metric no longer exists renders an empty box that looks
 * identical to a quiet system. This pins the contract from the dashboard side — every `saip_*`
 * series a provisioned panel queries must be emitted somewhere in the gateway sources, every
 * `vllm:*` series must be one the deploy guide documents, every layout `$ref` must resolve to a
 * panel that exists, and the datasource must point at the stack Prometheus as the default.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const prov = join(repoRoot, 'monitoring', 'perses', 'provisioning')
const dashDir = join(prov, 'dashboards')

const read = (p: string) => JSON.parse(readFileSync(p, 'utf8'))

function queriesOf(dash: any): string[] {
  const out: string[] = []
  const walk = (node: any) => {
    if (!node || typeof node !== 'object') return
    if (node.kind === 'PrometheusTimeSeriesQuery' && typeof node.spec?.query === 'string') out.push(node.spec.query)
    for (const v of Object.values(node)) walk(v)
  }
  walk(dash.spec?.panels ?? {})
  return out
}

describe('provisioned dashboards reference only real series (#403)', () => {
  const dashes = readdirSync(dashDir).filter((f) => f.endsWith('.json')).map((f) => read(join(dashDir, f)))
  expect(dashes.length, 'no provisioned dashboards found').toBeGreaterThan(0)

  it('every saip_* series queried is emitted by gateway code', () => {
    const sources = ['training/src', 'inference/src']
      .flatMap((d) => {
        const { execSync } = require('node:child_process') as typeof import('node:child_process')
        return execSync(`grep -rhoE "(counter|gauge|histogram)\\('saip_[a-z_]+'" ${join(repoRoot, d)} || true`, { encoding: 'utf8' })
          .split('\n').filter(Boolean)
      })
      .map((l) => (l.match(/'(saip_[a-z_]+)'/) ?? [])[1])
      .filter(Boolean) as string[]
    const emitted = new Set(sources)
    const queried = new Set(dashes.flatMap(queriesOf).flatMap((q) => [...q.matchAll(/saip_[a-z_]+/g)].map((m) => m[0])))
    // Prometheus exposes a histogram's emitted base name as _bucket/_sum/_count series. A panel
    // querying a histogram legitimately names the derived series; accept it only when the base the
    // gateways emit exists (a typo in either half is still an orphan).
    const baseOf = (q: string): string => {
      for (const suffix of ['_bucket', '_sum', '_count']) {
        if (q.endsWith(suffix) && emitted.has(q.slice(0, -suffix.length))) return q.slice(0, -suffix.length)
      }
      return q
    }
    const orphans = [...queried].filter((q) => !emitted.has(q) && !emitted.has(baseOf(q)))
    expect(orphans, `dashboard queries series nothing emits: ${orphans.join(', ')}`).toEqual([])
    expect(sources.length, 'emission inventory came back empty — grep broke, not the dashboards').toBeGreaterThan(0)
  })

  it('pins the lifecycle/duration/fidelity and HTTP panels to their emitted series (#417)', () => {
    const all = dashes.flatMap(queriesOf)
    for (const needle of [
      'saip_learning_jobs_total',
      'saip_learning_job_duration_seconds_bucket',
      'saip_learning_fidelity',
      'saip_http_request_duration_seconds_bucket',
      'saip_http_request_duration_seconds_count',
      'saip_http_errors_total',
    ]) {
      expect(all.some((q) => q.includes(needle)), `no provisioned panel queries ${needle}`).toBe(true)
    }
  })

  it('every vllm:* series queried is one the deploy guide documents', () => {
    const documented = readFileSync(join(repoRoot, 'docs/src/content/docs/guides/deploy-local.mdx'), 'utf8')
    const queried = new Set(dashes.flatMap(queriesOf).flatMap((q) => [...q.matchAll(/vllm:[a-z_]+/g)].map((m) => m[0])))
    for (const m of queried) {
      expect(documented.includes(m), `${m} is queried but not documented in deploy-local`).toBe(true)
    }
  })

  it('layout refs resolve to existing panels, and panels carry queries', () => {
    for (const dash of dashes) {
      const keys = new Set(Object.keys(dash.spec.panels))
      for (const layout of dash.spec.layouts) {
        for (const item of layout.spec.items) {
          const ref = item.content?.$ref as string
          const key = ref.split('/').pop()
          expect(keys.has(key), `${dash.metadata.name}: layout refs missing panel ${key}`).toBe(true)
          expect((dash.spec.panels[key].spec.queries ?? []).length).toBeGreaterThan(0)
        }
      }
    }
  })

  it('the datasource is the stack Prometheus and the default', () => {
    const dsDir = join(prov, 'globaldatasources')
    const dss = readdirSync(dsDir).map((f) => read(join(dsDir, f)))
    const def = dss.filter((d) => d.spec.default)
    expect(def.length, 'exactly one default datasource').toBe(1)
    expect(def[0].spec.plugin.kind).toBe('PrometheusDatasource')
    expect(def[0].spec.plugin.spec.proxy.spec.url).toBe('http://prometheus:9090')
  })

  it('every dashboard names a project that provisioning creates', () => {
    const projects = new Set(readdirSync(join(prov, 'projects')).map((f) => read(join(prov, 'projects', f)).metadata.name))
    for (const dash of dashes) {
      expect(projects.has(dash.metadata.project), `dashboard ${dash.metadata.name} names unknown project ${dash.metadata.project}`).toBe(true)
    }
  })
})
