/**
 * `corrective_sft`: the join, the weights, and byte-determinism (#196b).
 *
 * Three things had to be pinned before this could be trusted as the thing a GPU runs:
 *
 * 1. **The join is on real keys.** Feedback records carry `session_id` and `message_id`; a message
 *    with no feedback is *context*, never a weighted target. Without that rule every assistant turn
 *    in a session becomes training signal for whatever the user happened to reply to next.
 * 2. **Determinism is checkable, not asserted.** Two exports over identical storage must be
 *    byte-identical — and the comparison must be shown to be capable of failing, by exporting a
 *    deliberately unordered dataset and confirming the hash differs. A hash that can never differ
 *    is decoration (design record §3 P3, Review Focus #6).
 * 3. **The registry is the truth about strategies.** `registeredStrategies` used to be a config
 *    list; a strategy accepted at the API with no plugin behind it produces a job that dies later.
 *    The default composition now registers what actually exists.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { Context } from 'cordis'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStorage, type LearningJobRecord } from '@saip/shared'
import { LearningApiService } from '../src/plugins/learning-api.js'
import { CorrectiveSftService, exportDataset } from '../src/index.js'

const adapters = [
  { name: 'coding', scope: 'global' as const, trainable: true, training: { strategy: 'corrective_sft', data_scopes: ['sessions', 'feedback'] } },
]

const msg = (id: string, role: string, content: string) => ({ id, role, content, created_at: `2026-01-0${id.length}T00:00:00Z` })

/** One session with a corrected turn, a confirmed turn, and a turn nobody rated. */
async function corpus() {
  const storage = new MemoryStorage()
  const conversation = [
    msg('m1', 'user', 'how do I rebase?'),
    msg('m2', 'assistant', 'git pull --rebase'),
    msg('m3', 'user', 'and to undo?'),
    msg('m4', 'assistant', 'git rebase --abort'),
    msg('m5', 'assistant', 'unrated reply'),
  ]
  await storage.put('sessions/sess-1/conversation.jsonl', conversation.map((m) => JSON.stringify(m)).join('\n') + '\n')
  await storage.put('sessions/sess-1/manifest.json', JSON.stringify({ id: 'sess-1', created_at: '2026-01-01T00:00:00Z' }))
  await storage.put('feedback/f1.json', JSON.stringify({ id: 'f1', session_id: 'sess-1', message_id: 'm2', reward: -3, confidence: 0.9, created_at: '2026-01-02T00:00:00Z' }))
  await storage.put('feedback/f2.json', JSON.stringify({ id: 'f2', session_id: 'sess-1', message_id: 'm4', reward: 2, created_at: '2026-01-03T00:00:00Z' }))
  await storage.put('feedback/_index.json', JSON.stringify({ records: {} }))
  return storage
}

const job = (over: Partial<LearningJobRecord> = {}): LearningJobRecord => ({
  id: 'train-20261125-test-0001', caller: 'adrian', adapter: 'coding', strategy: 'corrective_sft',
  data_scopes: ['sessions', 'feedback'], params: {}, inherited: { strategy: true, data_scopes: true },
  status: 'queued', history: [], created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
  ...over,
})

describe('corrective_sft rows', () => {
  let storage: MemoryStorage
  let plugin: CorrectiveSftService
  beforeEach(async () => {
    storage = await corpus()
    const ctx = new Context()
    await ctx.plugin(CorrectiveSftService, {})
    plugin = (ctx as any).correctiveSft
  })

  it('weights by |reward|/3 and carries the sign as a label', async () => {
    const rows = await plugin.build({ storage, job: job() })
    const corrected = rows.find((r) => r.label === 'corrected')
    const confirmed = rows.find((r) => r.label === 'correct')
    // reward -3 with confidence 0.9: the record's formula ignores confidence, on purpose.
    expect(corrected).toMatchObject({ weight: 1, provenance: { session_id: 'sess-1', message_id: 'm2' } })
    expect(confirmed).toMatchObject({ weight: 2 / 3, provenance: { message_id: 'm4' } })
  })

  it('an unrated message is context only — present, never weighted, never a target', async () => {
    const rows = await plugin.build({ storage, job: job() })
    const unrated = rows.find((r) => 'content' in r && (r as any).content === 'unrated reply')
    expect(unrated, 'context should still be carried').toBeTruthy()
    expect((unrated as any).weight ?? 0).toBe(0)
    expect((unrated as any).label).toBeUndefined()
  })

  it('ignores feedback pointing at another session', async () => {
    await storage.put('feedback/f9.json', JSON.stringify({ id: 'f9', session_id: 'other', message_id: 'm2', reward: -3, created_at: '2026-01-04T00:00:00Z' }))
    const rows = await plugin.build({ storage, job: job() })
    expect(rows.filter((r) => r.label === 'corrected')).toHaveLength(1)
  })

  it('declares the scopes it consumes and the format it produces', () => {
    expect(plugin.name).toBe('corrective_sft')
    expect(plugin.consumes).toEqual(expect.arrayContaining(['sessions', 'feedback']))
    expect(plugin.format).toBe('axolotl_sft')
  })
})

