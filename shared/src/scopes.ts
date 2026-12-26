/**
 * Scope resolution (#196, design record §P1).
 *
 * An adapter's `data_scopes` names *where* a training strategy reads, not *what* it reads:
 * `sessions`, `feedback`, `documents`, or a saved selector `library:<name>`. Turning those strings
 * into concrete member keys is the first stage of the pipeline, and it lives in `@saip/shared`
 * because both gateways need the same answer — inference materializes library manifests against
 * the knowledge index, training resolves the same scopes into a dataset, and two implementations of
 * "which object is a document" is precisely the drift #196 exists to remove.
 *
 * Everything here goes through the `StorageProvider` seam. That is not ceremony: the same code runs
 * against memory in tests, the in-process fake S3 in the loop e2e, and real R2 in production, and a
 * concrete client anywhere in this path would make the hermetic tier a lie.
 *
 * The load-bearing decision is that **nothing here can produce a silent empty result**. Every path
 * that could yield zero members returns a structured failure instead, because training on zero
 * records does not error — it "succeeds" and shifts the adapter's weights toward forgetting, with a
 * green job record as the only trace.
 */
import type { StorageProvider } from './storage.js'
import type { CollectionDefinition, CollectionSelector } from './composition.js'
import type { CollectionKind, LearningJobRecord, ResolvedCollection } from './types.js'

export type ScopeKind = 'sessions' | 'feedback' | 'documents' | 'library'

export interface ResolvedScope {
  /** The scope string exactly as the adapter or request declared it. */
  scope: string
  kind: ScopeKind
  /** Name of the resolved collection, when this scope came from named collections. */
  collection?: string
  /** Member keys, sorted, all confirmed present at resolution time. */
  keys: string[]
}

export type ScopeError = { code: 'no_scopes' | 'unknown_scope' | 'library_not_found' | 'library_empty' | 'empty_scope'
  | 'collection_not_found' | 'collection_not_materialized' | 'evaluation_collection' | 'invalid_collection_selector'; message: string }

export type ScopeResolution = { ok: true; scopes: ResolvedScope[] } | { ok: false; error: ScopeError }

/** Minimal job shape: resolution needs the scopes and an optional id narrowing, nothing else. */
type ScopeInput = Pick<LearningJobRecord, 'data_scopes'>
  & Partial<Pick<LearningJobRecord, 'data_ids' | 'collections' | 'resolved_collections'>>

const LIBRARY_PREFIX = 'library:'

/**
 * Which object represents a knowledge document, given everything stored under its prefix.
 *
 * Preference order is the #198 retention layout: `processed.md` (what a dataset wants), then
 * `source.*` (raw bytes, re-processable), then the pre-#198 `content.*` (processed text stored as
 * the only object). Both gateways call this instead of each keeping a copy of the rule.
 */
export function selectKnowledgeObject(keys: string[]): string | undefined {
  const relevant = keys.filter((k) => !k.endsWith('manifest.json') && !k.endsWith('_index.json'))
  return relevant.find((k) => k.endsWith('/processed.md'))
    ?? relevant.find((k) => /\/source\.[a-z0-9]+$/i.test(k))
    ?? relevant.find((k) => /\/content\.[a-z0-9]+$/i.test(k))
    ?? relevant[0]
}

/** Does a storage key belong to one of the requested record ids? Keys are `<prefix>/<id>/…` or `<prefix>/<id>.json`. */
function matchesId(key: string, ids: string[]): boolean {
  return ids.some((id) => key.includes(`/${id}/`) || key.endsWith(`/${id}.json`) || key.endsWith(`/${id}.jsonl`))
}

/**
 * Resolve every scope on a job.
 *
 * Order matters: the first unresolvable scope aborts, so a partially-resolved dataset can never be
 * assembled. The alternative — skip the dead scope, train on the rest — produces a job record that
 * says `succeeded` while silently excluding the corpus the operator meant to include.
 */
