/**
 * weighted_kto (#307) — preference tuning over the same verdict signal corrective_sft consumes.
 *
 * Verified against the installed packages, not recalled:
 *  - KTO is switched by `rl: kto` and REQUIRES `remove_unused_columns: false`, with no `sample_packing`
 *    (`axolotl/utils/schemas/validation.py:1187-1193`).
 *  - Rows are `prompt` / `completion` / `label` plus SAIP's `weight` column; the stock trainer has only
 *    the two global knobs (`kto_desirable_weight` / `kto_undesirable_weight`, `config.py:1457-1462`),
 *    so the worker image's `saip_kto.SaipKTOTrainer` (selected by `trainer_cls`) applies the row weight
 *    to each example's loss.
 */
import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { Context } from 'cordis'
import { MemoryStorage, type LearningJobRecord } from '@saip/shared'
import { CorrectiveSftService } from '../src/plugins/strategy-corrective-sft.js'
import { exportDataset } from '../src/index.js'

const msg = (id: string, role: string, content: string) => ({ id, role, content, created_at: `2026-01-01T00:00:${id}.000Z` })

/** One archive, two strategies: a rated turn, a downvoted turn, and one nobody rated. */
async function corpus() {
  const storage = new MemoryStorage()
  const conversation = [
    msg('u1', 'user', 'how do I rebase?'),
    msg('a1', 'assistant', 'git pull --rebase'),
    msg('u2', 'user', 'and to undo?'),
    msg('a2', 'assistant', 'git rebase --abort is wrong, try --quit'),
    msg('u3', 'user', 'thanks'),
    msg('a3', 'assistant', 'unrated reply'),
  ]
  await storage.put('sessions/sess-k/conversation.jsonl', conversation.map((m) => JSON.stringify(m)).join('\n'))
  await storage.put('sessions/sess-k/manifest.json', JSON.stringify({ id: 'sess-k', created_at: '2026-01-01T00:00:00Z' }))
  await storage.put('feedback/f1.json', JSON.stringify({ id: 'f1', session_id: 'sess-k', message_id: 'a1', reward: 3, source: 'human', pair_message_id: 'u2', created_at: '2026-01-01T00:00:00Z' }))
  await storage.put('feedback/f2.json', JSON.stringify({ id: 'f2', session_id: 'sess-k', message_id: 'a2', reward: -3, source: 'human', pair_message_id: 'u3', created_at: '2026-01-01T00:00:00Z' }))
  await storage.put('feedback/_index.json', JSON.stringify({ records: {} }))
  return storage
}

const job = (strategy: string): LearningJobRecord => ({
  id: `train-20261125-${strategy.slice(0, 3)}-0001`, caller: 'adrian', adapter: 'coding', strategy,
  data_scopes: ['sessions', 'feedback'], data_ids: [], params: {}, inherited: { strategy: true, data_scopes: true },
  status: 'queued', history: [], created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
} as LearningJobRecord)

async function services() {
  const { WeightedKtoService } = await import('../src/plugins/strategy-weighted-kto.js')
  const ctx = new Context()
  await ctx.plugin(CorrectiveSftService)
  await ctx.plugin(WeightedKtoService as never)
  return ctx as any
}

