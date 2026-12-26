#!/usr/bin/env node
/**
 * Held-out training-scope isolation verifier (#553; follow-up to #551).
 *
 * Loads the shipped saip.yaml, merges extension definitions, and resolves every training selector
 * used by the engineer strategies: named training collections (knowledge, sessions and feedback),
 * every configured `library:<name>` prefix, the wide `documents` / `sessions` / `feedback` scopes,
 * and any selectors declared by the strategies themselves. It fails if any resolved key belongs to
 * `engineer-knowledge-eval` or any other evaluation-role collection.
 *
 * Two storage modes:
 *   default/live  - resolve against the configured deployment storage (requires its credentials);
 *   --hermetic    - build an in-memory fixture from the same shipped definitions and strategies,
 *                   deliberately seeding overlap between training collections/wide scopes and
 *                   fabricated evaluation-role collections. This is the CI-safe mode.
 *
 * The selector list is intentionally derived from the shipped configuration and definitions rather
 * than hard-coded. To extend it, add the selector to `selectorsForConfig`/`selectorsForStrategy` and
 * seed its keys in `buildHermeticFixture`; to add a strategy, put it in the `engineer` profile (or
 * name it `engineer-*`) and it is checked automatically.
 */
import { existsSync, readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const REPO = fileURLToPath(new URL('..', import.meta.url))
export const WIDE_SCOPES = ['documents', 'sessions', 'feedback']

export class ScopeIsolationError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`)
    this.name = 'ScopeIsolationError'
    this.code = code
  }
}

export function parseScopeIsolationArgs(argv = []) {
  const opts = { hermetic: false, json: false, help: false, config: 'saip.yaml' }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--hermetic') opts.hermetic = true
    else if (arg === '--json') opts.json = true
    else if (arg === '--config') opts.config = argv[++i]
    else if (arg.startsWith('--config=')) opts.config = arg.slice('--config='.length)
    else throw new ScopeIsolationError('usage', `unknown argument: ${arg}`)
  }
  if (!opts.config) throw new ScopeIsolationError('usage', 'missing value for --config')
  return opts
}

function readDotEnv(path) {
  if (!existsSync(path)) return {}
  const env = {}
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim())
    if (!match) continue
    let value = match[2].trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1)
    env[match[1]] = value
  }
  return env
}

function selectorKey(selector) {
  return `${selector.kind}:${selector.target}`
}

function addSelector(map, selector) {
  const key = selectorKey(selector)
  if (!map.has(key)) map.set(key, selector)
}

/** Every non-evaluation named collection, every configured library prefix, and all wide scopes. */
export function selectorsForConfig(config, definitions) {
  const selectors = new Map()
  for (const collection of definitions.collections ?? []) {
    if (collection.evaluation === true) continue
    addSelector(selectors, {
      kind: 'collection', target: collection.name, label: `collection:${collection.name}`,
      collectionKind: collection.kind, source: 'collections',
    })
  }
  const libraries = Array.isArray(config.libraries) ? config.libraries : []
  for (const library of libraries) {
    if (!library?.name) continue
    const target = `library:${library.name}`
    addSelector(selectors, { kind: 'library', target, label: target, source: 'libraries' })
  }
  for (const scope of WIDE_SCOPES) addSelector(selectors, { kind: 'wide', target: scope, label: scope, source: 'wide' })
  return [...selectors.values()]
}

/** Selectors explicitly declared by one engineer strategy. */
export function selectorsForStrategy(strategy) {
  const selectors = new Map()
  for (const entry of strategy.collections ?? []) {
    const name = typeof entry === 'string' ? entry : entry?.name
    if (!name) continue
    addSelector(selectors, {
      kind: 'collection', target: name, label: `collection:${name}`,
      source: `strategy:${strategy.name}.collections`,
    })
  }
  for (const scope of strategy.data_scopes ?? []) {
    if (typeof scope !== 'string' || !scope) continue
    if (scope.startsWith('library:')) {
      addSelector(selectors, { kind: 'library', target: scope, label: scope, source: `strategy:${strategy.name}.data_scopes` })
    } else {
      addSelector(selectors, { kind: 'wide', target: scope, label: scope, source: `strategy:${strategy.name}.data_scopes` })
    }
  }
  return [...selectors.values()]
}

function mergeSelectors(...lists) {
  const selectors = new Map()
  for (const list of lists) for (const selector of list) addSelector(selectors, selector)
  return [...selectors.values()]
}

/** Engineer strategies = profile legs plus any strategy named engineer-*. */
export function engineerStrategyNames(definitions) {
  const names = []
  const profile = (definitions.profiles ?? []).find((item) => item?.name === 'engineer')
  for (const entry of profile?.strategies ?? []) {
    const name = typeof entry === 'string' ? entry : entry?.strategy ?? entry?.name
    if (name && !names.includes(name)) names.push(name)
  }
  for (const strategy of definitions.strategies ?? []) {
    if (typeof strategy?.name === 'string' && strategy.name.startsWith('engineer-') && !names.includes(strategy.name)) names.push(strategy.name)
  }
  return names
}

function jobFor(selector) {
  return selector.kind === 'collection'
    ? { collections: [selector.target] }
    : { data_scopes: [selector.target] }
}

async function seedKnowledgeDocument(storage, docs, id) {
  docs[id] = { id }
  await storage.put(`knowledge/${id}/processed.md`, `# ${id}\n`)
  await storage.put(`knowledge/${id}/manifest.json`, JSON.stringify({
    id, processed_key: `knowledge/${id}/processed.md`, source_key: `knowledge/${id}/source.md`,
  }))
}