/** Concurrency-limited map: independent reads run together, bounded so a huge corpus cannot open
 *  hundreds of sockets at once. Results keep input order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const i = next++
      if (i >= items.length) return
      out[i] = await fn(items[i])
    }
  })
  await Promise.all(workers)
  return out
}

type ScopeOutcome = { ok: true; resolved: ResolvedScope } | { ok: false; error: ScopeError }

/**
 * Resolve every scope on a job.
 *
 * Order matters: the first unresolvable scope aborts, so a partially-resolved dataset can never be
 * assembled. The alternative — skip the dead scope, train on the rest — produces a job record that
 * says `succeeded` while silently excluding the corpus the operator meant to include.
 *
 * #409 latency: the scopes are INDEPENDENT reads, so they resolve in parallel and the outcomes fold
 * in declaration order — the first error is the same error the serial loop returned, but a
 * three-scope job waits one slow read instead of three. Measured live before this change: 24 s and
 * 434 R2 round-trips per acceptance, ~428 of them serial per-document LISTs.
 */
export async function resolveScopes(
  job: ScopeInput,
  storage: StorageProvider,
  collectionDefinitions: CollectionDefinition[] = [],
): Promise<ScopeResolution> {
  // A queued job's collection snapshot is the authority once it exists: membership was resolved at
  // queue time, and re-reading storage here would let later ingestion change a claimed dataset.
  if (job.resolved_collections && job.resolved_collections.length > 0) {
    return { ok: true, scopes: job.resolved_collections.map(scopeFromSnapshot) }
  }
  if (job.collections && job.collections.length > 0) {
    const resolution = await resolveCollections(job.collections, storage, collectionDefinitions, { excludeEvaluation: true })
    if (!resolution.ok) return resolution
    // A materialized evaluation collection may lack a definition (for example a manifest left by a
    // previous deployment). Subtract its keys here too so named training collections cannot consume
    // it through direct membership either.
    const blocked = await resolveEvaluationMemberKeys(storage, collectionDefinitions)
    if (blocked.size) {
      for (const scope of resolution.scopes) {
        scope.keys = scope.keys.filter((key) => !blocked.has(key))
        if (scope.keys.length === 0) {
          return empty(scope.scope, `collection "${scope.collection}" has no training members after excluding evaluation collections.`)
        }
      }
    }
    const ids = job.data_ids?.length ? job.data_ids : undefined
    if (!ids) return resolution
    const scopes = resolution.scopes.map((scope) => ({
      ...scope,
      keys: scope.keys.filter((key) => matchesId(key, ids)),
    }))
    const emptyScope = scopes.find((scope) => scope.keys.length === 0)
    if (emptyScope) return empty(emptyScope.scope, `collection "${emptyScope.collection}" had no members matching data_ids.`)
    return { ok: true, scopes }
  }

  const scopes = job.data_scopes ?? []
  if (scopes.length === 0) {
    return {
      ok: false,
      error: {
        code: 'no_scopes',
        message: 'the job declares no data_scopes, so there is nothing to train on. Check the adapter registry entry (training.data_scopes) or pass data_scopes explicitly.',
      },
    }
  }

  const ids = job.data_ids?.length ? job.data_ids : undefined

  const resolveOne = async (scope: string): Promise<ScopeOutcome> => {
    if (scope === 'sessions') {
      const all = (await storage.list('sessions/')).filter((k) => k.endsWith('conversation.jsonl'))
      const keys = ids ? all.filter((k) => matchesId(k, ids)) : all
      if (!keys.length) return empty(scope, 'sessions/ — no recorded conversations. Sessions are written by the inference gateway\'s Data API.')
      return { ok: true, resolved: { scope, kind: 'sessions', keys: keys.sort() } }
    }

    if (scope === 'feedback') {
      const all = (await storage.list('feedback/')).filter((k) => k.endsWith('.json') && !k.endsWith('_index.json'))
      const keys = ids ? all.filter((k) => matchesId(k, ids)) : all
      if (!keys.length) return empty(scope, 'feedback/ — no feedback records. The Data API writes them when a user rates a reply.')
      return { ok: true, resolved: { scope, kind: 'feedback', keys: keys.sort() } }
    }

    if (scope === 'documents') {
      const keys = await documentKeys(storage, ids)
      if (!keys.length) return empty(scope, 'knowledge/ — the document index is empty. Upload through POST /v1/data/documents.')
      return { ok: true, resolved: { scope, kind: 'documents', keys } }
    }

    if (scope.startsWith(LIBRARY_PREFIX)) {
      const name = scope.slice(LIBRARY_PREFIX.length)
      const raw = await storage.get(`libraries/${name}/manifest.json`)
      if (!raw) {
        return {
          ok: false,
          error: {
            code: 'library_not_found',
            message: `no materialized manifest for scope "${scope}" (libraries/${name}/manifest.json). Declare it under libraries: in saip.yaml and let the inference gateway materialize the manifest before queueing the job.`,
          },
        }
      }
      let manifest: { members?: string[] }
      try { manifest = JSON.parse(raw) as { members?: string[] } } catch {
        return { ok: false, error: { code: 'library_not_found', message: `libraries/${name}/manifest.json is not readable JSON.` } }
      }
      // Verify each member still exists: a manifest is a snapshot, and pruning a document is
      // allowed to make a library smaller. Training on a dangling key would fail deeper in.
      // The existence probes are independent — run them together, keep manifest order.
      const members = manifest.members ?? []
      const presence = await mapLimit(members, 8, async (member) => (await storage.get(member)) !== undefined)
      const present = members.filter((_, i) => presence[i])
      const keys = ids ? present.filter((k) => matchesId(k, ids)) : present
      if (!keys.length) return empty(scope, `library "${name}" resolved to zero existing members (${members.length} recorded).`)
      return { ok: true, resolved: { scope, kind: 'library', keys: keys.sort() } }
    }

    return {
      ok: false,
      error: {
        code: 'unknown_scope',
        message: `"${scope}" is not a resolvable data scope. Known scopes: sessions, feedback, documents, or library:<name> from the libraries: config.`,
      },
    }
  }

  const outcomes = await Promise.all(scopes.map(resolveOne))
  const resolved: ResolvedScope[] = []
  for (const outcome of outcomes) {
    if (!outcome.ok) return { ok: false, error: outcome.error }
    resolved.push(outcome.resolved)
  }
  // Wide data scopes (documents/sessions/feedback) and libraries must not consume any member of an
  // evaluation collection. Filtering here makes holdout exclusion an invariant of every training
  // scope path, not only the named-collection branch above.
  const blocked = await resolveEvaluationMemberKeys(storage, collectionDefinitions)
  if (blocked.size) {
    for (const scope of resolved) {
      scope.keys = scope.keys.filter((key) => !blocked.has(key))
      if (scope.keys.length === 0) {
        return empty(scope.scope, `scope "${scope.scope}" has no training members after excluding evaluation collections.`)
      }
    }
  }
  return { ok: true, scopes: resolved }
}

