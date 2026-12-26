/**
 * saip collections — inspect and reorganize knowledge collection membership (#543).
 *
 * Membership changes are configuration + storage migrations: the command computes the new
 * collection layout, boots the current configuration, migrates documents/source state/parse jobs
 * and only then writes the YAML config. No source is fetched and retained bytes are not re-ingested.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseDocument } from 'yaml'
import { resolveConfigFile, mergedShellEnv } from '@saip/shared'
import type { CollectionLayoutPlan } from '@saip/inference'
import type { Context } from 'cordis'
import type { CommandSpec } from '../lib/command-registry.js'
import { parseProviderArgs } from '../lib/provider-options.js'

interface ConfigCollection {
  name: string
  kind: string
  description?: string
  evaluation?: boolean
  sources?: Array<{ type: string; [key: string]: unknown }>
}

export interface CollectionChangePlan {
  plan: CollectionLayoutPlan
  nextText: string
  summary: Record<string, unknown>
}

function configCollections(doc: ReturnType<typeof parseDocument>): ConfigCollection[] {
  const config = doc.toJS() as { collections?: ConfigCollection[] }
  return Array.isArray(config.collections) ? config.collections : []
}

function collectionNode(doc: ReturnType<typeof parseDocument>, name: string): any {
  const collections = doc.get('collections', true) as any
  const node = collections?.items?.find((item: any) => String(item.get('name')) === name)
  if (!node) throw new Error(`collection not found: ${name}`)
  return node
}

function sourceNodes(node: any): any[] {
  const sources = node.get('sources', true) as any
  return Array.isArray(sources?.items) ? sources.items : []
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/** Compute and apply (to the YAML document only) a remove-source change. */
export function planRemoveSource(configText: string, collectionName: string, sourceIndex: number): CollectionChangePlan {
  const doc = parseDocument(configText)
  const collections = configCollections(doc)
  const knowledge = collections.filter((collection) => collection.kind === 'knowledge')
  const target = knowledge.find((collection) => collection.name === collectionName)
  if (!target) throw new Error(`unknown knowledge collection: ${collectionName}`)
  const oldSources = target.sources ?? []
  if (!Number.isInteger(sourceIndex) || sourceIndex < 0 || sourceIndex >= oldSources.length) {
    throw new Error(`source index ${sourceIndex} is out of range for ${collectionName} (0..${oldSources.length - 1})`)
  }
  const removed = oldSources[sourceIndex]
  const newSources = oldSources.filter((_, index) => index !== sourceIndex)
  const newKnowledge = knowledge.map((collection) => collection.name === collectionName
    ? { ...clone(collection), sources: clone(newSources) }
    : clone(collection))
  const plan: CollectionLayoutPlan = {
    operation: 'remove-source',
    knowledgeCollections: newKnowledge as any,
    collections: [{ from: collectionName, to: collectionName }],
    sources: oldSources.map((source, index) => ({
      from: { collection: collectionName, index, type: String(source.type) },
      to: index === sourceIndex
        ? null
        : { collection: collectionName, index: index < sourceIndex ? index : index - 1, type: String(source.type) },
    })),
    affectedCollections: [collectionName],
  }

  const node = collectionNode(doc, collectionName)
  sourceNodes(node).splice(sourceIndex, 1)
  return {
    plan,
    nextText: doc.toString(),
    summary: {
      operation: 'remove-source',
      collection: collectionName,
      removed_source_index: sourceIndex,
      removed_source_type: String(removed.type),
      remaining_sources: newSources.map((source) => String(source.type)),
    },
  }
}

