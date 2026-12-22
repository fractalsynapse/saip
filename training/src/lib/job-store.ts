/**
 * The job store (#197a).
 *
 * A learning job outlives the process that queued it: it runs on a worker that can be killed, on
 * a cloud instance that can be replaced. So the record — not an in-memory table, not the event
 * stream — is the truth, and every transition is written before it is announced. This is the same
 * `<prefix>/<id>.json` + `<prefix>/_index.json` pattern documents, sessions and feedback already
 * use, which means it inherits the storage contract suite and its durability rules for free.
 *
 * Single-writer: only the training gateway calls the mutators here. Epic #63 A4 (list-authoritative
 * reads, index rebuild, concurrent writers) is deliberately out of scope; the invariant above is
 * what makes that deferral safe instead of optimistic.
 */
import { randomBytes } from 'node:crypto'
import type { LearningJobIndex, LearningJobRecord, LearningJobStatus, StorageProvider } from '@saip/shared'

/** A persisted status change announced to observers (#417). */
export interface JobTransitionEvent {
  id: string
  from: LearningJobStatus
  to: LearningJobStatus
  record: LearningJobRecord
  at: string
}

export interface JobStoreHooks {
  /** Observe-only: called after the write; a throwing observer must never fail the transition. */
  onTransition?: (event: JobTransitionEvent) => void
}

const INDEX_KEY = 'jobs/_index.json'
/** How many records the recovery scan may read at a time — bounded, never the whole history (#335). */
const MAX_SCAN = 12

/** `train-<YYYYMMDD>-<base36-ms>-<base36-rand4>`. */
export function newJobId(now: number = Date.now(), rand: () => string = randomSuffix): string {
  const day = new Date(now).toISOString().slice(0, 10).replace(/-/g, '')
  return `train-${day}-${now.toString(36)}-${rand()}`
}

/** Four base36 characters from the CSPRNG; the timestamp alone would collide inside one ms. */
function randomSuffix(): string {
  return randomBytes(3).readUIntBE(0, 3).toString(36).padStart(4, '0').slice(-4)
}

export interface JobListQuery {
  adapter?: string
  status?: string
  limit?: number
  offset?: number
  /** #365: 'desc' pages from the NEWEST end — the operator question is 'what is happening now'. Default 'asc' preserves every existing caller. */
  order?: 'asc' | 'desc'
}

export interface JobListResult {
  entries: LearningJobRecord[]
  total: number
  limit: number
  offset: number
}

/** Anything that could be read as a credential must not be published into a bucket with the job. */
const SECRET_PARAM = /token|secret|key|passw/i

/** @returns the offending key, or undefined when every param name is safe to store. */
export function findSecretParam(params: Record<string, unknown> | undefined): string | undefined {
  return Object.keys(params ?? {}).find((k) => SECRET_PARAM.test(k))
}

/**
 * #362: strategy claim priority — operator-directed. A queued weighted_kto job (live human verdicts)
 * goes to the card before older corrective/knowledge jobs. Every other strategy — including ones added
 * later — keeps FIFO by created_at, so a new strategy can never silently preempt the queue. One named
 * map, consulted by BOTH nextQueued passes; a rank that lived only in the index-hint branch would be
 * a lie whenever the index is stale.
 */
const STRATEGY_CLAIM_RANK: Record<string, number> = { weighted_kto: 0 }
const claimRank = (strategy?: string): number => STRATEGY_CLAIM_RANK[String(strategy ?? '')] ?? 1

export class JobStore {
  /**
   * When `nextQueued` last reconciled the index against the records (#335 rate limit).
   * PER-INSTANCE, not module-level (#413): a module-global leaked across every JobStore in the
   * process, so a test (or a second store) inherited another's cooldown state and the idle-tick
   * read count depended on execution order — the full-suite flake. One gateway owns one store;
   * the cooldown is that store's state, not the module's.
   */
  private lastFullScanAt = 0

  constructor(private readonly storage: StorageProvider, private readonly hooks: JobStoreHooks = {}) {}

  private key(id: string): string { return `jobs/${id}.json` }

  private async readIndex(): Promise<LearningJobIndex> {
    try {
      const raw = await this.storage.get(INDEX_KEY)
      if (raw) return JSON.parse(raw) as LearningJobIndex
    } catch { /* absent or corrupt: rebuild below */ }
    return { jobs: {}, updated_at: new Date().toISOString() }
  }

  private async writeIndex(index: LearningJobIndex): Promise<void> {
    await this.storage.put(INDEX_KEY, JSON.stringify(index, null, 2))
  }

  private summary(rec: LearningJobRecord) {
    return {
      status: rec.status, adapter: rec.adapter, strategy: rec.strategy,
      created_at: rec.created_at, updated_at: rec.updated_at,
      ...(rec.input_fingerprint ? { input_fingerprint: rec.input_fingerprint } : {}),
    }
  }

