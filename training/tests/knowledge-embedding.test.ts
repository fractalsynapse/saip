/**
 * knowledge_embedding (#294 item 2, #317) — a document that is uploaded must become training content, and
 * nothing about it may be discarded.
 *
 * The design record calls this *"Continued pretraining on completion-format datasets"*
 * (`docs/src/content/docs/reference/api-training.mdx:160`), and the upload side already exists:
 * `POST /v1/data/documents` runs the content through `processorFor(meta)` and stores
 * `knowledge/<id>/source<ext>` + `knowledge/<id>/processed.md` + a manifest (#198 kept source and processed
 * bytes apart precisely so a processor change never destroys the corpus). What does not exist is the reader:
 * no strategy plugin consumes the `documents` scope, so uploads are stored and then never train anything.
 *
 * The operator's rule (2026-03-12, on #294) governs the shape of the rows:
 *   "I don't want knowledge discarded. If I feed the model a file, that is an indication that it is to be
 *    included… how should that file be parsed into completion records… largely determined by the type of
 *    file being parsed."
 * So chunking is a formatting decision and **every chunk of every uploaded document must appear** — the
 * count of produced records has to be derivable, never lossy.
 */
import { describe, it, expect } from 'vitest'
import { Context } from 'cordis'
import { MemoryStorage, type LearningJobRecord } from '@saip/shared'

const job = (over: Partial<LearningJobRecord> = {}): LearningJobRecord => ({
  id: 'train-20261203-kep-0001', caller: 'adrian', adapter: 'general', strategy: 'knowledge_embedding',
  data_scopes: ['documents'], data_ids: [], params: {}, inherited: { strategy: true, data_scopes: true },
  status: 'queued', history: [], created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
  ...over,
} as LearningJobRecord)

/** Two documents in the exact layout `data-documents.ts` writes. */
async function corpus() {
  const storage = new MemoryStorage()
  const md = `# Rebase\n\nTo rebase a branch onto the latest staging, run \`git fetch && git rebase origin/staging\`.\n\n## Undoing\n\nUse \`git rebase --abort\` mid-conflict to return to the pre-rebase state.\n`
  const py = `def resolve_conflict(path):\n    """Read both sides and keep the staging version."""\n    return open(path).read()\n`
  await storage.put('knowledge/doc-20261203-001/source.md', md)
  await storage.put('knowledge/doc-20261203-001/processed.md', md)
  await storage.put('knowledge/doc-20261203-001/manifest.json', JSON.stringify({
    id: 'doc-20261203-001', source: 'README.md', source_type: 'document', ext: '.md',
    source_key: 'knowledge/doc-20261203-001/source.md', processed_key: 'knowledge/doc-20261203-001/processed.md',
    size_bytes: md.length, hash: 'sha256:aaa', created_at: '2026-01-01T00:00:00Z',
  }))
  await storage.put('knowledge/doc-20261203-002/source.py', py)
  await storage.put('knowledge/doc-20261203-002/processed.md', py)
  await storage.put('knowledge/doc-20261203-002/manifest.json', JSON.stringify({
    id: 'doc-20261203-002', source: 'conflicts.py', source_type: 'repository', ext: '.py',
    source_key: 'knowledge/doc-20261203-002/source.py', processed_key: 'knowledge/doc-20261203-002/processed.md',
    size_bytes: py.length, hash: 'sha256:bbb', created_at: '2026-01-01T00:00:00Z',
  }))
  await storage.put('knowledge/_index.json', JSON.stringify({
    documents: {
      'doc-20261203-001': { id: 'doc-20261203-001' }, 'doc-20261203-002': { id: 'doc-20261203-002' },
    },
  }))
  return storage
}

async function plugin() {
  const { KnowledgeEmbeddingService } = await import('../src/plugins/strategy-knowledge-embedding.js')
  const ctx = new Context()
  await ctx.plugin(KnowledgeEmbeddingService as never)
  return (ctx as any).knowledgeEmbedding
}

