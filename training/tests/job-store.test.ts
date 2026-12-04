import { describe, it, expect } from 'vitest'
import { MemoryStorage } from '@saip/shared'

/**
 * #335 — the claim loop must not download the entire job history to find one queued job.
 *
 * Measured with an instrumented gateway on this machine: **1,876 `storage.get` calls and 98 MB read in ~60 s**
 * from the claim ticks alone. The cause is `JobStore.list({status:'queued', limit:1})`, which iterates every
 * id in the index and reads every record to filter, then slices. With ~55 jobs (several carrying multi-MB
 * `history[].detail` log tails) and a 5s interval, the sleep-cycle poller spends its life hammering the
 * bucket and allocating garbage — survivable in isolation (my harness stayed at 20 ms loop lag), intolerable
 * next to vLLM on a 16 GB card, where the §D gateway stopped answering even `/health`.
 */
describe('nextQueued finds work without reading the whole history (#335)', () => {
  const seed = async (store: any, n: number, queuedAt: number[]) => {
    for (let i = 0; i < n; i++) {
      const id = `train-2026110${i % 5}-job${i}`
      const at = new Date(Date.UTC(2026, 10, 1 + Math.floor(i / 10), i % 24)).toISOString()
      await store.create({ id, adapter: 'coding', strategy: 'corrective_sft', caller: 'loop',
        status: 'succeeded', created_at: at, updated_at: at, params: {}, inherited: {},
        data_scopes: ['sessions', 'feedback'],
        history: [{ status: 'queued', at, detail: '' }, { status: 'succeeded', at, detail: '' }] } as never)
      if (queuedAt.includes(i)) await store.transition(id, 'queued')
    }
  }

  it('reads a bounded number of objects on a populated bucket', async () => {
    const { JobStore } = await import('../src/lib/job-store.js')
    const { MemoryStorage } = await import('@saip/shared')
    const storage = new MemoryStorage()
    const get = storage.get.bind(storage)
    let calls = 0
    let bytes = 0
    ;(storage as any).get = async (k: string) => {
      calls += 1
      const v = await get(k)
      bytes += typeof v === 'string' ? v.length : 0
      return v
    }
    const store = new (JobStore as any)(storage)
    await seed(store, 60, [59])  // one queued job, the newest — the worst case for an ascending scan

    calls = 0
    const found = await store.nextQueued()
    expect(found?.id, 'the queued job was not found').toBe('train-20261104-job59')
    // Index read + confirmations. The old path cost 61 reads here; asserting a bound keeps the claim tick O(work),
    // not O(history).
    expect(calls, `nextQueued performed ${calls} storage reads (${bytes} bytes) for one queued job`).toBeLessThanOrEqual(4)
  })

  it('still finds a job the index forgot (stale summary), so the hint cannot lose work', async () => {
    const { JobStore } = await import('../src/lib/job-store.js')
    const { MemoryStorage } = await import('@saip/shared')
    const storage = new MemoryStorage()
    const store = new (JobStore as any)(storage)
    await seed(store, 12, [])
    // Simulate the crash window the existing comment protects against: the RECORD says queued, the INDEX says
    // succeeded. A hint-only implementation would silently never claim it — the exact #197 failure.
    await store.transition('train-20261101-job6', 'queued')
    const idx = JSON.parse((await storage.get('jobs/_index.json'))!)
    idx.jobs['train-20261101-job6'].status = 'succeeded'
    await storage.put('jobs/_index.json', JSON.stringify(idx))
    const raw = JSON.parse((await storage.get('jobs/train-20261101-job6.json'))!)
    expect(raw.status).toBe('queued')

    const found = await store.nextQueued({ forceScan: true })
    expect(found?.id, 'a job whose index entry is stale was lost').toBe('train-20261101-job6')
  })
})

  /**
   * The bound the issue is actually about: a tick against a 60-job bucket must stay small even when the
   * hint finds nothing and the recovery scan runs. Measured live at 1,876 reads / 98 MB per minute before
   * these changes; the acceptance target is under 10 reads per tick (#335).
   */
  it('stays under 10 reads per tick with 60 jobs in the bucket', async () => {
    const { JobStore } = await import('../src/lib/job-store.js')
    const { MemoryStorage } = await import('@saip/shared')
    const storage = new MemoryStorage()
    const store = new (JobStore as any)(storage)
    const at = (i: number) => new Date(Date.UTC(2026, 10, 2, 0, i)).toISOString()
    for (let i = 0; i < 60; i++) {
      const id = `train-2026110${i % 5}-job${i}`
      await store.create({ id, adapter: 'coding', strategy: 'corrective_sft', caller: 'loop',
        status: 'succeeded', created_at: at(i), updated_at: at(i), params: {}, inherited: {},
        data_scopes: ['sessions', 'feedback'],
        history: [{ status: 'queued', at: at(i) }, { status: 'succeeded', at: at(i) }] } as never)
    }
    const get = storage.get.bind(storage)
    let calls = 0
    ;(storage as any).get = async (k: string) => { calls += 1; return get(k) }

    // Nothing queued at all — the steady state of an idle platform, polled every few seconds all night.
    calls = 0
    const first = await store.nextQueued({ now: 1_000_000, scanLimit: 12 })
    expect(first).toBeUndefined()
    const idleReads = calls
    expect(idleReads, `an idle tick cost ${idleReads} reads`).toBeLessThan(10)

    // And the hint path is still exact: mark one queued, the next tick must find it.
    await store.transition('train-20261101-job6', 'queued')
    calls = 0
    const found = await store.nextQueued({ now: 1_000_001, scanLimit: 12 })
    expect(found?.id).toBe('train-20261101-job6')
    expect(calls, `the hint path cost ${calls} reads`).toBeLessThanOrEqual(3)
  })