describe('weighted_kto rows (#307)', () => {
  it('is registered and named canonically', async () => {
    const ctx = await services()
    expect(ctx.weightedKto.name).toBe('weighted_kto')
    expect(ctx.weightedKto.format).toBe('kto')
    expect([...ctx.weightedKto.consumes].sort()).toEqual(['feedback', 'sessions'])
  })

  it('labels the downvoted turn undesirable instead of discarding it', async () => {
    const ctx = await services()
    const rows = await ctx.weightedKto.build({ storage: await corpus(), job: job('weighted_kto'), config: { training: { methods: { weighted_kto: { kto_desirable_weight: 1.0, kto_undesirable_weight: 0.5 } } } } })
    const by = Object.fromEntries(rows.map((r: any) => [r.provenance.message_id, r]))
    expect(by.a1.label, 'a ↑ turn must be desirable').toBe(true)
    // #294's rule: what a human rated is never dropped. corrective_sft excludes the wrong answer from its
    // targets; for preference tuning it is half the signal.
    expect(by.a2.label, 'a ↓ turn was discarded instead of used as an undesirable example').toBe(false)
    // The unrated turn is not a preference row — but its text belongs in the pair's prompt context.
    expect(by.a3).toBeUndefined()
    expect(rows.filter((r: any) => r.label === false).length, 'undesirable rows missing').toBe(1)
  })

  it('carries the pairing so a preference is analysable against what the user said', async () => {
    const ctx = await services()
    const rows = await ctx.weightedKto.build({ storage: await corpus(), job: job('weighted_kto'), config: { training: { methods: { weighted_kto: { kto_desirable_weight: 1.0, kto_undesirable_weight: 0.5 } } } } })
    const prompt = String(rows.find((r: any) => r.provenance.message_id === 'a1').prompt)
    expect(prompt, 'the preference row lost the user message it responds to').toContain('how do I rebase?')
  })

  it('assigns a per-example weight and magnitude bucket to every preference row', async () => {
    const ctx = await services()
    const rows = await ctx.weightedKto.build({ storage: await corpus(), job: job('weighted_kto'), config: { training: { methods: { weighted_kto: { kto_desirable_weight: 1.0, kto_undesirable_weight: 0.5 } } } } })
    const strong = rows.filter((r: any) => r.bucket === 'strong')
    expect(strong.length, '|reward| = 3 must land in the strong bucket').toBe(2)
    expect(strong.every((r: any) => r.weight === 1)).toBe(true)
    expect(rows.every((r: any) => typeof r.weight === 'number' && r.weight > 0)).toBe(true)
  })

  it('prefers the human verdict for the class and records a self-rating without letting it decide', async () => {
    /**
     * #302 established human > systemone precedence for corrective_sft. KTO must not quietly reverse it:
     * a model rating its own answer −4 while the user clicked ↑ is a **desirable** row (the user's word)
     * with the self-rating preserved as a dimension, not an undesirable row.
     */
    const storage = await corpus()
    await storage.put('feedback/f3.json', JSON.stringify({ id: 'f3', session_id: 'sess-k', message_id: 'a1', reward: 0, source: 'systemone', approval: -4, created_at: '2026-01-01T00:00:00Z' }))
    const ctx = await services()
    const rows = await ctx.weightedKto.build({ storage, job: job('weighted_kto'), config: { training: { methods: { weighted_kto: { kto_desirable_weight: 1.0, kto_undesirable_weight: 0.5 } } } } })
    const a1 = rows.find((r: any) => r.provenance.message_id === 'a1')
    expect(a1.label, 'a model self-rating overrode the human arrow').toBe(true)
    expect(a1.dimensions?.systemone_approval).toBe(-4)
  })
})

