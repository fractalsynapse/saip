/**
 * Profile-loop status (#481, delivery item 9).
 *
 * One read-only view over the durable evidence the loop already writes: collection freshness and sync
 * failures, pending/failed reviews, per-leg job outcomes, and profile promotion decisions with the
 * aggregate score. The harness report markdown is an evidence artifact, not an operations surface; this
 * shape is what the training gateway can serve while the loop runs.
 */
import {
  listDirtyCollections,
  readCollectionRuntimeStatus,
  type AdapterDefinition,
  type CollectionDefinition,
  type CollectionRuntimeStatus,
  type LearningJobRecord,
  type StorageProvider,
} from '@saip/shared'

export interface ProfileLegOutcomes {
  queued: number
  running: number
  succeeded: number
  failed: number
  cancelled: number
  [state: string]: number
}

export interface ProfileLegStatus {
  adapter: string
  strategy: string | null
  collections: string[]
  outcomes: ProfileLegOutcomes
  latest_job: {
    id: string
    status: string
    created_at: string
    updated_at: string
    profile: string | null
    profile_run_id: string | null
    error: { code?: string; message?: string } | null
  } | null
}

export interface ProfileReviewStatus {
  pending: number
  failed: number
  pending_sessions: string[]
  failed_reviews: string[]
}

export interface ProfilePromotionDecisionSummary {
  decision: string
  version: number | null
  at: string | null
  margin: number | null
  rule: string | null
  reason: string | null
  candidate_aggregate: number | null
  incumbent_aggregate: number | null
}

export interface ProfilePromotionStatus {
  latest_decision: Record<string, unknown> | null
  aggregate_score: {
    candidate: number | null
    incumbent: number | null
    margin: number | null
    rule: string | null
    weights: Record<string, number> | null
  } | null
  last_promotion_at: string | null
  decisions: ProfilePromotionDecisionSummary[]
}

export interface ProfileLoopStatus {
  profile: string
  generated_at: string
  dirty_collections: string[]
  collections: CollectionRuntimeStatus[]
  reviews: ProfileReviewStatus
  legs: ProfileLegStatus[]
  promotion: ProfilePromotionStatus
  latest_run: unknown
}

export interface ProfileLoopStatusInput {
  profile: AdapterDefinition
  adapters: AdapterDefinition[]
  collections: CollectionDefinition[]
  storage: StorageProvider
  listJobs: (adapter: string) => Promise<LearningJobRecord[]>
  latestRun?: unknown
  now?: Date
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function summarizeDecision(doc: any): ProfilePromotionDecisionSummary {
  return {
    decision: typeof doc?.decision === 'string' ? doc.decision : 'unknown',
    version: numberOrNull(doc?.version),
    at: stringOrNull(doc?.at),
    margin: numberOrNull(doc?.margin),
    rule: stringOrNull(doc?.rule),
    reason: stringOrNull(doc?.reason),
    candidate_aggregate: numberOrNull(doc?.candidate?.aggregate),
    incumbent_aggregate: numberOrNull(doc?.incumbent?.aggregate),
  }
}

async function readPromotion(
  storage: StorageProvider,
  profileName: string,
): Promise<ProfilePromotionStatus> {
  const keys = (await storage.list(`adapters/${profileName}/decisions/`))
    .filter((key) => key.endsWith('.json'))
    .sort()
  const docs: any[] = []
  for (const key of keys) {
    const raw = await storage.get(key)
    if (!raw) continue
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') docs.push(parsed)
    } catch { /* an unreadable decision is omitted, never fabricated */ }
  }
  const latest = docs.at(-1) ?? null
  let lastPromotionAt: string | null = null
  for (let i = docs.length - 1; i >= 0; i--) {
    if (docs[i]?.decision === 'committed' || docs[i]?.decision === 'first_version') {
      lastPromotionAt = stringOrNull(docs[i]?.at)
      break
    }
  }
  const weights = latest?.weights ?? latest?.candidate?.weights ?? null
  return {
    latest_decision: latest,
    aggregate_score: latest
      ? {
          candidate: numberOrNull(latest?.candidate?.aggregate),
          incumbent: numberOrNull(latest?.incumbent?.aggregate),
          margin: numberOrNull(latest?.margin),
          rule: stringOrNull(latest?.rule),
          weights: weights && typeof weights === 'object' ? weights as Record<string, number> : null,
        }
      : null,
    last_promotion_at: lastPromotionAt,
    decisions: docs.slice(-10).reverse().map(summarizeDecision),
  }
}

