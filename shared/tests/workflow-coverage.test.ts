/**
 * Workflow/capability coverage guard (#581 Phase 2).
 *
 * A declared workflow is only real when a built-in plugin declares at least one descriptor for
 * every capability, the source packages emit observations for it, and the catalog contains it.
 * The guard fails on gaps instead of letting dashboards go silently blank.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { Context } from 'cordis'
import { BUILTIN_METRIC_PLUGINS, MetricsService, PrometheusMonitoring, WORKFLOW_CAPABILITIES, WorkflowMetricsService } from '../src/index.js'
import { WORKFLOW_OBSERVATION_DESCRIPTORS } from '../src/metrics/plugins/workflows.js'

const repoRoot = join(import.meta.dirname, '..', '..')

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  const walk = (path: string): void => {
    for (const name of readdirSync(path)) {
      const full = join(path, name)
      const stat = statSync(full)
      if (stat.isDirectory()) walk(full)
      else if (/\.(ts|js)$/.test(name)) out.push(full)
    }
  }
  walk(dir)
  return out
}

function observationFiles(): Array<{ path: string; text: string }> {
  const roots = ['inference/src', 'training/src', 'cli/src'].map((dir) => join(repoRoot, dir))
  return roots.flatMap(sourceFiles).map((path) => ({ path, text: readFileSync(path, 'utf8') }))
}

describe('workflow metric coverage (#581 Phase 2)', () => {
  it('every declared workflow has a built-in plugin and every capability has a descriptor', () => {
    const plugins = BUILTIN_METRIC_PLUGINS
    const descriptors = plugins.flatMap((plugin) => plugin.descriptors)
    for (const workflow of WORKFLOW_CAPABILITIES) {
      expect(plugins.some((plugin) => plugin.workflows.includes(workflow.id)), `no plugin declares workflow ${workflow.id}`).toBe(true)
      const workflowDescriptors = descriptors.filter((descriptor) => descriptor.workflow === workflow.id)
      expect(workflowDescriptors.length, `no descriptor for workflow ${workflow.id}`).toBeGreaterThan(0)
      const covered = new Set(workflowDescriptors.flatMap((descriptor) => descriptor.capabilities ?? []))
      const missing = workflow.capabilities.filter((capability) => !covered.has(capability))
      expect(missing, `workflow ${workflow.id} has unmeasured capabilities`).toEqual([])
    }
  })

  it('every workflow has an observation emission site or kernel health emission', () => {
    const files = observationFiles()
    for (const workflow of WORKFLOW_CAPABILITIES) {
      if (workflow.id === 'metrics-health') {
        expect(readFileSync(join(repoRoot, 'shared/src/metrics/hub.ts'), 'utf8')).toContain('saip_metrics_plugin_errors_total')
        continue
      }
      const pattern = new RegExp(`workflow:\\s*['"]${workflow.id}['"]`)
      const hits = files.filter((file) => pattern.test(file.text)).map((file) => file.path)
      expect(hits.length, `workflow ${workflow.id} has descriptors but no observation emission site`).toBeGreaterThan(0)
    }
  })

  it('the catalog includes every descriptor and the hub registers all built-in plugins', async () => {
    const catalogNames = new Set([...WORKFLOW_OBSERVATION_DESCRIPTORS, ...BUILTIN_METRIC_PLUGINS.flatMap((plugin) => plugin.descriptors)].map((descriptor) => descriptor.name))
    const ctx = new Context()
    await ctx.plugin(MetricsService, { provider: new PrometheusMonitoring() })
    await ctx.plugin(WorkflowMetricsService, { metrics: (ctx as any).metrics })
    await (ctx as any).workflowMetrics.installBuiltins()
    const registered = new Set((ctx as any).workflowMetrics.descriptorList().map((descriptor: { name: string }) => descriptor.name))
    for (const name of catalogNames) expect(registered.has(name), `descriptor ${name} is absent from the hub catalog`).toBe(true)
    expect(registered.size).toBe(catalogNames.size)
  })
})
