/**
 * Profile orchestration inputs and records (#422).
 *
 * A profile run creates only the strategy-leg jobs whose definition or collection inputs changed,
 * reuses an already queued/running job for identical inputs, and skips a leg whose latest job with
 * the same fingerprint already succeeded. The durable run record is joined with current job states
 * when status is read, so it survives restarts without a separate state machine.
 */

import { createHash } from 'node:crypto'
import { randomBytes } from 'node:crypto'
import { resolveScopes, type AdapterDefinition, type CollectionDefinition, type LearningJobRecord, type StorageProvider } from '@saip/shared'

export interface CollectionInputDigest {
  name: string
  kind?: string
  digest: string
}

export interface StrategyInputFingerprint {
  fingerprint: string
  inputs: {
    strategy: Record<string, unknown>
    collections: CollectionInputDigest[]
  }
  errors: Array<{ code: string; message: string }>
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

/** Stable JSON for digesting config objects regardless of key insertion order. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function strategySpec(adapter: AdapterDefinition): Record<string, unknown> {
  return {
    name: adapter.name,
    base: adapter.base ?? null,
    scope: adapter.scope,
    project: adapter.project ?? null,
    user: adapter.user ?? null,
    training: adapter.training ?? null,
    promotion: adapter.promotion ?? null,
  }
}

/**
 * Fingerprint one leg's strategy definition and the current membership/content of its collections.
 * Knowledge collections include the manifest; feedback collections include each record's content;
 * session collections include the resolved conversation keys.
 */
export async function strategyInputFingerprint(args: {
  adapter: AdapterDefinition
  storage: StorageProvider
  collections: CollectionDefinition[]
}): Promise<StrategyInputFingerprint> {
  const names = args.adapter.training?.collections ?? []
  const definitions = args.collections
  const resolution = names.length > 0
    ? await resolveScopes({ collections: names } as unknown as LearningJobRecord, args.storage, definitions)
    : { ok: true as const, scopes: [] as Array<{ collection?: string; keys: string[] }> }
  const errors: Array<{ code: string; message: string }> = []
  if (!resolution.ok) errors.push({ code: resolution.error.code, message: resolution.error.message })
  const keysByCollection = new Map<string, string[]>()
  if (resolution.ok) {
    for (const scope of resolution.scopes) {
      if (scope.collection) keysByCollection.set(scope.collection, [...scope.keys].sort())
    }
  }

  const digests: CollectionInputDigest[] = []
  for (const name of [...names].sort()) {
    const definition = definitions.find((collection) => collection.name === name)
    if (!definition) {
      digests.push({ name, digest: sha256('missing-definition') })
      continue
    }
    const keys = keysByCollection.get(name) ?? []
    if (definition.kind === 'knowledge') {
      const manifest = await args.storage.get(`collections/${name}/manifest.json`)
      digests.push({
        name,
        kind: definition.kind,
        digest: sha256(canonicalJson({ keys, manifest: manifest ?? null })),
      })
    } else if (definition.kind === 'feedback') {
      const records = await Promise.all(keys.map(async (key) => [key, sha256((await args.storage.get(key)) ?? '')] as const))
      digests.push({
        name,
        kind: definition.kind,
        digest: sha256(canonicalJson({ keys, records })),
      })
    } else {
      digests.push({
        name,
        kind: definition.kind,
        digest: sha256(canonicalJson({ keys })),
      })
    }
  }

  const strategy = strategySpec(args.adapter)
  return {
    fingerprint: sha256(canonicalJson({ strategy, collections: digests })),
    inputs: { strategy, collections: digests },
    errors,
  }
}

export type ProfileRunStatus = 'queued' | 'running' | 'completed' | 'failed' | 'partial'
export type ProfileRunAction = 'queued' | 'reused' | 'skipped' | 'failed'

export interface ProfileRunLeg {
  adapter: string
  strategy: string
  action: ProfileRunAction
  job_id?: string
  input_fingerprint?: string
  reason?: string
  error?: { code: string; message: string }
  /** Live job status, filled when a run is read back. */
  job_status?: string
}

export interface ProfileRunRecord {
  id: string
  profile: string
  status: ProfileRunStatus
  requested_at: string
  updated_at: string
  force?: boolean
  legs: ProfileRunLeg[]
}

export function newProfileRunId(): string {
  return `prun-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
}

/** Fold leg actions and live job states into one operator-facing status. */
export function profileRunStatus(legs: ProfileRunLeg[]): ProfileRunStatus {
  const statuses = legs.map((leg) => leg.job_status).filter((status): status is string => typeof status === 'string')
  if (statuses.includes('running')) return 'running'
  if (statuses.includes('queued')) return 'queued'
  const failed = legs.filter((leg) =>
    leg.action === 'failed'
    || leg.job_status === 'failed'
    || leg.job_status === 'cancelled'
    || leg.job_status === 'interrupted').length
  if (failed === 0) return 'completed'
  return failed === legs.length ? 'failed' : 'partial'
}
