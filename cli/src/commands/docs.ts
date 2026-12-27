/**
 * saip docs — integrated entry point for document-provider comparison and guarded collection
 * re-processing capabilities (#489).
 *
 * Backends register a provider on the generic `documentOperations` Cordis service; this command
 * resolves the provider by name (or the only registered provider) and passes a structured request.
 * It never imports a document backend implementation directly.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { diagnosticLinkResolution, resolveConfigFile, mergedShellEnv, type KnowledgeGraphDiagnostic } from '@saip/shared'
import type { Context } from 'cordis'
import type { CommandSpec } from '../lib/command-registry.js'
import { parseProviderArgs, parseProviderOptions } from '../lib/provider-options.js'
export { parseProviderOptions } from '../lib/provider-options.js'

const thresholdFlags: Record<string, string> = {
  '--min-compared-papers': 'minComparedPapers',
  '--min-semantic-headings': 'minSemanticHeadings',
  '--min-heading-gain': 'minHeadingGain',
  '--max-page-headings': 'maxPageHeadings',
  '--min-table-blocks': 'minTableBlocks',
  '--min-formula-blocks': 'minFormulaBlocks',
  '--min-assets': 'minAssets',
  '--min-page-markers': 'minPageMarkers',
}

function thresholdsFromOptions(options: Record<string, unknown>): { thresholds: Record<string, number>; raw?: string } {
  const thresholds: Record<string, number> = {}
  let raw: string | undefined
  if (options.thresholds) raw = String(options.thresholds)
  if (raw) {
    let parsed: any
    try { parsed = JSON.parse(raw) } catch {
      parsed = JSON.parse(readFileSync(raw, 'utf8'))
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('--thresholds must be a JSON object or path')
    Object.assign(thresholds, parsed)
  }
  for (const [flag, key] of Object.entries(thresholdFlags)) {
    const camel = flag.replace(/^--/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase())
    const value = options[camel]
    if (value !== undefined) thresholds[key] = Number(value)
  }
  return { thresholds, raw }
}


function reprocessSummary(result: any): any {
  return {
    ok: result.ok, status: result.status, collection: result.collection, runId: result.runId,
    dryRun: result.dryRun, stateKey: result.stateKey, preSnapshot: result.preSnapshot,
    postSnapshot: result.postSnapshot, comparison: result.comparison ? {
      digest: result.comparison.digest, ok: result.comparison.ok, reasons: result.comparison.reasons,
    } : undefined,
    counts: {
      staged: result.stagedCount, applied: result.appliedCount, skipped: result.skippedCount,
      resumed: result.resumedCount,
    },
    ...(result.batches !== undefined ? {
      batches: result.batches, remainingCount: result.remainingCount,
      verifiedCount: result.verifiedCount, applyLockKey: result.applyLockKey,
    } : {}),
    failures: result.failures,
    documents: Object.fromEntries(Object.entries(result.documents ?? {}).map(([id, doc]: [string, any]) => [id, {
      status: doc.status, parser: doc.parser, parser_version: doc.parser_version, processed_by: doc.processed_by,
      pages: doc.pages, page_markers: doc.page_markers,
      assets: doc.assets?.length ?? 0, processed_digest: doc.processed_digest,
      structure_digest: doc.structure_digest, failure: doc.failure,
    }])),
  }
}

function printReprocessResults(ui: any, results: any[]): void {
  const body = results.length === 1
    ? JSON.stringify(reprocessSummary(results[0]), null, 2)
    : JSON.stringify({ collections: results.map(reprocessSummary) }, null, 2)
  ui.show({ kind: 'raw', lines: body.split('\n') })
}

async function inferenceOperations(env: Record<string, string | undefined>) {
  const configPath = resolveConfigFile('saip.yaml', { envVar: 'SAIP_CONFIG' }).path ?? 'saip.yaml'
  const { createApp } = await import('@saip/inference')
  const ctx = await createApp({ configPath, env })
  const operations = (ctx as any).documentOperations
  if (!operations) throw new Error('inference app did not expose the documentOperations service')
  return { operations, dataDocuments: (ctx as any).dataDocuments }
}

const spec: CommandSpec = {
  name: 'docs',
  description: 'Process document collections through a registered provider',
  positional: '<action>',
  positionalDescription: 'sync, process, status, backfill-structure or backfill-code-structures, graph, verify-collection, repair followed by collection names, or providers',
  allowUnknownOptions: true,
  options: [
    { flag: '--provider <name>', description: 'Document-operation provider (default: the only registered provider)' },
    { flag: '--ids <ids>', description: 'Source revisions or document ids (comma-separated)' },
    { flag: '--run-id <id>', description: 'Resumable re-processing run id' },
    { flag: '--dry-run', description: 'Plan re-processing without writing' },
    { flag: '--comparison <path>', description: 'Comparison summary required before collection apply' },
    { flag: '--thresholds <json-or-path>', description: 'Fidelity threshold overrides' },
    { flag: '--min-compared-papers <n>', description: 'Default: 2' },
    { flag: '--min-semantic-headings <n>', description: 'Default: 1' },
    { flag: '--min-heading-gain <n>', description: 'Default: 1' },
    { flag: '--max-page-headings <n>', description: 'Default: 0' },
    { flag: '--min-table-blocks <n>', description: 'Default: 1' },
    { flag: '--min-formula-blocks <n>', description: 'Default: 1' },
    { flag: '--min-assets <n>', description: 'Default: 1' },
    { flag: '--min-page-markers <n>', description: 'Default: 0' },
    { flag: '--force', description: 'Re-stage documents already processed by the selected provider' },
    { flag: '--max-bytes <n>', description: 'Source size cap for re-processing' },
    { flag: '--batch-size <n>', description: 'Apply in resumable single-writer batches' },
    { flag: '--concurrency <n>', description: 'Concurrent staging requests inside a batch' },
    { flag: '--retries <n>', description: 'Per-document staging retries' },
    { flag: '--retry-delay-ms <n>', description: 'Backoff between staging retries and passes' },
    { flag: '--until-complete', description: 'Retry remaining/failed documents until no progress or all complete' },
    { flag: '--max-attempts <n>', description: 'Maximum passes with --until-complete (default: 10)' },
    { flag: '--status', description: 'For process: report reprocess progress without starting or resuming a run' },
    { flag: '--json', description: 'Output the verification/status report as JSON' },
    { flag: '--out <path>', description: 'Write the verification report JSON to this path' },
    { flag: '--enforce', description: 'Exit nonzero when verification leaves unverified members' },
    { flag: '--rebuild', description: 'For graph: materialize/update the unified knowledge graph' },
    { flag: '--table-projection <compact|expanded>', description: 'For graph rebuild/query: compact table attributes+summary by default, or expanded table row/cell nodes' },
    { flag: '--prune', description: 'For graph: dry-run snapshot retention and safe tombstone compaction; add --apply to write' },
    { flag: '--apply', description: 'For graph --prune (and backfills): commit the dry-run plan' },
    { flag: '--keep-snapshots <n>', description: 'For graph --prune: newest snapshots to retain including current (default 10)' },
    { flag: '--tombstone-age-days <n>', description: 'For graph --prune: compact tombstones older than this many days (default 30)' },
    { flag: '--node <id>', description: 'For graph: look up one node by id' },
    { flag: '--neighbors <id>', description: 'For graph: expand one node’s incident neighbors' },
    { flag: '--subgraph <id>', description: 'For graph: bounded subgraph traversal from a start node' },
    { flag: '--direction <both|in|out>', description: 'For graph --neighbors/--subgraph: edge direction (default both)' },
    { flag: '--limit <n>', description: 'For graph --neighbors/--subgraph: result bound' },
    { flag: '--depth <n>', description: 'For graph --subgraph: traversal depth bound (default 2, max 5)' },
    { flag: '--edge-types <csv>', description: 'For graph --neighbors/--subgraph: only follow these edge types' },
  ],
  action: async (ctx: Context, options: Record<string, unknown>, positional?: string[], rawArgs?: string[]) => {
    const ui = (ctx as any).ui
    const action = positional?.[0] ?? rawArgs?.[0]
    if (!action || !['sync', 'process', 'status', 'repair', 'backfill-structure', 'backfill-code-structures', 'graph', 'verify-collection', 'providers'].includes(action)) {
      ui?.show({ kind: 'raw', lines: ['Usage: saip docs <sync|process|status|repair|backfill-structure|backfill-code-structures|graph|verify-collection|providers> [options]'] })
      return
    }
    const env: Record<string, string | undefined> = mergedShellEnv()
    for (const [key, value] of Object.entries(env)) {
      if (value !== undefined && process.env[key] === undefined) process.env[key] = value
    }
    const { operations, dataDocuments } = await inferenceOperations(env)
    if (action === 'providers') {
      const providers = operations.listProviders()
      ui?.show({ kind: 'raw', lines: providers.length
        ? providers.flatMap((provider: any) => [
            `${provider.name}${provider.description ? ` — ${provider.description}` : ''} (${provider.capabilities.join(', ')})`,
            ...(provider.options?.length ? [`  options: ${provider.options.map((option: any) => `--${option.flag ?? String(option.name).replace(/[A-Z]/g, (c: string) => `-${c.toLowerCase()}`)} <${option.type}>`).join(', ')}`] : []),
          ])
        : ['no document-operation providers registered'] })
      return
    }
    if (action === 'sync') {
      const raw = rawArgs?.length ? rawArgs : [...(positional ?? [])]
      const parsed = parseProviderArgs(raw, { name: 'sync', options: [{ name: 'json', type: 'boolean' }, { name: 'sourceTypes', flag: 'source-types', type: 'string' }] })
      const collections = parsed.positionals.slice(1)
      if (collections.length === 0) throw new Error('sync requires one or more collection names')
      const sourceTypes = typeof parsed.options.sourceTypes === 'string'
        ? String(parsed.options.sourceTypes).split(',').map((value) => value.trim()).filter(Boolean)
        : undefined
      const reports = []
      for (const collection of collections) reports.push(await dataDocuments.syncKnowledgeCollection(collection, sourceTypes?.length ? { sourceTypes } : {}))
      if (parsed.options.json === true || options.json === true) {
        ui?.show({ kind: 'raw', lines: JSON.stringify({ sync: reports }, null, 2).split('\n') })
      } else {
        ui?.show({ kind: 'raw', lines: reports.flatMap((report: any) => [
          `collection ${report.collection}: ingested=${report.ingested} duplicates=${report.duplicates} failed=${report.failed} removed=${report.removed ?? 0}`,
          `  cleanup: ${JSON.stringify(report.cleanup ?? {})}`,
          `  parse_jobs: ${JSON.stringify(report.parse_jobs ?? {})}`,
        ]) })
      }
      process.exitCode = reports.some((report: any) => report.failed > 0 || report.parse_jobs?.failed > 0) ? 2 : 0
      return
    }
    if (action === 'repair') {
      const raw = rawArgs?.length ? rawArgs : [...(positional ?? [])]
      const parsed = parseProviderArgs(raw, { name: 'repair', options: [{ name: 'json', type: 'boolean' }] })
      const collections = parsed.positionals.slice(1)
      if (collections.length === 0) throw new Error('repair requires one or more collection names')
      const reports = []
      for (const collection of collections) reports.push(await dataDocuments.repairKnowledgeCollection(collection))
      if (parsed.options.json === true || options.json === true) {
        ui?.show({ kind: 'raw', lines: JSON.stringify({ repair: reports }, null, 2).split('\n') })
      } else {
        ui?.show({ kind: 'raw', lines: reports.flatMap((report: any) => [
          `collection ${report.collection}: rejected_repaired=${report.rejected?.repaired ?? 0} rejected_failed=${report.rejected?.failed ?? 0} rejected_skipped=${report.rejected?.skipped ?? 0}`,
          `  parse_jobs: ${JSON.stringify(report.parse_jobs ?? {})}`,
          `  cleanup: ${JSON.stringify(report.cleanup ?? {})}`,
        ]) })
      }
      process.exitCode = reports.some((report: any) => (report.rejected?.failed ?? 0) > 0 || (report.parse_jobs?.failed ?? 0) > 0) ? 2 : 0
      return
    }
    if (action === 'backfill-structure') {
      const raw = rawArgs?.length ? rawArgs : [...(positional ?? [])]
      const parsed = parseProviderArgs(raw, { name: 'backfill-structure', options: [{ name: 'apply', type: 'boolean' }] })
      const collections = parsed.positionals.slice(1)
      if (collections.length === 0) throw new Error('backfill-structure requires one or more collection names')
      const results = []
      for (const collection of collections) {
        results.push(await dataDocuments.backfillDoclingStructures(collection, { dryRun: (parsed.options.apply === true || options.apply === true) !== true }))
      }
      ui?.show({ kind: 'raw', lines: JSON.stringify({ backfill: results }, null, 2).split('\n') })
      process.exitCode = results.some((result) => result.failures?.length) ? 2 : 0
      return
    }
    if (action === 'backfill-code-structures') {
      const raw = rawArgs?.length ? rawArgs : [...(positional ?? [])]
      const parsed = parseProviderArgs(raw, { name: 'backfill-code-structures', options: [{ name: 'apply', type: 'boolean' }] })
      const collections = parsed.positionals.slice(1)
      if (collections.length === 0) throw new Error('backfill-code-structures requires one or more collection names')
      const results = []
      for (const collection of collections) {
        results.push(await dataDocuments.backfillCodeStructures(collection, { dryRun: (parsed.options.apply === true || options.apply === true) !== true }))
      }
      ui?.show({ kind: 'raw', lines: JSON.stringify({ backfill: results }, null, 2).split('\n') })
      process.exitCode = results.some((result) => result.failures?.length) ? 2 : 0
      return
    }
    if (action === 'graph') {
      const raw = rawArgs?.length ? rawArgs : [...(positional ?? [])]
      const parsed = parseProviderArgs(raw, { name: 'graph', options: [
        { name: 'rebuild', type: 'boolean' }, { name: 'json', type: 'boolean' },
        { name: 'tableProjection', flag: 'table-projection', type: 'string' },
        { name: 'prune', type: 'boolean' }, { name: 'apply', type: 'boolean' },
        { name: 'keepSnapshots', flag: 'keep-snapshots', type: 'string' },
        { name: 'tombstoneAgeDays', flag: 'tombstone-age-days', type: 'string' },
        { name: 'node', type: 'string' }, { name: 'neighbors', type: 'string' }, { name: 'subgraph', type: 'string' },
        { name: 'direction', type: 'string' }, { name: 'limit', type: 'string' }, { name: 'depth', type: 'string' },
        { name: 'edgeTypes', flag: 'edge-types', type: 'string' },
      ] })
      const collections = parsed.positionals.slice(1)
      const rebuild = parsed.options.rebuild === true || options.rebuild === true
      const json = parsed.options.json === true || options.json === true
      const tableProjection = parsed.options.tableProjection !== undefined ? String(parsed.options.tableProjection) : undefined
      if (tableProjection !== undefined && tableProjection !== 'compact' && tableProjection !== 'expanded') {
        throw new Error('--table-projection must be compact or expanded')
      }
      const graphQueryOptions = {
        ...(tableProjection ? { tableProjection: tableProjection as 'compact' | 'expanded' } : {}),
        ...(parsed.options.direction !== undefined ? { direction: String(parsed.options.direction) } : {}),
        ...(parsed.options.limit !== undefined ? { limit: String(parsed.options.limit) } : {}),
        ...(parsed.options.depth !== undefined ? { depth: String(parsed.options.depth) } : {}),
        ...(parsed.options.edgeTypes !== undefined ? { edge_types: String(parsed.options.edgeTypes) } : {}),
      }
      if (parsed.options.prune === true || options.prune === true) {
        const apply = parsed.options.apply === true || options.apply === true
        try {
          const report = await dataDocuments.pruneUnifiedGraph({
            apply,
            ...(parsed.options.keepSnapshots !== undefined ? { keepSnapshots: Number(parsed.options.keepSnapshots) } : {}),
            ...(parsed.options.tombstoneAgeDays !== undefined ? { tombstoneAgeDays: Number(parsed.options.tombstoneAgeDays) } : {}),
          })
          if (json) ui?.show({ kind: 'raw', lines: JSON.stringify(report, null, 2).split('\n') })
          else ui?.show({ kind: 'raw', lines: [
            `unified graph prune ${report.dry_run ? 'dry-run' : 'applied'} (${report.checked_at})`,
            `snapshots: before=${report.snapshots_before} kept=${report.snapshots_kept.length} removed=${report.snapshots_removed.length} keep=${report.keep_snapshots}`,
            `tombstones: before=${report.tombstones_before} kept=${report.tombstones_kept} removed=${report.tombstones_removed} age_days=${report.tombstone_age_days}`,
            `snapshot: ${report.current_snapshot_before ?? 'none'} -> ${report.current_snapshot_after ?? 'none'}${report.compaction_snapshot ? ` (compaction ${report.compaction_snapshot})` : ''}`,
          ] })
          return
        } catch (error) {
          throw new Error(error instanceof Error ? error.message : String(error))
        }
      }
      if (parsed.options.node !== undefined || parsed.options.neighbors !== undefined || parsed.options.subgraph !== undefined) {
        try {
          let result: unknown
          let summaryLines: string[]
          if (parsed.options.node !== undefined) {
            const node = await dataDocuments.lookupUnifiedGraphNode(String(parsed.options.node), graphQueryOptions)
            result = node
            summaryLines = [`graph node ${node.id}`, `type=${node.type} doc=${node.doc_id} title=${node.title ?? ''}`]
          } else if (parsed.options.neighbors !== undefined) {
            const neighbors = await dataDocuments.expandUnifiedGraphNeighbors(String(parsed.options.neighbors), graphQueryOptions)
            result = neighbors
            summaryLines = [`graph neighbors ${neighbors.node.id}`, `total=${neighbors.total} shown=${neighbors.neighbors.length} truncated=${neighbors.truncated} direction=${neighbors.direction} limit=${neighbors.limit}`, ...neighbors.neighbors.map((item: any) => `${item.direction} ${item.edge.type} ${item.edge.id} -> ${item.node.id}`)]
          } else {
            const subgraph = await dataDocuments.traverseUnifiedGraphSubgraph(String(parsed.options.subgraph), graphQueryOptions)
            result = subgraph
            summaryLines = [`graph subgraph ${subgraph.start.id}`, `nodes=${subgraph.nodes.length} edges=${subgraph.edges.length} depth=${subgraph.depth} limit=${subgraph.limit} truncated=${subgraph.truncated} direction=${subgraph.direction}`, ...subgraph.nodes.map((node: any) => `node ${node.type} ${node.id}`), ...subgraph.edges.map((edge: any) => `edge ${edge.type} ${edge.from} -> ${edge.to}`)]
          }
          if (json) ui?.show({ kind: 'raw', lines: JSON.stringify(result, null, 2).split('\n') })
          else ui?.show({ kind: 'raw', lines: summaryLines })
          return
        } catch (error) {
          throw new Error(error instanceof Error ? error.message : String(error))
        }
      }
      if (rebuild) {
        const graph = await dataDocuments.rebuildUnifiedGraph(collections.length ? collections : undefined, {
          ...(tableProjection ? { tableProjection: tableProjection as 'compact' | 'expanded' } : {}),
        })
        const unresolvedLinks = graph.diagnostics.filter((diagnostic: KnowledgeGraphDiagnostic) => diagnosticLinkResolution(diagnostic) === 'unresolved').length
        const ambiguousLinks = graph.diagnostics.filter((diagnostic: KnowledgeGraphDiagnostic) => diagnosticLinkResolution(diagnostic) === 'ambiguous').length
        const report = {
          snapshot_id: graph.snapshot_id, previous_snapshot_id: graph.previous_snapshot_id, collections: graph.collections, summary: graph.summary,
          pending_links: graph.pending_links?.length ?? 0, unresolved_links: unresolvedLinks, ambiguous_links: ambiguousLinks,
          tombstones: graph.tombstones?.length ?? 0,
        }
        if (json) ui?.show({ kind: 'raw', lines: JSON.stringify(report, null, 2).split('\n') })
        else ui?.show({ kind: 'raw', lines: [`unified graph ${graph.snapshot_id ?? '(no snapshot)'}`, `collections: ${graph.collections.join(', ')}`, `documents=${graph.summary.documents} nodes=${graph.summary.nodes} edges=${graph.summary.edges} diagnostics=${graph.summary.diagnostics} unresolved=${report.unresolved_links} ambiguous=${report.ambiguous_links} pending=${report.pending_links} tombstones=${report.tombstones}`] })
        return
      }
      const status = await dataDocuments.unifiedGraphStatus()
      if (json) ui?.show({ kind: 'raw', lines: JSON.stringify(status, null, 2).split('\n') })
      else if (!status.materialized) ui?.show({ kind: 'raw', lines: ['unified graph has not been materialized; run saip docs graph --rebuild'] })
      else ui?.show({ kind: 'raw', lines: [`unified graph ${status.snapshot_id ?? '(no snapshot)'}`, `collections: ${(status.collections ?? []).join(', ')}`, `documents=${status.summary?.documents} nodes=${status.summary?.nodes} edges=${status.summary?.edges} snapshots=${status.snapshots?.length ?? 0}`, ...(status.quality ? [`quality: parse_success=${status.quality.parse_success_rate} symbols=${status.quality.symbols} imports=${status.quality.imports} calls=${status.quality.calls} resolution_rate=${status.quality.resolution_rate} pending=${status.quality.pending_links} unresolved=${status.quality.unresolved_links} ambiguous=${status.quality.ambiguous_links} diagnostics=${status.quality.diagnostics}`] : [])] })
      return
    }
    if (action === 'verify-collection') {
      const raw = rawArgs?.length ? rawArgs : [...(positional ?? [])]
      const parsed = parseProviderArgs(raw, {
        name: 'verify-collection',
        options: [
          { name: 'json', type: 'boolean' },
          { name: 'out', type: 'string' },
          { name: 'enforce', type: 'boolean' },
        ],
      })
      const collections = parsed.positionals.slice(1)
      if (collections.length !== 1) throw new Error('verify-collection requires exactly one collection name')
      const report = await dataDocuments.verifyCollection(collections[0])
      const out = options.out !== undefined ? String(options.out) : (parsed.options.out ? String(parsed.options.out) : undefined)
      const json = options.json === true || parsed.options.json === true
      const enforce = options.enforce === true || parsed.options.enforce === true
      if (out) {
        mkdirSync(dirname(out), { recursive: true })
        writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`)
      }
      if (json) {
        process.stdout.write(`${JSON.stringify(report)}\n`)
      } else {
        const totals = report.totals
        const lines = [
          `collection: ${report.collection}`,
          `total: ${totals.total}  verified: ${totals.verified} (docling: ${totals.verified_docling}, recorded failures: ${totals.recorded_failures})  remaining: ${totals.remaining} (invalid docling: ${totals.invalid_docling}, incomplete: ${totals.incomplete})`,
          `membership: ${report.membership.members} members; missing index: ${report.membership.missing_index.length}; unlisted documents: ${report.membership.unlisted_documents.length}`,
          ...report.documents.map((doc: any) => `${doc.id}  ${doc.status}  nodes=${JSON.stringify(doc.node_counts)}${doc.missing_fields?.length ? `  missing=${doc.missing_fields.join(',')}` : ''}${doc.reason ? `  reason=${doc.reason}` : ''}`),
        ]
        ui?.show({ kind: 'raw', lines })
      }
      if (enforce && (report.totals.remaining > 0 || report.membership.missing_index.length > 0 || report.membership.unlisted_documents.length > 0)) {
        process.exitCode = 1
      }
      return
    }
    const providers = operations.listProviders()
    const configuredProvider = operations.defaultProvider?.()
    const providerName = options.provider
      ? String(options.provider)
      : (configuredProvider ?? (providers.length === 1 ? providers[0].name : undefined))
    if (!providerName) {
      throw new Error(providers.length === 0
        ? 'no document-operation providers registered'
        : `multiple document-operation providers registered (${providers.map((provider: any) => provider.name).join(', ')}); pass --provider`)
    }
    const provider = operations.getProvider(providerName)
    if (!provider) throw new Error(`document-operation provider "${providerName}" is not registered`)
    if (action === 'status' || (action === 'process' && options.status === true)) {
      const raw = rawArgs?.length ? rawArgs : [...(positional ?? [])]
      const parsedStatus = parseProviderArgs(raw, { name: 'status', options: [] })
      const collection = parsedStatus.positionals[1]
      if (!collection) throw new Error('status requires exactly one collection name: saip docs status <collection> [--run-id <id>] [--json]')
      const status = await operations.status(providerName, {
        collection,
        ...(options.runId ? { runId: String(options.runId) } : {}),
      })
      if (options.out !== undefined) {
        const out = String(options.out)
        mkdirSync(dirname(out), { recursive: true })
        writeFileSync(out, `${JSON.stringify(status, null, 2)}\n`)
      }
      if (options.json === true) {
        process.stdout.write(`${JSON.stringify(status)}\n`)
      } else {
        const current = status.current
          ? `${status.current.id} (${status.current.source ?? 'unknown source'}) phase=${status.current.phase} started=${status.current.started_at}`
          : 'none'
        const last = status.last_completed
          ? `${status.last_completed.id} outcome=${status.last_completed.outcome} status=${status.last_completed.status} at=${status.last_completed.at}`
          : 'none'
        ui?.show({ kind: 'raw', lines: [
          `collection: ${status.collection}`,
          `run: ${status.run_id ?? 'no run'}  status: ${status.status}  lock: ${status.lock_held ? 'held' : 'released'}`,
          `total: ${status.total}  migrated: ${status.migrated}  failed: ${status.failed}`,
          `progress: staged=${status.staged} applied=${status.applied} skipped=${status.skipped} pending=${status.pending}`,
          `current: ${current}`,
          `last_completed: ${last}`,
          `updated_at: ${status.updated_at ?? 'n/a'}`,
        ] })
      }
      return
    }
    const tokens = rawArgs?.length ? rawArgs : [...(positional ?? [])]
    const parsedProvider = parseProviderArgs(tokens, provider)
    const collections = parsedProvider.positionals.slice(1)
    const providerOptions = parsedProvider.options
    const defaults = operations.defaultsForOperations?.() ?? {}
    const comparisonPath = options.comparison ?? defaults.comparison
    const comparison = comparisonPath ? JSON.parse(readFileSync(String(comparisonPath), 'utf8')) : undefined
    const { thresholds } = thresholdsFromOptions(options)
    const mergedThresholds = { ...(defaults.thresholds && typeof defaults.thresholds === 'object' ? defaults.thresholds : {}), ...thresholds }
    const batchSize = options.batchSize !== undefined ? Number(options.batchSize) : (defaults.batchSize !== undefined ? Number(defaults.batchSize) : undefined)
    if (collections.length === 0) throw new Error('process requires one or more collection names: saip docs process <collection> [collection...]')
    const requestTemplate = {
      runId: options.runId ? String(options.runId) : (defaults.runId ? String(defaults.runId) : undefined),
      dryRun: options.dryRun !== undefined ? Boolean(options.dryRun) : Boolean(defaults.dryRun),
      onlyIds: options.ids ? String(options.ids).split(',').map((id) => id.trim()).filter(Boolean) : undefined,
      comparison,
      thresholds: mergedThresholds,
      force: options.force !== undefined ? Boolean(options.force) : Boolean(defaults.force),
      max_bytes: options.maxBytes !== undefined ? Number(options.maxBytes) : (defaults.maxBytes !== undefined ? Number(defaults.maxBytes) : undefined),
      batchSize,
      concurrency: options.concurrency !== undefined ? Number(options.concurrency) : (defaults.concurrency !== undefined ? Number(defaults.concurrency) : undefined),
      retries: options.retries !== undefined ? Number(options.retries) : (defaults.retries !== undefined ? Number(defaults.retries) : undefined),
      retryDelayMs: options.retryDelayMs !== undefined ? Number(options.retryDelayMs) : (defaults.retryDelayMs !== undefined ? Number(defaults.retryDelayMs) : undefined),
      providerOptions,
    }
    const untilComplete = options.untilComplete === true || defaults.untilComplete === true
    const maxAttempts = Math.max(1, options.maxAttempts !== undefined ? Number(options.maxAttempts) : (defaults.maxAttempts !== undefined ? Number(defaults.maxAttempts) : 10))
    const passDelayMs = requestTemplate.retryDelayMs ?? 0
    const results = []
    for (const collection of collections) {
      let previousSignature = ''
      let result: any
      for (let attempt = 0; attempt < (untilComplete ? maxAttempts : 1); attempt += 1) {
        result = await operations.reprocess(providerName, { ...requestTemplate, collection })
        if (!untilComplete || result.ok) break
        const signature = JSON.stringify({
          status: result.status, applied: result.appliedCount, staged: result.stagedCount,
          failures: result.failures?.length ?? 0, remaining: result.remainingCount ?? null,
        })
        if (attempt > 0 && signature === previousSignature) break
        previousSignature = signature
        if (passDelayMs > 0 && attempt + 1 < maxAttempts) await new Promise((resolveDelay) => setTimeout(resolveDelay, passDelayMs))
      }
      results.push(result)
    }
    printReprocessResults(ui, results)
    process.exitCode = results.every((result) => result.ok) ? 0 : 2
  },
}

function createDocsPlugin() {
  return {
    name: 'docsCommand',
    inject: ['commandRegistry'] as const,
    apply(ctx: Context) {
      ctx.commandRegistry!.register(spec)
    },
  }
}

export default createDocsPlugin()