describe('the two strategies are distinguishable in what they produce (#307)', () => {
  it('same archive, different strategy names and different weight fields', async () => {
    const ctx = await services()
    const sft = await exportDataset({ job: job('corrective_sft'), storage: await corpus(), strategies: [ctx.correctiveSft, ctx.weightedKto] })
    const kto = await exportDataset({ job: job('weighted_kto'), storage: await corpus(), strategies: [ctx.correctiveSft, ctx.weightedKto],
      config: { training: { methods: { weighted_kto: { kto_desirable_weight: 1.0, kto_undesirable_weight: 0.5 } } } } })

    expect(sft.format).toBe('axolotl_sft')
    expect(kto.format).toBe('kto')

    // Weight semantics differ, and the manifest must say so: an SFT export's `weights` are dataset
    // sampling fractions; a KTO export must additionally carry the two loss-weight factors.
    expect(kto.kto_weights, 'KTO export recorded no loss weights').toMatchObject({ desirable: expect.any(Number), undesirable: expect.any(Number) })
    expect(sft.kto_weights, 'an SFT export must not claim KTO loss weights').toBeUndefined()

    // Rows written for KTO use the trainer's column names, verified from KTODataset:
    // field_prompt / field_completion / field_label.
    // Read the written rows back from storage: the files are the artifact, not a return value.
    // Read the rows back from storage: the files are the artifact, not a return value.
    const store = await corpus()
    const ktoRun = await exportDataset({ job: job('weighted_kto'), storage: store, strategies: [ctx.correctiveSft, ctx.weightedKto], config: { training: { methods: { weighted_kto: { kto_desirable_weight: 1.0, kto_undesirable_weight: 0.5 } } } } })
    const ktoKey = ktoRun.files.find((f: any) => /kto_(desirable|undesirable)_/.test(f.key))
    expect(ktoKey, 'no KTO dataset file was written').toBeTruthy()
    const first = JSON.parse(String(await store.get(ktoKey!.key)).trim().split('\n')[0])
    expect(Object.keys(first).sort()).toEqual(['completion', 'label', 'prompt', 'weight'])
    expect(typeof first.label).toBe('boolean')
    expect(typeof first.weight).toBe('number')
    expect(first.weight).toBeGreaterThan(0)
    expect(sft.files.length, 'SFT wrote no files').toBeGreaterThan(0)
    expect(sft.files.some((f: any) => !/kto_/.test(f.key)), 'SFT must not write KTO-shaped files').toBe(true)
  })

  it('records KTO per-example weight semantics and does not claim SFT sampling fractions', async () => {
    const ctx = await services()
    const storage = await corpus()
    const result = await exportDataset({ job: job('weighted_kto'), storage, strategies: [ctx.correctiveSft, ctx.weightedKto] })
    const manifest = JSON.parse(String(await storage.get(result.key)))
    expect(manifest.kto_weights).toMatchObject({ desirable: expect.any(Number), undesirable: expect.any(Number) })
    expect(manifest.kto_weight_semantics).toMatchObject({
      field: 'weight',
      sampling_fractions_used: false,
    })
    expect(manifest.weights).toBeUndefined()
    expect(manifest.weights_semantics).toBeUndefined()
    expect(manifest.weights_requested).toBeUndefined()
    expect(manifest.weights_clamped).toBeUndefined()
  })

  it('ships the custom weighted KTO trainer in the worker image', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const dockerfile = readFileSync(join(root, 'Dockerfile.worker'), 'utf8')
    expect(dockerfile).toContain('COPY training/scripts/saip_kto.py /opt/saip/saip_kto.py')
    expect(dockerfile).toMatch(/^ENV PYTHONPATH="\/opt\/saip"$/m)
    expect(existsSync(join(root, 'scripts/saip_kto.py'))).toBe(true)
    expect(readFileSync(join(root, 'scripts/saip_kto.py'), 'utf8')).toContain('class SaipKTOTrainer')
  })

  it('the generated config asks for KTO the way the installed trainer requires', async () => {
    const { buildAxolotlConfig } = await import('../src/lib/axolotl-config.js')
    const cfg = buildAxolotlConfig({
      job: job('weighted_kto'),
      adapter: { name: 'coding', base: 'Qwen/Qwen3.5-4B', strategy: 'weighted_kto', trainable: true, scope: 'global' } as never,
      datasets: [{ key: 'jobs/j1/dataset/kto_desirable_strong.jsonl', sha256: 'x', records: 1, role: 'target' as const }],
      config: { training: { precision: '4bit', methods: { weighted_kto: { kto_desirable_weight: 1.0, kto_undesirable_weight: 0.5 } } } } as never,
    } as never)
    expect(cfg).toMatch(/^rl: kto$/m)
    expect(cfg).toMatch(/^remove_unused_columns: false$/m)
    expect(cfg).toMatch(/^trainer_cls: saip_kto\.SaipKTOTrainer$/m)
    expect(cfg).toMatch(/^kto_desirable_weight: 1/m)
    expect(cfg).toMatch(/^kto_undesirable_weight: 0.5/m)
    expect(cfg).not.toMatch(/^sample_packing: true$/m)
    expect(cfg).not.toMatch(/dataset_type:\s*kto/)
    // The strategy is chosen by `type` being a MAPPING (rl.py:369), not by a name. Every string spelling
    // failed on hardware across three runs, so the assertion is that a dict is emitted and no string is:
    expect(cfg).toMatch(/^\s+type:\n\s+field_prompt: prompt/m)
    expect(cfg).toMatch(/field_completion: completion/)
    expect(cfg).toMatch(/field_label: label/)
    expect(cfg).not.toMatch(/type:\s*user_defined/)
    expect(cfg).not.toMatch(/type:\s*kto/)
  })
})

/**
 * #307, the actual cause of three identical live failures.
 *
 * `saip.yaml`'s `adapters[].training.params` sets `batch_size: 1` (measured for a 4B bf16 LoRA next to a
 * desktop session, #197b), and those defaults merge **over** the document body. My first fix emitted
 * `batch_size: 2` inside the strategy block — so the adapter default silently won, the trainer refused the
 * job, and every render I did "to verify" used a config without those params and therefore looked correct.
 * A fix verified against a simplified input is not verified.
 */
