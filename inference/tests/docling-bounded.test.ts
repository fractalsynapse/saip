import { describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import { capabilityLimit, computeBoundedCapMB, parseCgroupMemoryStats, verifyBoundedContainer } from '../scripts/docling-bounded.mjs'
import { convertPdfWithDocling } from '../../knowledge-parsers/lib/docling-client.js'

const MB = 1024 * 1024

describe('bounded Docling trial resource guards (#489)', () => {
  it('derives a hard cap from MemAvailable plus SwapFree and keeps a host reserve', () => {
    const cap = computeBoundedCapMB({ availableMB: 4697, swapFreeMB: 1 })
    expect(cap.ok).toBe(true)
    expect(cap.capMB).toBe(3053)
    expect(cap.capMB).toBeLessThanOrEqual(6144)
    expect(cap.budgetMB).toBe(4698)
    expect(cap.reasons).toEqual([])
  })

  it('refuses a cap above the measured budget or below the minimum', () => {
    expect(computeBoundedCapMB({ availableMB: 4697, swapFreeMB: 1, overrideMB: 5000 })).toMatchObject({
      ok: false,
      capMB: 5000,
      reasons: ['cap_exceeds_available_plus_swap_budget'],
    })
    expect(computeBoundedCapMB({ availableMB: 900, swapFreeMB: 0 })).toMatchObject({
      ok: false,
      reasons: expect.arrayContaining(['available_ram_below_1024mb']),
    })
    expect(computeBoundedCapMB({ availableMB: 4697, swapFreeMB: 1, overrideMB: 512 })).toMatchObject({
      ok: false,
      capMB: 512,
      reasons: ['cap_below_1024mb'],
    })
  })

  it('parses cgroup memory.max/peak and oom events', () => {
    expect(parseCgroupMemoryStats('max', '123456', 'low 0\nhigh 0\nmax 0\noom 0\noom_kill 2\n')).toEqual({
      memoryMaxBytes: null,
      memoryPeakBytes: 123456,
      oomKillEvents: 2,
      oomEvents: 0,
    })
    expect(parseCgroupMemoryStats('3145728000', '104857600', 'oom 1\noom_kill 0')).toMatchObject({
      memoryMaxBytes: 3145728000,
      memoryPeakBytes: 104857600,
      oomKillEvents: 0,
      oomEvents: 1,
    })
  })

  it('treats null/zero/sys.maxsize capability limits as unbounded', () => {
    expect(capabilityLimit(null)).toBeNull()
    expect(capabilityLimit(undefined)).toBeNull()
    expect(capabilityLimit(0)).toBeNull()
    expect(capabilityLimit(9223372036854775807)).toBeNull()
    expect(capabilityLimit(35)).toBe(35)
    expect(capabilityLimit('268435456')).toBe(268435456)
  })

  it('accepts a container that stayed within the applied cap', () => {
    const result = verifyBoundedContainer({
      capMB: 3000,
      hostMemoryBytes: 3000 * MB,
      hostMemorySwapBytes: 3000 * MB,
      cgroupMemoryMaxBytes: 3000 * MB,
      cgroupMemoryPeakBytes: 1500 * MB,
      cgroupOomKillEvents: 0,
      oomKilled: false,
      exitCode: 0,
      running: true,
    })
    expect(result.ok).toBe(true)
    expect(result.peakMB).toBe(1500)
    expect(result.failures).toEqual([])
  })

  it('returns named failures for an exceeded peak, OOM kill, missing cap and unreadable cgroup', () => {
    const base = {
      capMB: 3000,
      hostMemoryBytes: 3000 * MB,
      hostMemorySwapBytes: 3000 * MB,
      cgroupMemoryMaxBytes: 3000 * MB,
      cgroupMemoryPeakBytes: 1500 * MB,
      cgroupOomKillEvents: 0,
      oomKilled: false,
      exitCode: 0,
      running: true,
    }
    expect(verifyBoundedContainer({ ...base, cgroupMemoryPeakBytes: 3000 * MB + 4096 }).ok).toBe(true)
    expect(verifyBoundedContainer({ ...base, cgroupMemoryPeakBytes: 3001 * MB }).failures.map((f) => f.code))
      .toContain('memory_usage_exceeded_cap')
    expect(verifyBoundedContainer({ ...base, oomKilled: true, exitCode: 137, running: false }).failures.map((f) => f.code))
      .toContain('memory_cap_oom_killed')
    expect(verifyBoundedContainer({ ...base, hostMemoryBytes: 4096 * MB }).failures.map((f) => f.code))
      .toContain('container_memory_limit_not_applied')
    expect(verifyBoundedContainer({ ...base, hostMemorySwapBytes: -1 }).failures.map((f) => f.code))
      .toContain('container_memory_swap_not_capped')
    expect(verifyBoundedContainer({ ...base, cgroupMemoryMaxBytes: null }).failures.map((f) => f.code))
      .toContain('cgroup_memory_limit_unverified')
  })

  it('cleanly times out a conversion against a mock Docling service', async () => {
    const server = createServer((request, response) => {
      response.setHeader('content-type', 'application/json')
      if (request.url === '/v1/convert/file/async') {
        response.end(JSON.stringify({ task_id: 'bounded-task', task_status: 'pending' }))
      } else if (request.url === '/v1/status/poll/bounded-task') {
        response.end(JSON.stringify({ task_id: 'bounded-task', task_status: 'pending' }))
      } else {
        response.statusCode = 404
        response.end(JSON.stringify({ detail: 'not found' }))
      }
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
    try {
      await expect(convertPdfWithDocling(
        new TextEncoder().encode('%PDF-1.7 fake'),
        { sourceType: 'repository', source: '2602.07590v1.pdf', ext: '.pdf' },
        {
          SAIP_DOCLING_BASE_URL: baseUrl, SAIP_PDF_PARSER: 'docling',
          SAIP_DOCLING_TIMEOUT_MS: '120', SAIP_DOCLING_POLL_MS: '5',
          SAIP_DOCLING_VLM_PRESET: 'granite_docling_v2_500m',
        },
      )).rejects.toThrow(/timed out|timeout/i)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