describe('dataset export', () => {
  let storage: MemoryStorage
  beforeEach(async () => { storage = await corpus() })

  it('writes one file per magnitude bucket plus a manifest, not a single jsonl', async () => {
    const out = await exportDataset({ job: job(), storage, strategies: [await pluginFor()] })
    const targets = out.files.filter((f) => f.role === 'target')
    expect(targets.length).toBeGreaterThan(0)
    // reward 3 -> strong (w=1), reward 2 -> strong too; adjust expectation to the buckets present.
    const names = targets.map((f) => f.key.split('/').pop())
    expect(names.every((n) => /^corrective_sft\.(strong|moderate|light)\.jsonl$/.test(String(n)))).toBe(true)
    expect(out.key).toBe(`jobs/train-20261125-test-0001/dataset/manifest.json`)
    for (const f of targets) expect(await storage.get(f.key)).toBeTruthy()
  })

  it('rows are alpaca-shaped with the conversation folded into instruction', async () => {
    const out = await exportDataset({ job: job(), storage, strategies: [await pluginFor()] })
    const target = out.files.find((f) => f.role === 'target')!
    const rows = (await storage.get(target.key))!.trim().split('\n').map((l) => JSON.parse(l))
    for (const r of rows) {
      expect(typeof r.instruction).toBe('string')
      expect(typeof r.output).toBe('string')
      expect(r.input).toBe('')
    }
    // The earlier user turn is carried as context rather than dropped: the model must see what was asked.
    expect(rows.some((r) => r.instruction.includes('how do I rebase?'))).toBe(true)
  })

  it('an SFT target never contains its own answer inside the instruction (#255)', async () => {
    /**
     * Found in §D's first real loop run, on untouched exported data: `instruction ends with output` was
     * **true** for the row built from a completed dsh session (`train-20261130-mx2vgxb9-hxsx`, 70,025-char
     * instruction ending in the 183-char answer). `shape()` built the row as
     * `instruction: render() + row.content`, where `render()` is the accumulated context — so the target
     * turn was appended to its own prompt before being pushed into `context` a second time as history.
     *
     * Training that teaches copying: the answer is already on screen, so the loss rewards reproducing the
     * prompt rather than producing the response, and the signal the strategy exists to capture — that a
     * human rated *this* answer — is destroyed. Nothing in the existing folding test noticed, because it
     * only asserted the earlier question was present.
     */
    const out = await exportDataset({ job: job(), storage, strategies: [await pluginFor()] })
    for (const f of out.files.filter((x) => x.role === 'target')) {
      const rows = (await storage.get(f.key))!.trim().split('\n').map((l) => JSON.parse(l))
      for (const r of rows) {
        expect(r.instruction.endsWith(r.output), `instruction leaks its own output in ${f.key}`).toBe(false)
        expect(r.instruction, 'instruction contains the full answer text').not.toContain(r.output)
      }
    }
    // The question must still survive; this is not a licence to drop context.
    const first = out.files.find((f) => f.role === 'target')!
    const rows = (await storage.get(first.key))!.trim().split('\n').map((l) => JSON.parse(l))
    expect(rows.some((r) => r.instruction.includes('how do I rebase?'))).toBe(true)
  })

  it('a row longer than sequence_len is reported, not silently dropped (#255)', async () => {
    /**
     * The loop's other failure mode. §D's exported instruction was 70,025 characters against the profile's
     * `sequence_len: 4096`; axolotl filtered the sample silently and died with
     * `ValueError: num_samples should be a positive integer value, but got num_samples=0` — an empty
     * DataLoader, with no line in the log naming the cause or the row. Proven by experiment: replacing the
     * instruction with a 53-character one made training start immediately
     * (`trainable params: 21,233,664 || trainable%: 0.4656`).
     *
     * The strategy, not the bridge, owns this decision: §D forbids the bridge from curating, and the
     * trainer already decides what becomes a target. It must say what it did.
     */
    // Built on the strong/weak corpus, whose first rated turn has no preceding context: its instruction is
    // empty, while the second accumulates the first. A budget between the two keeps one row and cuts one,
    // so the assertion is about reporting — not about hitting the empty-corpus guard (its own test below).
    const corpus = await corpusStrongWeak()
    const out = await exportDataset({
      job: { id: 'train-20261125-sw-0001', adapter: 'coding', strategy: 'corrective_sft', data_scopes: ['sessions', 'feedback'] } as any,
      storage: corpus, strategies: [await pluginFor()], maxInstructionChars: 1,
    })
    expect(out.skipped?.length ?? 0, 'an over-length row was exported anyway').toBeGreaterThan(0)
    expect(out.skipped![0].reason).toMatch(/too long|sequence_len/i)
    expect(out.skipped![0].chars).toBeGreaterThan(1)
    expect(out.records, 'kept rows must still be exported').toBeGreaterThan(0)
  })

  it('an over-long context is trimmed from the oldest turn, keeping the row trainable (#255)', async () => {
    /**
     * Skipping outright was my first fix and it was the wrong shape: §D's session has one rated assistant
     * turn whose *preceding context* is 70 KB of instruction and system reminders, so "drop the row"
     * produced an empty corpus and the loop still could not train. The decision the strategy is allowed to
     * make is about the **context**, not the signal: keep the question and the rated answer, shed the
     * oldest context lines until the row fits, and record that it did.
     */
    const corpus = new MemoryStorage() as any
    const big = 'reminder ' + 'x'.repeat(5000)
    await corpus.put('sessions/s9/conversation.jsonl', [
      { id: 'u1', role: 'user', content: big, created_at: '2026-01-01T00:00:00Z' },
      { id: 'u2', role: 'user', content: 'how do I rebase?', created_at: '2026-01-01T00:01:00Z' },
      { id: 'a1', role: 'assistant', content: 'Use git rebase --onto.', created_at: '2026-01-01T00:02:00Z' },
    ].map((m) => JSON.stringify(m)).join('\n') + '\n')
    await corpus.put('sessions/s9/manifest.json', JSON.stringify({ id: 's9' }))
    await corpus.put('feedback/s9.json', JSON.stringify({ id: 'f9', session_id: 's9', message_id: 'a1', reward: 3, created_at: '2026-01-01T00:03:00Z' }))

    const out = await exportDataset({
      job: { id: 'train-20261130-trim-0001', adapter: 'coding', strategy: 'corrective_sft', data_scopes: ['sessions', 'feedback'] } as any,
      storage: corpus, strategies: [await pluginFor()], maxInstructionChars: 200,
    })
    expect(out.records, 'the row was dropped instead of trimmed').toBe(1)
    const body = (await corpus.get(out.files.find((f) => f.role === 'target')!.key))!.trim()
    const row = JSON.parse(body)
    expect(row.instruction.length).toBeLessThanOrEqual(200)
    // The question and the answer survive; the oversized system context is what goes.
    expect(row.instruction).toContain('how do I rebase?')
    expect(row.output).toBe('Use git rebase --onto.')
    expect(row.truncated).toBe(true)
    expect(out.truncated?.length).toBe(1)
    expect(out.truncated![0].from).toBeGreaterThan(200)
  })

  it('a row whose own question exceeds the budget is skipped and reported, not silently lost', async () => {
    // Trimming can only shed older context; if the final question alone busts the budget there is nothing
    // left to cut, and the honest outcome is a skip with a reason (#258's rule: say what you did).
    const corpus = new MemoryStorage() as any
    await corpus.put('sessions/s8/conversation.jsonl', [
      { id: 'u1', role: 'user', content: 'q ' + 'y'.repeat(900), created_at: '2026-01-01T00:00:00Z' },
      { id: 'a1', role: 'assistant', content: 'short answer', created_at: '2026-01-01T00:01:00Z' },
    ].map((m) => JSON.stringify(m)).join('\n') + '\n')
    await corpus.put('sessions/s8/manifest.json', JSON.stringify({ id: 's8' }))
    await corpus.put('feedback/s8.json', JSON.stringify({ id: 'f8', session_id: 's8', message_id: 'a1', reward: 3, created_at: '2026-01-01T00:02:00Z' }))
    await expect(exportDataset({
      job: { id: 'train-20261130-trim-0002', adapter: 'coding', strategy: 'corrective_sft', data_scopes: ['sessions', 'feedback'] } as any,
      storage: corpus, strategies: [await pluginFor()], maxInstructionChars: 200,
    })).rejects.toThrow(/no positively-rated turns/)
  })

  it('dropping every row still refuses rather than exporting an empty dataset', async () => {
    // The main fixture's rated turns all carry a preceding user turn, so a budget of 1 skips every one.
    // The pair to the case above: skipping must not quietly turn a corpus into nothing and hand the
    // trainer an empty file — #228's P6 rule, at the data layer.
    await expect(exportDataset({
      job: { id: 'train-20261125-sw-0002', adapter: 'coding', strategy: 'corrective_sft', data_scopes: ['sessions', 'feedback'] } as any,
      storage, strategies: [await pluginFor()], maxInstructionChars: 1,
    }))
      .rejects.toThrow(/no positively-rated turns/)
  })

  it('a negatively-rated turn is written to rejected.jsonl and never trained on', async () => {
    const out = await exportDataset({ job: job(), storage, strategies: [await pluginFor()] })
    const rejected = out.files.find((f) => f.role === 'rejected')
    expect(rejected, 'the corpus has a -3 turn; it must be preserved').toBeTruthy()
    const rejectedRows = (await storage.get(rejected!.key))!.trim().split('\n').map((l) => JSON.parse(l))
    expect(rejectedRows.every((r) => r.label === 'corrected')).toBe(true)
    expect(rejectedRows.map((r) => r.output)).toContain('git pull --rebase')

    // The load-bearing assertion, stated precisely: a rejected turn may appear in a trained row's
    // `instruction` (context the loss is masked over — exactly what learning-loop.mdx means by
    // "masked"), but it must never appear as the `output` the model is trained to imitate.
    const trainedRows: any[] = []
    for (const f of out.files.filter((x) => x.role === 'target')) {
      for (const line of (await storage.get(f.key))!.trim().split('\n')) trainedRows.push(JSON.parse(line))
    }
    expect(trainedRows.length).toBeGreaterThan(0)
    expect(trainedRows.map((r) => r.output), 'a rejected answer became a training target')
      .not.toContain('git pull --rebase')
    expect(trainedRows.every((r) => r.label === 'correct')).toBe(true)
    expect(rejected!.weight, 'rejected rows carry no loss weight').toBeUndefined()
  })

  it('no row is ever discarded: default weights keep every bucket intact (#230)', async () => {
    // The bug this pins: #229 read Axolotl's dataset `weight` as a loss weight and shipped 1.0/0.6/0.3.
    // In the installed schema that field is a SAMPLING FRACTION ("the dataset is shuffled and subsampled
    // to (weight * dataset_size) examples"), so those defaults deleted 40% and 70% of the weaker
    // corrections. Defaults must never lose data.
    const st = await corpusStrongWeak()
    const out = await exportDataset({ job: job(), storage: st, strategies: [await pluginFor()] })
    const targets = out.files.filter((f) => f.role === 'target')
    expect(targets.length).toBeGreaterThan(0)
    for (const f of targets) expect(f.weight, `bucket ${f.key} would be subsampled`).toBe(1)
    const manifest = JSON.parse((await st.get(out.key))!)
    expect(manifest.weights_semantics).toMatch(/sampling fraction/)
    // Every resolved weight is 1.0 — including buckets with no rows, which is the point: the numbers
    // never imply a subsample.
    expect(Object.values(manifest.weights).every((w: number) => w === 1)).toBe(true)
    expect(manifest.weights_clamped).toEqual([])
  })

  it('a declared fraction in (0,1] is honoured, and a value above 1 is clamped, never dropped', async () => {
    const st = await corpusStrongWeak()
    // magnitude 3 -> 1.5 is invalid in Axolotl (le=1.0) and was the crash the real run surfaced.
    const out = await exportDataset({
      job: job(), storage: st, strategies: [await pluginFor()],
      magnitudeWeights: { 1: 0.3, 2: 1.0, 3: 1.5 },
    })
    // Asserted on the resolved table rather than on which buckets this fixture happens to populate:
    // the mapping is the contract, and a test that depends on bucket occupancy breaks when the corpus
    // changes shape for unrelated reasons.
    const manifest0 = JSON.parse((await st.get(out.key))!)
    expect(manifest0.weights.strong, 'the strongest signal must never be the one that disappears').toBe(1)
    expect(manifest0.weights.light).toBe(0.3)
    expect(manifest0.weights.moderate).toBe(1)

    const manifest = JSON.parse((await st.get(out.key))!)
    expect(manifest.weights_requested.strong).toBe(1.5)
    expect(manifest.weights_clamped).toContain('strong')
    // The manifest states what the numbers mean, so a reader cannot infer loss weighting from them.
    expect(manifest.weights_semantics).toMatch(/sampling fraction/)
  })


  it('buckets carry the weights that stand in for per-turn magnitude', async () => {
    const storage2 = await corpusStrongWeak()
    const out = await exportDataset({ job: job(), storage: storage2, strategies: [await pluginFor()] })
    const weights = out.files.filter((f) => f.role === 'target').map((f) => f.weight)
    expect(weights).toEqual(expect.arrayContaining([1]))
    // Every target file has a weight; only the rejected sidecar has none.
    for (const f of out.files.filter((x) => x.role === 'target')) expect(typeof f.weight).toBe('number')
  })

  it('two exports over identical storage are byte-identical', async () => {
    const strategies = [await pluginFor()]
    const a = await exportDataset({ job: job(), storage, strategies })
    const b = await exportDataset({ job: job(), storage, strategies })
    expect(a.sha256).toBe(b.sha256)
    expect(a.files.map((f) => f.sha256)).toEqual(b.files.map((f) => f.sha256))
    for (const f of a.files) expect(await storage.get(f.key)).toBeTruthy()
  })

  it('canary: unordered rows produce a different hash, so the check compares something', async () => {
    // The shared fixture no longer demonstrates order-sensitivity, and that is #350 working: its positive
    // completes a correction streak, so its instruction is rebuilt from the QUESTION alone — identical
    // under any row order. The canary's job (prove the digest compares something) needs a corpus whose
    // instructions genuinely accumulate context: a positive with no downvote anywhere.
    const canaryStore = new MemoryStorage()
    const conv = [
      msg('c1', 'user', 'first question'),
      msg('c2', 'assistant', 'first answer'),
      msg('c3', 'user', 'second question'),
      msg('c4', 'assistant', 'second answer'),
    ]
    await canaryStore.put('sessions/sess-c/conversation.jsonl', conv.map((m) => JSON.stringify(m)).join('\n'))
    await canaryStore.put('sessions/sess-c/manifest.json', JSON.stringify({ id: 'sess-c', created_at: '2026-01-01T00:00:00Z' }))
    await canaryStore.put('feedback/fc.json', JSON.stringify({ id: 'fc', session_id: 'sess-c', message_id: 'c4', reward: 3, source: 'human', created_at: '2026-01-01T00:01:00Z' }))
    await canaryStore.put('feedback/_index.json', JSON.stringify({ records: {} }))
    const ordered = await exportDataset({ job: job(), storage: canaryStore, strategies: [await pluginFor()] })
    const shuffled = await exportDataset({ job: job(), storage: canaryStore, strategies: [await pluginFor()], unsortForCanary: true })
    expect(shuffled.sha256).not.toBe(ordered.sha256)
    expect(shuffled.records).toBe(ordered.records)
  })

  it('the recorded sha256 covers exactly the trained bytes, in bucket order', async () => {
    const out = await exportDataset({ job: job(), storage, strategies: [await pluginFor()] })
    const { createHash } = await import('node:crypto')
    const h = createHash('sha256')
    for (const f of out.files.filter((x) => x.role === 'target')) h.update((await storage.get(f.key))!, 'utf8')
    expect(out.sha256).toBe(h.digest('hex'))
  })

  it('a corpus with no positively-rated turn refuses to export', async () => {
    const onlyNegative = new MemoryStorage()
    await onlyNegative.put('sessions/s9/conversation.jsonl', JSON.stringify({ id: 'm1', role: 'assistant', content: 'wrong', created_at: '2026-01-01T00:00:00Z' }) + '\n')
    await onlyNegative.put('feedback/f9.json', JSON.stringify({ id: 'f9', session_id: 's9', message_id: 'm1', reward: -3, created_at: '2026-01-02T00:00:00Z' }))
    await exportDataset({ job: job(), storage: onlyNegative, strategies: [await pluginFor()] })
      .then(() => { throw new Error('exported an empty training set') })
      .catch((e: Error) => expect(e.message).toMatch(/no positively-rated|refusing/i))
    expect(await onlyNegative.get('jobs/train-20261125-test-0001/dataset/manifest.json')).toBeUndefined()
  })

  it('mirrors every bucket plus the manifest, byte-identical to storage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'saip-data-'))
    const out = await exportDataset({ job: job(), storage, strategies: [await pluginFor()], mirrorDir: dir })
    const { readFileSync: rf } = await import('node:fs')
    for (const f of out.files) {
      const name = f.key.split('/').pop()!
      expect(rf(join(dir, 'jobs', 'train-20261125-test-0001', 'dataset', name), 'utf8')).toBe(await storage.get(f.key))
    }
    expect(out.mirror).toBe(join(dir, 'jobs', 'train-20261125-test-0001', 'dataset'))
  })

  it('writes no mirror when no directory is configured — no invented path', async () => {
    const out = await exportDataset({ job: job(), storage, strategies: [await pluginFor()] })
    expect(out.mirror).toBeUndefined()
  })

  it('refuses to export a strategy with no plugin', async () => {
    await expect(exportDataset({ job: job({ strategy: 'weighted_kto' }), storage, strategies: [await pluginFor()] }))
      .rejects.toThrow(/weighted_kto/)
  })
})