describe('the KTO batch floor survives the adapter-param merge (#307)', () => {
  // The shape the real pipeline produces: the learning API copies adapter defaults into the job record
  // (`params: adapterParams?.training?.params ?? {}`), so `batch_size: 1` arrives through BOTH merges.
  // Omitting that is what let two fixes pass locally and fail on hardware (#307).
  const withAdapterParams = async (strategy: string, jobParams: Record<string, unknown> = {}) => (await import('../src/lib/axolotl-config.js')).buildAxolotlConfig({
    job: { id: 'j1', strategy, adapter: 'coding', caller: 'a', status: 'queued', history: [], created_at: '', updated_at: '', data_scopes: [], params: jobParams, inherited: {} } as never,
    adapter: {
      name: 'coding', base: 'Qwen/Qwen3.5-4B', strategy, trainable: true, scope: 'global',
      training: { params: { learning_rate: 0.0002, num_epochs: 1, batch_size: 1, micro_batch_size: 1, gradient_checkpointing: true } },
    } as never,
    // The shape the real pipeline produces: the learning API copies adapter/profile defaults into the job
    // record, so `batch_size: 1` arrives from BOTH sides. Omitting this is what let the first two fixes
    // pass locally and fail on hardware (#307).
    datasets: [{ key: 'jobs/j1/dataset/kto_desirable_strong.jsonl', sha256: 'x', records: 2, role: 'target' }],
    config: { training: { precision: '4bit' } } as never,
  })

  it('raises batch_size above the adapter default for KTO', async () => {
    const cfg = await withAdapterParams('weighted_kto', { learning_rate: 0.0002, batch_size: 1, micro_batch_size: 1 })
    const micro = Number(cfg.match(/^micro_batch_size:\s*(\d+)$/m)?.[1])
    expect(micro, 'the adapter default of 1 overrode the strategy floor — TRL will refuse this config').toBeGreaterThanOrEqual(2)
  })

  it('leaves the SFT adapter default alone', async () => {
    const cfg = await withAdapterParams('corrective_sft', { batch_size: 1 })
    expect(cfg).toMatch(/^batch_size: 1$/m)
    expect(cfg).not.toMatch(/^rl:/m)
  })
})

/** The second merge source on its own — the one that defeated the first two fixes. */
describe('job.params cannot silently lower the KTO floor (#307)', () => {
  it('raises the floor even when the job record carries batch_size: 1', async () => {
    const { buildAxolotlConfig } = await import('../src/lib/axolotl-config.js')
    const cfg = buildAxolotlConfig({
      job: { id: 'j2', strategy: 'weighted_kto', adapter: 'coding', caller: 'a', status: 'queued', history: [],
        created_at: '', updated_at: '', data_scopes: [], params: { batch_size: 1 }, inherited: {} } as never,
      adapter: { name: 'coding', base: 'Qwen/Qwen3.5-4B', strategy: 'weighted_kto', trainable: true, scope: 'global' } as never,
      datasets: [{ key: 'jobs/j2/dataset/kto_desirable_strong.jsonl', sha256: 'x', records: 1, role: 'target' }],
      config: {} as never,
    })
    expect(Number(cfg.match(/^micro_batch_size:\s*(\d+)$/m)?.[1])).toBeGreaterThanOrEqual(2)
  })
})

/**
 * The live path neither earlier fix reproduced (#307).
 *
 * A job record created through the training API carries the adapter's inherited params in `job.params`, so
 * `batch_size: 1` is merged a SECOND time, after the adapter merge. A floor placed between the two merges
 * passes every test that leaves `job.params` empty — which is what #312 did, while four hardware runs failed
 * identically. This case is the one that would have caught it.
 */
