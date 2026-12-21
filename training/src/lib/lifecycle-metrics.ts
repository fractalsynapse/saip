/**
 * Learning-job lifecycle and benchmark metrics (#417).
 *
 * Every emission goes through the injectable MetricsService, like the phase-1/phase-2 counters.
 * The helpers take the sink as an argument so the composition root (which owns the queued event and
 * the gate verdict) and the runner (which owns the running/succeeded/failed transitions) share one
 * definition. Metric names stay single-quoted at the call site because the dashboard drift guard in
 * training/tests/monitoring-dashboards.test.ts greps for `(counter|gauge|histogram)('saip_...')`.
 */
import type { LearningJobRecord, LearningJobStatus } from '@saip/shared'

export interface MetricsLike {
  counter(name: string, tags?: Record<string, string>, value?: number): void
  gauge(name: string, tags?: Record<string, string>, value?: number): void
  histogram(name: string, tags?: Record<string, string>, value?: number, buckets?: readonly number[]): void
}

/** Training jobs run in minutes; the shared seconds-oriented default would put nearly every job in +Inf. */
export const JOB_DURATION_BUCKETS: readonly number[] = [1, 5, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600]

/** The job record's timestamps are the truth; a malformed/absent timestamp is no observation. */
function durationSeconds(createdAt: string | undefined, endedAt: string | undefined): number | undefined {
  const start = Date.parse(createdAt ?? '')
  const end = Date.parse(endedAt ?? '')
  if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined
  return Math.max(0, (end - start) / 1000)
}

/** The queued event: the existing counter stays, and the lifecycle series gains its queued state. */
export function observeJobQueued(metrics: MetricsLike | undefined): void {
  if (!metrics) return
  metrics.counter('saip_learning_jobs_queued_total')
  metrics.counter('saip_learning_jobs_total', { state: 'queued' })
}

/** One persisted transition → one state increment, plus a duration sample for terminal outcomes. */
export function observeJobTransition(
  metrics: MetricsLike | undefined,
  event: { from: LearningJobStatus; to: LearningJobStatus; record: LearningJobRecord; at: string },
): void {
  if (!metrics) return
  // A deferral records a same-state transition (`queued → queued` with a detail) to show why the
  // job is waiting; it is not another queueing event and must not inflate the queue counter.
  if (event.from === event.to) return
  metrics.counter('saip_learning_jobs_total', { state: event.to })
  if (event.record.profile && (event.to === 'succeeded' || event.to === 'failed' || event.to === 'cancelled')) {
    metrics.counter('saip_profile_leg_outcomes_total', {
      profile: event.record.profile,
      leg: event.record.adapter,
      state: event.to,
    })
  }
  if (event.to !== 'succeeded' && event.to !== 'failed' && event.to !== 'cancelled') return
  const seconds = durationSeconds(event.record.created_at, event.at)
  if (seconds !== undefined) metrics.histogram('saip_learning_job_duration_seconds', { state: event.to }, seconds, JOB_DURATION_BUCKETS)
}

/** A JobStore transition hook bound to the sink. */
export function jobTransitionHook(metrics: MetricsLike | undefined) {
  if (!metrics) return undefined
  return (event: { from: LearningJobStatus; to: LearningJobStatus; record: LearningJobRecord; at: string }): void => {
    observeJobTransition(metrics, event)
  }
}

/**
 * The promotion gate's `unmeasured` verdict is a lifecycle outcome too (the trainer succeeded but
 * the benchmark could not measure the candidate). Count it and record how long the job took end
 * to end, so the dashboard's job-duration p95 includes the gate's contribution.
 */
export function observeUnmeasured(
  metrics: MetricsLike | undefined,
  createdAt: string | undefined,
  at: string | undefined,
): void {
  if (!metrics) return
  metrics.counter('saip_learning_jobs_total', { state: 'unmeasured' })
  const seconds = durationSeconds(createdAt, at)
  if (seconds !== undefined) metrics.histogram('saip_learning_job_duration_seconds', { state: 'unmeasured' }, seconds, JOB_DURATION_BUCKETS)
}

/** The latest recall-benchmark mean fidelity per adapter. */
export function observeBenchmarkFidelity(metrics: MetricsLike | undefined, adapterId: string, fidelity: number): void {
  if (!metrics || !Number.isFinite(fidelity)) return
  metrics.gauge('saip_learning_fidelity', { adapter: adapterId }, fidelity)
}

/** A profile gate verdict always counts; scores/promotion time are recorded when measured. */
export function observeProfileDecision(
  metrics: MetricsLike | undefined,
  info: {
    profile: string
    decision: {
      decision: string
      candidate?: { aggregate?: number }
      incumbent?: { aggregate?: number } | null
    }
  },
): void {
  if (!metrics) return
  metrics.counter('saip_profile_decisions_total', { profile: info.profile, verdict: info.decision.decision })
  const candidate = info.decision.candidate?.aggregate
  if (typeof candidate === 'number' && Number.isFinite(candidate)) {
    metrics.gauge('saip_profile_aggregate_score', { profile: info.profile, side: 'candidate' }, candidate)
  }
  const incumbent = info.decision.incumbent?.aggregate
  if (typeof incumbent === 'number' && Number.isFinite(incumbent)) {
    metrics.gauge('saip_profile_aggregate_score', { profile: info.profile, side: 'incumbent' }, incumbent)
  }
  if (info.decision.decision === 'committed' || info.decision.decision === 'first_version') {
    metrics.gauge('saip_profile_last_promotion_timestamp_seconds', { profile: info.profile }, Date.now() / 1000)
  }
}
