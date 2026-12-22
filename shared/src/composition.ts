/**
 * Profile composition model (#422).
 *
 * Collections, strategies, profiles, reviews and benchmark references are the declarations the
 * rest of SAIP compiles into adapters. The compiler validates the linkage at config time so a
 * strategy cannot quietly read a whole scope, a profile cannot consist of one leg, and a model
 * profile cannot become servable without its benchmark suites. The low-level
 * `AdapterDefinition` registry stays the runtime representation; this module produces it and
 * leaves the existing adapter compiler/serving machinery in place.
 */

import { validateRegistry } from './adapter-registry.js'
import type {
  AdapterDefinition, AdapterScope, CollectionKind, CompositeSpec, FeedbackSource, PromotionGate, ReviewKind,
} from './types.js'

export interface GitCollectionSource {
  type: 'git'
  /** Public HTTPS Git URL. Credentials, SSH and local paths are refused. */
  url: string
  ref?: string
  max_files?: number
  max_file_bytes?: number
}

export interface ArxivSearchDefinition {
  query: string
  categories?: string[]
  max_results?: number
  /** Inclusive lower submittedDate bound (ISO-8601); absent uses the previous sync cursor. */
  from_date?: string
  /** Inclusive upper submittedDate bound (ISO-8601); absent defaults to now. */
  to_date?: string
  /** Per-paper PDF size ceiling in bytes; defaults to the gateway ingestion limit. */
  max_file_bytes?: number
  /** Download the paper PDF and ingest its raw bytes instead of only the abstract. */
  full_text?: boolean
}

export interface ArxivCollectionSource {
  type: 'arxiv'
  searches: ArxivSearchDefinition[]
  /** Default for each saved search that omits its own `full_text`. */
  full_text?: boolean
}

export interface UploadsCollectionSource {
  type: 'uploads'
  formats?: string[]
}

/** A source contributed by an extension package; its shape is owned by that package. */
export interface CustomCollectionSource {
  type: string
  [key: string]: unknown
}

export type CollectionSource = GitCollectionSource | ArxivCollectionSource | UploadsCollectionSource | CustomCollectionSource

export interface CollectionSelector {
  tags?: string[]
  session_ids?: string[]
  since?: string
  until?: string
  /** Feedback provenance filter (#422); absent source on legacy records counts as human. */
  sources?: FeedbackSource[]
  /** Feedback review-kind filter (#422). */
  review_kinds?: ReviewKind[]
}

export interface CollectionDefinition {
  name: string
  kind: CollectionKind
  description?: string
  /** Knowledge collections own documents; sources are required. */
  sources?: CollectionSource[]
  /** Sessions and feedback collections are saved selectors, not source sets. */
  selector?: CollectionSelector
  /** Evaluation data is never attachable to a training strategy. */
  evaluation?: boolean
}

/**
 * Materialized collection view written by the inference gateway after config load and every
 * upload/delete. Knowledge document manifests carry the same membership from the other side.
 */
export interface CollectionManifest {
  name: string
  kind: CollectionKind
  evaluation: boolean
  /** Knowledge document ids, sorted. */
  members: string[]
  count: number
  updated_at: string
}

export interface StrategyDefinition {
  name: string
  description?: string
  /** Canonical training strategy plugin name (e.g. knowledge_embedding). */
  plugin: string
  /** Training checkpoint; profile legs must share it. */
  base: string
  scope?: AdapterScope
  project?: string
  user?: string
  /** Named collections consumed by this strategy. */
  collections: string[]
  /** Suite id measuring this strategy leg. */
  benchmark: string
  params?: Record<string, unknown>
  promotion?: PromotionGate
}

export interface ProfileStrategyRef {
  strategy: string
  /** Merge weight in the composite adapter. */
  weight: number
  /** Optional pinned component version. */
  version?: string
}

export interface ProfileDefinition {
  name: string
  description?: string
  /** Optional profile-level base; must agree with every leg. */
  base?: string
  scope?: AdapterScope
  project?: string
  user?: string
  strategies: ProfileStrategyRef[]
  merge?: { gain?: number; merge?: CompositeSpec['merge'] }
  /**
   * Benchmark weight per strategy name. Omitted means equal weights. Kept separate from
   * merge weights so a leg can be emphasized for composition and measured differently.
   */
  benchmarkWeights?: Record<string, number>
  promotion?: { gate?: 'profile-benchmark'; margin?: number }
}