describe('the floor survives the second merge (#307)', () => {
  it('holds when the job record also carries batch_size: 1', async () => {
    const { buildAxolotlConfig } = await import('../src/lib/axolotl-config.js')
    const cfg = buildAxolotlConfig({
      job: {
        id: 'j3', strategy: 'weighted_kto', adapter: 'coding', caller: 'a', status: 'queued', history: [],
        created_at: '', updated_at: '', data_scopes: [],
        params: { learning_rate: 0.0002, batch_size: 1, micro_batch_size: 1 },
        inherited: { strategy: true, data_scopes: true, params: true },
      } as never,
      adapter: {
        name: 'coding', base: 'Qwen/Qwen3.5-4B', strategy: 'weighted_kto', trainable: true, scope: 'global',
        training: { params: { learning_rate: 0.0002, num_epochs: 1, batch_size: 1, micro_batch_size: 1, gradient_checkpointing: true } },
      } as never,
      datasets: [{ key: 'jobs/j3/dataset/kto_desirable_strong.jsonl', sha256: 'x', records: 2, role: 'target' }],
      config: { training: { precision: '4bit' } } as never,
    })
    const micro = Number(cfg.match(/^micro_batch_size:\s*(\d+)$/m)?.[1])
    expect(micro, 'job.params re-applied the adapter default — the trainer will refuse this config').toBeGreaterThanOrEqual(2)
    expect(cfg).toMatch(/^rl: kto$/m)
  })
})

/**
 * #327: the negative half vanished in production, silently.
 *
 * Three records in the durable bucket (`fb-20261202-001`, `fb-20261203-001`, `fb-20261204-001`) attach
 * `reward: -3` to `user` message ids, so every KTO dataset exported from this machine contained only
 * `kto_desirable_strong.jsonl`. The plugin skipped those verdicts correctly and reported nothing — which is
 * how a one-sided preference corpus passed as a complete one, and why #307's "a ↓ appears as label:false"
 * acceptance item is still unproven on hardware.
 */
describe('a verdict on a user message is reported, not lost (#327)', () => {
  it('emits no undesirable row from it and names it in notes', async () => {
    const storage = await corpus()
    // Re-point an existing verdict at the HUMAN message, the exact shape found in the bucket.
    await storage.put('feedback/f2.json', JSON.stringify({ id: 'f2', session_id: 'sess-k', message_id: 'u2', reward: -3, source: 'human', created_at: '2026-01-01T00:00:00Z' }))
    const ctx = new Context()
    await ctx.plugin(CorrectiveSftService)
    const { WeightedKtoService } = await import('../src/plugins/strategy-weighted-kto.js')
    await ctx.plugin(WeightedKtoService as never)
    const plugin = ctx.weightedKto as any
    const rows = await plugin.build({ storage, job: job('weighted_kto') })
    expect(rows.filter((r: any) => r.provenance?.message_id === 'u2'), 'a user message became a preference row').toHaveLength(0)
    expect(plugin.notes.length, 'the verdict disappeared with no record on the artifact').toBeGreaterThan(0)
    expect(String(plugin.notes.join(' '))).toMatch(/u2/)
    expect(String(plugin.notes.join(' '))).toMatch(/'user'/)
  })
})

/**
 * The note must reach the artifact, not just the plugin instance — that is the whole point of #327.
 */
describe('the manifest records what the strategy ignored (#327)', () => {
  it('writes strategy_notes into the dataset manifest', async () => {
    const { exportDataset } = await import('../src/index.js')
    const { CorrectiveSftService } = await import('../src/plugins/strategy-corrective-sft.js')
    const { WeightedKtoService } = await import('../src/plugins/strategy-weighted-kto.js')
    const storage = await corpus()
    // Point the negative verdict at the user message: the shape found in the live bucket.
    await storage.put('feedback/f2.json', JSON.stringify({ id: 'f2', session_id: 'sess-k', message_id: 'u2', reward: -3, source: 'human', created_at: '2026-01-01T00:00:00Z' }))
    const ctx = new Context()
    await ctx.plugin(CorrectiveSftService)
    await ctx.plugin(WeightedKtoService as never)
    const res = await exportDataset({
      job: job('weighted_kto'), storage,
      strategies: [(ctx as any).correctiveSft, (ctx as any).weightedKto],
      config: { training: { methods: { weighted_kto: {} } } },
    } as never)
    expect(res.strategy_notes, 'the export reported nothing about the lost verdict').toBeTruthy()
    const manifest = JSON.parse((await storage.get(res.key))!)
    expect(Array.isArray(manifest.strategy_notes)).toBe(true)
    expect(String(manifest.strategy_notes.join(' '))).toMatch(/targets a 'user' message/)
  })
})