describe('knowledge_embedding rows (#317)', () => {
  it('is registered under the canonical name with the completion dataset format', async () => {
    const ke = await plugin()
    expect(ke.name).toBe('knowledge_embedding')
    // Axolotl's continued-pretraining format is `pretrain` (verified against the installed schemas);
    // `completion` is not a dataset type the trainer accepts.
    expect(ke.format).toBe('pretrain')
    expect([...ke.consumes]).toEqual(['documents'])
  })

  it('turns each uploaded document into completion records that carry its text', async () => {
    const ke = await plugin()
    const rows = await ke.build({ storage: await corpus(), job: job() })
    expect(rows.length, 'an uploaded document produced no training record').toBeGreaterThan(0)
    const text = rows.map((r: any) => r.content).join('\n')
    expect(text, 'the markdown document never reached a record').toContain('git rebase --abort')
    expect(text, 'the python document never reached a record').toContain('resolve_conflict')
  })




  it('adds deterministic refusal replay rows without held-out leakage', async () => {
    const ke = await plugin()
    const out = await ke.buildWithMetadata({
      storage: await corpus(),
      job: job({ params: { training_format: 'raw', focus_chunks: ['doc-20261203-001:0'], abstention_augment: true, refusal_count: 4, heldout_answers: ['undocumented-topic-0'], heldout_questions: ['The knowledge base contains no document about "undocumented-topic-0".'] } }),
    })
    const dq = out.metadata.data_quality as any
    expect(dq.abstention_augment).toBe(true)
    expect(dq.refusal_count).toBe(4)
    expect(dq.refusal_answer_contract).toBe('I don\'t know; the supplied corpus contains no document about "<topic>".')
    expect(dq.raw_row_count).toBe(1)
    expect(dq.heldout_answer_leakage).toBe(0)
    expect(out.rows.some((row: any) => String(row.content).includes('orion-cache-policy'))).toBe(true)
    expect(out.rows.some((row: any) => String(row.content).includes('undocumented-topic-0'))).toBe(false)
  })

  it('emits zero cloze rows in raw-only focus-chunk mode (training_format raw / cloze_count 0)', async () => {
    const ke = await plugin()
    for (const params of [{ training_format: 'raw', focus_chunks: ['doc-20261203-001:0'] }, { cloze_count: 0, focus_chunks: ['doc-20261203-001:0'] }]) {
      const out = await ke.buildWithMetadata({ storage: await corpus(), job: job({ params }) })
      const dq = out.metadata.data_quality as any
      expect(dq.raw_only).toBe(true)
      expect(dq.cloze_count).toBe(0)
      expect(dq.raw_row_count).toBe(out.rows.length)
      expect(dq.raw_row_count).toBeGreaterThan(0)
      expect(out.rows.some((row: any) => String(row.content).startsWith('Fill in the missing term'))).toBe(false)
    }
  })

  it('emits clean text and deterministic cloze rows with held-out exclusion data quality', async () => {
    const ke = await plugin()
    const storage = await corpus()
    const out = await ke.buildWithMetadata({
      storage,
      job: job({ params: { clean_text: true, cloze_augment: true, cloze_max_examples: 10, heldout_answers: ['git rebase --abort'], evaluation_collections: ['engineer-knowledge-eval'] } }),
    })
    const dq = out.metadata.data_quality as any
    expect(dq.clean_text).toBe(true)
    expect(dq.clean_text_fraction).toBeGreaterThan(0)
    expect(dq.cloze_count).toBeGreaterThan(0)
    expect(dq.heldout_answer_leakage).toBe(0)
    expect(dq.heldout_answer_assertion).toBe('no_heldout_answer_in_generated_cloze_rows')
    expect(out.rows.every((row: any) => !String(row.content).includes('<text>'))).toBe(true)
    const clozeRows = out.rows.filter((row: any) => String(row.content).startsWith('Fill in the missing term'))
    expect(clozeRows.length).toBe(dq.cloze_count)
    expect(clozeRows.every((row: any) => !String(row.content).includes('git rebase --abort'))).toBe(true)
  })

  it('emits the trainer columns only — text, no instruction/output split', async () => {
    const ke = await plugin()
    const rows = await ke.build({ storage: await corpus(), job: job() })
    for (const r of rows) {
      expect(typeof r.content).toBe('string')
      expect(r.content.length, 'an empty completion record was emitted').toBeGreaterThan(0)
      // A continued-pretraining row has no instruction field; producing one silently becomes SFT.
      expect((r as any).instruction, 'a pretrain row carried an instruction field').toBeUndefined()
    }
  })

  it('nothing is discarded: every chunk of every document appears, exactly once', async () => {
    /**
     * The operator's explicit rule. Chunking is a formatting decision; the count must be derivable from the
     * source so an auditor can prove no content was dropped.
     */
    const storage = await corpus()
    const ke = await plugin()
    const rows = await ke.build({ storage, job: job() })
    const perDoc = new Map<string, number>()
    for (const r of rows as Array<{ provenance?: { doc_id?: string } }>) {
      const id = r.provenance?.doc_id ?? '?'
      perDoc.set(id, (perDoc.get(id) ?? 0) + 1)
    }
    expect([...perDoc.keys()].sort(), 'a document produced no records').toEqual(
      ['doc-20261203-001', 'doc-20261203-002'])
    const rawMd = await storage.get('knowledge/doc-20261203-001/source.md')!
    const reassembled = (rows as any[]).filter((r) => r.provenance?.doc_id === 'doc-20261203-001')
      .map((r) => r.content).join('')
    expect(reassembled.replace(/\s+/g, ' ').trim(), 'chunking lost content')
      .toBe(rawMd.replace(/\s+/g, ' ').trim())
  })

  it('records which document and chunk each row came from', async () => {
    const ke = await plugin()
    const rows = await ke.build({ storage: await corpus(), job: job() })
    const first = rows[0] as any
    expect(first.provenance?.doc_id, 'a row could not be traced to its document').toBeTruthy()
    expect(typeof first.provenance?.chunk).toBe('number')
  })

  /**
   * `api-training.mdx` documents row size as `params.chunk_chars` (default 1800). AGENTS.md treats a
   * documented option as an interface claim that must be checked against the built program, so this case
   * exists to prove the knob is wired rather than described.
   */
  it('honours the documented params.chunk_chars override', async () => {
    const ke = await plugin()
    const wide = await ke.build({ storage: await corpus(), job: job() })
    const narrow = await ke.build({ storage: await corpus(), job: job({ params: { chunk_chars: 120 } }) })
    expect(Math.max(...wide.map((r: any) => r.content.length)), 'default rows should fit 1800').toBeLessThanOrEqual(1800)
    expect(Math.max(...narrow.map((r: any) => r.content.length)), 'chunk_chars was ignored — rows exceed the requested budget').toBeLessThanOrEqual(120)
    // Smaller budget ⇒ strictly more rows: proof the value actually drives the split, not just a cap.
    expect(narrow.length).toBeGreaterThan(wide.length)
    // And still nothing lost: the same document's rows rejoin to its source under either budget.
    const doc = 'doc-20261203-001'
    const storage = await corpus()
    const raw = (await storage.get(`knowledge/${doc}/source.md`))!
    for (const rows of [wide, narrow]) {
      const joined = rows.filter((r: any) => r.provenance?.doc_id === doc).map((r: any) => r.content).join('')
      expect(joined, 'a chunk budget change lost or altered bytes').toBe(raw)
    }
  })

  it('a document with no extractable text reports instead of silently contributing nothing', async () => {
    const storage = await corpus()
    await storage.put('knowledge/doc-20261203-003/processed.md', '')
    await storage.put('knowledge/doc-20261203-003/manifest.json', JSON.stringify({
      id: 'doc-20261203-003', source: 'empty.md', source_type: 'document', ext: '.md',
      processed_key: 'knowledge/doc-20261203-003/processed.md', source_key: 'knowledge/doc-20261203-003/processed.md',
    }))
    await storage.put('knowledge/_index.json', JSON.stringify({ documents: { 'doc-20261203-003': {} } }))
    const ke = await plugin()
    // Empty content is a data problem to surface (a processor that returned nothing is exactly this), not a
    // silent zero-record corpus.
    await expect(ke.build({ storage, job: job() })).rejects.toThrow(/no .*content|empty|processed/i)
  })
})

