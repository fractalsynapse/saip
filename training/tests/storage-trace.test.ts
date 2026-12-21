/**
 * The storage tracer is pure observation (#409): forwards every call unchanged, logs method/key/ms,
 * and never lets a logging failure escape. Default-off is enforced at the composition root.
 */
import { describe, it, expect } from 'vitest'
import { MemoryStorage } from '@saip/shared'
import { traceStorage } from '../src/lib/storage-trace.js'

describe('traceStorage', () => {
  it('forwards every method unchanged and logs one line per call', async () => {
    const inner = new MemoryStorage()
    const lines: string[] = []
    const s = traceStorage(inner, (l) => lines.push(l))
    await s.put('k', 'v')
    expect(await s.get('k')).toBe('v')
    expect(await s.exists('k')).toBe(true)
    expect(await s.list('')).toEqual(['k'])
    expect((await s.getBytes('k'))?.length).toBe(1)
    expect(await s.delete('k')).toBe(true)
    expect(lines.length).toBe(6)
    expect(lines[0]).toMatch(/^\[storage-trace\] put k \d+ms$/)
    expect(lines[3]).toMatch(/^\[storage-trace\] list  \d+ms$/)
  })

  it('a throwing logger never breaks the call', async () => {
    const s = traceStorage(new MemoryStorage(), () => { throw new Error('log sink down') })
    await s.put('k', 'v')
    expect(await s.get('k')).toBe('v')
  })

  it('a failing storage call still logs and still rejects with the original error', async () => {
    const lines: string[] = []
    const boom = { put: async () => { throw new Error('R2 down') } } as any
    const s = traceStorage(boom, (l) => lines.push(l))
    await expect(s.put('k', 'v')).rejects.toThrow('R2 down')
    expect(lines.length).toBe(1)
  })
})