/**
 * #327: the two owners of `datasets[].type` disagreed, and only a live run could tell.
 *
 * `dataset-export.ts` wrote KTO files with `type: 'user_defined'`; `axolotl-config.ts` resolved
 * `d.type ?? (KTO ? mapping : 'alpaca')`. The string therefore won, and Axolotl refused:
 *   ValueError: User-defined dataset type must be a dictionary. Got: user_defined
 * Every unit test passed because each side was correct in isolation — the defect was the seam, which is
 * why this case constructs a file entry that CARRIES a type and asserts the emitted config still uses the
 * mapping.
 */
describe('a KTO file cannot override the mapping type (#327)', () => {
  it('emits the mapping even when the file entry declares a string type', async () => {
    const { buildAxolotlConfig } = await import('../src/lib/axolotl-config.js')
    const cfg = buildAxolotlConfig({
      job: job('weighted_kto'),
      adapter: { name: 'coding', base: 'Qwen/Qwen3.5-4B', strategy: 'weighted_kto', trainable: true, scope: 'global' } as never,
      datasets: [{ key: 'jobs/x/dataset/kto_desirable_strong.jsonl', sha256: 'x', records: 1, role: 'target',
        type: 'user_defined' } as never],
      config: { training: { precision: '4bit' } } as never,
    } as never)
    expect(cfg).toMatch(/field_label:\s*label/)
    expect(cfg).not.toMatch(/type:\s*user_defined/)
    expect(cfg).toMatch(/^rl: kto$/m)
  })
})

/**
 * Scope resolution must not download a corpus it cannot use (#335).
 *
 * Attributed on the live bucket with stack-grouped instrumentation: **78 `readConversation` calls in a
 * single tick**, all from `strategy.ts`. Every session transcript in the bucket is fetched to discover that
 * almost none of them carry a verdict — the strategies filter on feedback AFTER reading. With a bucket that
 * has accumulated sessions from repeated §D runs, that is the dominant cost of an export and, next to a
 * loaded vLLM engine on 16 GB, a plausible contributor to the gateway stalling (#335's unresolved symptom).
 */
describe('the KTO build reads only sessions that carry verdicts (#335)', () => {
  it('bounds storage reads when most sessions have no feedback', async () => {
    const { MemoryStorage } = await import('@saip/shared')
    const storage = new MemoryStorage()
    const get = storage.get.bind(storage)
    let calls = 0
    ;(storage as any).get = async (k: string) => { calls += 1; return get(k) }

    // 60 sessions with full transcripts; verdicts on exactly two of them.
    for (let i = 0; i < 60; i++) {
      const sid = `sess-many-${i}`
      const conv = [
        { id: `u${i}`, role: 'user', content: `question ${i} `.repeat(40), created_at: '2026-01-01T00:00:00Z' },
        { id: `a${i}`, role: 'assistant', content: `answer ${i} `.repeat(40), created_at: '2026-01-01T00:00:00Z' },
      ]
      await storage.put(`sessions/${sid}/conversation.jsonl`, conv.map((m) => JSON.stringify(m)).join('\n'))
      await storage.put(`sessions/${sid}/manifest.json`, JSON.stringify({ id: sid, message_count: 2, created_at: '2026-01-01T00:00:00Z' }))
    }
    await storage.put('sessions/_index.json', JSON.stringify({
      sessions: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`sess-many-${i}`, { id: `sess-many-${i}` }])),
    }))
    const recs: Record<string, unknown> = {}
    for (const i of [7, 41]) {
      const id = `fb-many-${i}`
      recs[id] = { id, session_id: `sess-many-${i}`, message_id: `a${i}`, reward: -3, source: 'human', created_at: '2026-01-01T00:00:00Z' }
      await storage.put(`feedback/${id}.json`, JSON.stringify(recs[id]))
    }
    await storage.put('feedback/_index.json', JSON.stringify({ records: recs }))

    calls = 0
    const ctx = new Context()
    await ctx.plugin(CorrectiveSftService)
    const { WeightedKtoService } = await import('../src/plugins/strategy-weighted-kto.js')
    await ctx.plugin(WeightedKtoService as never)
    const rows = await (ctx as any).weightedKto.build({ storage, job: job('weighted_kto') })

    // Two rated sessions exist, so a small number of transcripts is legitimate. Sixty is not.
    expect(rows.length, 'no rows were produced from the two rated sessions').toBeGreaterThan(0)
    expect(calls, `the build performed ${calls} storage reads to use 2 of 60 sessions`).toBeLessThan(20)
  })
})