export interface ReviewDefinition {
  name: string
  kind: ReviewKind
  /** Model reference; absent selects the kind's default (producer / configured decision model). */
  model?: string
  /** Feedback collection that receives this review's output. */
  feedback_collection?: string
  prompt_version?: string
  schema_version?: string
  description?: string
}

export interface CompositionInput {
  collections?: CollectionDefinition[]
  strategies?: StrategyDefinition[]
  profiles?: ProfileDefinition[]
  reviews?: ReviewDefinition[]
  /** Only ids are needed for strategy benchmark references. */
  suites?: Array<{ id: string }>
  /** Existing adapter definitions kept alongside compiled strategies and profiles. */
  adapters?: AdapterDefinition[]
  users?: Array<{ id: string; adapters: { inference?: string; training?: string } }>
  /** Optional extra plugin scopes for extension-provided strategies. */
  strategyPlugins?: Record<string, readonly string[]>
}

export interface CompositionError {
  path: string
  code: string
  message: string
}

export interface CompositionResult {
  valid: boolean
  errors: CompositionError[]
  /** Legacy adapters followed by compiled strategy leaves and profile composites. */
  adapters: AdapterDefinition[]
  collections: CollectionDefinition[]
  strategies: StrategyDefinition[]
  profiles: ProfileDefinition[]
  reviews: ReviewDefinition[]
}

/**
 * Built-in training plugins and the resolved data scopes they consume. A strategy definition
 * must attach collections whose kinds cover every scope the plugin consumes; extension packages
 * add their own entries through `strategyPlugins` until their implementations are registered.
 */
export const BUILTIN_STRATEGY_PLUGIN_SCOPES: Readonly<Record<string, readonly string[]>> = {
  knowledge_embedding: ['documents'],
  corrective_sft: ['sessions', 'feedback'],
  weighted_kto: ['sessions', 'feedback'],
}

const COLLECTION_KIND_SCOPE: Record<CollectionKind, string> = {
  knowledge: 'documents',
  sessions: 'sessions',
  feedback: 'feedback',
}

const COLLECTION_KINDS: readonly string[] = ['knowledge', 'sessions', 'feedback']
const SCOPES: readonly string[] = ['global', 'domain', 'project', 'user']
const MERGE_ALGORITHMS: readonly string[] = ['weighted_linear', 'ties', 'dare']
const REVIEW_KINDS: readonly string[] = ['success', 'reaction']
const FEEDBACK_SOURCES: readonly string[] = ['human', 'systemone', 'model-review']
const COLLECTION_SELECTOR_FIELDS: readonly string[] = [
  'tags', 'session_ids', 'since', 'until', 'sources', 'review_kinds',
]
const COLLECTION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const GIT_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0
const isFiniteNonNegative = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

function asList<T>(value: T[] | undefined, path: string, errors: CompositionError[]): T[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    errors.push({ path, code: 'invalid_section', message: 'must be a list' })
    return []
  }
  return value
}