/** Resolve every evaluation collection's member keys so wide training scopes cannot consume them. */
export async function resolveEvaluationMemberKeys(storage: StorageProvider, definitions: CollectionDefinition[]): Promise<Set<string>> {
  const blocked = new Set<string>()
  const resolvedNames = new Set<string>()
  for (const definition of definitions.filter((item) => item.evaluation === true)) {
    resolvedNames.add(definition.name)
    const outcome = await resolveCollection(definition.name, definition, storage, true)
    if (outcome.ok) for (const key of outcome.resolved.keys) blocked.add(key)
  }
  // Collections may be materialized without being passed as definitions; inspect their manifests
  // as a fallback so a caller cannot leak an evaluation collection by omitting its definition.
  const manifestKeys = (await storage.list('collections/')).filter((key) => key.endsWith('/manifest.json'))
  for (const manifestKey of manifestKeys) {
    let manifest: { name?: string; kind?: string; evaluation?: boolean; members?: unknown }
    const manifestRaw = await storage.get(manifestKey)
    if (!manifestRaw) continue
    try { manifest = JSON.parse(manifestRaw) as typeof manifest } catch { continue }
    if (manifest.evaluation !== true) continue
    const name = String(manifest.name ?? manifestKey.split('/')[1] ?? '')
    if (!name || resolvedNames.has(name)) continue
    const members = Array.isArray(manifest.members) ? manifest.members.map(String) : []
    if (manifest.kind === 'knowledge') {
      for (const id of members) {
        const raw = await storage.get(`knowledge/${id}/manifest.json`)
        if (raw) {
          try {
            const entry = JSON.parse(raw) as { processed_key?: string; source_key?: string }
            if (entry.processed_key) blocked.add(entry.processed_key)
            if (entry.source_key) blocked.add(entry.source_key)
            continue
          } catch { /* fall through to the conventional key */ }
        }
        blocked.add(`knowledge/${id}/processed.md`)
      }
    } else if (manifest.kind === 'sessions') {
      for (const id of members) blocked.add(`sessions/${id}/conversation.jsonl`)
    } else if (manifest.kind === 'feedback') {
      for (const id of members) blocked.add(`feedback/${id}.json`)
    }
  }
  return blocked
}

