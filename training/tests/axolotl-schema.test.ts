/**
 * The generated Axolotl config must only contain keys Axolotl declares (#230).
 *
 * Why this exists rather than one more paragraph of prose in the README: three keys shipped that the
 * trainer silently ignores — `r` and `target_modules` (Axolotl's fields are `lora_r` and
 * `lora_target_modules`) and `hf_token_env` (read by nothing anywhere). Two of them produced
 * `NoMatchingPeftModuleError` roughly thirty seconds after a real model had loaded. A key that is valid
 * YAML but undeclared fails no build, no lint, and no existing test: it is a configuration value that
 * quietly does nothing, and in this pipeline that meant a LoRA that adapted nothing.
 *
 * The fixture is a snapshot of `AxolotlInputConfig.model_fields` captured from inside the training image
 * (`pnpm --filter @saip/training dump-worker-schema`), so the check compares our output against the
 * consumer's real schema while staying hermetic in CI. The fixture's provenance block is asserted too —
 * a field list whose source is unknown cannot be reviewed, and a truncated capture would make the guard
 * pass on almost nothing.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildAxolotlConfig } from '../src/lib/axolotl-config.js'
import type { LearningJobRecord } from '@saip/shared'

const fixture = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', 'fixtures', 'axolotl-config-fields.json'), 'utf8'),
) as {
  captured_at: string; image: string; axolotl: string; transformers: string
  field_count: number; fields: string[]
}

const job = (over: Partial<LearningJobRecord> = {}): LearningJobRecord => ({
  id: 'train-20261128-schema-0001', caller: 'adrian', adapter: 'coding', strategy: 'corrective_sft',
  data_scopes: ['sessions', 'feedback'], params: {}, inherited: { strategy: true, data_scopes: true },
  status: 'queued', history: [], created_at: '2026-11-28T00:00:00Z', updated_at: '2026-11-28T00:00:00Z',
  ...over,
})

const adapters = [{ name: 'coding', base: 'Qwen/Qwen3.5-4B', training: { strategy: 'corrective_sft', data_scopes: ['sessions'] } }]
const buckets = [{ key: 'jobs/j/dataset/corrective_sft.strong.jsonl', sha256: 'a', records: 2, weight: 1, role: 'target' as const }]

/**
 * Top-level config keys only.
 *
 * Sub-keys of `datasets:` (`path`, `type`, `weight`) are excluded deliberately: they belong to Axolotl's
 * dataset-entry schema (`AxolotlDatasetEntry`), not to the top-level config the fixture snapshots, and
 * validating them against the wrong schema is how a guard starts failing on correct output — which, in
 * practice, is how guards get deleted. The dataset entry keys are asserted by name in the runner suite.
 */
function emittedKeys(yaml: string): string[] {
  return [...new Set(
    yaml.split('\n')
      .filter((l) => /^[a-z_][a-z0-9_]*:/.test(l))
      .map((l) => l.split(':')[0]),
  )]
}

