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
import type { LearningJobRecord } from './types.js'

export type ScopeKind = 'sessions' | 'feedback' | 'documents' | 'library'

export interface ResolvedScope {
  /** The scope string exactly as the adapter or request declared it. */
  scope: string
  kind: ScopeKind
  /** Member keys, sorted, all confirmed present at resolution time. */
  keys: string[]
}

export type ScopeError = { code: 'no_scopes' | 'unknown_scope' | 'library_not_found' | 'library_empty' | 'empty_scope'; message: string }

export type ScopeResolution = { ok: true; scopes: ResolvedScope[] } | { ok: false; error: ScopeError }

/** Minimal job shape: resolution needs the scopes and an optional id narrowing, nothing else. */
type ScopeInput = Pick<LearningJobRecord, 'data_scopes'> & Partial<Pick<LearningJobRecord, 'data_ids'>>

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
export async function resolveScopes(job: ScopeInput, storage: StorageProvider): Promise<ScopeResolution> {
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
  return { ok: true, scopes: resolved }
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
