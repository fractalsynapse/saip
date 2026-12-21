/**
 * P4–P6: materialize the config, run the worker, judge the artifact (#197b).
 *
 * The design record's whole argument is that these stages communicate through storage keys and exit
 * codes rather than in-process state, so the tests treat the worker as an external process whose
 * *output directory* is the only honest report it gives.
 *
 * Review Focus #8 is the one that would otherwise slip through: a worker that exits 0 having written
 * nothing — wrong path, silent preemption, an image that changed its output layout — reads as
 * success to anything judging by exit code alone. So "exit 0 + empty directory" is a required test,
 * and it must produce `no_artifact`, not a `succeeded` record pointing at bytes that do not exist.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { Context } from 'cordis'
import { mkdtempSync, writeFileSync, existsSync, readdirSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStorage, type LearningJobRecord, type StorageProvider } from '@saip/shared'
import { buildAxolotlConfig, materializeConfig } from '../src/lib/axolotl-config.js'
import { AxolotlRunnerService } from '../src/plugins/axolotl-runner.js'

const adapters = [
  {
    name: 'coding', scope: 'global' as const, trainable: true, base: 'Qwen/Qwen3.5-4B',
    training: { strategy: 'corrective_sft', data_scopes: ['sessions', 'feedback'] },
  },
  { name: 'orphan', scope: 'global' as const, trainable: true, training: { strategy: 'corrective_sft', data_scopes: ['sessions', 'feedback'] } },
]

const profileConfig = {
  training: { precision: 'bf16', sequence_len: 2048, gradient_checkpointing: true, optimizer: 'adamw_bnb_8bit' },
  adapter: { default_rank: 16, default_alpha: 32, target_modules: ['q_proj', 'k_proj', 'v_proj', 'o_proj', 'gate_proj', 'up_proj', 'down_proj'] },
}

/** Two trained buckets, as `exportDataset` would return them. */
const BUCKETS = [
  { key: 'jobs/j1/dataset/corrective_sft.strong.jsonl', sha256: 'a'.repeat(64), records: 3, weight: 1, role: 'target' as const },
  { key: 'jobs/j1/dataset/corrective_sft.moderate.jsonl', sha256: 'b'.repeat(64), records: 1, weight: 0.6, role: 'target' as const },
]

const job = (over: Partial<LearningJobRecord> = {}): LearningJobRecord => ({
  id: 'train-20261125-run-0001', caller: 'adrian', adapter: 'coding', strategy: 'corrective_sft',
  data_scopes: ['sessions', 'feedback'], params: {}, inherited: { strategy: true, data_scopes: true },
  status: 'queued', history: [], created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
  ...over,
})