async function seedCollection(storage, definition, members) {
  await storage.put(`collections/${definition.name}/manifest.json`, JSON.stringify({
    name: definition.name, kind: definition.kind, evaluation: definition.evaluation === true,
    members, count: members.length, updated_at: '2026-12-26T00:00:00Z',
  }))
}

/**
 * Hermetic fixture: use the real shipped definitions, but seed both training and fabricated
 * evaluation members so every selector actually resolves. Training manifests deliberately contain
 * an evaluation member and a manifest-only evaluation collection is seeded too; a regression in
 * scope filtering therefore fails loudly instead of passing on an empty fixture.
 */
export async function buildHermeticFixture(storage, definitions, config = {}) {
  const docs = {}
  const evalKnowledgeIds = []
  let evalIndex = 0
  for (const definition of definitions.collections ?? []) {
    if (definition.kind !== 'knowledge' || definition.evaluation !== true) continue
    const id = `doc-eval-${++evalIndex}`
    evalKnowledgeIds.push(id)
    await seedKnowledgeDocument(storage, docs, id)
    await seedCollection(storage, definition, [id])
  }
  const unconfiguredEvalId = 'doc-eval-unconfigured-1'
  await seedKnowledgeDocument(storage, docs, unconfiguredEvalId)
  await seedCollection(storage, { name: 'scope-guard-eval-unconfigured', kind: 'knowledge', evaluation: true }, [unconfiguredEvalId])
  evalKnowledgeIds.push(unconfiguredEvalId)

  let trainIndex = 0
  for (const definition of definitions.collections ?? []) {
    if (definition.kind !== 'knowledge' || definition.evaluation === true) continue
    const id = `doc-train-${++trainIndex}`
    await seedKnowledgeDocument(storage, docs, id)
    // Fabricated overlap: the training collection's own members include evaluation documents too.
    await seedCollection(storage, definition, [id, ...evalKnowledgeIds])
  }
  await storage.put('knowledge/_index.json', JSON.stringify({ documents: docs }))

  // Training and held-out session/feedback records, with fabricated evaluation-role selectors.
  // Seed any session ids named by shipped evaluation selectors so a future selector is exercised too.
  const sessionIds = new Set(['s-train-1', 's-eval-1'])
  for (const definition of definitions.collections ?? []) {
    if (definition.evaluation !== true) continue
    for (const id of definition.selector?.session_ids ?? []) if (typeof id === 'string' && id) sessionIds.add(id)
  }
  for (const id of sessionIds) {
    await storage.put(`sessions/${id}/conversation.jsonl`, `{"role":"user","content":"${id}"}\n`)
    await storage.put(`sessions/${id}/manifest.json`, JSON.stringify({ id, started_at: '2026-12-26T00:00:00Z' }))
    await storage.put(`feedback/feed-${id}.json`, JSON.stringify({
      id: `feed-${id}`, session_id: id, source: 'human', review_kind: 'success', created_at: '2026-12-26T00:00:00Z',
    }))
  }

  const fixtureEvaluationDefinitions = [
    { name: 'scope-guard-eval-sessions', kind: 'sessions', evaluation: true, selector: { session_ids: ['s-eval-1'] } },
    { name: 'scope-guard-eval-feedback', kind: 'feedback', evaluation: true, selector: { session_ids: ['s-eval-1'] } },
  ]
  const fixtureLibraryName = 'scope-guard-fixture'
  const knowledgeKeys = Object.keys(docs).map((id) => `knowledge/${id}/processed.md`)
  const libraryNames = new Set([fixtureLibraryName])
  for (const library of Array.isArray(config.libraries) ? config.libraries : []) if (library?.name) libraryNames.add(library.name)
  for (const name of libraryNames) {
    await storage.put(`libraries/${name}/manifest.json`, JSON.stringify({
      name, members: knowledgeKeys.sort(), count: knowledgeKeys.length, updated_at: '2026-12-26T00:00:00Z',
    }))
  }
  return {
    definitions: { ...definitions, collections: [...(definitions.collections ?? []), ...fixtureEvaluationDefinitions] },
    extraSelectors: [{
      kind: 'library', target: `library:${fixtureLibraryName}`, label: `library:${fixtureLibraryName}`,
      source: 'hermetic-fixture',
    }],
    fabricatedEvaluationCollections: [
      'scope-guard-eval-unconfigured', ...fixtureEvaluationDefinitions.map((item) => item.name),
    ],
    fabricatedLibrary: fixtureLibraryName,
  }
}