function scopeFromSnapshot(snapshot: ResolvedCollection): ResolvedScope {
  const kind: ScopeKind = snapshot.kind === 'knowledge' ? 'documents' : snapshot.kind
  return {
    scope: `collection:${snapshot.name}`,
    collection: snapshot.name,
    kind,
    keys: [...snapshot.keys].sort(),
  }
}

async function resolveCollections(
  names: string[],
  storage: StorageProvider,
  definitions: CollectionDefinition[],
  options: { allowEvaluation?: boolean; excludeEvaluation?: boolean } = {},
): Promise<ScopeResolution> {
  const byName = new Map(definitions.map((definition) => [definition.name, definition]))
  const outcomes = await Promise.all(names.map((name) => resolveCollection(name, byName.get(name), storage, options.allowEvaluation === true)))
  const scopes: ResolvedScope[] = []
  for (const outcome of outcomes) {
    if (!outcome.ok) return { ok: false, error: outcome.error }
    scopes.push(outcome.resolved)
  }
  if (options.excludeEvaluation) {
    // Held-out exclusion is a membership invariant, not a config convention: a training collection
    // cannot consume keys that any evaluation collection of the same kind resolves. This also closes
    // wide selectors (for example `sessions` with no selector) from leaking designated held-out records.
    const requestedKinds = new Set(scopes.map((scope) => scope.kind))
    const evaluationDefs = definitions.filter((definition) => definition.evaluation === true
      && requestedKinds.has(definition.kind === 'knowledge' ? 'documents' : definition.kind))
    const evaluationOutcomes = await Promise.all(evaluationDefs.map((definition) =>
      resolveCollection(definition.name, definition, storage, true)))
    const excluded = new Map<string, Set<string>>()
    for (const outcome of evaluationOutcomes) {
      if (!outcome.ok) continue
      const set = excluded.get(outcome.resolved.kind) ?? new Set<string>()
      for (const key of outcome.resolved.keys) set.add(key)
      excluded.set(outcome.resolved.kind, set)
    }
    for (const scope of scopes) {
      const blocked = excluded.get(scope.kind)
      if (!blocked?.size) continue
      scope.keys = scope.keys.filter((key) => !blocked.has(key))
      if (scope.keys.length === 0) {
        return empty(scope.scope, `collection "${scope.collection ?? scope.scope}" has no training members after excluding evaluation collections.`)
      }
    }
  }
  return { ok: true, scopes }
}

/**
 * Resolve a collection for a benchmark provider. Training jobs cannot consume evaluation
 * collections (`evaluation_collection`), but held-out benchmark suites must; everything else —
 * selector validation, manifest member checks — stays the same resolver.
 */
export async function resolveEvaluationScopes(
  names: string[],
  storage: StorageProvider,
  definitions: CollectionDefinition[],
): Promise<ScopeResolution> {
  return resolveCollections(names, storage, definitions, { allowEvaluation: true })
}

function collectionError(code: ScopeError['code'], message: string): { ok: false; error: ScopeError } {
  return { ok: false, error: { code, message } }
}

function checkSelector(definition: CollectionDefinition): string | undefined {
  if (definition.kind === 'knowledge') {
    return definition.selector !== undefined ? 'knowledge collections use sources, not a selector' : undefined
  }
  const selector = definition.selector
  if (selector === undefined) return undefined
  if (!selector || typeof selector !== 'object' || Array.isArray(selector)) return 'selector must be an object'
  const allowed = definition.kind === 'feedback'
    ? new Set(['session_ids', 'since', 'until', 'sources', 'review_kinds'])
    : new Set(['session_ids', 'since', 'until'])
  for (const key of Object.keys(selector)) {
    if (!allowed.has(key)) return `selector field "${key}" is not supported for ${definition.kind} collections`
  }
  for (const value of [selector.since, selector.until]) {
    if (value !== undefined && (typeof value !== 'string' || Number.isNaN(Date.parse(value)))) {
      return 'selector since/until must be ISO 8601 date/time strings'
    }
  }
  if (selector.session_ids !== undefined
    && (!Array.isArray(selector.session_ids) || selector.session_ids.some((id) => typeof id !== 'string' || !id.trim()))) {
    return 'selector session_ids must be a list of non-empty strings'
  }
  if (definition.kind === 'feedback') {
    const validSources = ['human', 'systemone', 'model-review']
    if (selector.sources !== undefined
      && (!Array.isArray(selector.sources) || selector.sources.some((source) => !validSources.includes(String(source))))) {
      return 'selector sources must be drawn from human, systemone and model-review'
    }
    const validKinds = ['success', 'reaction']
    if (selector.review_kinds !== undefined
      && (!Array.isArray(selector.review_kinds) || selector.review_kinds.some((kind) => !validKinds.includes(String(kind))))) {
      return 'selector review_kinds must be drawn from success and reaction'
    }
  }
  return undefined
}