async function readReviews(storage: StorageProvider): Promise<ProfileReviewStatus> {
  const pending = (await storage.list('reviews/pending/')).filter((key) => key.endsWith('.json'))
  const failed = (await storage.list('reviews/failed/')).filter((key) => key.endsWith('.json'))
  return {
    pending: pending.length,
    failed: failed.length,
    pending_sessions: pending.map((key) => key.slice('reviews/pending/'.length, -'.json'.length)).sort(),
    failed_reviews: failed.map((key) => key.slice('reviews/failed/'.length, -'.json'.length)).sort(),
  }
}

/** Assemble the observable profile loop from storage, the registry and the job store. */
export async function collectProfileLoopStatus(input: ProfileLoopStatusInput): Promise<ProfileLoopStatus> {
  const now = input.now ?? new Date()
  const { profile, adapters, storage } = input
  const markers = await listDirtyCollections(storage)
  const legs: ProfileLegStatus[] = []
  const collectionNames = new Set<string>()
  for (const component of profile.composite?.components ?? []) {
    const leg = adapters.find((candidate) => candidate.name === component.adapter)
    const names = leg?.training?.collections ?? []
    for (const name of names) collectionNames.add(name)
    const jobs = await input.listJobs(component.adapter)
    const outcomes: ProfileLegOutcomes = { queued: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0 }
    for (const job of jobs) outcomes[job.status] = (outcomes[job.status] ?? 0) + 1
    const sorted = [...jobs].sort((a, b) =>
      (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0)
      || (Date.parse(b.created_at) || 0) - (Date.parse(a.created_at) || 0))
    const latest = sorted[0]
    legs.push({
      adapter: component.adapter,
      strategy: leg?.training?.strategy ?? null,
      collections: [...names],
      outcomes,
      latest_job: latest ? {
        id: latest.id,
        status: latest.status,
        created_at: latest.created_at,
        updated_at: latest.updated_at,
        profile: latest.profile ?? null,
        profile_run_id: latest.profile_run_id ?? null,
        error: latest.error ?? null,
      } : null,
    })
  }

  const dirtyCollections = markers
    .filter((marker) => collectionNames.has(marker.collection))
    .map((marker) => marker.collection)
  const collections: CollectionRuntimeStatus[] = []
  for (const name of [...collectionNames].sort()) {
    const definition = input.collections.find((collection) => collection.name === name)
    if (!definition) {
      collections.push({
        collection: name,
        kind: 'unknown',
        evaluation: false,
        count: null,
        updated_at: null,
        last_sync_at: null,
        freshness_at: null,
        freshness_seconds: null,
        sync_failures: 0,
        errors: 0,
        sources: [],
        dirty: dirtyCollections.includes(name),
        dirty_at: null,
        dirty_reason: null,
        dirty_snapshot_id: null,
        dirty_batch_id: null,
      })
      continue
    }
    collections.push(await readCollectionRuntimeStatus(storage, definition, now))
  }

  return {
    profile: profile.name,
    generated_at: now.toISOString(),
    dirty_collections: dirtyCollections,
    collections,
    reviews: await readReviews(storage),
    legs,
    promotion: await readPromotion(storage, profile.name),
    latest_run: input.latestRun ?? null,
  }
}