export async function verifyTrainingScopeIsolation(options = {}) {
  const mode = options.hermetic ? 'hermetic' : 'live'
  const configPath = resolve(options.config ?? resolve(REPO, 'saip.yaml'))
  if (!existsSync(configPath)) throw new ScopeIsolationError('config_missing', `config not found: ${configPath}`)
  const env = { ...process.env, ...(mode === 'live' ? readDotEnv(resolve(REPO, '.env')) : {}) }
  const loadModule = (relative) => import(pathToFileURL(resolve(REPO, relative)).href)
  let loadConfig
  let loadExtensions
  let resolveExtensionsRoot
  let MemoryStorage
  let storageProviderFor
  let resolveScopes
  let resolveEvaluationMemberKeys
  let resolveEvaluationScopes
  try {
    ;({ loadConfig } = await loadModule('inference/dist/lib/config.js'))
    ;({ loadExtensions, resolveExtensionsRoot } = await loadModule('extensions/dist/index.js'))
    ;({ MemoryStorage, storageProviderFor } = await loadModule('shared/dist/storage.js'))
    ;({ resolveScopes, resolveEvaluationMemberKeys, resolveEvaluationScopes } = await loadModule('shared/dist/scopes.js'))
  } catch (error) {
    throw new ScopeIsolationError('build_missing', `cannot load built verification modules: ${error?.message ?? error}`)
  }
  const config = loadConfig(configPath)
  const extensionResult = await loadExtensions({
    rootDir: resolveExtensionsRoot({ configPath, env }),
    packages: config.extensions ?? [],
    targets: ['training'],
    existingDefinitions: {
      collections: config.collections ?? [],
      strategies: config.strategies ?? [],
      profiles: Array.isArray(config.profiles) ? config.profiles : [],
      reviews: config.reviews ?? [],
      suites: config.suites ?? [],
    },
    existingSource: 'configuration',
  })
  if (!extensionResult.valid) {
    throw new ScopeIsolationError('invalid_extensions', extensionResult.errors.map((e) => `${e.code}@${e.path}: ${e.message}`).join('; '))
  }
  let definitions = extensionResult.definitions
  const strategyNames = engineerStrategyNames(definitions)
  if (strategyNames.length === 0) throw new ScopeIsolationError('no_engineer_strategies', 'no engineer profile strategies found')

  let storage
  if (mode === 'hermetic') {
    storage = new MemoryStorage()
  } else {
    try {
      storage = await storageProviderFor({ config, env })
    } catch (error) {
      throw new ScopeIsolationError('storage_unavailable', `cannot resolve deployment storage: ${error?.message ?? error}`)
    }
  }
  try {
    let extraSelectors = []
    let fixtureInfo
    if (mode === 'hermetic') {
      fixtureInfo = await buildHermeticFixture(storage, definitions, config)
      definitions = fixtureInfo.definitions
      extraSelectors = fixtureInfo.extraSelectors
    }
    const evaluationKeys = await resolveEvaluationMemberKeys(storage, definitions.collections ?? [])
    const evaluationNames = new Set([
      ...(definitions.collections ?? []).filter((item) => item.evaluation === true).map((item) => item.name),
    ])
    for (const key of (await storage.list('collections/')).filter((item) => item.endsWith('/manifest.json'))) {
      try {
        const manifest = JSON.parse(await storage.get(key))
        if (manifest?.evaluation === true && manifest?.name) evaluationNames.add(manifest.name)
      } catch { /* corrupt manifests cannot supply evaluation keys */ }
    }
    const evaluationCollectionDetails = []
    for (const name of [...evaluationNames].sort()) {
      const definition = (definitions.collections ?? []).find((item) => item.name === name)
      let status = 'manifest-only'
      let keyCount = null
      if (definition) {
        const resolution = await resolveEvaluationScopes([name], storage, definitions.collections ?? [])
        if (resolution.ok) { status = 'resolved'; keyCount = resolution.scopes.reduce((sum, scope) => sum + scope.keys.length, 0) }
        else { status = resolution.error?.code ?? 'unresolved'; keyCount = 0 }
      }
      evaluationCollectionDetails.push({ name, kind: definition?.kind ?? null, status, keyCount })
    }

    const configSelectors = mergeSelectors(selectorsForConfig(config, definitions), extraSelectors)
    const strategies = strategyNames.map((name) => definitions.strategies.find((strategy) => strategy.name === name) ?? { name, missing: true })
    const selectors = mergeSelectors(configSelectors, ...strategies.map((strategy) => (strategy.missing ? [] : selectorsForStrategy(strategy))))
    const checks = []
    const leaks = []
    const errors = []
    const empty = []
    const resolutionCache = new Map()
    for (const strategy of strategies) {
      if (strategy.missing) {
        errors.push({ strategy: strategy.name, selector: null, code: 'strategy_missing', message: `strategy "${strategy.name}" is referenced but not defined` })
        continue
      }
      const strategySelectors = mergeSelectors(configSelectors, selectorsForStrategy(strategy))
      for (const selector of strategySelectors) {
        const cacheKey = selectorKey(selector)
        let resolution = resolutionCache.get(cacheKey)
        if (!resolution) {
          resolution = await resolveScopes({ ...jobFor(selector), strategy: strategy.name }, storage, definitions.collections ?? [])
          resolutionCache.set(cacheKey, resolution)
        }
        let status = 'resolved'
        let keys = []
        let error
        if (resolution.ok) {
          keys = [...new Set(resolution.scopes.flatMap((scope) => scope.keys))].sort()
        } else if (resolution.error?.code === 'empty_scope') {
          status = 'empty'
          error = resolution.error.message
        } else {
          status = 'error'
          error = resolution.error?.message ?? 'unknown resolution error'
          errors.push({ strategy: strategy.name, selector: selector.label, code: resolution.error?.code ?? 'resolution_error', message: error })
        }
        const leaked = keys.filter((key) => evaluationKeys.has(key))
        if (leaked.length) {
          status = 'leak'
          for (const key of leaked) {
            leaks.push({ strategy: strategy.name, selector: selector.label, source: selector.source, key })
          }
        }
        if (status === 'empty') empty.push({ strategy: strategy.name, selector: selector.label, source: selector.source, message: error })
        checks.push({
          strategy: strategy.name, selector: selector.label, kind: selector.kind, source: selector.source,
          ...(selector.collectionKind ? { collectionKind: selector.collectionKind } : {}),
          status, resolvedCount: keys.length, evalKeyCount: leaked.length,
        })
      }
    }
    const ok = leaks.length === 0 && errors.length === 0 && (mode !== 'hermetic' || empty.length === 0)
    return {
      ok, mode, config: configPath.startsWith(REPO) ? `./${relative(REPO, configPath)}` : configPath,
      engineerProfile: 'engineer', strategies: strategies.map((strategy) => strategy.name), selectors, checks,
      evaluation: {
        collections: [...evaluationNames].sort(), details: evaluationCollectionDetails,
        keyCount: evaluationKeys.size,
      },
      leaks, errors,
      ...(empty.length ? { empty } : {}),
      ...(fixtureInfo ? {
        hermeticFixture: {
          fabricatedEvaluationCollections: fixtureInfo.fabricatedEvaluationCollections,
          fabricatedLibrary: fixtureInfo.fabricatedLibrary,
        },
      } : {}),
    }
  } finally {
    await storage?.close?.()
  }
}