/** Compute and apply (to the YAML document only) a merge of knowledge collections into a new one. */
export function planMergeCollections(
  configText: string,
  targetName: string,
  sourceNames: string[],
  description?: string,
): CollectionChangePlan {
  const doc = parseDocument(configText)
  const collections = configCollections(doc)
  const knowledge = collections.filter((collection) => collection.kind === 'knowledge')
  const names = [...new Set(sourceNames)]
  if (!targetName) throw new Error('target collection name is required')
  if (names.length === 0) throw new Error('merge requires one or more source collections')
  if (collections.some((collection) => collection.name === targetName)) throw new Error(`collection already exists: ${targetName}`)
  const sources = names.map((name) => {
    const collection = knowledge.find((candidate) => candidate.name === name)
    if (!collection) throw new Error(`unknown knowledge collection: ${name}`)
    if (collection.evaluation === true) throw new Error(`refusing to merge evaluation collection: ${name}`)
    return collection
  })
  const entries: Array<{ collection: string; index: number; type: string; source: any }> = []
  for (const collection of sources) {
    for (const [index, source] of (collection.sources ?? []).entries()) {
      if (String(source.type) !== 'uploads') entries.push({ collection: collection.name, index, type: String(source.type), source: clone(source) })
    }
  }
  for (const collection of sources) {
    for (const [index, source] of (collection.sources ?? []).entries()) {
      if (String(source.type) === 'uploads') entries.push({ collection: collection.name, index, type: String(source.type), source: clone(source) })
    }
  }
  const newSources = entries.map((entry) => entry.source)
  const mergedDescription = description ?? `Machine-learning corpus merged from ${names.join(', ')}`
  const merged: ConfigCollection = { name: targetName, kind: 'knowledge', description: mergedDescription, sources: newSources }
  const newKnowledge: ConfigCollection[] = []
  let inserted = false
  for (const collection of knowledge) {
    if (names.includes(collection.name)) {
      if (!inserted) { newKnowledge.push(merged); inserted = true }
      continue
    }
    newKnowledge.push(clone(collection))
  }
  if (!inserted) newKnowledge.push(merged)
  const sourceMappings = sources.flatMap((collection) => (collection.sources ?? []).map((source, index) => {
    const entry = entries.find((candidate) => candidate.collection === collection.name && candidate.index === index)
    const targetIndex = entry ? entries.indexOf(entry) : -1
    return {
      from: { collection: collection.name, index, type: String(source.type) },
      to: targetIndex >= 0 ? { collection: targetName, index: targetIndex, type: String(source.type) } : null,
    }
  }))
  const plan: CollectionLayoutPlan = {
    operation: 'merge',
    knowledgeCollections: newKnowledge as any,
    collections: names.map((name) => ({ from: name, to: targetName })),
    sources: sourceMappings,
    affectedCollections: [targetName],
  }

  const collectionMap = new Map<string, any>()
  for (const node of (doc.get('collections', true) as any).items) collectionMap.set(String(node.get('name')), node)
  const orderedSourceNodes = [
    ...names.flatMap((name) => sourceNodes(collectionMap.get(name)).filter((node) => String(node.get('type')) !== 'uploads')),
    ...names.flatMap((name) => sourceNodes(collectionMap.get(name)).filter((node) => String(node.get('type')) === 'uploads')),
  ]
  const firstIndex = Math.min(...names.map((name) => (doc.get('collections', true) as any).items.indexOf(collectionMap.get(name))))
  for (const name of names) {
    const items = (doc.get('collections', true) as any).items
    const index = items.indexOf(collectionMap.get(name))
    if (index >= 0) items.splice(index, 1)
  }
  const newCollection = doc.createNode({ name: targetName, kind: 'knowledge', description: mergedDescription })
  const newSourcesNode = doc.createNode([]) as any
  newSourcesNode.items = orderedSourceNodes
  ;(newCollection as any).set('sources', newSourcesNode)
  const items = (doc.get('collections', true) as any).items
  items.splice(firstIndex, 0, newCollection)
  return {
    plan,
    nextText: doc.toString(),
    summary: {
      operation: 'merge',
      target: targetName,
      sources: names,
      source_entries: entries.map((entry) => `${entry.collection}:${entry.index}:${entry.type}`),
      description: mergedDescription,
    },
  }
}

function configPath(): string {
  return resolveConfigFile('saip.yaml', { envVar: 'SAIP_CONFIG' }).path ?? 'saip.yaml'
}

async function collectionsOperations(env: Record<string, string | undefined>) {
  const path = configPath()
  const { createApp } = await import('@saip/inference')
  const ctx = await createApp({ configPath: path, env })
  return { ctx, path }
}

function writeConfigAtomically(path: string, text: string): void {
  const temp = join(dirname(path), `.saip.yaml.tmp-${process.pid}`)
  writeFileSync(temp, text)
  renameSync(temp, path)
}