describe('the generated config speaks Axolotl\'s schema', () => {
  it('the fixture is a real capture, not a stub', () => {
    expect(fixture.fields.length).toBeGreaterThan(100)
    expect(fixture.field_count).toBe(fixture.fields.length)
    // Provenance, because an unsourced field list is unfalsifiable.
    expect(fixture.image).toMatch(/axolotl/)
    expect(fixture.axolotl).toMatch(/^\d/)
    expect(fixture.transformers).toMatch(/^\d/)
    expect(fixture.captured_at).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    // The keys this pipeline depends on must be present in the snapshot, or the snapshot is wrong.
    for (const k of ['base_model', 'datasets', 'learning_rate', 'lora_r', 'lora_target_modules', 'attn_implementation', 'sequence_len', 'output_dir', 'num_epochs']) {
      expect(fixture.fields, `fixture missing ${k}`).toContain(k)
    }
  })

  it('every emitted key is declared by the trainer', () => {
    const yaml = buildAxolotlConfig({
      job: job({ params: { num_epochs: 2 } }),
      adapter: { ...adapters[0], training: { ...adapters[0].training, params: { warmup_ratio: 0.1 } } },
      config: { training: { sequence_len: 4096, precision: 'bf16' }, adapter: { default_rank: 16, default_alpha: 32, target_modules: ['q_proj'] } },
      dataDir: '/app/data',
      datasets: buckets,
    })
    const unknown = emittedKeys(yaml).filter((k) => !fixture.fields.includes(k))
    expect(unknown, `Axolotl ignores these keys: ${unknown.join(', ')}`).toEqual([])
  })

  it('the datasets entries carry the keys the trainer expects', () => {
    // The excluded-by-design case above, checked where it does apply.
    const yaml = buildAxolotlConfig({ job: job(), adapter: adapters[0], config: {}, dataDir: '/app/data', datasets: buckets })
    expect(yaml).toMatch(/- path: /)
    expect(yaml).toMatch(/type: alpaca/)
    expect(yaml).toMatch(/weight: /)
  })

  it('names the keys the old generator got wrong, so they cannot come back', () => {
    const yaml = buildAxolotlConfig({
      job: job(), adapter: adapters[0],
      config: { adapter: { default_rank: 16, target_modules: ['q_proj'] } },
      dataDir: '/app/data', datasets: buckets,
    })
    const keys = emittedKeys(yaml)
    expect(keys).toContain('lora_r')
    expect(keys).toContain('lora_target_modules')
    expect(keys).not.toContain('r')
    expect(keys).not.toContain('target_modules')
    expect(keys).not.toContain('hf_token_env')
  })

  it('translates the documented `epochs` into the trainer\'s `num_epochs`', () => {
    // `epochs` is what api-training.mdx and the tutorial document; Axolotl declares only `num_epochs`.
    // Without the alias every tutorial run silently trained at the upstream default epoch count.
    const aliased = buildAxolotlConfig({ job: job({ params: { epochs: 5 } }), adapter: adapters[0], config: {}, dataDir: '/app/data', datasets: buckets })
    expect(aliased).toMatch(/^num_epochs: 5$/m)
    expect(aliased).not.toMatch(/^epochs:/m)
    // The trainer's own name still works, and an undeclared name still fails.
    const direct = buildAxolotlConfig({ job: job({ params: { num_epochs: 7 } }), adapter: adapters[0], config: {}, dataDir: '/app/data', datasets: buckets })
    expect(direct).toMatch(/^num_epochs: 7$/m)
    expect(() => buildAxolotlConfig({ job: job({ params: { epoch_count: 3 } }), adapter: adapters[0], config: {}, dataDir: '/app/data', datasets: buckets })).toThrow(/epoch_count/)
  })

  it('rejects a job param that Axolotl does not declare, instead of writing a silent no-op', () => {
    // Today `params` are spread into the config unchecked: a typo (`lora_rank`) produces a config that
    // trains with the default rank and no indication anything was ignored. The most expensive kind of
    // failure — the run completes and the number is about a different experiment than the one recorded.
    expect(() => buildAxolotlConfig({
      job: job({ params: { lora_rank: 32 } }), adapter: adapters[0], config: {}, dataDir: '/app/data', datasets: buckets,
    })).toThrow(/lora_rank/)
  })

  it('accepts the KTO improved-response strategy knob without emitting it to Axolotl', () => {
    const kto = {
      name: 'engineer-preference', base: 'Qwen/Qwen3.5-4B',
      training: { strategy: 'weighted_kto', data_scopes: ['sessions', 'feedback'], params: { include_improved_response: true } },
    }
    const yaml = buildAxolotlConfig({
      job: job({ adapter: 'engineer-preference', strategy: 'weighted_kto', params: { include_improved_response: true } }),
      adapter: kto, config: {}, dataDir: '/app/data',
      datasets: [{ key: 'jobs/j/dataset/preference.jsonl', sha256: 'a', records: 2, weight: 1, role: 'target' }],
    })
    expect(yaml).not.toMatch(/include_improved_response/)
  })
})