describe('the generated config for a knowledge job (#317)', () => {
  it('asks the trainer for continued pretraining rather than instruction tuning', async () => {
    // The assertion below previously inspected the *input* entry rather than the emitted dataset block, so
    // it would have passed against an `alpaca` config. It now pins the emitted block.
    
    const { buildAxolotlConfig } = await import('../src/lib/axolotl-config.js')
    const cfg = buildAxolotlConfig({
      job: job(),
      // Batch values are stated here so the derived max_steps is deterministic: 4 records x 1 epoch
      // / (micro 2 x accum 1) = 2.
      adapter: { name: 'general', base: 'Qwen/Qwen3.5-4B', strategy: 'knowledge_embedding', trainable: true,
        scope: 'global', training: { params: { num_epochs: 1, micro_batch_size: 2, batch_size: 2 } } } as never,
      datasets: [{ key: 'jobs/train-20261203-kep-0001/dataset/knowledge_embedding.jsonl', sha256: 'x', records: 4, role: 'target', type: 'pretrain' }],
      config: { training: { precision: '4bit' } } as never,
    } as never)
    // The live traceback in #322 is why this asserts the SECTION, not just a type value:
    // `prompt_strategies/pretrain.py:61` reads `cfg.pretraining_dataset[0]["text_column"]`, so a file
    // declared as `type: pretrain` under `datasets:` leaves that key None and Axolotl dies with
    // `TypeError: 'NoneType' object is not subscriptable`.
    const block = cfg.slice(cfg.indexOf('pretraining_dataset:'), cfg.indexOf('output_dir'))
    expect(block, 'knowledge files must be declared under pretraining_dataset, not datasets').toContain('pretraining_dataset:')
    expect(block).toMatch(/type:\s*pretrain/)
    expect(block).toMatch(/text_column:\s*text/)
    // #322: `path` is the HF builder name; the file belongs in `data_files`. Swapping them produces
    // FileNotFoundError inside the worker even though the file is mounted and readable.
    expect(block).toMatch(/-\s*path:\s*json/)
    expect(block).toMatch(/data_files:\s*\/app\/data\/jobs\/.+knowledge_embedding\.jsonl/)
    expect(cfg, 'a knowledge job must not populate datasets:').not.toMatch(/^datasets:/m)
    // #322: Axolotl rejects an iterable pretraining_dataset without a step budget
    // ("max_steps must be set when using iterable pretraining_dataset"). Derived from the export's own row
    // count, not guessed: 4 records x 1 epoch / (micro 2 x accum 1) = 2.
    expect(cfg).toMatch(/^max_steps: 2$/m)
    // Knowledge is not a preference objective.
    expect(cfg).not.toMatch(/^rl:/m)
  })


  it('emits evaluated validation, checkpoint selection and early-stopping controls', async () => {
    const { buildAxolotlConfig } = await import('../src/lib/axolotl-config.js')
    const cfg = buildAxolotlConfig({
      job: job({ params: { max_steps: 64, validation_fraction: 0.1, eval_steps: 16, early_stopping_patience: 2 } }),
      adapter: { name: 'engineer-knowledge', base: 'Qwen/Qwen3.5-4B', training: { params: { num_epochs: 1, sequence_len: 2048, micro_batch_size: 1 } } } as never,
      datasets: [{ key: 'jobs/train-20261203-kep-0001/dataset/knowledge_embedding.jsonl', sha256: 'x', records: 122, role: 'target', type: 'pretrain' }],
      validationDatasets: [{ key: 'jobs/train-20261203-kep-0001/dataset/knowledge_embedding.validation.jsonl', sha256: 'x', records: 13, role: 'target', type: 'pretrain' }],
      config: { training: { precision: '4bit' } } as never,
    } as never)
    expect(cfg).not.toMatch(/^val_set_size:/m)
    expect(cfg).toMatch(/^pretraining_sample_concatenation: false$/m)
    expect(cfg).toMatch(/^test_datasets:/m)
    expect(cfg).toMatch(/path: \/app\/data\/jobs\/.+knowledge_embedding\.validation\.jsonl/)
    expect(cfg).toMatch(/^eval_strategy: steps$/m)
    expect(cfg).toMatch(/^eval_steps: 16$/m)
    expect(cfg).toMatch(/^save_strategy: steps$/m)
    expect(cfg).toMatch(/^save_steps: 16$/m)
    expect(cfg).toMatch(/^load_best_model_at_end: true$/m)
    expect(cfg).toMatch(/^metric_for_best_model: eval_loss$/m)
    expect(cfg).toMatch(/^greater_is_better: false$/m)
    expect(cfg).toMatch(/^early_stopping_patience: 2$/m)
  })

  it('lets the adapter budget override the method sequence_len and derived max_steps', async () => {
    const { buildAxolotlConfig } = await import('../src/lib/axolotl-config.js')
    const cfg = buildAxolotlConfig({
      job: job(),
      adapter: { name: 'engineer-knowledge', base: 'Qwen/Qwen3.5-4B', training: {
        params: { num_epochs: 1, sequence_len: 2048, max_steps: 500, micro_batch_size: 1, graph_context: true },
      } } as never,
      datasets: [{ key: 'jobs/train-20261203-kep-0001/dataset/knowledge_embedding.jsonl', sha256: 'x', records: 48144, role: 'target', type: 'pretrain' }],
      config: { training: { precision: '4bit', methods: { knowledge_embedding: { sequence_len: 4096 } } } } as never,
    } as never)
    expect(cfg).toMatch(/^sequence_len: 2048$/m)
    expect(cfg).toMatch(/^max_steps: 500$/m)
    expect(cfg).toMatch(/^num_epochs: 1$/m)
    expect(cfg).toMatch(/^micro_batch_size: 1$/m)
  })
})