async function corpusStrongWeak() {
  const storage = new MemoryStorage()
  await storage.put('sessions/sx/conversation.jsonl', [
    { id: 'a', role: 'assistant', content: 'strong answer', created_at: '2026-01-01T00:00:00Z' },
    { id: 'b', role: 'assistant', content: 'weak answer', created_at: '2026-01-01T00:01:00Z' },
  ].map((m) => JSON.stringify(m)).join('\n') + '\n')
  await storage.put('sessions/sx/manifest.json', JSON.stringify({ id: 'sx' }))
  await storage.put('feedback/g1.json', JSON.stringify({ id: 'g1', session_id: 'sx', message_id: 'a', reward: 3, created_at: '2026-01-02T00:00:00Z' }))
  await storage.put('feedback/g2.json', JSON.stringify({ id: 'g2', session_id: 'sx', message_id: 'b', reward: 1, created_at: '2026-01-02T00:01:00Z' }))
  return storage
}

describe('strategy registry at the composition root', () => {
  it('createApp() default construction registers corrective_sft with no injected strategies', async () => {
    const ctx = (await createAppDefault()) as any
    const res = await ctx.learningApi.app.request('/v1/learning/strategies')
    const body = await res.json()
    expect(body.strategies).toContain('corrective_sft')
  })

  it('a job naming an unregistered strategy is refused at the API', async () => {
    const ctx = (await createAppDefault()) as any
    const res = await ctx.learningApi.app.request('/v1/learning/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      // #317 registered `knowledge_embedding`, which this case previously used as its "unregistered"
      // example — the assertion was relying on a gap the feature has now closed, so it must name something
      // that genuinely has no plugin behind it.
      body: JSON.stringify({ adapter: 'coding', strategy: 'preference_tuning_v2' }),
    })
    expect(res.status).toBe(422)
    expect((await res.json()).error.code).toBe('unknown_strategy')
  })

  it('the accepted strategy list is exactly the installed plugins', async () => {
    const ctx = (await createAppDefault()) as any
    const listed = (await (await ctx.learningApi.app.request('/v1/learning/strategies')).json()).strategies as string[]
    const installed = ctx.learningApi.strategyPlugins().map((p: { name: string }) => p.name) as string[]
    // This is the defect #196b removes: a name the API accepts with nothing behind it.
    expect(listed).toEqual(installed)
    expect(installed).toEqual(['corrective_sft', 'weighted_kto', 'knowledge_embedding', 'knowledge_assembled']) // #307: the registry list is the proof registration reached the root
  })
})