/**
 * QLoRA: a profile must be able to declare 4-bit, and the emitted keys must be ones Axolotl reads (#294).
 *
 * Why this is a schema question and not a flag question. The first durable run with **real tool traffic**
 * (27 weighted pairs, not a 1-record fixture) died inside training:
 *
 *   torch.OutOfMemoryError: GPU 0 has 15.58 GiB total, 964.81 MiB free … this process has 10.82 GiB in use
 *
 * with the engine already stopped — so it is not the time-share race. bf16 loads the 4.56B base as ~9.1 GiB
 * of weights; 4-bit loads ~2.5 GiB. QLoRA is not a preference on a 16 GB card, it is what makes training on
 * real experience possible.
 *
 * And the names matter: `bnb_4bit_quant_type` etc. are **not** top-level config keys in the regenerated
 * 418-field capture (0.21.2.dev0) — only `load_in_4bit`, `quantization` and `bnb_config_kwargs` are. My
 * first reading of the image's source suggested otherwise, and had I emitted them flat the generator's
 * `unknown_field` guard would have thrown, which is exactly the outcome this file exists to guarantee.
 */
describe('precision: 4bit (QLoRA) (#294)', () => {
  const cfg = () => buildAxolotlConfig({
    job: job({}),
    adapter: adapters[0],
    config: { training: { sequence_len: 2048, precision: '4bit' }, adapter: { default_rank: 16, default_alpha: 32 } },
    dataDir: '/app/data',
    datasets: buckets,
  })

  it('loads the base 4-bit through keys the trainer declares', () => {
    const yaml = cfg()
    expect(yaml).toMatch(/load_in_4bit:\s*true/)
    expect(yaml).toMatch(/adapter:\s*qlora/)
    // Computed dtype stays bfloat16 so numerics survive the quantized load.
    expect(yaml).toMatch(/bnb_config_kwargs/)
    expect(yaml).toMatch(/bnb_4bit_quant_type:\s*'?nf4'?/)
    expect(yaml).toMatch(/bnb_4bit_compute_dtype:\s*'?bfloat16'?/)
    const unknown = emittedKeys(yaml).filter((k) => !fixture.fields.includes(k))
    expect(unknown, `Axolotl would ignore these: ${unknown.join(', ')}`).toEqual([])
  })

  it('does not flatten bnb_4bit_* to the top level', () => {
    /**
     * The names exist in axolotl's source but not in its config schema, so top-level placement is the
     * #230 class of bug: the file looks right, the trainer ignores it, and the run is bf16 wearing a QLoRA
     * label. Asserting absence is the point — presence inside `bnb_config_kwargs` is checked above.
     */
    const flat = emittedKeys(cfg()).filter((k) => k.startsWith('bnb_4bit'))
    expect(flat, `bnb_4bit_* must be nested under bnb_config_kwargs, not emitted as: ${flat.join(', ')}`).toEqual([])
  })

  it('does not emit quantization: a PTQConfig model, not a string', () => {
    /**
     * Live failure, recorded so it stays a test: emitting `quantization: bitsandbytes` made the job die in
     * pydantic — this axolotl's `quantization` field is a PTQConfig (torchao fake-quant), and QLoRA is
     * selected by `adapter: qlora` + `load_in_4bit` instead.
     */
    expect(cfg()).not.toMatch(/^quantization:/m)
  })

  it('still requests bf16 compute alongside the 4-bit weights', () => {
    expect(cfg()).toMatch(/bf16:\s*true/)
  })

  it('keeps bf16 profiles untouched by the new branch', () => {
    const yaml = buildAxolotlConfig({
      job: job({}),
      adapter: adapters[0],
      config: { training: { sequence_len: 2048, precision: 'bf16' }, adapter: { default_rank: 16, default_alpha: 32 } },
      dataDir: '/app/data',
      datasets: buckets,
    })
    expect(yaml).not.toMatch(/load_in_4bit/)
    expect(yaml).not.toMatch(/bnb_config_kwargs/)
  })
})