describe('P4 config materialization', () => {
  it('merges profile training block, adapter block, base, then job params — in that precedence', () => {
    // A HOST-like dataDir on purpose. The first version of this test passed '/app/data', which made
    // the host and container paths identical, so the config could embed a path the worker cannot see
    // and still be green. #197b's real run caught it: axolotl found no dataset.
    const yaml = buildAxolotlConfig({
      job: job({ params: { epochs: 5, sequence_len: 1024 } }),
      adapter: adapters[0], config: profileConfig, dataDir: '/srv/saip/training-data', datasets: BUCKETS,
    })
    expect(yaml).not.toMatch(/\/srv\/saip/)
    // Harvest reads host <SAIP_ADAPTER_OUTPUT_DIR>/<jobId> = container /app/output/<jobId>.
    expect(yaml).toMatch(/^output_dir: \/app\/output\/train-20261125-run-0001$/m)
    expect(yaml).toMatch(/base_model:\s*Qwen\/Qwen3\.5-4B/)
    expect(yaml).toMatch(/sequence_len:\s*1024/)     // job params win over the profile block
    expect(yaml).toMatch(/gradient_checkpointing:\s*true/)
    expect(yaml).toMatch(/optimizer:\s*adamw_bnb_8bit/)
    expect(yaml).toMatch(/lora_r:\s*16/)
    expect(yaml).toMatch(/lora_alpha:\s*32/)
    expect(yaml).toMatch(/q_proj/)
    // A list, not one path: Axolotl weights datasets, and the export splits by reward magnitude.
    expect(yaml).toMatch(/datasets:/)
    expect(yaml).toContain('path: /app/data/jobs/train-20261125-run-0001/dataset/corrective_sft.strong.jsonl')
    expect(yaml).toContain('type: alpaca')
    expect(yaml).toContain('weight: 0.6')
    // The image installs no flash-attention kernel, so the config must name a backend that exists.
    // Verified against the installed axolotl schema: `attn_implementation`, value `sdpa`.
    expect(yaml).toMatch(/attn_implementation: sdpa/)
    expect(yaml).not.toMatch(/^flash_attention:/m)
  })

  it('training.methods.<strategy> sits between the profile block and adapter params (#230)', () => {
    // `saip.yaml` declares `training.methods.corrective_sft.sequence_len: 4096`. Until it is read, a
    // measured VRAM number describes Axolotl's default sequence length while the committed config says
    // 4096 — a figure whose configuration is wrong.
    const withMethod = buildAxolotlConfig({
      job: job(), adapter: adapters[0], dataDir: '/app/data', datasets: BUCKETS,
      config: { ...profileConfig, training: { ...profileConfig.training, sequence_len: 2048, methods: { corrective_sft: { enabled: true, sequence_len: 4096 } } } },
    })
    expect(withMethod).toMatch(/^sequence_len: 4096$/m)

    // A method block must not resurrect a key the profile deliberately omitted.
    const noTop = buildAxolotlConfig({
      job: job(), adapter: adapters[0], dataDir: '/app/data', datasets: BUCKETS,
      config: { ...profileConfig, training: { methods: { corrective_sft: { enabled: true, sequence_len: 4096 } } } },
    })
    expect(noTop).toMatch(/^sequence_len: 4096$/m)

    // Other strategies' method blocks must not leak into this job.
    const wrongMethod = buildAxolotlConfig({
      job: job(), adapter: adapters[0], dataDir: '/app/data', datasets: BUCKETS,
      config: { ...profileConfig, training: { sequence_len: 2048, methods: { knowledge_embedding: { enabled: true, sequence_len: 8192 } } } },
    })
    expect(wrongMethod).toMatch(/^sequence_len: 2048$/m)
    expect(wrongMethod).not.toMatch(/8192/)

    // Adapter params still override the method block; job params override everything.
    const overridden = buildAxolotlConfig({
      job: job({ params: { sequence_len: 1024 } }), dataDir: '/app/data', datasets: BUCKETS,
      adapter: { ...adapters[0], training: { strategy: 'corrective_sft', data_scopes: [], params: { sequence_len: 2048 } } },
      config: { ...profileConfig, training: { methods: { corrective_sft: { enabled: true, sequence_len: 4096 } } } },
    })
    expect(overridden).toMatch(/^sequence_len: 1024$/m)
    const adapterWins = buildAxolotlConfig({
      job: job(), dataDir: '/app/data', datasets: BUCKETS,
      adapter: { ...adapters[0], training: { strategy: 'corrective_sft', data_scopes: [], params: { sequence_len: 2048 } } },
      config: { ...profileConfig, training: { methods: { corrective_sft: { enabled: true, sequence_len: 4096 } } } },
    })
    expect(adapterWins).toMatch(/^sequence_len: 2048$/m)
  })

  it('training.methods.<strategy> sits between the profile block and adapter params (#230)', () => {
    // `saip.yaml` declares `training.methods.corrective_sft.sequence_len: 4096`. Until it is read, a
    // measured VRAM figure describes Axolotl's default sequence length while the committed config says
    // 4096 — a number whose configuration is wrong, which is the thing the 12 GB line cannot survive.
    const withMethod = buildAxolotlConfig({
      job: job(), adapter: adapters[0], dataDir: '/app/data', datasets: BUCKETS,
      config: { ...profileConfig, training: { ...profileConfig.training, sequence_len: 2048, methods: { corrective_sft: { enabled: true, sequence_len: 4096 } } } },
    })
    expect(withMethod).toMatch(/^sequence_len: 4096$/m)

    // A method block must work even when the profile has no top-level sequence_len.
    const noTop = buildAxolotlConfig({
      job: job(), adapter: adapters[0], dataDir: '/app/data', datasets: BUCKETS,
      config: { ...profileConfig, training: { methods: { corrective_sft: { enabled: true, sequence_len: 4096 } } } },
    })
    expect(noTop).toMatch(/^sequence_len: 4096$/m)

    // Another strategy's method block must not leak into this job.
    const wrongMethod = buildAxolotlConfig({
      job: job(), adapter: adapters[0], dataDir: '/app/data', datasets: BUCKETS,
      config: { ...profileConfig, training: { sequence_len: 2048, methods: { knowledge_embedding: { enabled: true, sequence_len: 8192 } } } },
    })
    expect(wrongMethod).toMatch(/^sequence_len: 2048$/m)
    expect(wrongMethod).not.toMatch(/8192/)

    // Adapter params override the method block; job params override everything.
    const adapterWins = buildAxolotlConfig({
      job: job(), dataDir: '/app/data', datasets: BUCKETS,
      adapter: { ...adapters[0], training: { strategy: 'corrective_sft', data_scopes: [], params: { sequence_len: 2048 } } },
      config: { ...profileConfig, training: { methods: { corrective_sft: { enabled: true, sequence_len: 4096 } } } },
    })
    expect(adapterWins).toMatch(/^sequence_len: 2048$/m)
    const jobWins = buildAxolotlConfig({
      job: job({ params: { sequence_len: 1024 } }), dataDir: '/app/data', datasets: BUCKETS,
      adapter: { ...adapters[0], training: { strategy: 'corrective_sft', data_scopes: [], params: { sequence_len: 2048 } } },
      config: { ...profileConfig, training: { methods: { corrective_sft: { enabled: true, sequence_len: 4096 } } } },
    })
    expect(jobWins).toMatch(/^sequence_len: 1024$/m)
  })

  it('learning_rate is always present, resolved profile → adapter params → job params', () => {
    // Axolotl requires this field; a config without it fails only after the model has loaded.
    const base = buildAxolotlConfig({ job: job(), adapter: adapters[0], config: {}, dataDir: '/app/data', datasets: BUCKETS })
    expect(base).toMatch(/learning_rate: 0.0002/)  // documented default when nothing configures it

    const fromProfile = buildAxolotlConfig({
      job: job(), adapter: adapters[0], dataDir: '/app/data', datasets: BUCKETS,
      config: { ...profileConfig, training: { learning_rate: 0.00005 } },
    })
    expect(fromProfile).toMatch(/learning_rate: (5e-5|5\.0e-5|0\.00005)/)

    const adapterWins = buildAxolotlConfig({
      job: job(), dataDir: '/app/data', datasets: BUCKETS, config: { ...profileConfig, training: { learning_rate: 0.00005 } },
      adapter: { ...adapters[0], training: { strategy: 'corrective_sft', data_scopes: [], params: { learning_rate: 0.0003, num_epochs: 2 } } },
    })
    expect(adapterWins).toMatch(/learning_rate: 0.0003/)
    expect(adapterWins).toMatch(/num_epochs: 2/)

    const jobWins = buildAxolotlConfig({
      job: job({ params: { learning_rate: 0.001 } }), dataDir: '/app/data', datasets: BUCKETS,
      config: profileConfig, adapter: { ...adapters[0], training: { strategy: 'corrective_sft', data_scopes: [], params: { learning_rate: 0.0003 } } },
    })
    expect(jobWins).toMatch(/learning_rate: 0.001/)
    // A secret-shaped adapter param fails closed and names the key. Job params are screened at the
    // API; `adapters[].training.params` never passes through it, and the config it feeds is mirrored
    // into a bucket that replication sends to cloud storage — so the same rule has to apply here too.
    expect(() => buildAxolotlConfig({
      job: job(), dataDir: '/app/data', datasets: BUCKETS, config: profileConfig,
      adapter: { ...adapters[0], training: { strategy: 'corrective_sft', data_scopes: [], params: { token: 'shhh' } } },
    })).toThrow(/adapters\[\]\.training\.params must not contain "token"/)
  })

  it('carries no credential and no dead key — the token travels in the container environment', () => {
    // Axolotl has no `hf_token_env` field, so the key this generator used to emit was mirrored into the
    // job bucket, replicated to cloud storage, and ignored by everything that read it. The real channel
    // is `docker exec -e HF_TOKEN` (asserted in the lifecycle block below).
    const yaml = buildAxolotlConfig({ job: job(), adapter: adapters[0], config: profileConfig, dataDir: '/app/data', datasets: BUCKETS })
    expect(yaml).not.toMatch(/hf_token|SAIP_HF_TOKEN/i)
    expect(yaml).not.toMatch(/hf_[A-Za-z0-9]{20,}/)
  })

  it('emits the key names axolotl actually reads', () => {
    // `r` and `target_modules` are axolotl-ignored: the first falls back to an upstream default and the
    // second produced NoMatchingPeftModuleError after the model had already loaded.
    const yaml = buildAxolotlConfig({ job: job(), adapter: adapters[0], config: profileConfig, dataDir: '/app/data', datasets: BUCKETS })
    expect(yaml).toMatch(/lora_r: 16/)
    expect(yaml).toMatch(/lora_target_modules:/)
    expect(yaml).toMatch(/- q_proj/)
    expect(yaml).not.toMatch(/^target_modules:/m)
    expect(yaml).not.toMatch(/^r:/m)
  })

  it('a leaf without a base fails as no_base_model rather than borrowing model.base', () => {
    expect(() => buildAxolotlConfig({ job: job({ adapter: 'orphan' }), adapter: adapters[1], config: profileConfig, dataDir: '/app/data', datasets: BUCKETS }))
      .toThrow(/no_base_model|base/)
  })

  it('writes the config to jobs/<id>/axolotl.yaml and mirrors identical bytes', async () => {
    const storage: StorageProvider = new MemoryStorage()
    await storage.put(`jobs/${job().id}/dataset/corrective_sft.jsonl`, '{"role":"user"}\n')
    const dir = mkdtempSync(join(tmpdir(), 'saip-mirror-'))
    const out = await materializeConfig({ job: job(), adapter: adapters[0], config: profileConfig, storage, mirrorDir: dir, datasets: BUCKETS })
    const stored = await storage.get(`jobs/${job().id}/axolotl.yaml`)
    expect(stored).toBeTruthy()
    expect(out.sha256).toMatch(/^[0-9a-f]{64}$/)
    const mirrored = require('node:fs').readFileSync(join(dir, 'jobs', job().id, 'axolotl.yaml'), 'utf8')
    expect(mirrored).toBe(stored)
  })
})