  /**
   * Index-only orchestration hints (#483): latest job summaries for one adapter, newest first.
   * The profile orchestrator checks these before deciding to queue/skip/reuse a leg; when the index
   * supplies fingerprints it never reads the full job-history objects. Legacy summaries without a
   * fingerprint are returned as-is so the caller can fall back to a full list.
   */
  async orchestrationHints(adapter: string): Promise<Array<{ id: string; status: string; input_fingerprint?: string }>> {
    const index = await this.readIndex()
    return Object.entries(index.jobs)
      .filter(([, summary]) => summary.adapter === adapter)
      .map(([id, summary]) => ({ id, status: summary.status, ...(summary.input_fingerprint ? { input_fingerprint: summary.input_fingerprint } : {}) }))
      .sort((a, b) => {
        const ka = `${index.jobs[a.id]?.created_at ?? ''}|${a.id}`
        const kb = `${index.jobs[b.id]?.created_at ?? ''}|${b.id}`
        return ka < kb ? 1 : ka > kb ? -1 : 0
      })
  }

  /**
   * Persist a new record.
   *
   * Ordering is the commit point from design record §1.4: object first, then index. A crash between
   * the two leaves an orphan object — a job nobody can list — which is recoverable. The reverse
   * would leave an index entry pointing at a record that never existed, which reads as corruption.
   */
  async create(record: LearningJobRecord): Promise<void> {
    await this.storage.put(this.key(record.id), JSON.stringify(record, null, 2))
    const index = await this.readIndex()
    index.jobs[record.id] = this.summary(record)
    index.updated_at = record.updated_at
    await this.writeIndex(index)
  }

  /**
   * The oldest queued job, found WITHOUT downloading every record (#335).
   *
   * `list({status:'queued', limit:1})` reads every job object in the index to filter them — measured on this
   * machine at **1,876 `storage.get` calls and 98 MB per minute** from the claim ticks alone, with ~55 jobs
   * (some carrying multi-MB `history[].detail` log tails) and a 5 s interval. The claim loop is meant to be
   * the cheap "am I allowed to work?" check a sleep cycle runs all night; instead it hammered the bucket and
   * allocated garbage until the gateway stopped answering even `/health` beside vLLM on a 16 GB card.
   *
   * So: use the index summary as a HINT, then read only the candidates to CONFIRM. Confirmation is not
   * optional — `list`'s existing invariant is that a stale index can drop a job but never invent one, and a
   * hint-only version would silently lose work if a process died between the record write and the index
   * write. Because that same staleness can hide the only queued job, an empty hint result triggers a full
   * scan, rate-limited so idle ticks stay cheap. `forceScan` exists for tests and for an operator asking
   * "is anything actually queued?" after a suspicious idle period.
   */
  async nextQueued(opts: { forceScan?: boolean; now?: number; scanCooldownMs?: number; scanLimit?: number; exclude?: string[] } = {}): Promise<LearningJobRecord | undefined> {
    const index = await this.readIndex()
    const ids = Object.keys(index.jobs).sort((a, b) => {
      const ra = claimRank(index.jobs[a]?.strategy)
      const rb = claimRank(index.jobs[b]?.strategy)
      if (ra !== rb) return ra - rb // #362: strategy rank first, FIFO within a rank
      const ka = `${index.jobs[a]?.created_at ?? ''}|${a}`
      const kb = `${index.jobs[b]?.created_at ?? ''}|${b}`
      return ka < kb ? -1 : ka > kb ? 1 : 0
    })

    // Pass 1 — hint from summaries, confirmed by reading each candidate. Cost is O(queued), not O(history).
    // `exclude` lets the caller skip candidates it already declined this tick (#362 box: a deferred KTO
    // job must not block a claimable job behind it — the runner re-asks with the deferral excluded).
    const excluded = new Set(opts.exclude ?? [])
    for (const id of ids) {
      if (excluded.has(id)) continue
      if (index.jobs[id]?.status !== 'queued') continue
      const rec = await this.get(id)
      if (rec && rec.status === 'queued') return rec
    }

    // Pass 2 — the index lied, or there is genuinely nothing. Reconcile by reading everything, but at most
    // once per cooldown: an idle bucket polled every 5 s must not fall back into the behaviour this method
    // exists to remove.
    const now = opts.now ?? Date.now()
    const cooldown = opts.scanCooldownMs ?? 60_000
    if (!opts.forceScan && now - this.lastFullScanAt < cooldown) return undefined
    this.lastFullScanAt = now
    // Bounded: newest-first by `updated_at`, at most MAX_SCAN ids. A stale summary is almost always recent
    // (the crash window is between the record write and the index write, so the job was just running), while
    // walking all ~60 ids on every cooldown is what made the claim loop expensive in the first place — the
    // fix for #335 must not recreate the thing it fixes. If a queued job is older than this window, the
    // operator still sees it via `GET /v1/learning/jobs`, which lists correctly; claiming simply prefers
    // recent work.
    const byRecency = [...ids].sort((a2, b2) => {
      const ra = claimRank(index.jobs[a2]?.strategy)
      const rb = claimRank(index.jobs[b2]?.strategy)
      if (ra !== rb) return ra - rb // #362: the same ranking as pass 1; recency orders WITHIN a rank
      const ua = String(index.jobs[a2]?.updated_at ?? index.jobs[a2]?.created_at ?? '')
      const ub = String(index.jobs[b2]?.updated_at ?? index.jobs[b2]?.created_at ?? '')
      return ua < ub ? 1 : ua > ub ? -1 : 0
    }).slice(0, opts.scanLimit ?? MAX_SCAN)
    for (const id of byRecency) {
      if (excluded.has(id)) continue
      const rec = await this.get(id)
      if (rec && rec.status === 'queued') return rec
    }
    return undefined
  }

