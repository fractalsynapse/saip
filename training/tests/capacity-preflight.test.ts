/**
 * Capacity preflight (#409): refuse to queue into a filesystem that cannot hold the run.
 *
 * The disk-full incident let a pull die mid-write and corrupted the daemon's name index. The guard
 * is fail-closed by design — an unreadable filesystem is not evidence of capacity — and its refusal
 * must be actionable: which filesystem, free vs required, and what the operator can do. The probe
 * is injected so these tests never depend on the developer's actual disk (hermetic-suite rule).
 */
import { describe, it, expect } from 'vitest'
import { checkCapacity, DEFAULT_MIN_FREE_BYTES, DEFAULT_MIN_FREE_INODES, type StatfsResult } from '../src/lib/capacity-preflight.js'

const GiB = 1024 ** 3
/** statfs shape: bavail*bsize = free bytes; ffree = free inodes. */
const fs = (freeBytes: number, freeInodes: number): StatfsResult =>
  ({ bavail: Math.ceil(freeBytes / 4096), bsize: 4096, ffree: freeInodes, files: freeInodes + 1000 })

describe('checkCapacity', () => {
  it('healthy filesystems pass', () => {
    const probe = (p: string) => p === '/out' ? fs(100 * GiB, 1_000_000) : fs(50 * GiB, 500_000)
    expect(checkCapacity({ outputDir: '/out', tmpDir: '/tmp', probe })).toEqual({ ok: true })
  })

  it('free bytes below the threshold refuse with an actionable message', () => {
    const probe = (p: string) => p === '/out' ? fs(2 * GiB, 1_000_000) : fs(50 * GiB, 500_000)
    const v = checkCapacity({ outputDir: '/out', tmpDir: '/tmp', probe })
    expect(v.ok).toBe(false)
    if (v.ok) return
    expect(v.code).toBe('capacity_preflight_failed')
    expect(v.message).toContain('/out')
    expect(v.message).toMatch(/free/i)
    expect(v.message).toMatch(/20(\.0)?\s*GiB|21474836480/) // the required number is named
    expect(v.message).toMatch(/SAIP_TRAINING_MIN_FREE_BYTES|retention|free space/i) // a remedy is named
  })

  it('free inodes below the threshold refuse, naming the tmp filesystem', () => {
    const probe = (p: string) => p === '/out' ? fs(100 * GiB, 1_000_000) : fs(50 * GiB, 12)
    const v = checkCapacity({ outputDir: '/out', tmpDir: '/tmp', probe })
    expect(v.ok).toBe(false)
    if (v.ok) return
    expect(v.message).toContain('/tmp')
    expect(v.message).toMatch(/inode/i)
    expect(v.message).toMatch(/SAIP_TRAINING_MIN_FREE_INODES|inodes/i)
  })

  it('thresholds are configurable per deployment', () => {
    const probe = () => fs(5 * GiB, 50_000)
    expect(checkCapacity({ outputDir: '/out', tmpDir: '/tmp', probe, minFreeBytes: 4 * GiB, minFreeInodes: 10_000 })).toEqual({ ok: true })
    const v = checkCapacity({ outputDir: '/out', tmpDir: '/tmp', probe, minFreeBytes: 6 * GiB })
    expect(v.ok).toBe(false)
  })

  it('a probe that cannot read the filesystem fails CLOSED', () => {
    const probe = () => { throw new Error('ENOTDIR: not a directory') }
    const v = checkCapacity({ outputDir: '/out', tmpDir: '/tmp', probe })
    expect(v.ok).toBe(false)
    if (v.ok) return
    expect(v.code).toBe('capacity_preflight_failed')
    expect(v.message).toMatch(/cannot read|unreadable|ENOTDIR/i)
  })

  it('documented defaults are the incident-derived numbers', () => {
    expect(DEFAULT_MIN_FREE_BYTES).toBe(20 * GiB)
    expect(DEFAULT_MIN_FREE_INODES).toBe(100_000)
  })
})