/**
 * The export half — and the reason the tests above were not sufficient.
 *
 * `KnowledgeEmbeddingService.build()` returning the right rows proves nothing about the dataset the trainer
 * receives: `exportDataset` shapes rows into **alpaca** `{instruction, input, output}` files for every
 * strategy, so without a format branch a "knowledge" job would upload documents, export alpaca, and train
 * instruction-following while the manifest read `pretrain`. That is #230/#307's class again, and my first
 * pass at this file missed it by stopping at `build()`.
 */
describe('a knowledge job exports pretraining text, not alpaca (#317)', () => {
  const exportRun = async () => {
    const { exportDataset } = await import('../src/index.js')
    const { CorrectiveSftService } = await import('../src/plugins/strategy-corrective-sft.js')
    const { KnowledgeEmbeddingService } = await import('../src/plugins/strategy-knowledge-embedding.js')
    const storage = await corpus()
    const ctx = new Context()
    await ctx.plugin(CorrectiveSftService)
    await ctx.plugin(KnowledgeEmbeddingService as never)
    const res = await exportDataset({
      job: job(), storage, strategies: [(ctx as any).correctiveSft, (ctx as any).knowledgeEmbedding],
      config: { training: { methods: { knowledge_embedding: {} } } },
    } as never)
    return { res, storage }
  }

  it('writes rows carrying a single text field', async () => {
    const { res, storage } = await exportRun()
    const dataFile = res.files.find((f) => f.role === 'target' && /knowledge/.test(f.key))
    expect(dataFile, 'no dataset file was written for the knowledge job').toBeTruthy()
    const body = await storage.get(dataFile!.key)
    expect(body, 'the dataset file was never written to storage').toBeTruthy()
    const row = JSON.parse(String(body).trim().split('\n')[0])
    expect(Object.keys(row).sort(), 'pretraining rows must be {text} only').toEqual(['text'])
    expect(row.text).toContain('git rebase --abort')
    expect(row.instruction, 'an alpaca field leaked into a pretraining row').toBeUndefined()
    expect(row.output, 'an alpaca field leaked into a pretraining row').toBeUndefined()
  })

  it('records the pretrain format and reassembles to the source', async () => {
    const { res, storage } = await exportRun()
    expect(res.format).toBe('pretrain')
    const manifest = JSON.parse((await storage.get(res.key))!)
    expect(manifest.format).toBe('pretrain')
    const texts: string[] = []
    for (const f of res.files.filter((x) => x.role === 'target')) {
      for (const line of String(await storage.get(f.key)).trim().split('\n')) texts.push(JSON.parse(line).text)
    }
    const raw = await storage.get('knowledge/doc-20261203-001/source.md')!
    const fromDoc = texts.filter((t) => t.includes('rebase')).join('')
    expect(fromDoc.replace(/\s+/g, ' ').trim(), 'the exported corpus lost document content')
      .toBe(raw.replace(/\s+/g, ' ').trim())
  })
})