async function pluginFor() {
  const ctx = new Context()
  await ctx.plugin(CorrectiveSftService, {})
  return (ctx as any).correctiveSft
}

async function createAppDefault() {
  const { createApp } = await import('../src/index.js')
  const storage = await corpus()
  return createApp({
    storage,
    config: {},
    env: { SAIP_STORAGE: 'memory' },
    security: { dev_mode: true },
    adapters,
  })
}

/**
 * #299/#301: a message can now carry two verdicts — the operator's arrow and a model self-rating —
 * and the export must not decide between them by storage listing order.
 *
 * The plugin looked up the first matching record. Before #299 only one kind existed, so the
 * nondeterminism was latent; with both, two identical jobs could produce different datasets depending on
 * which `feedback/` key came back first, breaking #196b's determinism claim outright.
 */
describe('multi-source verdicts are resolved deterministically (#301)', () => {
  const twoSources = async () => {
    const storage = new MemoryStorage()
    const conversation = [
      msg('u1', 'user', 'make the suite pass'),
      msg('a1', 'assistant', 'run pnpm -r test'),
    ]
    await storage.put('sessions/sess-2/conversation.jsonl', conversation.map((m) => JSON.stringify(m)).join('\n'))
    await storage.put('sessions/sess-2/manifest.json', JSON.stringify({ id: 'sess-2', created_at: '2026-01-01T00:00:00Z' }))
    // Written model-rating FIRST on purpose: an order-dependent implementation picks the wrong verdict.
    await storage.put('feedback/fb-0-model.json', JSON.stringify({ id: 'fb-9', session_id: 'sess-2', message_id: 'a1', reward: 0, source: 'systemone', approval: -4, created_at: '2026-12-03T00:00:01Z' }))
    await storage.put('feedback/fb-9-human.json', JSON.stringify({ id: 'fb-9-human', session_id: 'sess-2', message_id: 'a1', reward: 3, source: 'human', created_at: '2026-12-03T00:00:02Z' }))
    await storage.put('feedback/_index.json', JSON.stringify({ records: {} }))
    return storage
  }

  it('prefers the human verdict over a self-rating on the same message', async () => {
    const ctx = new Context()
    await ctx.plugin(CorrectiveSftService)
    const rows = await (ctx as any).correctiveSft.build({ storage: await twoSources(), job: job() })
    const rated = rows.filter((r: any) => r.provenance?.message_id === 'a1')
    expect(rated.length, 'the rated assistant turn produced no row').toBeGreaterThan(0)
    // A human ↑ is preference; a model self-rating of -4 is guidance. Weight/sign must come from the human.
    expect(rated[0].label, 'the model self-rating overrode the human arrow').toBe('correct')
    expect(rated[0].weight).toBeCloseTo(1)
  })

  it('uses a self-rating when no human verdict exists, and keeps negative rows', async () => {
    // No human verdict on this message: delete the arrow record twoSources() wrote, so this case
    // exercises the fallback rather than silently testing precedence again.
    const storage = await twoSources()
    await storage.delete('feedback/fb-9-human.json')
    await storage.delete('feedback/fb-0-model.json')
    await storage.put('feedback/fb-solo-model.json', JSON.stringify({ id: 'fb-1', session_id: 'sess-2', message_id: 'a1', reward: 0, source: 'systemone', approval: -3, feedback_text: 'cite the file', created_at: '2026-12-03T00:00:00Z' }))
    const ctx = new Context()
    await ctx.plugin(CorrectiveSftService)
    const rows = await (ctx as any).correctiveSft.build({ storage, job: job() })
    const rated = rows.filter((r: any) => r.provenance?.message_id === 'a1')
    expect(rated.length, 'a negatively-rated turn was dropped instead of weighted').toBeGreaterThan(0)
    expect(rated[0].label, 'a negative self-rating must weight the turn as corrected, not delete it').toBe('corrected')
    // 3/5, not 4/5 — proves the row came from fb-solo-model, the only record left.
    expect(rated[0].weight).toBeCloseTo(0.6)
  })
})

