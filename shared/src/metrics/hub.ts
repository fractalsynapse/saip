/**
 * Workflow metrics hub (#581).
 *
 * A Cordis service that owns the metric-plugin registry, validates descriptors and observations,
 * dispatches typed observations to isolated plugin handlers, and records every observation in the
 * optional durable ledger. The existing MetricsService/MonitoringProvider remains the transport to
 * Prometheus; plugin or sink failures are counted and never thrown back into a workflow.
 */
import { Service } from 'cordis'
import type { MetricsService } from '../monitoring.js'
import {
  MetricPluginError, validateMetricDescriptor, validateMetricLabels, validateWorkflowObservation,
  type MetricDescriptor, type WorkflowMetricPlugin, type WorkflowMetricPluginApi, type WorkflowId, type WorkflowObservation,
} from './contracts.js'
import type { ObservationLedger } from './ledger.js'
import { BUILTIN_METRIC_PLUGINS } from './plugins/legacy.js'

interface RegisteredPlugin {
  id: string
  workflows: Set<WorkflowId>
  descriptors: Set<string>
  handlers: Array<(observation: WorkflowObservation) => void | Promise<void>>
  api: WorkflowMetricPluginApi
}

interface ReconcilerEntry {
  pluginId: string
  id: string
  handler: (api: WorkflowMetricPluginApi) => void | Promise<void>
  api: WorkflowMetricPluginApi
}

export interface WorkflowMetricsServiceConfig {
  metrics?: MetricsService
  ledger?: ObservationLedger
  plugins?: readonly WorkflowMetricPlugin[]
  /** Optional logger for startup diagnostics; failures already surface through health metrics. */
  logger?: { warn?(message: string): void }
}

export class WorkflowMetricsService extends Service {
  static readonly provide = 'workflowMetrics'
  private readonly metrics?: MetricsService
  private readonly ledger?: ObservationLedger
  private readonly logger?: { warn?(message: string): void }
  private readonly descriptors = new Map<string, { descriptor: MetricDescriptor; pluginId: string }>()
  private readonly plugins = new Map<string, RegisteredPlugin>()
  private readonly reconcilers: ReconcilerEntry[] = []
  private timer?: NodeJS.Timeout

  constructor(ctx: any, config: WorkflowMetricsServiceConfig = {}) {
    super(ctx, 'workflowMetrics')
    this.metrics = config.metrics
    this.ledger = config.ledger
    this.logger = config.logger
  }

  /** Install built-in plugins plus any configured extensions. Returns plugin ids installed. */
  async installBuiltins(extra: readonly WorkflowMetricPlugin[] = []): Promise<string[]> {
    const installed: string[] = []
    for (const plugin of [...BUILTIN_METRIC_PLUGINS, ...extra]) {
      await this.registerPlugin(plugin)
      installed.push(plugin.id)
    }
    return installed
  }

  /**
   * Validate and install one plugin. Descriptor names are global and immutable; an install error
   * rolls back the plugin's registrations and throws so startup/extension validation is explicit.
   */
  async registerPlugin(plugin: WorkflowMetricPlugin): Promise<void> {
    if (!plugin || typeof plugin.id !== 'string' || plugin.id.trim() === '' || typeof plugin.install !== 'function') {
      this.health('error', 'invalid_plugin', 'invalid_plugin')
      throw new MetricPluginError('metric plugin must have a non-empty id and install(api)', 'invalid_plugin')
    }
    if (this.plugins.has(plugin.id)) {
      this.health('error', plugin.id, 'duplicate_plugin')
      throw new MetricPluginError(`metric plugin "${plugin.id}" is already registered`, 'invalid_plugin')
    }
    if (!Array.isArray(plugin.workflows) || plugin.workflows.length === 0) {
      this.health('error', plugin.id, 'invalid_plugin')
      throw new MetricPluginError(`metric plugin "${plugin.id}" must declare at least one workflow`, 'invalid_plugin')
    }
    const pendingDescriptors = new Map<string, MetricDescriptor>()
    const pendingHandlers: Array<(observation: WorkflowObservation) => void | Promise<void>> = []
    const pendingReconcilers: Array<{ id: string; handler: (api: WorkflowMetricPluginApi) => void | Promise<void> }> = []
    const owner = plugin.id

    const addDescriptor = (descriptor: MetricDescriptor): void => {
      validateMetricDescriptor(descriptor)
      if (!plugin.workflows.includes(descriptor.workflow)) {
        throw new MetricPluginError(`metric "${descriptor.name}" declares workflow "${descriptor.workflow}" not listed by plugin "${owner}"`, 'invalid_descriptor')
      }
      const existing = this.descriptors.get(descriptor.name) ?? pendingDescriptors.get(descriptor.name)
      if (existing) {
        const prior = 'pluginId' in existing ? existing.pluginId : owner
        throw new MetricPluginError(`metric "${descriptor.name}" is already registered by ${prior}`, 'duplicate_descriptor')
      }
      pendingDescriptors.set(descriptor.name, descriptor)
    }
    const api: WorkflowMetricPluginApi = {
      registerDescriptor: addDescriptor,
      onObservation: (handler) => {
        if (typeof handler !== 'function') throw new MetricPluginError(`plugin "${owner}" registered a non-function observation handler`, 'invalid_plugin')
        pendingHandlers.push(handler)
      },
      emitMetric: (name, labels, value = 1) => {
        const descriptor = pendingDescriptors.get(name)?.name === name
          ? pendingDescriptors.get(name)!
          : this.descriptors.get(name)?.descriptor
        if (!descriptor) throw new MetricPluginError(`metric "${name}" is not registered`, 'unknown_descriptor')
        if (!Number.isFinite(value)) throw new MetricPluginError(`metric "${name}" value is not finite`, 'invalid_observation')
        const bounded = validateMetricLabels(descriptor, labels)
        if (!this.metrics) return
        if (descriptor.kind === 'counter') this.metrics.counter(descriptor.name, bounded, value)
        else if (descriptor.kind === 'gauge') this.metrics.gauge(descriptor.name, bounded, value)
        else this.metrics.histogram(descriptor.name, bounded, value, descriptor.buckets)
      },
      registerReconciler: (id, handler) => {
        if (typeof id !== 'string' || id.trim() === '' || typeof handler !== 'function') {
          throw new MetricPluginError(`plugin "${owner}" registered an invalid reconciler`, 'invalid_plugin')
        }
        pendingReconcilers.push({ id, handler })
      },
    }

    try {
      for (const descriptor of plugin.descriptors) addDescriptor(descriptor)
      await plugin.install(api)
    } catch (error) {
      this.health('error', owner, error instanceof MetricPluginError ? error.code : 'install_failed')
      throw error instanceof MetricPluginError ? error : new MetricPluginError(`plugin "${owner}" failed to install: ${(error as Error).message}`, 'invalid_plugin')
    }

    const registered: RegisteredPlugin = {
      id: owner,
      workflows: new Set(plugin.workflows),
      descriptors: new Set([...pendingDescriptors.keys()]),
      handlers: pendingHandlers,
      api,
    }
    for (const [name, descriptor] of pendingDescriptors) this.descriptors.set(name, { descriptor, pluginId: owner })
    for (const reconciler of pendingReconcilers) {
      if (this.reconcilers.some((existing) => existing.pluginId === owner && existing.id === reconciler.id)) continue
      this.reconcilers.push({ pluginId: owner, id: reconciler.id, handler: reconciler.handler, api })
    }
    this.plugins.set(owner, registered)
    this.health('plugins', this.plugins.size)
    this.health('descriptors', this.descriptors.size)
  }