/**
 * The composition root is the only place the accepted strategy list becomes real (#196b): a name that
 * resolves to no plugin is the defect this repo keeps re-filing, and a plugin that is never installed is
 * its mirror image.
 */
describe('knowledge_embedding is installed by default construction', () => {
  it('createApp() accepts the strategy by name', async () => {
    const { createApp } = await import('../src/index.js')
    const { MemoryStorage } = await import('@saip/shared')
    // Asserted through the API the operator calls, not an internal field: `strategies` on the service is not
    // the plugin list (`strategyPlugins()` is), and reading the wrong one produced `[null,null,null]`.
    const ctx = await createApp({ storage: new MemoryStorage(), env: { SAIP_STORAGE: 'memory' }, security: { dev_mode: true } } as never) as any
    const listedBody = await (await ctx.learningApi.app.request('/v1/learning/strategies')).json()
    const listed = (listedBody.strategies ?? listedBody).map?.((x: any) => x.name ?? x) ?? listedBody
    const installed = ctx.learningApi.strategyPlugins().map((x: { name: string }) => x.name)
    expect(installed, `installed plugins: ${JSON.stringify(installed)}`).toContain('knowledge_embedding')
    // #196b's invariant both ways: the accepted list is exactly what is installed, no name without a plugin.
    expect(listed).toEqual(installed)
  })
})