function printHuman(result) {
  console.log(`scope isolation ${result.ok ? 'PASS' : 'FAIL'} (${result.mode})`)
  console.log(`strategies: ${result.strategies.join(', ')}`)
  console.log(`selectors: ${result.selectors.map((selector) => `${selector.kind}:${selector.target}`).join(', ')}`)
  console.log(`evaluation collections (${result.evaluation.collections.length}), keys ${result.evaluation.keyCount}`)
  const empties = result.checks.filter((check) => check.status === 'empty')
  if (empties.length) console.log(`empty selectors: ${empties.map((check) => check.selector).join(', ')}`)
  if (result.leaks.length) {
    console.log('LEAKS:')
    for (const leak of result.leaks) console.log(`  strategy=${leak.strategy} selector=${leak.selector} key=${leak.key}`)
  }
  if (result.errors.length) {
    console.log('ERRORS:')
    for (const error of result.errors) console.log(`  strategy=${error.strategy} selector=${error.selector ?? '—'} ${error.code}: ${error.message}`)
  }
}

async function main(argv = process.argv.slice(2)) {
  let opts
  try { opts = parseScopeIsolationArgs(argv) } catch (error) {
    console.error(`error: ${error.message}`)
    return 2
  }
  if (opts.help) {
    console.log('Usage: node tools/verify-training-scope-isolation.mjs [--hermetic] [--json] [--config <path>]')
    console.log('Resolves every engineer training selector (named collections, libraries, wide documents/sessions/feedback, strategy scopes)')
    console.log('and fails if any resolved key belongs to engineer-knowledge-eval or any evaluation-role collection.')
    console.log('Default mode uses deployment storage; --hermetic builds an in-memory fixture from the shipped config for CI.')
    return 0
  }
  try {
    const result = await verifyTrainingScopeIsolation({ hermetic: opts.hermetic, config: opts.config })
    if (opts.json) console.log(JSON.stringify(result, null, 2))
    else printHuman(result)
    return result.ok ? 0 : 1
  } catch (error) {
    if (opts.json) console.error(`error: ${error?.message ?? error}`)
    else console.error(`error: ${error?.message ?? error}`)
    return error?.code === 'usage' ? 2 : 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main()
}