  async get(id: string): Promise<LearningJobRecord | undefined> {
    const raw = await this.storage.get(this.key(id))
    if (!raw) return undefined
    try { return JSON.parse(raw) as LearningJobRecord } catch { return undefined }
  }

  /**
   * Apply a transition and rewrite the record.
   *
   * `history` is append-only and every status change goes through here, so "when did this job
   * start running" stays answerable after the process that decided it is gone.
   */
  async transition(
    id: string,
    status: LearningJobStatus,
    patch: Partial<LearningJobRecord> = {},
    detail?: string,
  ): Promise<LearningJobRecord | undefined> {
    const current = await this.get(id)
    if (!current) return undefined
    const at = new Date().toISOString()
    const next: LearningJobRecord = {
      ...current,
      ...patch,
      status,
      updated_at: at,
      history: [...current.history, { at, status, ...(detail ? { detail } : {}) }],
    }
    await this.storage.put(this.key(id), JSON.stringify(next, null, 2))
    const index = await this.readIndex()
    index.jobs[id] = this.summary(next)
    index.updated_at = at
    await this.writeIndex(index)
    try { this.hooks.onTransition?.({ id, from: current.status, to: status, record: next, at }) } catch { /* observation never fails a job transition */ }
    return next
  }

  /**
   * Read every record behind a filter. Uses the index to decide *which* keys to fetch, then reads
   * the objects — so a stale index can drop a job from a list but never invent one.
   */
  async list(query: JobListQuery = {}): Promise<JobListResult> {
    const index = await this.readIndex()
    const desc = query.order === 'desc'
    const ids = Object.keys(index.jobs).sort((a, b) => {
      const ka = `${index.jobs[a].created_at}|${a}`
      const kb = `${index.jobs[b].created_at}|${b}`
      return desc ? (ka < kb ? 1 : ka > kb ? -1 : 0) : (ka < kb ? -1 : ka > kb ? 1 : 0)
    })
    const records: LearningJobRecord[] = []
    for (const id of ids) {
      const rec = await this.get(id)
      if (!rec) continue // orphaned index entry: skip rather than fabricate
      if (query.adapter && rec.adapter !== query.adapter) continue
      if (query.status && rec.status !== query.status) continue
      records.push(rec)
    }
    const limit = Math.max(0, Number(query.limit ?? 50) || 0)
    const offset = Math.max(0, Number(query.offset ?? 0) || 0)
    return { entries: records.slice(offset, limit ? offset + limit : undefined), total: records.length, limit, offset }
  }

  /**
   * Update artifact fields without claiming a status change.
   *
   * A stage that *produced* something (a dataset hash, a config hash) is not a lifecycle transition:
   * appending a second `running` entry would make history mean "things happened" instead of "the job
   * changed state", and anyone reading a record twice-running would reasonably ask which run.
   */
  async annotate(id: string, patch: Partial<LearningJobRecord>): Promise<LearningJobRecord | undefined> {
    const current = await this.get(id)
    if (!current) return undefined
    const next: LearningJobRecord = { ...current, ...patch, updated_at: new Date().toISOString() }
    await this.storage.put(this.key(id), JSON.stringify(next, null, 2))
    const index = await this.readIndex()
    if (index.jobs[id]) index.jobs[id] = this.summary(next)
    await this.writeIndex(index)
    return next
  }

  /**
   * Boot-time sweep: a record still marked `running` belongs to a process that is not here.
   *
   * Design record §2.4 chooses *interrupted, not resurrected*. Re-adopting an unknown worker state
   * would require trusting that `docker exec` survived, that the output directory is intact, and
   * that nothing else claimed the GPU meanwhile — three things this gateway cannot observe. Marking
   * it failed and requiring a new job is boring, and boring is what survives a killed cloud
   * instance.
   */
  async sweepInterrupted(): Promise<LearningJobRecord[]> {
    const keys = (await this.storage.list('jobs/')).filter((k) => k.endsWith('.json') && k !== INDEX_KEY)
    const changed: LearningJobRecord[] = []
    for (const key of keys) {
      const raw = await this.storage.get(key)
      if (!raw) continue
      let rec: LearningJobRecord
      try { rec = JSON.parse(raw) as LearningJobRecord } catch { continue }
      if (rec.status !== 'running') continue
      const updated = await this.transition(rec.id, 'failed', {
        error: { code: 'interrupted', message: 'the job was running when the gateway stopped; it is not resumed' },
      }, 'interrupted at boot')
      if (updated) changed.push(updated)
    }
    return changed
  }
}
