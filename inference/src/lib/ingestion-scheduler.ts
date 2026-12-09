/**
 * Ingestion scheduler (#376 Phase 2c).
 *
 * Manages periodic polling of pull-based ingestion sources. Each scheduled source
 * is polled at its configured interval, and results are dispatched to registered
 * callbacks for downstream processing (document storage, library materialization).
 *
 * The scheduler is intentionally simple: setInterval-based, no persistence, no retry
 * backoff beyond error reporting. Production deployments should pair this with
 * external schedulers (cron, SAIP's schedule_create) for durability across restarts.
 */

import type { IngestionSource, DocumentBatch, IngestionSourceConfig } from './ingestion-sources.js'

/** A scheduled ingestion source with its polling configuration. */
export interface ScheduledSource {
  source: IngestionSource
  config: IngestionSourceConfig
  /** Polling interval in milliseconds. */
  intervalMs: number
  /** Whether to poll immediately on add. Default: false. */
  runImmediately?: boolean
}

/** Callback invoked when a source produces a document batch. */
export type BatchCallback = (batch: DocumentBatch) => void | Promise<void>

/** Callback invoked when a source poll fails. */
export type ErrorCallback = (error: Error, sourceName: string) => void

/**
 * Manages periodic polling of ingestion sources.
 * Thread-safe for single-threaded Node.js; timers are cleaned up on stop().
 */
export class IngestionScheduler {
  private scheduled = new Map<string, { entry: ScheduledSource; timer: ReturnType<typeof setInterval> | undefined }>()
  private batchCallbacks: BatchCallback[] = []
  private errorCallbacks: ErrorCallback[] = []
  private stopped = false

  /** Register a callback for successful batch production. */
  onBatch(cb: BatchCallback): void {
    this.batchCallbacks.push(cb)
  }

  /** Register a callback for poll failures. */
  onError(cb: ErrorCallback): void {
    this.errorCallbacks.push(cb)
  }

  /** Add a source to the schedule. Replaces any existing entry with the same source name. */
  async add(entry: ScheduledSource): Promise<void> {
    // Remove existing if same name
    if (this.scheduled.has(entry.source.name)) {
      this.remove(entry.source.name)
    }

    const record: { entry: ScheduledSource; timer: ReturnType<typeof setInterval> | undefined } = { entry, timer: undefined }
    this.scheduled.set(entry.source.name, record)

    // Poll immediately if requested
    if (entry.runImmediately) {
      await this.pollOnce(entry)
    }

    // Set up interval
    if (!this.stopped && entry.intervalMs > 0) {
      record.timer = setInterval(() => {
        void this.pollOnce(entry)
      }, entry.intervalMs)
    }
  }

  /** Remove a source from the schedule and clear its timer. */
  remove(name: string): void {
    const record = this.scheduled.get(name)
    if (record) {
      if (record.timer) clearInterval(record.timer)
      this.scheduled.delete(name)
    }
  }

  /** List all scheduled sources. */
  list(): ScheduledSource[] {
    return [...this.scheduled.values()].map((r) => r.entry)
  }

  /** Stop all timers and prevent new scheduling. */
  stop(): void {
    this.stopped = true
    for (const record of this.scheduled.values()) {
      if (record.timer) clearInterval(record.timer)
    }
    this.scheduled.clear()
  }

  /** Execute a single poll and dispatch results to callbacks. */
  private async pollOnce(entry: ScheduledSource): Promise<void> {
    try {
      const batch = await entry.source.poll!(entry.config)
      for (const cb of this.batchCallbacks) {
        await cb(batch)
      }
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e))
      for (const cb of this.errorCallbacks) {
        cb(err, entry.source.name)
      }
    }
  }
}