const spec: CommandSpec = {
  name: 'collections',
  description: 'Inspect, remove sources from or merge knowledge collections',
  allowUnknownOptions: true,
  positional: '<action> [args...]',
  positionalDescription: 'list, remove-source <collection> <source-index>, merge <target> <source-collections...>',
  options: [
    { flag: '--apply', description: 'Apply the change to saip.yaml and stored documents (default: plan only)' },
    { flag: '--description <text>', description: 'Description for a merged collection' },
    { flag: '--json', description: 'Output JSON' },
  ],
  action: async (ctx: Context, options: Record<string, unknown>, positional?: string[], rawArgs?: string[]) => {
    const ui = (ctx as any).ui
    const env: Record<string, string | undefined> = mergedShellEnv()
    for (const [key, value] of Object.entries(env)) {
      if (value !== undefined && process.env[key] === undefined) process.env[key] = value
    }
    const raw = rawArgs?.length ? rawArgs : [...(positional ?? [])]
    const parsed = parseProviderArgs(raw, {
      name: 'collections',
      options: [
        { name: 'apply', type: 'boolean' },
        { name: 'description', type: 'string' },
        { name: 'json', type: 'boolean' },
      ],
    })
    const action = parsed.positionals[0]
    const json = parsed.options.json === true || options.json === true
    if (!action || !['list', 'remove-source', 'merge'].includes(action)) {
      ui?.show({ kind: 'raw', lines: ['Usage: saip collections <list|remove-source|merge> [options]'] })
      return
    }
    const path = configPath()
    const sourceText = readFileSync(path, 'utf8')
    if (action === 'list') {
      const doc = parseDocument(sourceText)
      const collections = configCollections(doc).map((collection) => ({
        name: collection.name,
        kind: collection.kind,
        evaluation: collection.evaluation === true,
        sources: (collection.sources ?? []).map((source, index) => ({ index, type: String(source.type), ...(source.url ? { url: source.url } : {}) })),
      }))
      if (json) ui?.show({ kind: 'raw', lines: JSON.stringify({ collections }, null, 2).split('\n') })
      else ui?.show({ kind: 'raw', lines: collections.flatMap((collection: any) => [`${collection.name} [${collection.kind}${collection.evaluation ? ', evaluation' : ''}] ${collection.sources.map((s: any) => `${s.index}:${s.type}${s.url ? `(${s.url})` : ''}`).join(', ') || '(no sources)'}`]) })
      return
    }
    const args = parsed.positionals.slice(1)
    const change = action === 'remove-source'
      ? (args.length >= 2 ? planRemoveSource(sourceText, args[0], Number(args[1])) : (() => { throw new Error('remove-source requires <collection> <source-index>') })())
      : (args.length >= 2 ? planMergeCollections(sourceText, args[0], args.slice(1), typeof parsed.options.description === 'string' ? parsed.options.description : undefined) : (() => { throw new Error('merge requires <target> <source-collections...>') })())
    const apply = parsed.options.apply === true || options.apply === true
    if (!apply) {
      if (json) ui?.show({ kind: 'raw', lines: JSON.stringify({ applied: false, ...change.summary, plan: change.plan }, null, 2).split('\n') })
      else ui?.show({ kind: 'raw', lines: ['dry-run; pass --apply to change config and storage', ...JSON.stringify(change.summary, null, 2).split('\n')] })
      return
    }
    const { ctx: appCtx } = await collectionsOperations(env)
    const dataDocuments = (appCtx as any).dataDocuments
    if (!dataDocuments?.applyCollectionLayout) throw new Error('inference app did not expose collection layout migration')
    const report = await dataDocuments.applyCollectionLayout(change.plan)
    writeConfigAtomically(path, change.nextText)
    if (json) ui?.show({ kind: 'raw', lines: JSON.stringify({ applied: true, ...change.summary, report }, null, 2).split('\n') })
    else ui?.show({ kind: 'raw', lines: [
      `applied ${report.operation}`,
      `documents: updated=${report.documents.updated} deleted=${report.documents.deleted} unchanged=${report.documents.unchanged}`,
      `sources: moved=${report.sources.moved} removed=${report.sources.removed} states=${report.sources.states_migrated}`,
      `collections: affected=${report.collections.affected.join(', ')} removed=${report.collections.removed.join(', ') || '(none)'}`,
      `parse_jobs: moved=${report.parse_jobs.moved} removed=${report.parse_jobs.removed}`,
      `rejections: updated=${report.rejections.updated}`,
      `cleanup: ${JSON.stringify(report.cleanup)}`,
    ] })
  },
}

function createCollectionsPlugin() {
  return {
    name: 'collectionsCommand',
    inject: ['commandRegistry'] as const,
    apply(ctx: Context) {
      ctx.commandRegistry!.register(spec)
    },
  }
}

export default createCollectionsPlugin()