  /** Validate and dispatch one workflow observation. Never throws; errors become health metrics. */
  async observe(observation: WorkflowObservation): Promise<void> {
    try {
      validateWorkflowObservation(observation)
    } catch (error) {
      const workflow = observation && typeof observation.workflow === 'string' ? observation.workflow : 'unknown'
      this.health('invalid', workflow, error instanceof MetricPluginError ? error.code : 'invalid_observation')
      return
    }
    for (const plugin of this.plugins.values()) {
      if (!plugin.workflows.has(observation.workflow)) continue
      this.health('observation', observation.workflow, plugin.id)
      for (const handler of plugin.handlers) {
        try { await handler(observation) } catch { this.health('error', plugin.id, 'observation_handler') }
      }
    }
    if (this.ledger) {
      try { await this.ledger.append(observation) } catch { this.health('ledger', 'write') }
    }
  }

  /** Run all registered reconcilers. Each failure is isolated and counted. */
  async reconcile(): Promise<void> {
    for (const entry of this.reconcilers) {
      try {
        await entry.handler(entry.api)
        this.health('reconcile', entry.pluginId, 'succeeded')
      } catch {
        this.health('reconcile', entry.pluginId, 'failed')
        this.health('error', entry.pluginId, 'reconciler')
      }
    }
  }

  startReconcilers(intervalMs = 60_000): void {
    if (this.timer) return
    const interval = Math.max(1000, intervalMs)
    this.timer = setInterval(() => { void this.reconcile() }, interval)
    this.timer.unref?.()
  }

  stopReconcilers(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  async flushLedger(): Promise<string | undefined> {
    if (!this.ledger) return undefined
    try { return await this.ledger.flush() } catch { this.health('ledger', 'flush'); return undefined }
  }

  descriptorList(): MetricDescriptor[] {
    return [...this.descriptors.values()].map((entry) => entry.descriptor).sort((a, b) => a.name.localeCompare(b.name))
  }

  descriptor(name: string): MetricDescriptor | undefined { return this.descriptors.get(name)?.descriptor }

  pluginIds(): string[] { return [...this.plugins.keys()].sort() }

  private health(kind: 'error' | 'observation' | 'invalid' | 'ledger' | 'reconcile' | 'plugins' | 'descriptors', a: string | number, b?: string): void {
    if (!this.metrics) return
    switch (kind) {
      case 'error': this.metrics.counter('saip_metrics_plugin_errors_total', { plugin: String(a), reason: b ?? 'unknown' }); break
      case 'observation': this.metrics.counter('saip_metrics_observations_total', { workflow: String(a), plugin: b ?? 'unknown' }); break
      case 'invalid': this.metrics.counter('saip_metrics_invalid_observations_total', { workflow: String(a), reason: b ?? 'invalid_observation' }); break
      case 'ledger': this.metrics.counter('saip_metrics_ledger_errors_total', { reason: a === 'flush' ? b ?? 'flush' : b ?? 'write' }); break
      case 'reconcile': this.metrics.counter('saip_metrics_reconcile_runs_total', { plugin: String(a), status: b ?? 'failed' }); break
      case 'plugins': this.metrics.gauge('saip_metrics_plugins_registered', {}, Number(a)); break
      case 'descriptors': this.metrics.gauge('saip_metrics_descriptors_registered', {}, Number(a)); break
    }
  }
}
