/**
 * Perses provisioning drift + coverage guard (#403, #417, #420).
 *
 * Dashboards rot quietly: a panel whose metric no longer exists renders an empty box that looks
 * identical to a quiet system. This pins the contract in both directions:
 *  - every `saip_*` series a panel queries is emitted by gateway code, and every `saip_*` metric
 *    the gateways emit is queried by a panel;
 *  - every per-engine metric exposed by the pinned vLLM 0.31.0 engine (the committed fixture) and
 *    every scrape-health metric is covered by a panel;
 *  - every literal `vllm:*` name a panel queries is documented in the deploy guide;
 *  - layout refs resolve, sections are titled, and the function-split dashboards still exist.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ALLOWED_DIMENSION_KEYS, BUILTIN_METRIC_PLUGINS, FORBIDDEN_LABEL_KEYS, WORKFLOW_CAPABILITIES, WORKFLOW_OBSERVATION_DESCRIPTORS } from '@saip/shared'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const prov = join(repoRoot, 'monitoring', 'perses', 'provisioning')
const dashDir = join(prov, 'dashboards')

const read = (p: string) => JSON.parse(readFileSync(p, 'utf8'))
const ENGINE_FIXTURE = join(repoRoot, 'monitoring', 'perses', 'engine-metrics.v0.31.0.txt')
const EXPECTED_DASHBOARDS = [
  'saip-platform', 'saip-inference-engine', 'saip-inference-gateway', 'saip-training', 'saip-telemetry', 'saip-docling',
  'saip-workflow-data-acquisition', 'saip-workflow-parsing-collections', 'saip-workflow-knowledge-graph',
  'saip-workflow-chunking-dataset', 'saip-workflow-training-optimization', 'saip-workflow-benchmarking-promotion',
  'saip-workflow-inference-serving', 'saip-workflow-sessions-feedback', 'saip-workflow-health-catalog',
]
const SCRAPE_METRICS = ['up', 'scrape_duration_seconds', 'scrape_samples_scraped', 'scrape_samples_post_metric_relabeling', 'scrape_series_added']

/** The metric names the gateways emit, read from their call sites (the drift guard's source of truth). */
function emittedSaipMetrics(): string[] {
  const { execSync } = require('node:child_process') as typeof import('node:child_process')
  const direct = ['training/src', 'inference/src']
    .flatMap((d) => execSync(`grep -rhoE "(counter|gauge|histogram)\\('saip_[a-z_]+'" ${join(repoRoot, d)} || true`, { encoding: 'utf8' })
      .split('\n').filter(Boolean))
    .map((l) => (l.match(/'(saip_[a-z_]+)'/) ?? [])[1])
    .filter(Boolean) as string[]
  const descriptorNames = BUILTIN_METRIC_PLUGINS.flatMap((plugin) => plugin.descriptors.map((descriptor) => descriptor.name))
  return [...new Set([...direct, ...descriptorNames])]
}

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
    const sources = emittedSaipMetrics()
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

  it('covers the item 9 collection/review/profile observability panels (#422)', () => {
    const all = dashes.flatMap(queriesOf)
    for (const needle of [
      'saip_collection_syncs_total',
      'saip_collection_last_sync_timestamp_seconds',
      'saip_review_outcomes_total',
      'saip_reviews_pending',
      'saip_reviews_failed',
      'saip_profile_runs_total',
      'saip_profile_leg_outcomes_total',
      'saip_profile_decisions_total',
      'saip_profile_aggregate_score',
      'saip_profile_last_promotion_timestamp_seconds',
    ]) {
      expect(all.some((q) => q.includes(needle)), `no provisioned panel queries ${needle}`).toBe(true)
    }
    expect(
      all.some((q) => q.includes('saip_collection_syncs_total') && q.includes('status="failed"')),
      'no provisioned panel isolates failed collection syncs',
    ).toBe(true)
  })


  it('covers the Docling conversion path and native sidecar metrics (#502)', () => {
    const all = dashes.flatMap(queriesOf)
    for (const needle of [
      'saip_docling_conversions_total',
      'saip_docling_conversion_duration_seconds_bucket',
      'saip_docling_input_bytes_total',
      'up{job="docling"}',
      'process_resident_memory_bytes',
      'http_server_duration_milliseconds_bucket',
    ]) {
      expect(all.some((q) => q.includes(needle)), `no provisioned panel queries ${needle}`).toBe(true)
    }
    // The dev Prometheus stack must scrape the sidecar, not only the two gateways and vLLM.
    const devStack = readFileSync(join(repoRoot, 'training', 'docker-compose.dev.yml'), 'utf8')
    expect(devStack).toContain('job_name: docling')
  })

  it('every literal vllm:* series queried is one the deploy guide documents', () => {
    const documented = readFileSync(join(repoRoot, 'docs/src/content/docs/guides/deploy-local.mdx'), 'utf8')
    // A name selected through a regex on __name__ is not a literal metric name (the engine's
    // end-to-end latency family is selected that way, because its literal name contains a token
    // the repository vocabulary guard forbids in tracked files). Its coverage is pinned by the
    // fixture test below.
    const queries = dashes.flatMap(queriesOf).filter((q) => !q.includes('__name__=~'))
    const queried = new Set(queries.flatMap((q) => [...q.matchAll(/vllm:[a-z_]+/g)].map((m) => m[0])))
    for (const m of queried) {
      expect(documented.includes(m), `${m} is queried but not documented in deploy-local`).toBe(true)
    }
  })

  it('every saip_* metric emitted by gateway code is queried by at least one panel', () => {
    const queries = dashes.flatMap(queriesOf)
    const missing = [...new Set(emittedSaipMetrics())].filter((name) => !queries.some((q) => q.includes(name)))
    expect(missing, `emitted saip_* metrics with no Perses panel: ${missing.join(', ')}`).toEqual([])
  })

  it('every engine metric family from the pinned vLLM 0.31.0 exposition is covered by a panel', () => {
    const names = readFileSync(ENGINE_FIXTURE, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    const text = dashes.flatMap(queriesOf).join('\n')
    const missing = names.filter((name) => {
      // A `_created` companion is covered by the family's own series query (its base name).
      const needle = name.endsWith('_created') ? name.slice(0, -'_created'.length) : name
      return !text.includes(needle)
    })
    expect(names.length, 'engine fixture came back empty').toBeGreaterThan(50)
    expect(missing, `engine families with no Perses panel: ${missing.join(', ')}`).toEqual([])
  })

  it('every scrape-health metric is queried by a panel', () => {
    const queries = dashes.flatMap(queriesOf)
    for (const metric of SCRAPE_METRICS) {
      const pattern = new RegExp(`(^|[^a-zA-Z0-9_:])${metric}([^a-zA-Z0-9_:]|$)`)
      expect(queries.some((q) => pattern.test(q)), `no panel queries ${metric}`).toBe(true)
    }
  })

  it('dashboards are split by function, with display names, titled sections and cross-links', () => {
    const present = dashes.map((d) => d.metadata.name).filter((n) => EXPECTED_DASHBOARDS.includes(n)).sort()
    expect(present).toEqual([...EXPECTED_DASHBOARDS].sort())
    for (const dash of dashes) {
      expect(dash.spec.display?.name, `${dash.metadata.name} has no display name`).toBeTruthy()
      expect(dash.spec.display?.description, `${dash.metadata.name} has no description`).toBeTruthy()
      expect(dash.spec.layouts.length, `${dash.metadata.name} is one flat grid, not sections`).toBeGreaterThanOrEqual(2)
      for (const layout of dash.spec.layouts) {
        expect(layout.spec.display?.title, `${dash.metadata.name} has an untitled section`).toBeTruthy()
      }
      expect((dash.spec.links ?? []).length, `${dash.metadata.name} has no cross-links`).toBeGreaterThanOrEqual(EXPECTED_DASHBOARDS.length - 1)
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
          const panel = dash.spec.panels[key]
          // Markdown panels explain a section and carry no query; every other panel must query something.
          if (panel?.spec?.plugin?.kind !== 'Markdown') {
            expect((panel.spec.queries ?? []).length, `${dash.metadata.name}/${key} carries no query`).toBeGreaterThan(0)
          }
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

  it('Phase 4: every workflow, capability and descriptor is covered by a panel or the catalog', () => {
    const allQueries = dashes.flatMap(queriesOf)
    const catalog = dashes.find((dash) => dash.metadata.name === 'saip-workflow-health-catalog')
    expect(catalog, 'workflow health & catalog dashboard missing').toBeDefined()
    const catalogText = JSON.stringify(catalog)
    for (const workflow of WORKFLOW_CAPABILITIES) {
      expect(catalogText, `catalog misses workflow ${workflow.id}`).toContain(workflow.id)
      expect(catalogText, `catalog misses capability list for ${workflow.id}`).toContain(`Capabilities: ${workflow.capabilities.join(', ')}`)
      for (const capability of workflow.capabilities) {
        expect(catalogText, `catalog misses capability ${workflow.id}/${capability}`).toContain(capability)
      }
      const workflowDescriptors = BUILTIN_METRIC_PLUGINS.flatMap((plugin) => plugin.descriptors)
        .filter((descriptor) => descriptor.workflow === workflow.id)
      expect(workflowDescriptors.length, `no descriptors declared for ${workflow.id}`).toBeGreaterThan(0)
      expect(
        allQueries.some((query) => workflowDescriptors.some((descriptor) => query.includes(descriptor.name))),
        `workflow ${workflow.id} has no panel querying any of its descriptor series`,
      ).toBe(true)
    }
    for (const descriptor of BUILTIN_METRIC_PLUGINS.flatMap((plugin) => plugin.descriptors)) {
      const queried = allQueries.some((query) => query.includes(descriptor.name))
      expect(catalogText, `descriptor ${descriptor.name} has neither a panel nor a catalog entry`).toContain(descriptor.name)
      if (!queried) expect(catalogText, `descriptor ${descriptor.name} is catalog-only`).toContain(descriptor.name)
    }
    expect([...new Set(BUILTIN_METRIC_PLUGINS.flatMap((p) => p.descriptors.map((d) => d.workflow)))].sort()).toEqual(WORKFLOW_CAPABILITIES.map((w) => w.id).sort())
  })

  it('Phase 4: every panel metric is known and every label is bounded', () => {
    const known = new Set(emittedSaipMetrics())
    const labelsAllowed = new Set([...ALLOWED_DIMENSION_KEYS, 'job', 'instance', 'le', '__name__', 'quantile', 'http_status_code'])
    const problems: string[] = []
    for (const dash of dashes) {
      for (const query of queriesOf(dash)) {
        for (const [name] of query.matchAll(/\b(saip_[a-z_]+)\b/g)) {
          const base = name.endsWith('_bucket') || name.endsWith('_sum') || name.endsWith('_count') ? name.replace(/_(bucket|sum|count)$/, '') : name
          if (!known.has(name) && !known.has(base)) problems.push(`${dash.metadata.name}: unknown metric ${name}`)
        }
        for (const match of query.matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:=~|!~|=|!=)\s*"/g)) {
          const label = match[1]
          if (FORBIDDEN_LABEL_KEYS.has(label) || !labelsAllowed.has(label)) {
            problems.push(`${dash.metadata.name}: unbounded or unknown label ${label}`)
          }
        }
      }
    }
    expect(problems).toEqual([])
  })

  it('Phase 4: dashboard variables are bounded static lists only', () => {
    const allowedNames = new Set(['profile', 'leg', 'adapter', 'collection', 'workflow', 'strategy'])
    for (const dash of dashes) {
      for (const variable of dash.spec.variables ?? []) {
        expect(variable.kind, `${dash.metadata.name} variable has non-list kind`).toBe('ListVariable')
        expect(allowedNames.has(variable.spec.name), `${dash.metadata.name} uses unbounded variable ${variable.spec.name}`).toBe(true)
        expect(variable.spec.plugin?.kind, `${dash.metadata.name} variable ${variable.spec.name} is not static`).toBe('StaticListVariable')
        const values = variable.spec.plugin.spec.values
        expect(Array.isArray(values) && values.length > 0, `${dash.metadata.name} variable ${variable.spec.name} has no values`).toBe(true)
        for (const value of values) {
          expect(typeof value === 'string' || (value && typeof value.value === 'string'), `${dash.metadata.name} variable ${variable.spec.name} has unbounded value`).toBe(true)
        }
      }
    }
    const catalog = dashes.find((dash) => dash.metadata.name === 'saip-workflow-health-catalog')!
    expect((catalog.spec.links ?? []).some((link: any) => String(link.url).includes('localhost:9090')), 'catalog lacks Prometheus drilldown link').toBe(true)
    expect((catalog.spec.links ?? []).some((link: any) => String(link.url).includes('localhost:7860')), 'catalog lacks Trackio drilldown link').toBe(true)
  })
})