/**
 * #327: a verdict attached to a NON-assistant message must not become a training target.
 *
 * Observed in the durable bucket: three `↓`/`↑` records (fb-20261202-001, fb-20261203-001,
 * fb-20261204-001) reference `user` message ids. `strategy-corrective-sft.ts:103` pushes
 * `role: message.role` with no role check, so an ↑ on a human message would emit a labelled target
 * containing the user's own text — the model trained to produce the prompt as an answer. Today only the
 * accidental fact that `corrected` rows are excluded keeps this from shipping.
 */
describe('a verdict on a user message is never a target (#327)', () => {
  const userRated = async () => {
    const storage = new MemoryStorage()
    const conversation = [
      msg('u1', 'user', 'how do I rebase?'),
      msg('a1', 'assistant', 'git pull --rebase'),
    ]
    await storage.put('sessions/sess-u/conversation.jsonl', conversation.map((m) => JSON.stringify(m)).join('\n'))
    await storage.put('sessions/sess-u/manifest.json', JSON.stringify({ id: 'sess-u', created_at: '2026-01-01T00:00:00Z' }))
    // The approval is on the HUMAN's message — the shape the live bucket actually contains.
    await storage.put('feedback/fu.json', JSON.stringify({ id: 'fu', session_id: 'sess-u', message_id: 'u1', reward: 3, source: 'human', created_at: '2026-01-01T00:00:00Z' }))
    await storage.put('feedback/_index.json', JSON.stringify({ records: {} }))
    return storage
  }

  it('never targets the user message, and refuses rather than exporting context only', async () => {
    const ctx = new Context()
    await ctx.plugin(CorrectiveSftService, {})
    const plugin = (ctx as any).correctiveSft
    // The correct outcome for "the only verdict was unusable": refuse, with the reason. The pre-fix
    // behaviour was a labelled row carrying the human's own text.
    await expect(plugin.build({ storage: await userRated(), job: job() })).rejects.toThrow(/nothing to correct/i)
    // The refusal must carry the reason, not just "nothing to correct".
    expect(plugin.notes.length, 'nothing recorded WHY the corpus has no targets').toBeGreaterThan(0)
    expect(String(plugin.notes.join(' '))).toMatch(/'user'/)
  })

  it('names the ignored verdict in the refusal, so the artifact says why', async () => {
    const ctx = new Context()
    await ctx.plugin(CorrectiveSftService, {})
    const plugin = (ctx as any).correctiveSft
    const err = await plugin.build({ storage: await userRated(), job: job() })
      .then(() => null, (e: Error) => e.message)
    expect(err, 'expected a refusal, not a silent success').toBeTruthy()
    expect(err).toMatch(/verdict fu targets a 'user' message/)
    expect(err, 'the message must locate the session and message').toMatch(/sess-u\/u1/)
    // And the note survives on the plugin for the manifest to record when the build does succeed.
    expect(plugin.notes.length).toBeGreaterThan(0)
  })
})

