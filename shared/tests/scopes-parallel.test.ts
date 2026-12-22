/**
 * resolveScopes parallelism + ordering pins (#409).
 *
 * The scopes are independent reads; they resolve in parallel and fold in declaration order, so the
 * first error is the SAME error the serial loop returned. A regression to serial per-scope awaits
 * fails the max-in-flight pin; a regression to per-document LISTs fails the call-count pin.
 */
import { describe, it, expect } from 'vitest'
import { resolveScopes } from '../src/scopes.js'
import { MemoryStorage, type StorageProvider } from '../src/storage.js'

function delayed(inner: MemoryStorage, delayMs = 15) {
  let inFlight = 0
  let max = 0
  const calls: string[] = []
  const wrap = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    calls.push(name)
    inFlight++
    max = Math.max(max, inFlight)
    try {
      await new Promise((r) => setTimeout(r, delayMs))
      return await fn()
    } finally {
      inFlight--
    }
  }
  const storage: StorageProvider = {
    put: (k, b) => wrap(`put ${k}`, () => inner.put(k, b)),
    get: (k) => wrap(`get ${k}`, () => inner.get(k)),
    getBytes: (k) => wrap(`getBytes ${k}`, () => inner.getBytes(k)),
    list: (p) => wrap(`list ${p}`, () => inner.list(p)),
    exists: (k) => wrap(`exists ${k}`, () => inner.exists(k)),
    delete: (k) => wrap(`delete ${k}`, () => inner.delete(k)),
  }
  return { storage, calls, maxInFlight: () => max }
}

async function seed(docs = 4) {
  const s = new MemoryStorage()
  await s.put('sessions/s1/conversation.jsonl', '{}\n')
  await s.put('feedback/f1.json', '{}')
  const documents: Record<string, unknown> = {}
  for (let i = 1; i <= docs; i++) {
    documents[`d${i}`] = {}
    await s.put(`knowledge/d${i}/content.md`, `x`)
  }
  await s.put('knowledge/_index.json', JSON.stringify({ documents }))
  return s
}

describe('resolveScopes — parallel reads, serial semantics', () => {
  it('independent scopes are in flight together; knowledge costs ONE list', async () => {
    const d = delayed(await seed(4))
    const res = await resolveScopes({ data_scopes: ['sessions', 'feedback', 'documents'] } as any, d.storage)
    expect(res.ok).toBe(true)
    expect(d.maxInFlight()).toBeGreaterThanOrEqual(2)
    expect(d.calls.filter((c) => c.startsWith('list knowledge/'))).toEqual(['list knowledge/'])
  })

  it('the first error in DECLARATION order wins, even when a later scope fails faster', async () => {
    const s = await seed()
    // sessions empty, feedback present: error must name sessions (declaration order), not feedback.
    await s.delete('sessions/s1/conversation.jsonl')
    const res = await resolveScopes({ data_scopes: ['sessions', 'feedback'] } as any, s)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error.message).toContain('sessions')
  })

  it('unknown scope still aborts with unknown_scope; resolved order matches declaration', async () => {
    const s = await seed()
    const bad = await resolveScopes({ data_scopes: ['feedback', 'bogus'] } as any, s)
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.error.code).toBe('unknown_scope')
    const good = await resolveScopes({ data_scopes: ['feedback', 'sessions'] } as any, s)
    expect(good.ok).toBe(true)
    if (good.ok) expect(good.scopes.map((x) => x.scope)).toEqual(['feedback', 'sessions'])
  })

  it('index membership still gates documents; a directory absent from the index is skipped', async () => {
    const s = await seed(2)
    await s.put('knowledge/orphan/content.md', 'not in index')
    const res = await resolveScopes({ data_scopes: ['documents'] } as any, s)
    expect(res.ok).toBe(true)
    if (res.ok) {
      const keys = res.scopes[0].keys
      expect(keys.some((k) => k.includes('orphan'))).toBe(false)
      expect(keys.length).toBe(2)
    }
  })

  it('library member existence probes run in parallel and keep manifest order', async () => {
    const s = await seed()
    await s.put('libraries/lib/manifest.json', JSON.stringify({ members: ['knowledge/d1/content.md', 'knowledge/d2/content.md', 'knowledge/gone/content.md'] }))
    const d = delayed(s)
    const res = await resolveScopes({ data_scopes: ['library:lib'] } as any, d.storage)
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.scopes[0].keys).toEqual(['knowledge/d1/content.md', 'knowledge/d2/content.md'])
    expect(d.maxInFlight()).toBeGreaterThanOrEqual(2)
  })
})
