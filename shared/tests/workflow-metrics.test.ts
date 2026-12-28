/** Workflow metric plugin kernel (#581 Phase 1). */
import { describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import { MemoryStorage } from '../src/storage.js'
import { MetricsService, PrometheusMonitoring } from '../src/monitoring.js'
import {
  MetricPluginError, ObservationLedger, WorkflowMetricsService, validateMetricDescriptor,
  validateWorkflowObservation, type WorkflowMetricPlugin, type WorkflowObservation,
} from '../src/metrics/index.js'

async function boot(ledger?: ObservationLedger) {
  const ctx = new Context()
  await ctx.plugin(MetricsService, { provider: new PrometheusMonitoring() })
  await ctx.plugin(WorkflowMetricsService, { metrics: (ctx as any).metrics, ...(ledger ? { ledger } : {}) })
  return { ctx, hub: (ctx as any).workflowMetrics as WorkflowMetricsService, metrics: (ctx as any).metrics as MetricsService }
}

const observation = (over: Partial<WorkflowObservation> = {}): WorkflowObservation => ({
  workflow: 'training', stage: 'step', outcome: 'succeeded', source: 'training',
  dimensions: { state: 'running' }, measures: { units: 3 }, ...over,
})

const unitsPlugin: WorkflowMetricPlugin = {
  id: 'training-units',
  workflows: ['training'],
  descriptors: [{
    name: 'saip_training_units_total', kind: 'counter', workflow: 'training',
    description: 'training units', labels: ['state'],
  }],
  install(api) {
    api.onObservation((obs) => {
      api.emitMetric('saip_training_units_total', { state: obs.dimensions?.state ?? 'unknown' }, obs.measures.units)
    })
    api.registerReconciler('ready', (reconcilerApi) => {
      reconcilerApi.emitMetric('saip_training_units_total', { state: 'reconciled' }, 1)
    })
  },
}

describe('workflow metric plugin kernel (#581)', () => {
  it('registers descriptors, dispatches observations, and emits through the existing provider', async () => {
    const { hub, metrics } = await boot()
    await hub.installBuiltins([unitsPlugin])
    expect(hub.descriptor('saip_training_units_total')).toMatchObject({ kind: 'counter', workflow: 'training' })
    expect(hub.descriptorList().some((d) => d.name === 'saip_learning_jobs_total')).toBe(true)
    await hub.observe(observation())
    expect(metrics.exposition()).toContain('saip_training_units_total{state="running"} 3')
    expect(metrics.exposition()).toContain('saip_metrics_observations_total{plugin="training-units",workflow="training"} 1')
  })

  it('runs reconcilers and counts their outcomes', async () => {
    const { hub, metrics } = await boot()
    await hub.installBuiltins([unitsPlugin])
    await hub.reconcile()
    expect(metrics.exposition()).toContain('saip_training_units_total{state="reconciled"} 1')
    expect(metrics.exposition()).toContain('saip_metrics_reconcile_runs_total{plugin="training-units",status="succeeded"} 1')
  })

  it('rejects duplicate descriptors and high-cardinality labels before installation', async () => {
    const { hub } = await boot()
    await hub.installBuiltins([unitsPlugin])
    const duplicate: WorkflowMetricPlugin = {
      id: 'duplicate', workflows: ['training'],
      descriptors: [{ name: 'saip_training_units_total', kind: 'counter', workflow: 'training', description: 'dup', labels: ['state'] }],
      install() {},
    }
    await expect(hub.registerPlugin(duplicate)).rejects.toMatchObject({ code: 'duplicate_descriptor' })
    expect(() => validateMetricDescriptor({
      name: 'saip_training_bad_total', kind: 'counter', workflow: 'training', description: 'bad', labels: ['job_id'],
    })).toThrowError(expect.objectContaining({ code: 'invalid_label' }))
    expect(() => validateMetricDescriptor({
      name: 'saip_training_bad', kind: 'counter', workflow: 'training', description: 'bad',
    })).toThrowError(expect.objectContaining({ code: 'invalid_descriptor' }))
  })

  it('isolates handler failures and invalid observations without throwing into the workflow', async () => {
    const { hub, metrics } = await boot()
    const bad: WorkflowMetricPlugin = {
      id: 'bad-plugin', workflows: ['training'],
      descriptors: [{ name: 'saip_training_never_total', kind: 'counter', workflow: 'training', description: 'never' }],
      install(api) {
        api.onObservation(() => { throw new Error('handler exploded') })
      },
    }
    await hub.installBuiltins([unitsPlugin, bad])
    await expect(hub.observe(observation())).resolves.toBeUndefined()
    await expect(hub.observe(observation({ dimensions: { job_id: 'train-1' } }))).resolves.toBeUndefined()
    expect(metrics.exposition()).toContain('saip_metrics_plugin_errors_total{plugin="bad-plugin",reason="observation_handler"} 1')
    expect(metrics.exposition()).toContain('saip_metrics_invalid_observations_total{reason="invalid_label",workflow="training"} 1')
    expect(() => validateWorkflowObservation(observation({ measures: { units: Number.NaN } }))).toThrowError(MetricPluginError)
  })

  it('rolls back a plugin whose install throws', async () => {
    const { hub, metrics } = await boot()
    const broken: WorkflowMetricPlugin = {
      id: 'broken', workflows: ['training'],
      descriptors: [{ name: 'saip_training_broken_total', kind: 'counter', workflow: 'training', description: 'broken' }],
      install(api) {
        api.registerDescriptor({ name: 'saip_training_extra_total', kind: 'counter', workflow: 'training', description: 'extra' })
        throw new Error('boom')
      },
    }
    await expect(hub.registerPlugin(broken)).rejects.toMatchObject({ code: 'invalid_plugin' })
    expect(hub.descriptor('saip_training_broken_total')).toBeUndefined()
    expect(hub.descriptor('saip_training_extra_total')).toBeUndefined()
    expect(metrics.exposition()).toContain('saip_metrics_plugin_errors_total{plugin="broken",reason="install_failed"} 1')
  })

  it('persists observations to the durable ledger and flushes batches', async () => {
    const storage = new MemoryStorage()
    const ledger = new ObservationLedger({ storage, batchSize: 2, now: () => new Date('2026-12-28T14:00:00Z') })
    const { hub } = await boot(ledger)
    await hub.installBuiltins([unitsPlugin])
    await hub.observe(observation({ stage: 'first' }))
    expect(ledger.pendingCount).toBe(1)
    await hub.observe(observation({ stage: 'second' }))
    expect(ledger.pendingCount).toBe(0)
    const keys = await storage.list('metrics/observations/')
    expect(keys.length).toBe(1)
    expect(keys[0]).toMatch(/metrics\/observations\/2026-12-28\/training\//)
    const rows = await ledger.read(keys[0])
    expect(rows.map((r) => r.stage)).toEqual(['first', 'second'])
  })

  it('built-in workflow descriptors emit from observation measures with bounded labels', async () => {
    const { hub, metrics } = await boot()
    await hub.installBuiltins()
    await hub.observe({
      workflow: 'training', stage: 'job.completed', source: 'training', outcome: 'succeeded',
      dimensions: { strategy: 'knowledge_embedding', state: 'completed' },
      measures: { jobs: 1, duration_seconds: 2.5 },
    })
    const exposition = metrics.exposition()
    expect(exposition).toContain('saip_training_jobs_total{state="completed",strategy="knowledge_embedding"} 1')
    expect(exposition).toContain('saip_training_duration_seconds_count{outcome="succeeded",strategy="knowledge_embedding"} 1')
  })

  it('a reconciler can emit the built-in Optuna trial-state descriptors', async () => {
    const { hub, metrics } = await boot()
    await hub.installBuiltins()
    await hub.registerPlugin({
      id: 'optuna-reconciler-test', workflows: ['hyperparameter-tuning'], descriptors: [],
      install(api) {
        api.registerReconciler('trial-state', async () => {
          api.emitMetric('saip_optuna_best_trial_value', { study: 'study-x' }, 0.42)
          api.emitMetric('saip_optuna_latest_trial_state', { study: 'study-x', state: 'PRUNED' }, 1)
          api.emitMetric('saip_optuna_running_trials', { study: 'study-x' }, 0)
        })
      },
    })
    await hub.reconcile()
    const exposition = metrics.exposition()
    expect(exposition).toContain('saip_optuna_best_trial_value{study="study-x"} 0.42')
    expect(exposition).toContain('saip_optuna_latest_trial_state{state="PRUNED",study="study-x"} 1')
    expect(exposition).toContain('saip_optuna_running_trials{study="study-x"} 0')
  })
})