/**
 * A session with no verdict contributes nothing, so it must not even be fetched (#335).
 *
 * Context rows come from the turns AROUND a rated message within the same session; an unrelated transcript
 * has nothing to correct. Before the filter, every such session was downloaded and then discarded — 78
 * `readConversation` calls measured on the live bucket. The existing tests already pin the in-session
 * context contract, which this must not break.
 */
describe('unrated sessions are skipped at the source (#335)', () => {
  it('emits no rows from a session that carries no feedback', async () => {
    const storage = new MemoryStorage()
    const mk = async (sid: string, rated: boolean) => {
      const conv = [
        { id: `${sid}-u`, role: 'user', content: `ask ${sid}`, created_at: '2026-01-01T00:00:00Z' },
        { id: `${sid}-a`, role: 'assistant', content: `reply ${sid}`, created_at: '2026-01-01T00:00:00Z' },
      ]
      await storage.put(`sessions/${sid}/conversation.jsonl`, conv.map((m) => JSON.stringify(m)).join('\n'))
      await storage.put(`sessions/${sid}/manifest.json`, JSON.stringify({ id: sid, message_count: 2, created_at: '2026-01-01T00:00:00Z' }))
      if (rated) await storage.put(`feedback/fb-${sid}.json`, JSON.stringify({ id: `fb-${sid}`, session_id: sid, message_id: `${sid}-a`, reward: 3, source: 'human', created_at: '2026-01-01T00:00:00Z' }))
    }
    await mk('sess-rated', true)
    await mk('sess-quiet-1', false)
    await mk('sess-quiet-2', false)
    await storage.put('sessions/_index.json', JSON.stringify({ sessions: Object.fromEntries(['sess-rated', 'sess-quiet-1', 'sess-quiet-2'].map((id) => [id, { id }])) }))
    await storage.put('feedback/_index.json', JSON.stringify({ records: { 'fb-sess-rated': { id: 'fb-sess-rated', session_id: 'sess-rated', message_id: 'sess-rated-a', reward: 3, source: 'human', created_at: '2026-01-01T00:00:00Z' } } }))

    const get = storage.get.bind(storage)
    let fetched: string[] = []
    ;(storage as any).get = async (k: string) => { fetched.push(k); return get(k) }

    const ctx = new Context()
    await ctx.plugin(CorrectiveSftService, {})
    const rows = await (ctx as any).correctiveSft.build({ storage, job: job() })

    expect(fetched.some((k) => k.includes('sess-quiet')), 'an unrated session transcript was downloaded').toBe(false)
    const fromQuiet = rows.filter((r: any) => String(r.provenance?.session_id ?? '').includes('sess-quiet'))
    expect(fromQuiet, 'an unrated session produced rows').toHaveLength(0)
    expect(rows.some((r: any) => r.provenance?.session_id === 'sess-rated'), 'the rated session was lost').toBe(true)
    // In-session context is still carried: the rated session's user turn appears without a label.
    const ctxRow = rows.find((r: any) => r.provenance?.message_id === 'sess-rated-u')
    expect(ctxRow, 'context inside the rated session was dropped').toBeTruthy()
    expect((ctxRow as any).label).toBeUndefined()
  })
})

