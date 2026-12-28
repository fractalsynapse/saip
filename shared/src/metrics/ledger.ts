/**
 * Durable observation ledger (#581).
 *
 * Prometheus holds bounded aggregates; CLI/offline workflows and per-record drilldowns need a
 * durable, append-only observation trail that survives gateway restarts. Observations are buffered
 * and flushed as compact JSONL batches under a dated prefix. A failure to write the ledger is
 * observe-only and must never fail the workflow.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { StorageProvider } from '../storage.js'
import type { WorkflowObservation } from './contracts.js'

export interface ObservationLedgerOptions {
  storage: StorageProvider
  prefix?: string
  /** Flush automatically when this many observations are pending. Default 50. */
  batchSize?: number
  now?: () => Date
}

export class ObservationLedger {
  private readonly storage: StorageProvider
  private readonly prefix: string
  private readonly batchSize: number
  private readonly now: () => Date
  private pending: WorkflowObservation[] = []
  private lastWriteAt = 0

  constructor(opts: ObservationLedgerOptions) {
    this.storage = opts.storage
    this.prefix = (opts.prefix ?? 'metrics/observations').replace(/\/$/, '')
    this.batchSize = Math.max(1, opts.batchSize ?? 50)
    this.now = opts.now ?? (() => new Date())
  }

  get pendingCount(): number { return this.pending.length }
  get lastFlushAt(): number { return this.lastWriteAt }

  async append(observation: WorkflowObservation): Promise<string | undefined> {
    this.pending.push(observation)
    if (this.pending.length >= this.batchSize) return this.flush()
    return undefined
  }

  /** Write all pending observations as one durable JSONL object; returns its key when written. */
  async flush(): Promise<string | undefined> {
    if (this.pending.length === 0) return undefined
    const batch = this.pending
    this.pending = []
    const now = this.now()
    const date = now.toISOString().slice(0, 10)
    const sources = [...new Set(batch.map((o) => o.source))].sort().join('-')
    const id = `${now.getTime().toString(36)}-${randomBytes(4).toString('hex')}`
    const key = `${this.prefix}/${date}/${sources}/${id}.jsonl`
    const body = batch.map((o) => JSON.stringify(o)).join('\n') + '\n'
    await this.storage.put(key, body)
    this.lastWriteAt = now.getTime()
    return key
  }

  /** Read a ledger batch, for tests/drilldowns. */
  async read(key: string): Promise<WorkflowObservation[]> {
    const raw = await this.storage.get(key)
    if (!raw) return []
    return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line) as WorkflowObservation)
  }

  /** Stable digest of one observation, useful when correlating ledger entries with other sinks. */
  digest(observation: WorkflowObservation): string {
    return createHash('sha256').update(JSON.stringify(observation)).digest('hex')
  }
}