describe('P5/P6 runner lifecycle', () => {
  let storage: MemoryStorage

  async function runner(
    run: (cmd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>,
    outDir: string,
    extra: Record<string, unknown> = {},
  ) {
    const ctx = new Context()
    await ctx.plugin(AxolotlRunnerService, {
      storage, adapters, config: profileConfig, dataDir: mkdtempSync(join(tmpdir(), 'saip-data-')),
      outputDir: outDir, run, ...extra,
    })
    return (ctx as any).axolotlRunner
  }

  beforeEach(async () => {
    storage = new MemoryStorage()
    // One praised turn and one condemned one. The condemned turn is what makes these assertions
    // mean something: if the exporter trained on it, every lifecycle test below would still pass
    // while teaching the model to reproduce the mistake (#196 P2 amendment).
    await storage.put('sessions/s1/conversation.jsonl', [
      '{"role":"user","content":"how do I undo?","id":"m0","created_at":"2025-12-31T00:00:00Z"}',
      '{"role":"assistant","content":"git rebase --abort","id":"m1","created_at":"2026-01-01T00:00:00Z"}',
      '{"role":"user","content":"and to drop a commit?","id":"m2","created_at":"2026-01-01T00:01:00Z"}',
      '{"role":"assistant","content":"just force push","id":"m3","created_at":"2026-01-01T00:02:00Z"}',
    ].join('\n') + '\n')
    await storage.put('sessions/s1/manifest.json', JSON.stringify({ id: 's1' }))
    await storage.put('feedback/f1.json', JSON.stringify({ id: 'f1', session_id: 's1', message_id: 'm1', reward: 3, created_at: '2026-01-02T00:00:00Z' }))
    await storage.put('feedback/f2.json', JSON.stringify({ id: 'f2', session_id: 's1', message_id: 'm3', reward: -3, created_at: '2026-01-02T00:01:00Z' }))
    // Seeded the way the API writes it, history included, so the assertions below read as real.
    await storage.put('jobs/train-20261125-run-0001.json', JSON.stringify(job({ history: [{ at: '2026-01-01T00:00:00Z', status: 'queued' }] })))
    await storage.put('jobs/_index.json', JSON.stringify({ jobs: { 'train-20261125-run-0001': { status: 'queued', adapter: 'coding', strategy: 'corrective_sft', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' } } }))
  })

  it('claims the oldest queued job and records running before executing', async () => {
    const seen: string[] = []
    const outDir = mkdtempSync(join(tmpdir(), 'saip-out-'))
    const r = await runner(async () => {
      // Read the record from inside the "worker": running must already be persisted.
      const rec = JSON.parse((await storage.get('jobs/train-20261125-run-0001.json'))!)
      seen.push(rec.status)
      const dir = join(outDir, 'train-20261125-run-0001')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'adapter_config.json'), '{}')
      writeFileSync(join(dir, 'adapter_model.safetensors'), 'bytes')
      return { code: 0, stdout: 'done', stderr: '' }
    }, outDir)
    const result = await r.runNext()
    expect(result?.jobId).toBe('train-20261125-run-0001')
    expect(seen).toEqual(['running'])
    const rec = JSON.parse((await storage.get('jobs/train-20261125-run-0001.json'))!)
    expect(rec.history.map((h: { status: string }) => h.status)).toEqual(['queued', 'running', 'succeeded'])
  })

  it('exit 0 with an empty output directory is no_artifact, not success (Review Focus #8)', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'saip-empty-'))
    const r = await runner(async () => ({ code: 0, stdout: '', stderr: '' }), empty)
    const result = await r.runNext()
    expect(result?.status).toBe('failed')
    const rec = JSON.parse((await storage.get('jobs/train-20261125-run-0001.json'))!)
    expect(rec.status).toBe('failed')
    expect(rec.error.code).toBe('no_artifact')
    expect(readdirSync(join(empty, 'train-20261125-run-0001')), 'nothing was promoted').toEqual([])
  })

  it('a non-zero OOM exit fails as training_oom and keeps the log tail in history', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'saip-out2-'))
    const r = await runner(async () => ({ code: 137, stdout: '', stderr: 'CUDA out of memory\nline two\n'.repeat(40) }), outDir)
    await r.runNext()
    const rec = JSON.parse((await storage.get('jobs/train-20261125-run-0001.json'))!)
    // Code expectation updated by #258, not weakened: this fixture's stderr *is* an OOM, which now has its
    // own code because §P's single-card time-sharing makes it the expected operator error rather than a
    // config fault. The tail guarantee below is unchanged and still enforced.
    expect(rec.error.code).toBe('training_oom')
    expect(rec.history.at(-1).detail).toMatch(/CUDA out of memory/)
    expect(String(rec.history.at(-1).detail).length).toBeLessThan(4000)
  })

  it('error.message names the exception when the tail ends after it (#258)', async () => {
    /**
     * The real-world shape, observed on the 3080 during #255's demo: axolotl prints the traceback and
     * then keeps logging, so a fixed-size tail ends on a telemetry line and the exception has already
     * scrolled out. `history[].detail` keeps what it can, but the field a human or `saip status` reads
     * first — `error.message` — said only "axolotl exited 1", which is why the cause took a manual
     * re-run to find. Selecting the last exception-looking line fixes the message without pretending
     * the tail is a complete log.
     */
    const outDir = mkdtempSync(join(tmpdir(), 'saip-msg-'))
    const noisy = [
      'loading dataset…',
      'torch.OutOfMemoryError: CUDA out of memory. Tried to allocate 46.00 MiB. GPU 0 has a total capacity of 15.58 GiB of which 94.06 MiB is free.',
      `[INFO] more logging after the traceback line ${'x'.repeat(60)}`.repeat(40),
      '[2026-11-30 06:16:46,296] [ERROR] [axolotl.telemetry.errors] Error captured in telemetry. Run ID: eecc0b23',
    ].join('\n')
    await (await runner(async () => ({ code: 1, stdout: '', stderr: noisy }), outDir)).runNext()
    const rec = JSON.parse((await storage.get('jobs/train-20261125-run-0001.json'))!)
    expect(rec.error.message, 'the message should carry the exception, not just an exit code')
      .toMatch(/OutOfMemoryError: CUDA out of memory/)
    expect(rec.history.at(-1).detail).toContain('telemetry')
  })

  it('an OOM failure says how to free the card instead of looking like a config bug (#258)', async () => {
    // §P's single-card time-sharing makes OOM the *expected* operator error on a 3080 laptop: the
    // serving engine holds most of the card. A record that calls it `training_failed`, the same code as
    // a typo in the config, sends the operator to the wrong manual.
    const outDir = mkdtempSync(join(tmpdir(), 'saip-oom-'))
    await (await runner(async () => ({
      code: 1, stdout: '',
      stderr: 'Traceback (most recent call last):\ntorch.OutOfMemoryError: CUDA out of memory. Tried to allocate 46.00 MiB.\n',
    }), outDir)).runNext()
    const rec = JSON.parse((await storage.get('jobs/train-20261125-run-0001.json'))!)
    expect(rec.error.code).toBe('training_oom')
    expect(rec.error.message).toMatch(/saip sleep|stop the serving engine|free the GPU/i)
  })

  it('a non-OOM failure keeps training_failed rather than over-classifying', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'saip-oth-'))
    await (await runner(async () => ({ code: 2, stdout: '', stderr: 'ValueError: num_samples should be a positive integer\n' }), outDir)).runNext()
    const rec = JSON.parse((await storage.get('jobs/train-20261125-run-0001.json'))!)
    expect(rec.error.code).toBe('training_failed')
    expect(rec.error.message).toMatch(/num_samples/)
  })

  it('an unreachable worker reports worker_unavailable instead of a fake failure', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'saip-out3-'))
    const r = await runner(async () => { throw Object.assign(new Error('docker: command not found'), { code: 'ENOENT' }) }, outDir)
    await r.runNext()
    const rec = JSON.parse((await storage.get('jobs/train-20261125-run-0001.json'))!)
    expect(rec.error.code).toBe('worker_unavailable')
  })

  it('the worker command is axolotl\'s real entry point, with no invented arguments', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'saip-argv-'))
    let seen: { cmd: string; args: string[] } | null = null
    const r = await runner(async (cmd, args) => { seen = { cmd, args }; return { code: 0, stdout: '', stderr: '' } }, outDir)
    await r.runNext()
    expect(seen).toBeTruthy()
    const { cmd, args } = seen as unknown as { cmd: string; args: string[] }
    expect(cmd).toBe('docker')
    expect(args[0]).toBe('exec')
    // `axolotl train` does not exist in any image we use: the entry point is the module, and the
    // config is positional. This is the assertion that would have failed before the real run.
    // The invocation lives inside the wrapper script now, so it is asserted as text: the module form,
    // not a console script that does not exist in the image.
    const script = args.join(' ')
    expect(script).toMatch(/python -m axolotl\.cli\.train/)
    expect(script).not.toMatch(/\baxolotl train\b/)
    // The wrapper is `bash -c <literal> _ <config> <output>`; the paths are positional, so no value is
    // interpolated into the script text.
    expect(args).toContain('bash')
    expect(args.at(-3)).toBe('_')
    expect(args.at(-2)).toMatch(/^\/app\/data\/jobs\/train-20261125-run-0001\/axolotl\.yaml$/)
    expect(args.at(-1)).toBe('/app/output/train-20261125-run-0001')
    expect(args.join(' ')).toMatch(/umask 0022/)
    expect(args.join(' ')).toMatch(/chmod -R a\+rX/)
    // No PATH override by default: docker exec inherits the image's own ENV, and the SAIP worker
    // image declares it. Forcing one is opt-in for third-party images.
    expect(args.some((a) => a.startsWith('PATH=')), 'runner must not guess the image environment').toBe(false)
  })

  it('forwards the HF token by name so the value never enters argv', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'saip-tok-'))
    let args: string[] = []
    process.env.SAIP_HF_TOKEN = 'hf_SUPERSECRETVAlUE_0123456789abcdef'
    try {
      const r = await runner(async (_c, a) => { args = a; return { code: 0, stdout: '', stderr: '' } }, outDir)
      await r.runNext()
    } finally {
      delete process.env.SAIP_HF_TOKEN
    }
    expect(args).toContain('-e')
    // By name only — no `=` — because docker forwards the client's value without it reaching the
    // process command line, and the name must be the one huggingface_hub reads.
    expect(args).toContain('HF_TOKEN')
    expect(args.some((a) => a.includes('hf_SUPERSECRETVAlUE'))).toBe(false)
    expect(args.some((a) => a.includes('HF_HUB_TOKEN'))).toBe(false)
  })

  it('workerPath is honoured for images that do not declare their environment', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'saip-argv2-'))
    let args: string[] = []
    const r = await runner(async (_cmd, a) => { args = a; return { code: 0, stdout: '', stderr: '' } }, outDir, {
      container: 'some-third-party-worker', workerPath: '/opt/conda/envs/train/bin:/usr/bin',
    })
    await r.runNext()
    expect(args).toContain('-e')
    expect(args.some((a) => a === 'PATH=/opt/conda/envs/train/bin:/usr/bin')).toBe(true)
    expect(args).toContain('some-third-party-worker')
  })

  it('runs only one job at a time — the second claim sees nothing to do', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'saip-out4-'))
    let during: string | null = null
    const r = await runner(async () => {
      during = (await r.runNext()) ? 'claimed' : 'idle'
      const dir = join(outDir, 'train-20261125-run-0001')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'adapter_config.json'), '{}')
      writeFileSync(join(dir, 'adapter_model.safetensors'), 'x')
      return { code: 0, stdout: '', stderr: '' }
    }, outDir)
    await r.runNext()
    expect(during).toBe('idle')
  })

  it('emits learning/adapter-trained with the artifact path on success', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'saip-out5-'))
    const events: any[] = []
    const ctx = new Context()
    ctx.on('learning/adapter-trained', (p: any) => events.push(p))
    await ctx.plugin(AxolotlRunnerService, {
      storage, adapters, config: profileConfig, dataDir: mkdtempSync(join(tmpdir(), 'saip-d-')), outputDir: outDir,
      run: async () => {
        const dir = join(outDir, 'train-20261125-run-0001')
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'adapter_config.json'), '{}')
        writeFileSync(join(dir, 'adapter_model.safetensors'), 'weights')
        return { code: 0, stdout: '', stderr: '' }
      },
    })
    await (ctx as any).axolotlRunner.runNext()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ adapter: 'coding', job_id: 'train-20261125-run-0001' })
    expect(existsSync(events[0].path)).toBe(true)
    // The record carries where the artifact lives, which is what promotion (#198b) reads.
    const rec = JSON.parse((await storage.get('jobs/train-20261125-run-0001.json'))!)
    expect(rec.artifact).toMatchObject({ base_model: 'Qwen/Qwen3.5-4B' })
    expect(rec.dataset?.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(rec.config?.sha256).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('the volume and the worker agree on the layout (#197b)', () => {
  it('a mirrored file is exactly where the container path points', async () => {
    const { containerPath, hostPath, CONTAINER_DATA_ROOT } = await import('../src/lib/workspace.js')
    const dataDir = mkdtempSync(join(tmpdir(), 'saip-ws-'))
    const id = 'train-20261125-ws-0001'

    const storage: StorageProvider = new MemoryStorage()
    await storage.put('sessions/s1/conversation.jsonl', '{"role":"assistant","content":"x","id":"m1","created_at":"2026-01-01T00:00:00Z"}\n')
    await storage.put('feedback/f1.json', JSON.stringify({ id: 'f1', session_id: 's1', message_id: 'm1', reward: 2, created_at: '2026-01-02T00:00:00Z' }))
    const { exportDataset } = await import('../src/lib/dataset-export.js')
    const { CorrectiveSftService } = await import('../src/plugins/strategy-corrective-sft.js')
    const ctx = new Context()
    await ctx.plugin(CorrectiveSftService, {})

    const dataset = await exportDataset({
      job: job({ id }), storage, strategies: [(ctx as any).correctiveSft], mirrorDir: dataDir,
    })
    const cfg = await materializeConfig({
      job: job({ id }), adapter: adapters[0], config: profileConfig, storage, mirrorDir: dataDir,
      datasets: dataset.files.filter((f) => f.role === 'target'),
    })

    // The bug this pins: the gateway wrote <dataDir>/<id>/… while the runner told the worker
    // /app/data/jobs/<id>/…  — training could never open its own config.
    expect(existsSync(dataset.mirror!)).toBe(true)
    expect(existsSync(cfg.mirror!)).toBe(true)
    expect(dataset.mirror!.startsWith(join(dataDir, 'jobs', id))).toBe(true)
    const containerConfig = containerPath(id, 'axolotl.yaml')
    expect(containerConfig.startsWith(CONTAINER_DATA_ROOT)).toBe(true)
    expect(hostPath(dataDir, id, 'axolotl.yaml')).toBe(cfg.mirror)
    // A docker shim resolving the container path against the host must land on the mirrored file.
    const resolved = containerConfig.replace(CONTAINER_DATA_ROOT, dataDir)
    expect(existsSync(resolved)).toBe(true)

    // Stronger form of the same guarantee, for every dataset the config names: each container-side
    // path must resolve onto a file that actually exists on the host. A single hardcoded path check
    // would pass while bucket 2 pointed at nothing.
    const rendered = readFileSync(resolved, 'utf8')
    const paths = [...rendered.matchAll(/^\s*- path: (.+)$/gm)].map((m) => m[1])
    expect(paths.length).toBeGreaterThan(0)
    for (const container of paths) {
      expect(existsSync(container.replace(CONTAINER_DATA_ROOT, dataDir)),
        `config names a file the worker cannot open: ${container}`).toBe(true)
    }
    // Rejected rows stay out of the trainer's reach entirely.
    expect(rendered).not.toMatch(/rejected\.jsonl/)
  })
})

describe('secret scan over everything the job writes', () => {
  it('no configured secret value appears in dataset, config, or record bytes', async () => {
    const storage: StorageProvider = new MemoryStorage()
    const secret = 'hf_SUPERSECRETVAlUE_0123456789abcdef'
    await storage.put('sessions/s1/conversation.jsonl', '{"role":"assistant","content":"x","id":"m1","created_at":"2026-01-01T00:00:00Z"}\n')
    await storage.put('feedback/f1.json', JSON.stringify({ id: 'f1', session_id: 's1', message_id: 'm1', reward: 2, created_at: '2026-01-02T00:00:00Z' }))
    const { JobStore } = await import('../src/lib/job-store.js')
    const store = new JobStore(storage)
    const j = job()
    await store.create(j)

    const dir = mkdtempSync(join(tmpdir(), 'saip-scan-'))
    const { exportDataset } = await import('../src/lib/dataset-export.js')
    const { CorrectiveSftService } = await import('../src/plugins/strategy-corrective-sft.js')
    const ctx = new Context()
    await ctx.plugin(CorrectiveSftService, {})
    const dataset = await exportDataset({ job: j, storage, strategies: [(ctx as any).correctiveSft], mirrorDir: dir })
    const cfg = await materializeConfig({
      job: j, adapter: adapters[0], config: profileConfig, storage, mirrorDir: dir,
      datasets: dataset.files.filter((f) => f.role === 'target'),
    })
    const record = await store.get(j.id)
    // The scan covers every bucket the trainer will read, not one aggregate file: a secret that
    // leaked into bucket 2 only would otherwise pass.
    expect(dataset.files.length).toBeGreaterThan(0)

    const { scanForSecrets } = await import('../src/lib/secret-scan.js')
    const trained = Object.fromEntries(await Promise.all(dataset.files.map(async (f) => [f.key, (await storage.get(f.key)) ?? ''])))
    const hits = scanForSecrets(
      { ...trained, config: await storage.get(cfg.key)!, record: JSON.stringify(record) },
      [secret],
    )
    expect(hits).toEqual([])

    // And the scan is capable of failing: put the value where it must never be.
    const dirty = scanForSecrets({ dataset: `token: ${secret}` }, [secret])
    expect(dirty).toEqual(['dataset'])
  })

  it('a credential value in worker stderr is redacted before it reaches the record (#258)', async () => {
    /**
     * The test above asserts that nothing leaked, which is a claim about configuration the platform
     * controls. This covers the case it cannot: worker stderr is third-party output, and Axolotl echoes
     * resolved settings into its log routinely — a printed config, a telemetry warning, a traceback.
     * Whatever lands there currently flows straight into `history[].detail`, and from there into every
     * UI, `saip status`, and log shipper downstream of the job record.
     *
     * So the value is scrubbed on the way in — for diagnostic text only. The dataset/config philosophy in
     * lib/secret-scan.ts is deliberately NOT applied there: silently rewriting training bytes would make
     * a corpus undiagnosable later, whereas a redacted log line is exactly as useful for debugging.
     */
    const outDir = mkdtempSync(join(tmpdir(), 'saip-secret-'))
    const SECRET_VALUE = 'r2-sup3r-s3cr3t-access-key-value'
    const store2: StorageProvider = new MemoryStorage()
    await store2.put('sessions/s1/conversation.jsonl',
      '{"role":"assistant","content":"git rebase --abort","id":"m1","created_at":"2026-01-01T00:00:00Z"}\n')
    await store2.put('sessions/s1/manifest.json', JSON.stringify({ id: 's1' }))
    await store2.put('feedback/f1.json', JSON.stringify({ id: 'f1', session_id: 's1', message_id: 'm1', reward: 3, created_at: '2026-01-01T00:03:00Z' }))
    // Seeded exactly as the API writes it, because runNext() claims from the index.
    await store2.put('jobs/train-20261125-run-0001.json', JSON.stringify(job({ history: [{ at: '2026-01-01T00:00:00Z', status: 'queued' }] })))
    await store2.put('jobs/_index.json', JSON.stringify({ jobs: { 'train-20261125-run-0001': { status: 'queued', adapter: 'coding', strategy: 'corrective_sft', created_at: '2026-01-01T00:00:00Z' } } }))
    const ctx2 = new Context()
    await ctx2.plugin(AxolotlRunnerService, {
      storage: store2, adapters, config: profileConfig,
      dataDir: mkdtempSync(join(tmpdir(), 'saip-secret-data-')),
      outputDir: outDir,
      // The deployment's own credential, supplied the way the service receives it in production.
      secretValues: [SECRET_VALUE],
      run: async () => ({
        code: 1,
        stdout: '',
        stderr: `WARNING resolved config:\n  hf_token: ${SECRET_VALUE}\n  auth: Bearer ${SECRET_VALUE}\n`
          + 'torch.OutOfMemoryError: CUDA out of memory. Tried to allocate 46.00 MiB.\n',
      }),
    })
    await (ctx2 as any).axolotlRunner.runNext()
    const rec = JSON.parse((await store2.get('jobs/train-20261125-run-0001.json'))!)
    expect(JSON.stringify(rec), 'a credential value reached the job record through the stderr tail')
      .not.toContain(SECRET_VALUE)
    // And the diagnosis survives: a scrubbed log must still say what failed.
    expect(rec.error.message).toMatch(/OutOfMemoryError/)
    expect(String(rec.history.at(-1).detail)).toContain('hf_token: [redacted]')
  })

  it('redaction leaves a non-secret log byte-identical (no silent rewriting)', async () => {
    const { redactSecrets } = await import('../src/lib/secret-scan.js')
    const plain = 'INFO dataset rows: 4\ntorch.OutOfMemoryError: CUDA out of memory\n'
    expect(redactSecrets(plain, ['some-long-secret-value-123456'])).toBe(plain)
    // A short value is not a scan target (same threshold as scanForSecrets): redacting `token: 1`
    // would mangle ordinary configuration without protecting anything.
    expect(redactSecrets('token: 1', ['1'])).toBe('token: 1')
  })

  it('worker exec flags never displace the container name (#288)', async () => {
    /**
     * The `docker exec` argument list carried a conditional `PATH` spread and then inserted the HF token
     * pair at a fixed index. When `workerPath` was set, `-e HF_TOKEN` landed between `-e` and `PATH=…`,
     * so docker read a later token as the container name and a live training job failed with
     * `Error response from daemon: No such container: HF_TOKEN`. Both shapes must produce an argv where
     * the container name is the first non-flag token after `exec`.
     */
    const { workerEnvFlags } = await import('../src/plugins/axolotl-runner.js')
    process.env.SAIP_HF_TOKEN = 'hf_probe_value_never_in_argv'
    try {
      for (const wp of [undefined, '/opt/conda/bin']) {
        const flags = workerEnvFlags(wp)
        expect(flags.length % 2, 'env flags must be -e/VALUE pairs').toBe(0)
        for (let i = 0; i < flags.length; i += 2) {
          expect(flags[i], `flag slot ${i} must be -e`).toBe('-e')
          expect(flags[i + 1], `value slot ${i + 1} must be NAME or NAME=VALUE`).toMatch(/^[A-Z_][A-Z0-9_]*(=.*)?$/)
        }
        // The token is forwarded BY NAME; its value must never appear in the constructed argv (#244).
        expect(flags.join(' ')).not.toContain('hf_probe_value_never_in_argv')
        expect(flags).toContain('-e')
        expect(flags.some((f) => f === 'HF_TOKEN')).toBe(true)
        if (wp) expect(flags).toContain(`PATH=${wp}`)
      }
    } finally {
      delete process.env.SAIP_HF_TOKEN
    }
  })

  it('the OOM remedy is documented where an operator will look for it (#258)', () => {
    /**
     * The code is worth little if the only place it says "stop the serving engine" is the exception
     * message. §P's single-card time-sharing makes OOM the *normal* failure on a 3080 laptop, so the tier
     * reference page has to name the code and the remedy; this assertion is what keeps that cross-reference
     * from rotting back into prose-only documentation.
     */
    const read = (f: string): string => readFileSync(join(import.meta.dirname, '..', '..', f), 'utf8')
    const api = read('docs/src/content/docs/reference/api-training.mdx')
    const hw = read('docs/src/content/docs/reference/hardware-profiles.mdx')
    expect(api).toContain('training_oom')
    expect(api).toContain('training_failed')
    expect(hw, 'the hardware tier page must cross-reference the OOM code and its remedy').toContain('training_oom')
    expect(hw).toMatch(/saip sleep/)
  })

  it('redaction catches the shapes a worker actually prints', async () => {
    const { redactSecrets } = await import('../src/lib/secret-scan.js')
    const V = 'AKIAR2DEMOACCESSKEYID'
    for (const c of [
      `aws_access_key_id: ${V}`,
      `Authorization: Bearer ${V}`,
      `  hf_token = ${V}`,
      `unrelated line before\nsecret_access_key=${V}\nafter`,
      // A bare value with no key= prefix at all: echoed tokens appear in tracebacks this way.
      `request failed with credential ${V}`,
    ]) {
      const out = redactSecrets(c, [V])
      expect(out, `pattern not redacted: ${c}`).not.toContain(V)
      expect(out).toContain('[redacted]')
    }
  })
})

/**
 * #345 — the runner must not start work the card cannot hold.
 *
 * The platform already answers "is there room?": `shared/src/profiles.ts` exports `GpuProbe`,
 * `NvidiaSmiProbe`, `FakeGpuProbe` and an `insufficient_free_vram` code — consulted by `saip status` and
 * `saip profiles`, never by `training/src` (grep for `GpuProbe` there returns nothing). So a `weighted_kto`
 * job needing the measured 14,603 MiB peak (#331) is claimed while a serving engine holds 14,354 MiB of a
 * 16,384 MiB card and dies ~10 minutes later as `failed`. **Declining to start is not failing**, and today
 * the record cannot tell them apart.
 */
describe('the claim is gated on free VRAM (#345)', () => {
  const card = (freeGiB: number) => ({ probe: async () => ({ name: 'RTX 3080 Laptop GPU', total_gib: 16, free_gib: freeGiB, compute_cap: '8.6' }) })
  const neverRun = async (): Promise<{ code: number; stdout: string; stderr: string }> => {
    throw new Error('the worker was exec-ed for a job the gate should have deferred')
  }
  // Self-contained construction: `runner()` in the lifecycle block is scoped inside that describe, and
  // reaching for it from here would be another invented fixture — the pattern this file keeps catching.
  const make = async (extra: Record<string, unknown>, run = neverRun) => {
    const { seededStore } = await import('./helpers/corpus.js')
    const storage = await seededStore()
    const { JobStore } = await import('../src/lib/job-store.js')
    const store = new JobStore(storage)
    const at = new Date().toISOString()
    const job = { id: `train-20261205-gate${Math.floor(Math.random() * 1e6)}`, adapter: 'coding',
      strategy: 'corrective_sft', caller: 'loop', status: 'queued', created_at: at, updated_at: at,
      params: {}, inherited: {}, data_scopes: ['sessions', 'feedback'],
      history: [{ status: 'queued', at }] } as never
    await store.create(job)
    const ctx = new Context()
    await ctx.plugin(AxolotlRunnerService, {
      storage, adapters, config: profileConfig, dataDir: mkdtempSync(join(tmpdir(), 'saip-gate-')),
      outputDir: mkdtempSync(join(tmpdir(), 'saip-gate-out-')), run, ...extra,
    })
    return { runner: (ctx as any).axolotlRunner, store, job }
  }

  it('defers rather than executing when the card is too full, and never touches the worker', async () => {
    const { runner, store, job } = await make({ gpu: card(1.5) })
    const res = await runner.runNext()
    expect(res, 'a job was executed although the card could not hold it').toBeUndefined()
    const after = await store.get(job.id)
    expect(after?.status, `declining was recorded as ${after?.status}; a deferral is not a failure`).toBe('queued')
    expect(JSON.stringify(after?.history ?? []), 'the deferral carried no reason').toMatch(/insufficient_free_vram|deferred/)
  })

  it('claims normally when there is room', async () => {
    let executed = false
    const { runner, job } = await make({ gpu: card(14.5) }, async () => { executed = true; return { code: 1, stdout: '', stderr: 'stubbed' } })
    const res = await runner.runNext()
    expect(res?.jobId, 'a feasible job was refused').toBe(job.id)
    expect(executed, 'the worker was never asked to train a feasible job').toBe(true)
  })

  it('records the budget it applied, so the artifact explains the decision (#196b)', async () => {
    const { runner, store, job } = await make({ gpu: card(6), minFreeMiB: 12_000 })
    await runner.runNext()
    const detail = JSON.stringify((await store.get(job.id))?.history ?? [])
    expect(detail).toMatch(/12[ ,_]?000/)
    expect(detail, 'the observed free memory was not recorded alongside the requirement').toMatch(/free/i)
  })

  /**
   * #362 box 3: strategy priority must not become a head-of-line block. A KTO job that the gate defers
   * (its adapter declares a higher floor than the card can meet) sits at rank 0 forever if the tick ends
   * at the first deferral — every corrective job behind it starves while the card has room for them.
   * The runner must keep asking, excluding what it declined this tick.
   */
  it('a deferred KTO job does not block a claimable corrective job behind it (#362)', async () => {
    const { seededStore } = await import('./helpers/corpus.js')
    const storage = await seededStore()
    const { JobStore } = await import('../src/lib/job-store.js')
    const store = new JobStore(storage)
    const at = (sec: number) => new Date(Date.UTC(2026, 11, 5, 0, 0, sec)).toISOString()
    const mk = (id: string, adapter: string, strategy: string, created: string) => ({
      id, adapter, strategy, caller: 'loop', status: 'queued', created_at: created, updated_at: created,
      params: {}, inherited: {}, data_scopes: ['sessions', 'feedback'],
      history: [{ status: 'queued', at: created }],
    } as never)
    // KTO created FIRST and ranked first (#362); its adapter floor (14,000) exceeds the card's free
    // 12.9 GiB ≈ 13,210 MiB, while the corrective job's default floor (12,000) does not.
    await store.create(mk('kto-first', 'preference', 'weighted_kto', at(0)))
    await store.create(mk('corrective-second', 'coding', 'corrective_sft', at(1)))
    let executed = false
    const ctx = new Context()
    await ctx.plugin(AxolotlRunnerService, {
      storage,
      adapters: [
        { name: 'preference', scope: 'global', trainable: true, base: 'Qwen/Qwen3.5-4B', training: { strategy: 'weighted_kto', data_scopes: ['sessions', 'feedback'], params: { min_free_mib: 14_000 } } },
        { name: 'coding', scope: 'global', trainable: true, base: 'Qwen/Qwen3.5-4B', training: { strategy: 'corrective_sft', data_scopes: ['sessions', 'feedback'] } },
      ],
      config: profileConfig, dataDir: mkdtempSync(join(tmpdir(), 'saip-g362-')),
      outputDir: mkdtempSync(join(tmpdir(), 'saip-g362o-')),
      gpu: { probe: async () => ({ name: 'RTX 3080 Laptop GPU', total_gib: 16, free_gib: 12.9 }) },
      run: async () => { executed = true; return { code: 1, stdout: '', stderr: 'claim proof — stop here' } },
    })
    const r = (ctx as any).axolotlRunner
    const res = await r.runNext()
    expect(res?.jobId, 'the deferred KTO job blocked the claimable corrective job behind it').toBe('corrective-second')
    expect(executed, 'the worker was never asked to run the claimable job').toBe(true)
    const ktoAfter = await store.get('kto-first')
    expect(ktoAfter?.status, 'a deferral must leave the KTO job queued, not failed').toBe('queued')
    expect(JSON.stringify(ktoAfter?.history ?? []), 'the deferral reason was not recorded').toMatch(/insufficient_free_vram/)
  })

  it('the composition root supplies a real probe (AGENTS.md: default production construction)', async () => {
    const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
    expect(src.includes('NvidiaSmiProbe'), 'training/src/index.ts wires no real probe').toBe(true)
  })

  it('proceeds when the card cannot be read, recording that it was blind (#345)', async () => {
    // A gate that defers whenever `nvidia-smi` is missing would permanently stall every deployment without a
    // GPU — which is exactly what my first cut did, caught by the default-composition test in CI-shaped
    // conditions. The gate refuses only what it can prove will not fit.
    let ran = false
    const { runner, store, job } = await make(
      { gpu: { probe: async () => { throw new Error('nvidia-smi: command not found') } } },
      async () => { ran = true; return { code: 1, stdout: '', stderr: 'stubbed' } },
    )
    await runner.runNext()
    expect(ran, 'an unreadable card blocked the job entirely').toBe(true)
    // The blind case must NOT appear in the lifecycle history (an observation is not a state change), so the
    // job shows the ordinary queued → running → … sequence like any other.
    const after = await store.get(job.id)
    expect((after?.history ?? []).map((h: any) => h.status).join('>'),
      'an unreadable card polluted the state-change history with an extra queued entry')
      .not.toMatch(/^queued>queued/)
  })

  it('a repeated deferral does not bloat the job record', async () => {
    // Live evidence: with a 4 s claim interval the first cut appended an identical history entry every tick —
    // 12 entries in 45 s, ~7,000 over an eight-hour sleep cycle. The condition must be recorded, not counted
    // up forever.
    const { runner, store, job } = await make({ gpu: card(1.5) })
    await runner.runNext(); await runner.runNext(); await runner.runNext()
    const after = await store.get(job.id)
    const deferrals = (after?.history ?? []).filter((h: any) => String(h.detail ?? '').includes('deferred:'))
    expect(deferrals.length, `${deferrals.length} identical deferral entries were written`).toBe(1)
    expect(after?.status).toBe('queued')
  })

  it('the gate is consulted on every attempt, not cached across ticks', async () => {
    let probes = 0
    const { runner } = await make({ gpu: { probe: async () => { probes += 1; return { name: 'x', total_gib: 16, free_gib: 1, compute_cap: '8.6' } } } })
    await runner.runNext(); await runner.runNext(); await runner.runNext()
    expect(probes, 'the probe was skipped, so the gate is not consulted').toBe(3)
  })
})


/**
 * #297 — `profiles.<tier>.training` is validated but never applied: a real job
 * (train-20261203-mx7hwonm-xlci) emitted an axolotl.yaml with NO precision, NO optimizer, and a
 * sequence_len that came from `training.methods`, while the tier declared all three. The decision this
 * implements (the issue's box 1, option A): the tier block becomes the LOWEST precedence layer of
 * training defaults — tier < top-level `training:` < `training.methods.<strategy>` < adapter
 * `training.params` < job `params` — resolved once, at the composition root, into the same config
 * object the generator already reads (no second copy, #230). Profile selection uses the top-level
 * `profile:` key that the config schema already parses, or `SAIP_PROFILE`; with neither, the tier
 * blocks are inert and a warning says so — the #230 failure mode must not return silently.
 */
describe('tier training defaults reach the emitted config (#297)', () => {
  const tiered = (over: Record<string, unknown> = {}) => ({
    profile: 'full-loop-12gb',
    profiles: {
      'full-loop-12gb': { training: { sequence_len: 2048, optimizer: 'adamw_bnb_8bit', precision: 'bf16', gradient_checkpointing: true } },
    },
    training: {
      precision: '4bit', // top-level host choice must BEAT the tier's bf16
      methods: { corrective_sft: { sequence_len: 4096 } }, // method must BEAT the tier's 2048
    },
    adapter: { default_rank: 16 },
    ...over,
  })

  it('merges the selected tier UNDER the top-level training block, excluding tier methods', async () => {
    const { applyTierTrainingDefaults } = await import('../src/lib/axolotl-config.js')
    const merged: any = applyTierTrainingDefaults(tiered() as never, {})
    expect(merged.training.precision, 'top-level precision must win over the tier').toBe('4bit')
    expect(merged.training.optimizer, 'the tier optimizer never arrived').toBe('adamw_bnb_8bit')
    expect(merged.training.gradient_checkpointing).toBe(true)
    expect(merged.training.methods?.corrective_sft?.sequence_len, 'methods must survive the merge').toBe(4096)
    // tier-declared methods are NOT merged (documented scope: flat TrainingArgs keys only)
    const withTierMethods: any = applyTierTrainingDefaults(tiered({
      profiles: { 'full-loop-12gb': { training: { optimizer: 'x', methods: { corrective_sft: { sequence_len: 1 } } } } },
    }) as never, {})
    expect(withTierMethods.training.methods?.corrective_sft?.sequence_len).toBe(4096)
  })

  it('selects via SAIP_PROFILE over the file key, throws on an undeclared profile, warns when none selected', async () => {
    const { applyTierTrainingDefaults } = await import('../src/lib/axolotl-config.js')
    const envd: any = applyTierTrainingDefaults(tiered({ profile: 'nope-not-declared' }) as never, { SAIP_PROFILE: 'full-loop-12gb' })
    expect(envd.training.optimizer, 'SAIP_PROFILE did not select the tier').toBe('adamw_bnb_8bit')
    expect(() => applyTierTrainingDefaults(tiered({ profile: 'nope-not-declared' }) as never, {}),
      'an undeclared profile must fail loudly, not silently train with different defaults').toThrow(/not declared/)
    const warns: string[] = []
    const origWarn = process.stderr.write.bind(process.stderr)
    ;(process.stderr as any).write = (c: string) => { warns.push(String(c)); return true }
    try {
      const none: any = applyTierTrainingDefaults(tiered({ profile: undefined }) as never, {})
      expect(none.training.optimizer, 'an unselected tier must stay inert').toBeUndefined()
      expect(warns.join(''), 'inert tier blocks must warn, per the #230 lesson').toMatch(/SAIP_PROFILE|profile/)
    } finally { (process.stderr as any).write = origWarn }
  })

  it('selects a tier through serviceProfiles/serviceProfile and the service-profile environment name', async () => {
    const { applyTierTrainingDefaults } = await import('../src/lib/axolotl-config.js')
    const modern = {
      serviceProfile: 'full-loop-12gb',
      serviceProfiles: {
        'full-loop-12gb': { training: { sequence_len: 2048, optimizer: 'adamw_bnb_8bit', precision: 'bf16', gradient_checkpointing: true } },
      },
      training: {
        precision: '4bit',
        methods: { corrective_sft: { sequence_len: 4096 } },
      },
      adapter: { default_rank: 16 },
    }
    const merged: any = applyTierTrainingDefaults(modern as never, {})
    expect(merged.training.optimizer, 'serviceProfile did not select the tier').toBe('adamw_bnb_8bit')
    expect(merged.training.precision, 'top-level precision must still win').toBe('4bit')

    const envd: any = applyTierTrainingDefaults({ ...modern, serviceProfile: undefined } as never, { SAIP_SERVICE_PROFILE: 'full-loop-12gb' })
    expect(envd.training.optimizer, 'SAIP_SERVICE_PROFILE did not select the tier').toBe('adamw_bnb_8bit')
  })

  it('the MIRRORED axolotl.yaml of a job under a selected tier carries the tier keys', async () => {
    const { applyTierTrainingDefaults } = await import('../src/lib/axolotl-config.js')
    const { seededStore } = await import('./helpers/corpus.js')
    const storage = await seededStore()
    const { JobStore } = await import('../src/lib/job-store.js')
    const store = new JobStore(storage)
    const at = new Date().toISOString()
    const jobId = 'train-20261205-tier297'
    await store.create({ id: jobId, adapter: 'coding', strategy: 'corrective_sft', caller: 'loop',
      status: 'queued', created_at: at, updated_at: at, params: {}, inherited: {},
      data_scopes: ['sessions', 'feedback'], history: [{ status: 'queued', at }] } as never)
    const outDir = mkdtempSync(join(tmpdir(), 'saip-297-'))
    const ctx = new Context()
    await ctx.plugin(AxolotlRunnerService, {
      storage, adapters,
      config: applyTierTrainingDefaults(tiered() as never, {}),
      dataDir: mkdtempSync(join(tmpdir(), 'saip-297d-')), outputDir: outDir,
      run: async () => {
        const dir = join(outDir, jobId)
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'adapter_config.json'), '{}')
        writeFileSync(join(dir, 'adapter_model.safetensors'), 'bytes')
        return { code: 0, stdout: 'done', stderr: '' }
      },
    })
    const res = await (ctx as any).axolotlRunner.runNext()
    expect(res?.jobId, `the job never ran: ${JSON.stringify(res)}`).toBe(jobId)
    const yaml = await storage.get(`jobs/${jobId}/axolotl.yaml`)
    expect(yaml, 'no mirrored config was written').toBeTruthy()
    // The issue's measured absences, now present — read from the artifact, not from code shape:
    expect(yaml).toContain('optimizer: adamw_bnb_8bit')     // tier — ABSENT before #297
    // 4bit (top-level) beats the tier's bf16. The discriminator is load_in_4bit: `bf16: true` alone
    // cannot distinguish, because QLoRA deliberately emits bf16: true as the COMPUTE dtype alongside
    // load_in_4bit (axolotl-config.ts:300) — my first draft asserted not.toContain('bf16: true') and
    // was wrong about the generator, not the other way round.
    expect(yaml).toContain('load_in_4bit: true')
    expect(yaml).toContain('bf16: true')
    expect(yaml).toContain('sequence_len: 4096')             // method beats tier, per documented chain
    expect(yaml).toContain('gradient_checkpointing: true')   // tier value, uncontested
  })

  it('the composition root resolves tier defaults exactly once (textual)', async () => {
    const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
    expect(src.includes('applyTierTrainingDefaults'), 'index.ts never resolves the tier block').toBe(true)
  })
})