/**
 * The API boundary, because a knob the strategy reads but the API discards is the documented-but-dead
 * pattern #230 exists to stop.
 *
 * `learning-api.ts` splits caller params in two: an explicit SAIP-owned set (`data_ids`,
 * `include_libraries`, `weighting`, `sequence_len`) is lifted onto the record's own fields and stripped
 * from `params`, everything else is validated against the Axolotl field list and kept. `chunk_chars` is
 * deliberately **not** in that set: it selects a row size for this strategy and never reaches the trainer,
 * so validating it as an Axolotl field would reject a legitimate SAIP knob. This case pins that choice —
 * if someone adds `chunk_chars` to the SAIP set, or starts validating strategy params as trainer fields,
 * the documented override silently stops working and this fails.
 */
describe('the API preserves the strategy knob (#317)', () => {
  it('POST /v1/learning/jobs keeps params.chunk_chars on the job record', async () => {
    const { createApp } = await import('../src/index.js')
    // The adapter list is an input the composition root does not invent: without it `general` resolves to
    // nothing and the API answers 404, which is correct behaviour, not a knob failure.
    const adapters = [{ name: 'general', scope: 'global', trainable: true, base: 'Qwen/Qwen3.5-4B',
      training: { strategy: 'knowledge_embedding', data_scopes: ['documents'] } }]
    const storage = await corpus()
    const ctx = await createApp({ storage, adapters: adapters as never, env: { SAIP_STORAGE: 'memory' }, security: { dev_mode: true } } as never) as any
    const res = await ctx.learningApi.app.request('/v1/learning/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ adapter: 'general', strategy: 'knowledge_embedding', params: { chunk_chars: 160 } }),
    })
    const body = await res.json()
    expect(res.status, JSON.stringify(body)).toBeLessThan(300)
    expect(body.params?.chunk_chars, 'the API dropped the knob the strategy reads').toBe(160)
    // And the strategy honours what arrived, end to end through the stored record.
    // Use the instance the composition root installed — constructing another by hand is a cordis
    // registration error, and it would also test a plugin the running gateway does not have.
    const rows = await ctx.knowledgeEmbedding.build({ storage, job: body })
    expect(rows.length, 'no rows from the API-created job').toBeGreaterThan(0)
    expect(Math.max(...rows.map((r: any) => r.content.length))).toBeLessThanOrEqual(160)
  })
})

/**
 * The API boundary for #322: creation must refuse the mismatched pair, not the strategy 30 seconds later.
 */
describe('the API refuses a scope mismatch (#322)', () => {
  it('POST /v1/learning/jobs rejects coding + knowledge_embedding with 422 scope_mismatch', async () => {
    const { createApp } = await import('../src/index.js')
    const adapters = [
      { name: 'coding', scope: 'global', trainable: true, base: 'Qwen/Qwen3.5-4B',
        training: { strategy: 'corrective_sft', data_scopes: ['sessions', 'feedback'] } },
      { name: 'general', scope: 'global', trainable: true, base: 'Qwen/Qwen3.5-4B',
        training: { strategy: 'knowledge_embedding', data_scopes: ['documents'] } },
    ]
    const ctx = await createApp({ storage: await corpus(), adapters: adapters as never,
      env: { SAIP_STORAGE: 'memory' }, security: { dev_mode: true } } as never) as any

    const bad = await ctx.learningApi.app.request('/v1/learning/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ adapter: 'coding', strategy: 'knowledge_embedding' }),
    })
    const badBody = await bad.json()
    expect(bad.status, JSON.stringify(badBody)).toBe(422)
    expect(badBody.error.code).toBe('scope_mismatch')
    expect(badBody.error.message).toContain('documents')

    // The matching pair still works, and reaches the queue rather than being refused for want of a rule.
    const good = await ctx.learningApi.app.request('/v1/learning/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ adapter: 'general', strategy: 'knowledge_embedding' }),
    })
    expect(good.status, JSON.stringify(await good.json())).toBeLessThan(300)
  })
})