function validateSource(source: unknown, path: string, errors: CompositionError[]): void {
  if (!isRecord(source)) {
    errors.push({ path, code: 'invalid_source', message: 'a source must be an object' })
    return
  }
  if (source.type === 'git') {
    if (!isNonEmptyString(source.url)) {
      errors.push({ path: `${path}.url`, code: 'invalid_source', message: 'git source requires a public HTTPS URL' })
      return
    }
    try {
      const url = new URL(source.url)
      if (url.protocol !== 'https:' || url.username || url.password) {
        errors.push({
          path: `${path}.url`,
          code: 'invalid_source',
          message: 'git source must be a public https URL with no credentials (SSH and local paths are refused)',
        })
      }
    } catch {
      errors.push({ path: `${path}.url`, code: 'invalid_source', message: 'git source URL is not a valid URL' })
    }
    if (source.ref !== undefined && (!isNonEmptyString(source.ref) || !GIT_REF.test(source.ref))) {
      errors.push({
        path: `${path}.ref`,
        code: 'invalid_source',
        message: 'git ref must start with a letter or digit and contain only letters, digits, ".", "_", "/" or "-"',
      })
    }
    for (const field of ['max_files', 'max_file_bytes'] as const) {
      const value = source[field]
      if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value <= 0)) {
        errors.push({ path: `${path}.${field}`, code: 'invalid_source', message: `${field} must be a positive integer` })
      }
    }
    return
  }
  if (source.type === 'arxiv') {
    if (!Array.isArray(source.searches) || source.searches.length === 0) {
      errors.push({ path: `${path}.searches`, code: 'invalid_source', message: 'arxiv source requires at least one saved search' })
      return
    }
    if (source.full_text !== undefined && typeof source.full_text !== 'boolean') {
      errors.push({ path: `${path}.full_text`, code: 'invalid_source', message: 'arxiv full_text must be a boolean' })
    }
    source.searches.forEach((search, i) => {
      if (!isRecord(search) || !isNonEmptyString(search.query)) {
        errors.push({ path: `${path}.searches[${i}].query`, code: 'invalid_source', message: 'arxiv saved search requires a query' })
      }
      if (isRecord(search) && search.categories !== undefined
        && (!Array.isArray(search.categories) || search.categories.some((c) => !isNonEmptyString(c)))) {
        errors.push({ path: `${path}.searches[${i}].categories`, code: 'invalid_source', message: 'arxiv categories must be a list of non-empty names' })
      }
      if (isRecord(search) && search.max_results !== undefined
        && (typeof search.max_results !== 'number' || !Number.isInteger(search.max_results) || search.max_results <= 0)) {
        errors.push({ path: `${path}.searches[${i}].max_results`, code: 'invalid_source', message: 'arxiv max_results must be a positive integer' })
      }
      if (isRecord(search) && search.full_text !== undefined && typeof search.full_text !== 'boolean') {
        errors.push({ path: `${path}.searches[${i}].full_text`, code: 'invalid_source', message: 'arxiv full_text must be a boolean' })
      }
      for (const dateKey of ['from_date', 'to_date'] as const) {
        const value = isRecord(search) ? search[dateKey] : undefined
        if (value !== undefined && (!isNonEmptyString(value) || Number.isNaN(Date.parse(value)))) {
          errors.push({ path: `${path}.searches[${i}].${dateKey}`, code: 'invalid_source', message: `arxiv ${dateKey} must be an ISO-8601 date` })
        }
      }
      if (isRecord(search) && search.max_file_bytes !== undefined
        && (typeof search.max_file_bytes !== 'number' || !Number.isInteger(search.max_file_bytes) || search.max_file_bytes <= 0)) {
        errors.push({ path: `${path}.searches[${i}].max_file_bytes`, code: 'invalid_source', message: 'arxiv max_file_bytes must be a positive integer' })
      }
    })
    return
  }
  if (source.type === 'uploads') {
    if (source.formats !== undefined && (!Array.isArray(source.formats) || source.formats.some((f) => !isNonEmptyString(f)))) {
      errors.push({ path: `${path}.formats`, code: 'invalid_source', message: 'uploads formats must be a list of names' })
    }
    return
  }
  // Extension-contributed source types are contributed as inference-target implementations; the
  // composition compiler accepts the generic declaration and the inference gateway verifies that
  // every configured custom type is actually registered by the gateway or a loaded package.
  if (isNonEmptyString(source.type) && /^[a-z][a-z0-9_-]*$/.test(source.type)) return
  errors.push({ path: `${path}.type`, code: 'invalid_source', message: `unknown collection source type: ${String(source.type)}` })
}