async function resolveCollection(
  name: string,
  definition: CollectionDefinition | undefined,
  storage: StorageProvider,
  allowEvaluation = false,
): Promise<ScopeOutcome> {
  if (!definition) {
    return collectionError('collection_not_found', `no collection named "${name}" is declared in collections:.`)
  }
  if (definition.evaluation && !allowEvaluation) {
    return collectionError('evaluation_collection', `collection "${name}" is marked evaluation and cannot feed a training job.`)
  }
  const badSelector = checkSelector(definition)
  if (badSelector) {
    return collectionError('invalid_collection_selector', `collection "${name}": ${badSelector}`)
  }
  if (definition.kind === 'knowledge') return resolveKnowledgeCollection(definition, storage, allowEvaluation)
  if (definition.kind === 'sessions') return resolveSessionsCollection(definition, storage)
  if (definition.kind === 'feedback') return resolveFeedbackCollection(definition, storage)
  return collectionError('unknown_scope', `collection "${name}" has unsupported kind "${String(definition.kind)}".`)
}

async function resolveKnowledgeCollection(definition: CollectionDefinition, storage: StorageProvider, allowEvaluation = false): Promise<ScopeOutcome> {
  const scope = `collection:${definition.name}`
  const raw = await storage.get(`collections/${definition.name}/manifest.json`)
  if (!raw) {
    return collectionError(
      'collection_not_materialized',
      `collection "${definition.name}" has no materialized manifest at collections/${definition.name}/manifest.json; run its ingestion/sync first.`,
    )
  }
  let manifest: { kind?: string; evaluation?: boolean; members?: unknown }
  try { manifest = JSON.parse(raw) as { kind?: string; evaluation?: boolean; members?: unknown } } catch {
    return collectionError('collection_not_materialized', `collections/${definition.name}/manifest.json is not readable JSON.`)
  }
  if (manifest.kind !== 'knowledge' || !Array.isArray(manifest.members)) {
    return collectionError('collection_not_materialized', `collections/${definition.name}/manifest.json is not a knowledge collection manifest.`)
  }
  if (manifest.evaluation && !allowEvaluation) {
    return collectionError('evaluation_collection', `collection "${definition.name}" is marked evaluation and cannot feed a training job.`)
  }
  const members = manifest.members.filter((id): id is string => typeof id === 'string' && id.length > 0)
  if (members.length === 0) {
    return empty(scope, `collection "${definition.name}" has no materialized members.`)
  }
  const keys = await documentKeys(storage, members)
  if (keys.length === 0) {
    return empty(scope, `collection "${definition.name}" has no present knowledge objects for its ${members.length} recorded members.`)
  }
  return { ok: true, resolved: { scope, collection: definition.name, kind: 'documents', keys } }
}

function withinBounds(value: string | undefined, selector: CollectionSelector): boolean {
  if (selector.since === undefined && selector.until === undefined) return true
  if (!value) return false
  const time = Date.parse(value)
  if (Number.isNaN(time)) return false
  if (selector.since !== undefined && time < Date.parse(selector.since)) return false
  if (selector.until !== undefined && time > Date.parse(selector.until)) return false
  return true
}

