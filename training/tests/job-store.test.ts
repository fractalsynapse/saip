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

    // Nothing queued at all — the steady state of an idle platform, polled every few seconds all
    // night. Establish the cooldown with ONE unmeasured tick first (#413): the recovery scan is
    // rate-limited to once per 60 s, so the steady-state idle tick is index-only. Measuring the
    // very first tick instead would conflate the once-a-minute reconciliation with the every-5-s
    // idle cost, and (when the cooldown state was a module global) made the result depend on which
    // test ran before this one. The scan's own bounded cost is pinned by the populated-bucket test.
    await store.nextQueued({ now: 950_000, scanLimit: 12 })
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

/**
 * #362 — strategy claim priority: a queued weighted_kto job claims BEFORE older corrective/knowledge
 * jobs, regardless of created_at. Operator-directed: the preference signal (live human verdicts) goes
 * to the card first. FIFO is preserved among the non-KTO strategies, and unknown strategies default to
 * the FIFO rank — adding a strategy must never silently preempt the queue.
 */
describe('nextQueued ranks weighted_kto ahead of older FIFO jobs (#362)', () => {
  const rec = (id: string, strategy: string, at: string) => ({
    id, adapter: 'coding', strategy, caller: 'loop', status: 'succeeded',
    created_at: at, updated_at: at, params: {}, inherited: {}, data_scopes: ['sessions', 'feedback'],
    history: [{ status: 'queued', at, detail: '' }, { status: 'succeeded', at, detail: '' }],
  } as never)

  const seedThree = async () => {
    const { JobStore } = await import('../src/lib/job-store.js')
    const { MemoryStorage } = await import('@saip/shared')
    const storage = new MemoryStorage()
    const store = new JobStore(storage)
    // corrective OLDEST, knowledge middle, KTO NEWEST: precedence must beat created_at, and the
    // assertions below name which job each pass must return.
    await store.create(rec('train-a-corrective', 'corrective_sft', '2026-12-01T00:00:00Z'))
    await store.create(rec('train-b-knowledge', 'knowledge_embedding', '2026-12-02T00:00:00Z'))
    await store.create(rec('train-c-kto', 'weighted_kto', '2026-12-03T00:00:00Z'))
    for (const id of ['train-a-corrective', 'train-b-knowledge', 'train-c-kto']) {
      await store.transition(id, 'queued')
    }
    return { store, storage }
  }

  it('returns the weighted_kto job on every peek, regardless of creation order (#362)', async () => {
    const { store } = await seedThree()
    // nextQueued is a non-mutating peek — the runner transitions what it claims. Three consecutive
    // calls must therefore agree, and all three must name the KTO job even though it was created LAST:
    // corrective is oldest (12-01), knowledge middle (12-02), KTO newest (12-03).
    for (const call of [1, 2, 3]) {
      const first = await store.nextQueued()
      expect(first?.id, `peek ${call}: the KTO job did not rank first`).toBe('train-c-kto')
    }
  })

  it('preserves FIFO among the remaining non-KTO jobs', async () => {
    const { store } = await seedThree()
    await store.transition('train-c-kto', 'running')
    await store.transition('train-c-kto', 'succeeded')
    expect((await store.nextQueued())?.id).toBe('train-a-corrective')
    await store.transition('train-a-corrective', 'running')
    expect((await store.nextQueued())?.id).toBe('train-b-knowledge')
  })

  it('applies the same ranking on the stale-index full-scan path, where rank must beat recency', async () => {
    const { store, storage } = await seedThree()
    // Corrupt the index the way a crash does: every summary terminal while the records stay queued —
    // pass 1 finds nothing and the forceScan branch must do the ranking. Make corrective the NEWEST
    // summary so a recency-only sort (the pre-#362 behaviour of that branch) would return the wrong job.
    const idx = JSON.parse((await storage.get('jobs/_index.json'))!)
    for (const id of Object.keys(idx.jobs)) idx.jobs[id].status = 'succeeded'
    idx.jobs['train-a-corrective'].updated_at = '2026-12-10T00:00:00Z'
    idx.jobs['train-c-kto'].updated_at = '2026-12-01T00:00:00Z'
    await storage.put('jobs/_index.json', JSON.stringify(idx))
    const first = await store.nextQueued({ forceScan: true })
    expect(first?.id, 'the full-scan branch ignored strategy rank (recency won)').toBe('train-c-kto')
  })
})

/**
 * #365 — the list must be able to answer "what is happening NOW". Observed live on a 60+ job bucket:
 * `saip jobs` showed jobs from 15–17 hours ago and none of the four from the current minute, because
 * page 1 of an ascending list is the OLDEST jobs and the CLI's client-side sort can only reorder what
 * the server sent. Default stays ascending — every existing caller's semantics preserved.
 */
describe('list supports newest-first paging (#365)', () => {
  it('order:desc returns the N NEWEST, where the asc default returns the N oldest', async () => {
    const { JobStore } = await import('../src/lib/job-store.js')
    const { MemoryStorage } = await import('@saip/shared')
    const store = new JobStore(new MemoryStorage())
    for (let i = 0; i < 8; i++) {
      const at = new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString()
      await store.create({ id: `j${i}`, adapter: 'coding', strategy: 'corrective_sft', caller: 't',
        status: 'succeeded', created_at: at, updated_at: at, params: {}, inherited: {},
        data_scopes: ['sessions', 'feedback'], history: [] } as never)
    }
    const asc = await store.list({ limit: 3 })
    expect(asc.entries.map((e) => e.id)).toEqual(['j0', 'j1', 'j2'])
    const desc = await store.list({ limit: 3, order: 'desc' })
    expect(desc.entries.map((e) => e.id), 'desc did not page from the newest end').toEqual(['j7', 'j6', 'j5'])
    expect(desc.total, 'total must stay the full count, not the page size').toBe(8)
  })
})
