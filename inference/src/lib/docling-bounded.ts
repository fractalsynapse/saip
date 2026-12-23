// @ts-nocheck
/**
 * Pure bounded-trial resource math for the Docling comparison harness (#489).
 *
 * The full two-paper comparison and collection apply keep the full-headroom gate. This module only
 * computes a safe hard cap for a single-paper, CPU-only, single-worker trial from measured free RAM
 * plus free swap, and verifies the Docker/cgroup evidence after the conversion.
 */

export const BOUNDED_CAP_MIN_MB = 1024
export const BOUNDED_CAP_MAX_MB = 6144
export const BOUNDED_CAP_FRACTION = 0.65
export const BOUNDED_HOST_RESERVE_MB = 512
// cgroup v2 memory.peak can be one kernel page above memory.max because of page accounting.
export const BOUNDED_PEAK_TOLERANCE_BYTES = 4096

const mb = (bytes) => (typeof bytes === 'number' && Number.isFinite(bytes) ? bytes / (1024 * 1024) : null)

/**
 * Docling serve reports unbounded limits as JSON null (or a sys.maxsize-sized integer). Treat those
 * as "no configured limit"; a zero must never be read as "nothing is allowed".
 */
export function capabilityLimit(value) {
  if (value === null || value === undefined) return null
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0 || n > Number.MAX_SAFE_INTEGER) return null
  return n
}

export function computeBoundedCapMB({ availableMB, swapFreeMB, overrideMB }) {
  const available = Number(availableMB)
  const swap = Math.max(0, Number(swapFreeMB) || 0)
  const reasons = []
  if (!Number.isFinite(available) || available < 1024) reasons.push('available_ram_below_1024mb')
  const budget = (Number.isFinite(available) ? available : 0) + swap
  const defaultCap = Math.max(BOUNDED_CAP_MIN_MB, Math.min(BOUNDED_CAP_MAX_MB, Math.floor(budget * BOUNDED_CAP_FRACTION)))
  const hasOverride = overrideMB !== undefined && overrideMB !== null && String(overrideMB).trim() !== ''
  const cap = hasOverride ? Number(overrideMB) : defaultCap
  if (!Number.isFinite(cap) || cap < BOUNDED_CAP_MIN_MB) reasons.push('cap_below_1024mb')
  else if (cap > budget - BOUNDED_HOST_RESERVE_MB) reasons.push('cap_exceeds_available_plus_swap_budget')
  return {
    ok: reasons.length === 0,
    reasons,
    capMB: Number.isFinite(cap) ? Math.floor(cap) : null,
    defaultCapMB: defaultCap,
    availableMB: Number.isFinite(available) ? Math.floor(available) : null,
    swapFreeMB: Math.floor(swap),
    budgetMB: Math.floor(budget),
    reserveMB: BOUNDED_HOST_RESERVE_MB,
    fraction: BOUNDED_CAP_FRACTION,
  }
}

export function parseCgroupMemoryStats(memoryMax, memoryPeak, memoryEvents) {
  const parseBytes = (value) => {
    const text = String(value ?? '').trim()
    if (!text || text === 'max') return null
    const n = Number(text)
    return Number.isFinite(n) ? n : null
  }
  const events = String(memoryEvents ?? '')
  const oomKill = events.match(/(?:^|\n)oom_kill\s+(\d+)/)
  const oom = events.match(/(?:^|\n)oom\s+(\d+)/)
  return {
    memoryMaxBytes: parseBytes(memoryMax),
    memoryPeakBytes: parseBytes(memoryPeak),
    oomKillEvents: oomKill ? Number(oomKill[1]) : 0,
    oomEvents: oom ? Number(oom[1]) : 0,
  }
}

/**
 * Verify the hard cap from Docker HostConfig and the cgroup files. Failure names are stable so the
 * harness and PR evidence can distinguish a cap-application bug from an actual resource abort.
 */
export function verifyBoundedContainer({
  capMB,
  hostMemoryBytes,
  hostMemorySwapBytes,
  cgroupMemoryMaxBytes,
  cgroupMemoryPeakBytes,
  cgroupOomKillEvents,
  oomKilled = false,
  exitCode = null,
  running = true,
}) {
  const capBytes = Math.max(0, Math.floor(Number(capMB) || 0)) * 1024 * 1024
  const failures = []
  const add = (code, message) => failures.push({ code, message })
  if (hostMemoryBytes !== capBytes) {
    add('container_memory_limit_not_applied', `HostConfig.Memory=${String(hostMemoryBytes)} expected ${capBytes}`)
  }
  if (hostMemorySwapBytes !== capBytes) {
    add('container_memory_swap_not_capped', `HostConfig.MemorySwap=${String(hostMemorySwapBytes)} expected ${capBytes}`)
  }
  if (cgroupMemoryMaxBytes === null || cgroupMemoryMaxBytes === undefined) {
    add('cgroup_memory_limit_unverified', 'memory.max was not readable for the bounded container')
  } else if (cgroupMemoryMaxBytes !== capBytes) {
    add('cgroup_memory_limit_mismatch', `memory.max=${cgroupMemoryMaxBytes} expected ${capBytes}`)
  }
  const peakTolerance = capBytes + BOUNDED_PEAK_TOLERANCE_BYTES
  if (cgroupMemoryPeakBytes !== null && cgroupMemoryPeakBytes !== undefined && cgroupMemoryPeakBytes > peakTolerance) {
    add('memory_usage_exceeded_cap', `cgroup memory.peak=${cgroupMemoryPeakBytes} exceeded cap=${capBytes} (tolerance ${BOUNDED_PEAK_TOLERANCE_BYTES})`)
  }
  if (oomKilled) add('memory_cap_oom_killed', 'the container was OOM-killed under the bounded memory cap')
  if (Number(cgroupOomKillEvents ?? 0) > 0) {
    add('memory_cap_oom_event', `cgroup oom_kill events=${cgroupOomKillEvents}`)
  }
  if (!running && exitCode !== null && exitCode !== undefined && exitCode !== 0 && !oomKilled) {
    add('container_exited_nonzero', `container exit code ${exitCode}`)
  }
  return {
    ok: failures.length === 0,
    failures,
    capMB: Number(capMB),
    capBytes,
    peakMB: mb(cgroupMemoryPeakBytes),
    peakBytes: cgroupMemoryPeakBytes ?? null,
    oomKilled: Boolean(oomKilled),
    exitCode,
    running,
  }
}