function validateCollectionSelector(selector: unknown, kind: CollectionKind, path: string, errors: CompositionError[]): void {
  if (!isRecord(selector)) {
    errors.push({ path, code: 'invalid_selector', message: 'selector must be an object' })
    return
  }
  for (const key of Object.keys(selector)) {
    if (!COLLECTION_SELECTOR_FIELDS.includes(key)) {
      errors.push({ path: `${path}.${key}`, code: 'invalid_selector', message: `unknown selector field: ${key}` })
    }
  }
  if (selector.session_ids !== undefined
    && (!Array.isArray(selector.session_ids) || selector.session_ids.some((id) => !isNonEmptyString(id)))) {
    errors.push({ path: `${path}.session_ids`, code: 'invalid_selector', message: 'session_ids must be a list of non-empty strings' })
  }
  for (const field of ['since', 'until'] as const) {
    if (selector[field] !== undefined
      && (!isNonEmptyString(selector[field]) || Number.isNaN(Date.parse(selector[field] as string)))) {
      errors.push({ path: `${path}.${field}`, code: 'invalid_selector', message: `${field} must be an ISO 8601 date/time` })
    }
  }
  if (selector.tags !== undefined) {
    errors.push({ path: `${path}.tags`, code: 'invalid_selector', message: 'tags are reserved and are not supported for session or feedback selectors' })
  }
  if (kind === 'sessions') {
    for (const field of ['sources', 'review_kinds'] as const) {
      if (selector[field] !== undefined) {
        errors.push({ path: `${path}.${field}`, code: 'invalid_selector', message: `${field} only applies to feedback collections` })
      }
    }
    return
  }
  if (selector.sources !== undefined
    && (!Array.isArray(selector.sources) || selector.sources.some((source) => !FEEDBACK_SOURCES.includes(String(source))))) {
    errors.push({ path: `${path}.sources`, code: 'invalid_selector', message: `sources must be a list drawn from ${FEEDBACK_SOURCES.join(', ')}` })
  }
  if (selector.review_kinds !== undefined
    && (!Array.isArray(selector.review_kinds) || selector.review_kinds.some((kind) => !REVIEW_KINDS.includes(String(kind))))) {
    errors.push({ path: `${path}.review_kinds`, code: 'invalid_selector', message: `review_kinds must be a list drawn from ${REVIEW_KINDS.join(', ')}` })
  }
}

function validateCollectionSourceList(collection: CollectionDefinition, path: string, errors: CompositionError[]): void {
  if (collection.kind === 'knowledge') {
    if (collection.selector !== undefined) {
      errors.push({ path: `${path}.selector`, code: 'invalid_selector', message: 'knowledge collections use sources, not a selector' })
    }
    if (!Array.isArray(collection.sources) || collection.sources.length === 0) {
      errors.push({ path: `${path}.sources`, code: 'missing_sources', message: 'a knowledge collection requires at least one source' })
      return
    }
    collection.sources.forEach((source, i) => validateSource(source, `${path}.sources[${i}]`, errors))
    return
  }
  if (collection.sources && collection.sources.length > 0) {
    errors.push({ path: `${path}.sources`, code: 'sources_not_supported', message: `${collection.kind} collections are saved selectors, not source sets` })
  }
  if (collection.selector !== undefined) {
    validateCollectionSelector(collection.selector, collection.kind, `${path}.selector`, errors)
  }
}

/**
 * Compile collections, strategies, profiles and reviews into the adapter registry shape and
 * report every problem that prevents that registry from being valid. The function is pure: the
 * input is not mutated and the output keeps deterministic declaration order.
 */