/**
 * #322, the guard collision the first live knowledge run hit.
 *
 * `chunk_chars` is a SAIP strategy knob and NOT an Axolotl field, so placing it in
 * `adapters[].training.params` (the natural home for a per-adapter training default, and what saip.yaml now
 * documents) tripped the `unknown_field` guard. The guard was right to fire — an unvalidated param silently
 * ignored by the trainer is the #230 defect — but it needed to know which names are ours. Two properties must
 * hold together, and a single assertion would let a wrong fix pass:
 *   1. the config BUILDS (no unknown_field rejection);
 *   2. the knob is NOT written into the emitted YAML, because Axolotl would ignore it and the config would
 *      then claim something the trainer never saw.
 */
describe('SAIP strategy params are accepted but never emitted (#322)', () => {
  const cfgFor = async (adapterParams: Record<string, unknown>) => {
    const { buildAxolotlConfig } = await import('../src/lib/axolotl-config.js')
    return buildAxolotlConfig({
      job: { id: 'jk', strategy: 'knowledge_embedding', adapter: 'general', caller: 'a', status: 'queued',
        history: [], created_at: '', updated_at: '', data_scopes: ['documents'], params: {}, inherited: {} } as never,
      adapter: { name: 'general', base: 'Qwen/Qwen3.5-4B', strategy: 'knowledge_embedding', trainable: true,
        scope: 'global', training: { params: adapterParams } } as never,
      datasets: [{ key: 'jobs/jk/dataset/knowledge_embedding.jsonl', sha256: 'x', records: 2, role: 'target' }],
      config: { training: { precision: '4bit' } } as never,
    })
  }

  it('builds a config that carries an adapter-level chunk_chars', async () => {
    const cfg = await cfgFor({ learning_rate: 0.00002, num_epochs: 1, chunk_chars: 1600 })
    expect(cfg).toMatch(/^base_model: Qwen\/Qwen3.5-4B$/m)
    expect(cfg).toMatch(/learning_rate: 0.00002/)
  })

  it('does NOT emit chunk_chars to the trainer, which would ignore it', async () => {
    const cfg = await cfgFor({ chunk_chars: 1600, num_epochs: 1 })
    expect(cfg, 'a SAIP-owned knob in the config claims the trainer was told something it was not')
      .not.toMatch(/chunk_chars/)
    expect(cfg).toMatch(/^num_epochs: 1$/m)
  })

  it('still rejects a genuinely unknown name, so the exemption is narrow', async () => {
    await expect(cfgFor({ chunk_lenght: 1600 })).rejects.toThrow(/unknown_field/)
  })

  it('prefers stored DocLang over derived Markdown for training (#504)', async () => {
    const storage = new MemoryStorage()
    const doclang = '<doclang version="0.11">\n  <heading>Canonical</heading>\n  <text>DocLang training body.</text>\n</doclang>\n'
    await storage.put('knowledge/doc-20261203-010/doclang.dclg.xml', doclang)
    await storage.put('knowledge/doc-20261203-010/processed.md', '# Derived Markdown should not be trained')
    await storage.put('knowledge/doc-20261203-010/manifest.json', JSON.stringify({
      id: 'doc-20261203-010', source: 'paper.pdf', source_type: 'document', ext: '.pdf', created_at: '2026-01-01T00:00:00Z',
      processed_key: 'knowledge/doc-20261203-010/processed.md', doclang_key: 'knowledge/doc-20261203-010/doclang.dclg.xml',
      canonical_format: 'doclang',
    }))
    await storage.put('knowledge/_index.json', JSON.stringify({ documents: { 'doc-20261203-010': { id: 'doc-20261203-010' } } }))
    const ke = await plugin()
    const rows = await ke.build({ storage, job: job({ params: { chunk_chars: 120 } }) })
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.map((r: any) => r.content).join('')).toBe(doclang)
    expect(rows.some((r: any) => r.content.includes('<doclang'))).toBe(true)
    expect(rows.some((r: any) => r.content.includes('Derived Markdown'))).toBe(false)
  })
})