/**
 * Context must not leak across sessions (#351).
 *
 * Found by diffing two live datasets: a target exported from session B carried
 * `assistant: CODENAME=BISTRE-94\nuser: …` — the tail of session A — because `shape()` accumulates one
 * context list over the whole row stream and rows from every resolved session arrive in one sequence.
 * Every multi-session export this project has ever produced had polluted instructions; the 70,025-char
 * instruction of #255 was this accumulation plus in-session system text, and the trim policy bounded its
 * LENGTH without ever asking which session it belonged to. Consequence measured in #347's follow-up: the
 * only fact that installed from a 50-session recall corpus was fact #1 — the only session whose
 * instruction was clean by position.
 */
describe('instructions never contain another session\u2019s turns (#351)', () => {
  it('resets the accumulated context at each session boundary', async () => {
    const storage = new MemoryStorage()
    const mk = async (sid: string, q: string, a: string) => {
      await storage.put(`sessions/${sid}/conversation.jsonl`, [
        JSON.stringify({ id: `${sid}-u`, role: 'user', content: q, created_at: '2026-01-01T00:00:00Z' }),
        JSON.stringify({ id: `${sid}-a`, role: 'assistant', content: a, created_at: '2026-01-01T00:00:01Z' }),
      ].join('\n'))
      await storage.put(`sessions/${sid}/manifest.json`, JSON.stringify({ id: sid, created_at: '2026-01-01T00:00:00Z' }))
      await storage.put(`feedback/f-${sid}.json`, JSON.stringify({ id: `f-${sid}`, session_id: sid, message_id: `${sid}-a`, reward: 3, source: 'human', created_at: '2026-01-01T00:02:00Z' }))
    }
    await mk('sess-A', 'Question about ALPHA-UNIQUE-TOKEN?', 'Answer A.')
    await mk('sess-B', 'Question about BETA-UNIQUE-TOKEN?', 'Answer B.')
    await storage.put('feedback/_index.json', JSON.stringify({ records: {} }))

    const { exportDataset } = await import('../src/index.js')
    const ctx2 = new Context()
    await ctx2.plugin(CorrectiveSftService, {})
    const ownPlugin = (ctx2 as any).correctiveSft
    const res = await exportDataset({ job: job({ id: 'train-351' }), storage, strategies: [ownPlugin], config: { training: { methods: { corrective_sft: {} } } } } as never)
    const key = res.key.replace(/manifest\.json$/, 'corrective_sft.strong.jsonl')
    const out = String(await storage.get(key)).split('\n').filter(Boolean).map((l) => JSON.parse(l))
    expect(out.length, 'expected one target per session').toBe(2)
    const bRow = out.find((r) => r.output === 'Answer B.')!
    expect(bRow.instruction, 'session B instruction leaked session A content').not.toContain('ALPHA-UNIQUE-TOKEN')
    expect(bRow.instruction, 'session B instruction leaked session A answer').not.toContain('Answer A.')
    expect(bRow.instruction).toContain('BETA-UNIQUE-TOKEN')
    const aRow = out.find((r) => r.output === 'Answer A.')!
    expect(aRow.instruction).not.toContain('BETA-UNIQUE-TOKEN')
  })
})