export function compileComposition(input: CompositionInput = {}): CompositionResult {
  const errors: CompositionError[] = []
  const legacyAdapters = asList(input.adapters, 'adapters', errors)
  const collections = asList(input.collections, 'collections', errors)
  const strategies = asList(input.strategies, 'strategies', errors)
  const profiles = asList(input.profiles, 'profiles', errors)
  const reviews = asList(input.reviews, 'reviews', errors)
  const suiteList = asList(input.suites, 'suites', errors)

  const suiteIds = new Set<string>()
  for (const suite of suiteList) {
    if (isRecord(suite) && isNonEmptyString(suite.id)) suiteIds.add(suite.id)
  }

  // Collections first: strategies and reviews reference them by name.
  const collectionMap = new Map<string, CollectionDefinition>()
  collections.forEach((collection, i) => {
    const path = `collections[${i}]`
    if (!isRecord(collection) || !isNonEmptyString(collection.name)) {
      errors.push({ path: `${path}.name`, code: 'invalid_collection', message: 'a collection requires a name' })
      return
    }
    if (!COLLECTION_NAME.test(collection.name)) {
      errors.push({
        path: `${path}.name`,
        code: 'invalid_collection_name',
        message: 'collection names must start with a letter or digit and contain only letters, digits, ".", "_" or "-"',
      })
      return
    }
    if (collectionMap.has(collection.name)) {
      errors.push({ path: `${path}.name`, code: 'duplicate_collection', message: `duplicate collection: ${collection.name}` })
      return
    }
    if (!COLLECTION_KINDS.includes(collection.kind)) {
      errors.push({ path: `${path}.kind`, code: 'invalid_collection_kind', message: `unknown collection kind: ${String(collection.kind)}` })
    }
    validateCollectionSourceList(collection, path, errors)
    collectionMap.set(collection.name, collection)
  })

  // Reviews write into feedback collections. They are validated before adapters so a bad
  // feedback collection is named once as a review problem, not as a missing training input.
  const reviewNames = new Set<string>()
  reviews.forEach((review, i) => {
    const path = `reviews[${i}]`
    if (!isRecord(review) || !isNonEmptyString(review.name)) {
      errors.push({ path: `${path}.name`, code: 'invalid_review', message: 'a review task requires a name' })
      return
    }
    if (reviewNames.has(review.name)) {
      errors.push({ path: `${path}.name`, code: 'duplicate_review', message: `duplicate review: ${review.name}` })
    }
    reviewNames.add(review.name)
    if (!REVIEW_KINDS.includes(review.kind)) {
      errors.push({ path: `${path}.kind`, code: 'invalid_review', message: `unknown review kind: ${String(review.kind)}` })
    }
    if (review.feedback_collection !== undefined) {
      const collection = collectionMap.get(String(review.feedback_collection))
      if (!collection || collection.kind !== 'feedback') {
        errors.push({
          path: `${path}.feedback_collection`,
          code: 'invalid_feedback_collection',
          message: `review feedback collection "${String(review.feedback_collection)}" must name a feedback collection`,
        })
      } else if (collection.selector && REVIEW_KINDS.includes(review.kind)) {
        if (collection.selector.sources !== undefined && !collection.selector.sources.includes('model-review')) {
          errors.push({
            path: `${path}.feedback_collection`,
            code: 'invalid_feedback_collection',
            message: `review feedback collection "${String(review.feedback_collection)}" excludes source model-review`,
          })
        }
        if (collection.selector.review_kinds !== undefined && !collection.selector.review_kinds.includes(review.kind)) {
          errors.push({
            path: `${path}.feedback_collection`,
            code: 'invalid_feedback_collection',
            message: `review feedback collection "${String(review.feedback_collection)}" excludes review kind ${review.kind}`,
          })
        }
      }
    }
    for (const field of ['model', 'prompt_version', 'schema_version'] as const) {
      if (review[field] !== undefined && !isNonEmptyString(review[field])) {
        errors.push({ path: `${path}.${field}`, code: 'invalid_review', message: `${field} must be a non-empty string` })
      }
    }
  })

  const pluginScopes: Record<string, readonly string[]> = { ...BUILTIN_STRATEGY_PLUGIN_SCOPES }
  for (const [plugin, scopes] of Object.entries(input.strategyPlugins ?? {})) {
    if (!Array.isArray(scopes) || scopes.some((s) => !isNonEmptyString(s))) {
      errors.push({ path: `strategyPlugins.${plugin}`, code: 'invalid_plugin_scope', message: 'plugin scopes must be a list of names' })
      continue
    }
    pluginScopes[plugin] = scopes
  }

  const legacyNames = new Set(legacyAdapters.filter((a) => isRecord(a) && typeof a.name === 'string').map((a) => a.name))
  const strategyNames = new Set<string>()
  const strategyMap = new Map<string, StrategyDefinition>()
  const compiledStrategies: AdapterDefinition[] = []

  strategies.forEach((strategy, i) => {
    const path = `strategies[${i}]`
    if (!isRecord(strategy) || !isNonEmptyString(strategy.name)) {
      errors.push({ path: `${path}.name`, code: 'invalid_strategy', message: 'a strategy requires a name' })
      return
    }
    if (strategyNames.has(strategy.name)) {
      errors.push({ path: `${path}.name`, code: 'duplicate_strategy', message: `duplicate strategy: ${strategy.name}` })
    }
    strategyNames.add(strategy.name)
    if (!strategyMap.has(strategy.name)) strategyMap.set(strategy.name, strategy)
    if (legacyNames.has(strategy.name)) {
      errors.push({ path: `${path}.name`, code: 'name_collision', message: `strategy name collides with a legacy adapter: ${strategy.name}` })
    }
    if (strategy.scope !== undefined && !SCOPES.includes(strategy.scope)) {
      errors.push({ path: `${path}.scope`, code: 'invalid_scope', message: `unknown adapter scope: ${String(strategy.scope)}` })
    }
    if (!isNonEmptyString(strategy.base)) {
      errors.push({ path: `${path}.base`, code: 'missing_base', message: 'a strategy requires a base checkpoint' })
    }
    if (strategy.promotion !== undefined) {
      const gate = isRecord(strategy.promotion) ? strategy.promotion.gate : undefined
      if (gate !== 'recall-benchmark' && gate !== 'profile-benchmark') {
        errors.push({ path: `${path}.promotion.gate`, code: 'invalid_promotion', message: 'unknown promotion gate' })
      }
    }

    const plugin = strategy.plugin
    const consumes = isNonEmptyString(plugin) ? pluginScopes[plugin] : undefined
    if (!consumes) {
      errors.push({ path: `${path}.plugin`, code: 'unknown_strategy_plugin', message: `no strategy plugin registered as "${String(plugin)}"` })
    }

    if (!Array.isArray(strategy.collections) || strategy.collections.length === 0) {
      errors.push({ path: `${path}.collections`, code: 'no_collections', message: 'a strategy must attach at least one collection' })
    } else {
      const refs = new Set<string>()
      const coveredScopes = new Set<string>()
      strategy.collections.forEach((ref, j) => {
        const refPath = `${path}.collections[${j}]`
        if (refs.has(ref)) {
          errors.push({ path: refPath, code: 'duplicate_collection_ref', message: `collection attached more than once: ${ref}` })
        }
        refs.add(ref)
        const collection = collectionMap.get(ref)
        if (!collection) {
          errors.push({ path: refPath, code: 'unknown_collection', message: `unknown collection: ${ref}` })
          return
        }
        if (collection.evaluation) {
          errors.push({ path: refPath, code: 'evaluation_collection', message: `evaluation collection "${ref}" cannot feed a training strategy` })
          return
        }
        const scope = COLLECTION_KIND_SCOPE[collection.kind]
        if (scope && consumes && !consumes.includes(scope)) {
          errors.push({
            path: refPath,
            code: 'unconsumed_collection',
            message: `strategy plugin "${String(plugin)}" does not consume ${collection.kind} collections`,
          })
        }
        if (scope) coveredScopes.add(scope)
      })
      if (consumes) {
        for (const scope of consumes) {
          if (!coveredScopes.has(scope)) {
            errors.push({
              path: `${path}.collections`,
              code: 'missing_collection_scope',
              message: `plugin "${String(plugin)}" consumes ${scope} but no attached collection provides it`,
            })
          }
        }
      }
    }

    if (!isNonEmptyString(strategy.benchmark) || !suiteIds.has(strategy.benchmark)) {
      errors.push({ path: `${path}.benchmark`, code: 'unknown_benchmark_suite', message: `unknown benchmark suite: ${String(strategy.benchmark)}` })
    }

    // A strategy with an unknown plugin has no trustworthy data_scopes; leave it out of the
    // compiled registry and let the error explain why no adapter exists.
    if (consumes && isNonEmptyString(strategy.name) && isNonEmptyString(plugin)) {
      compiledStrategies.push({
        name: strategy.name,
        scope: strategy.scope ?? 'global',
        ...(strategy.project ? { project: strategy.project } : {}),
        ...(strategy.user ? { user: strategy.user } : {}),
        ...(strategy.description ? { description: strategy.description } : {}),
        trainable: true,
        ...(isNonEmptyString(strategy.base) ? { base: strategy.base } : {}),
        training: {
          strategy: plugin,
          data_scopes: [...consumes],
          ...(Array.isArray(strategy.collections) && strategy.collections.length
            ? { collections: strategy.collections.filter((ref) => typeof ref === 'string') }
            : {}),
          ...(strategy.params && isRecord(strategy.params) ? { params: strategy.params } : {}),
        },
        ...(strategy.promotion ? { promotion: strategy.promotion } : {}),
      })
    }
  })

  const profileNames = new Set<string>()
  const compiledProfiles: AdapterDefinition[] = []
  profiles.forEach((profile, i) => {
    const path = `profiles[${i}]`
    if (!isRecord(profile) || !isNonEmptyString(profile.name)) {
      errors.push({ path: `${path}.name`, code: 'invalid_profile', message: 'a profile requires a name' })
      return
    }
    if (profileNames.has(profile.name)) {
      errors.push({ path: `${path}.name`, code: 'duplicate_profile', message: `duplicate profile: ${profile.name}` })
    }
    profileNames.add(profile.name)
    if (legacyNames.has(profile.name) || strategyNames.has(profile.name)) {
      errors.push({ path: `${path}.name`, code: 'name_collision', message: `profile name collides with an adapter or strategy: ${profile.name}` })
    }
    if (profile.scope !== undefined && !SCOPES.includes(profile.scope)) {
      errors.push({ path: `${path}.scope`, code: 'invalid_scope', message: `unknown adapter scope: ${String(profile.scope)}` })
    }

    const members = Array.isArray(profile.strategies) ? profile.strategies : []
    if (members.length < 2) {
      errors.push({ path: `${path}.strategies`, code: 'profile_too_few_strategies', message: 'a profile requires at least two strategy legs' })
    }
    const memberNames = new Set<string>()
    let declaredWeight = 0
    members.forEach((member, j) => {
      const mpath = `${path}.strategies[${j}]`
      if (!isRecord(member) || !isNonEmptyString(member.strategy)) {
        errors.push({ path: `${mpath}.strategy`, code: 'unknown_strategy', message: 'a profile leg requires a strategy name' })
        return
      }
      if (memberNames.has(member.strategy)) {
        errors.push({ path: `${mpath}.strategy`, code: 'duplicate_profile_strategy', message: `profile lists "${member.strategy}" more than once` })
      }
      memberNames.add(member.strategy)
      if (!strategyMap.has(member.strategy)) {
        errors.push({ path: `${mpath}.strategy`, code: 'unknown_strategy', message: `unknown strategy: ${member.strategy}` })
      }
      if (!isFiniteNonNegative(member.weight)) {
        errors.push({ path: `${mpath}.weight`, code: 'invalid_weight', message: 'merge weight must be finite and >= 0' })
      } else {
        declaredWeight += member.weight
      }
      if (member.version !== undefined && !isNonEmptyString(member.version)) {
        errors.push({ path: `${mpath}.version`, code: 'invalid_profile', message: 'version must be a non-empty string' })
      }
    })
    if (members.length > 0 && declaredWeight <= 0) {
      errors.push({ path: `${path}.strategies`, code: 'invalid_weight', message: 'profile merge weights must sum above zero' })
    }

    const legBases = [...memberNames]
      .map((name) => strategyMap.get(name)?.base)
      .filter((base): base is string => isNonEmptyString(base))
    if (profile.base !== undefined) {
      if (!isNonEmptyString(profile.base)) {
        errors.push({ path: `${path}.base`, code: 'invalid_profile', message: 'base must be a non-empty string' })
      } else if (legBases.some((base) => base !== profile.base)) {
        errors.push({ path: `${path}.base`, code: 'profile_base_mismatch', message: 'all strategy legs must share the profile base' })
      }
    } else if (legBases.length > 0 && legBases.some((base) => base !== legBases[0])) {
      errors.push({ path: `${path}.strategies`, code: 'profile_base_mismatch', message: 'all strategy legs must share one base checkpoint' })
    }

    let benchmarkWeights: Record<string, number> | undefined
    if (profile.benchmarkWeights !== undefined) {
      if (!isRecord(profile.benchmarkWeights)) {
        errors.push({ path: `${path}.benchmarkWeights`, code: 'invalid_weight', message: 'benchmarkWeights must be an object keyed by strategy' })
      } else {
        benchmarkWeights = {}
        for (const [name, weight] of Object.entries(profile.benchmarkWeights)) {
          if (!memberNames.has(name)) {
            errors.push({ path: `${path}.benchmarkWeights.${name}`, code: 'unknown_benchmark_weight', message: `benchmark weight names unknown profile leg: ${name}` })
          }
          if (!isFiniteNonNegative(weight)) {
            errors.push({ path: `${path}.benchmarkWeights.${name}`, code: 'invalid_weight', message: 'benchmark weight must be finite and >= 0' })
          }
          benchmarkWeights[name] = weight
        }
        for (const name of memberNames) {
          if (!Object.prototype.hasOwnProperty.call(profile.benchmarkWeights, name)) {
            errors.push({ path: `${path}.benchmarkWeights.${name}`, code: 'missing_benchmark_weight', message: `profile leg "${name}" has no benchmark weight` })
          }
        }
        if (Object.values(profile.benchmarkWeights).every(isFiniteNonNegative)
          && Object.values(profile.benchmarkWeights).reduce((a, b) => a + b, 0) <= 0) {
          errors.push({ path: `${path}.benchmarkWeights`, code: 'invalid_weight', message: 'benchmark weights must sum above zero' })
        }
      }
    }

    let mergeGain = 1
    let mergeAlgorithm: CompositeSpec['merge'] = 'weighted_linear'
    if (profile.merge !== undefined) {
      if (!isRecord(profile.merge)) {
        errors.push({ path: `${path}.merge`, code: 'invalid_merge', message: 'merge must be an object' })
      } else {
        if (profile.merge.gain !== undefined) {
          if (!isFiniteNonNegative(profile.merge.gain)) {
            errors.push({ path: `${path}.merge.gain`, code: 'invalid_weight', message: 'merge gain must be finite and >= 0' })
          } else {
            mergeGain = profile.merge.gain
          }
        }
        if (profile.merge.merge !== undefined) {
          if (!MERGE_ALGORITHMS.includes(profile.merge.merge)) {
            errors.push({ path: `${path}.merge.merge`, code: 'invalid_merge', message: `unknown merge algorithm: ${String(profile.merge.merge)}` })
          } else {
            mergeAlgorithm = profile.merge.merge
          }
        }
      }
    }

    let margin: number | undefined
    if (profile.promotion !== undefined) {
      if (!isRecord(profile.promotion)) {
        errors.push({ path: `${path}.promotion`, code: 'invalid_promotion', message: 'promotion must be an object' })
      } else {
        if (profile.promotion.gate !== undefined && profile.promotion.gate !== 'profile-benchmark') {
          errors.push({ path: `${path}.promotion.gate`, code: 'invalid_promotion', message: 'a profile promotion gate must be profile-benchmark' })
        }
        if (profile.promotion.margin !== undefined) {
          if (!isFiniteNonNegative(profile.promotion.margin)) {
            errors.push({ path: `${path}.promotion.margin`, code: 'invalid_promotion', message: 'promotion margin must be finite and >= 0' })
          } else {
            margin = profile.promotion.margin
          }
        }
      }
    }

    // Compute the normalized benchmark weights and suite map for the compiled adapter. An
    // omitted map means equal weights; the runtime gate needs explicit numbers.
    const weights = benchmarkWeights ?? Object.fromEntries(
      [...memberNames].map((name) => [name, memberNames.size ? 1 / memberNames.size : 0]),
    )
    const benchmarkSuites = Object.fromEntries(
      [...memberNames]
        .map((name) => [name, strategyMap.get(name)?.benchmark] as const)
        .filter((entry): entry is readonly [string, string] => isNonEmptyString(entry[1])),
    )
    const components = (members ?? [])
      .filter((member) => isRecord(member) && isNonEmptyString(member.strategy))
      .map((member) => ({
        adapter: member.strategy,
        weight: typeof member.weight === 'number' && Number.isFinite(member.weight) ? member.weight : 0,
        ...(isNonEmptyString(member.version) ? { version: member.version } : {}),
      }))
    const base = isNonEmptyString(profile.base) ? profile.base : legBases[0]
    compiledProfiles.push({
      name: profile.name,
      scope: profile.scope ?? 'global',
      ...(profile.project ? { project: profile.project } : {}),
      ...(profile.user ? { user: profile.user } : {}),
      ...(profile.description ? { description: profile.description } : {}),
      trainable: false,
      ...(base ? { base } : {}),
      composite: {
        gain: mergeGain,
        merge: mergeAlgorithm,
        components,
      },
      promotion: {
        gate: 'profile-benchmark',
        ...(margin !== undefined ? { margin } : {}),
      },
      profile: {
        benchmarkWeights: weights,
        benchmarkSuites,
      },
    })
  })

  const adapters = [...legacyAdapters, ...compiledStrategies, ...compiledProfiles]
  const registry = validateRegistry({ adapters, users: input.users })
  for (const error of registry.errors) {
    errors.push({ path: error.path, code: error.code, message: error.message })
  }

  return {
    valid: errors.length === 0,
    errors,
    adapters,
    collections,
    strategies,
    profiles,
    reviews,
  }
}