async function resolveSessionsCollection(definition: CollectionDefinition, storage: StorageProvider): Promise<ScopeOutcome> {
  const scope = `collection:${definition.name}`
  const selector = definition.selector ?? {}
  const keys = (await storage.list('sessions/')).filter((key) => key.endsWith('/conversation.jsonl'))
  const byId = new Map<string, string>()
  for (const key of keys) {
    const id = key.split('/')[1]
    if (id) byId.set(id, key)
  }
  let ids = selector.session_ids ? selector.session_ids.filter((id) => byId.has(id)) : [...byId.keys()]
  if (selector.since !== undefined || selector.until !== undefined) {
    const started = await mapLimit(ids, 8, async (id) => {
      try {
        const raw = await storage.get(`sessions/${id}/manifest.json`)
        const manifest = raw ? JSON.parse(raw) : undefined
        return { id, started_at: typeof manifest?.started_at === 'string' ? manifest.started_at : undefined }
      } catch { return { id, started_at: undefined } }
    })
    ids = started.filter((entry) => withinBounds(entry.started_at, selector)).map((entry) => entry.id)
  }
  if (ids.length === 0) {
    return empty(scope, `collection "${definition.name}" resolved to no sessions matching its selector.`)
  }
  return {
    ok: true,
    resolved: {
      scope,
      collection: definition.name,
      kind: 'sessions',
      keys: ids.map((id) => byId.get(id)!).filter(Boolean).sort(),
    },
  }
}

async function resolveFeedbackCollection(definition: CollectionDefinition, storage: StorageProvider): Promise<ScopeOutcome> {
  const scope = `collection:${definition.name}`
  const selector = definition.selector ?? {}
  const all = (await storage.list('feedback/')).filter((key) => key.endsWith('.json') && !key.endsWith('_index.json'))
  let keys = all
  if (selector.session_ids !== undefined || selector.since !== undefined || selector.until !== undefined
    || selector.sources !== undefined || selector.review_kinds !== undefined) {
    const records = await mapLimit(all, 8, async (key) => {
      try {
        const raw = await storage.get(key)
        return { key, record: raw ? JSON.parse(raw) as any : undefined }
      } catch { return { key, record: undefined } }
    })
    keys = records
      .filter(({ record }) => {
        if (!record || typeof record !== 'object') return false
        if (selector.session_ids !== undefined && !selector.session_ids.includes(String(record.session_id))) return false
        if (selector.sources !== undefined && !selector.sources.includes((record.source ?? 'human') as any)) return false
        if (selector.review_kinds !== undefined && !selector.review_kinds.includes(record.review_kind)) return false
        return withinBounds(typeof record.created_at === 'string' ? record.created_at : undefined, selector)
      })
      .map(({ key }) => key)
  }
  if (keys.length === 0) {
    return empty(scope, `collection "${definition.name}" resolved to no feedback records matching its selector.`)
  }
  return {
    ok: true,
    resolved: { scope, collection: definition.name, kind: 'feedback', keys: keys.sort() },
  }
}

function empty(scope: string, detail: string): { ok: false; error: ScopeError } {
  return {
    ok: false,
    error: { code: 'empty_scope', message: `scope "${scope}" resolved to no records: ${detail} An empty dataset must not reach the trainer — training on nothing reports success and un-learns behavior.` },
  }
}

/** Knowledge members via the index, each resolved through the shared object-preference rule.
 *
 * #409 latency: ONE prefix list replaces the former per-document LIST loop. `list()` paginates
 * internally and is never partial, so grouping its keys by document id answers exactly what N
 * serial lists answered — measured live at ~428 round-trips and 24 s per acceptance before this.
 * The index still decides WHICH documents count (a directory absent from the index is skipped,
 * as before); without a usable index every discovered group counts (the pre-index fallback).
 */
async function documentKeys(storage: StorageProvider, ids?: string[]): Promise<string[]> {
  let indexIds: Set<string> | undefined
  try {
    const raw = await storage.get('knowledge/_index.json')
    if (raw) {
      const docs = Object.keys((JSON.parse(raw).documents ?? {}) as Record<string, unknown>)
      if (docs.length) indexIds = new Set(docs)
    }
  } catch { /* index absent/unreadable → every discovered group counts */ }

  const keys = await storage.list('knowledge/')
  const groups = new Map<string, string[]>()
  for (const k of keys) {
    const rest = k.replace(/^knowledge\//, '')
    const id = rest.split('/')[0]
    if (!id || rest === id) continue // a bare file at the prefix root is not a document
    if (indexIds && !indexIds.has(id)) continue
    if (ids && !ids.includes(id)) continue
    const g = groups.get(id)
    if (g) g.push(k)
    else groups.set(id, [k])
  }
  const out: string[] = []
  for (const group of groups.values()) {
    const chosen = selectKnowledgeObject(group)
    if (chosen) out.push(chosen)
  }
  return out.sort()
}
