/**
 * Axolotl config materialization (#197b, design record §3 P4).
 *
 * The merge order is the contract, and it is deliberately boring:
 *
 *   active service profile `training:`  →  registry `adapter:` defaults  →  the leaf's `base`
 *   checkpoint  →  the job's own `params`
 *
 * so a per-job experiment can move one knob without editing a file, and the profile tier — which is
 * the measured hardware contract from #53 — remains the floor. Paths point at the **volume mirror**,
 * not at storage keys, because the process that reads this file is the container on the other side of
 * that mount.
 *
 * The Hugging Face token is referenced **by name** and injected into the worker's environment at
 * execution time. It never appears in these bytes: the config is stored under `jobs/` in the same
 * bucket as the dataset, and a secret written here would be replicated to cloud storage by design
 * rather than by accident.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { stringify } from 'yaml'
import { readServiceProfileConfig, type AdapterDefinition, type LearningJobRecord, type StorageProvider } from '@saip/shared'
import { containerOutputPath, containerPath, hostPath, jobRelPath } from './workspace.js'
import { findSecretParam } from './job-store.js'
import { AXOLOTL_FIELDS, AXOLOTL_SCHEMA } from './axolotl-fields.js'
import type { DatasetFile } from './dataset-export.js'

export interface AxolotlConfigInput {
  job: LearningJobRecord
  /** The resolved leaf adapter; `base` is what Axolotl trains against. */
  /** `training` is read for `params` (the adapter-level defaults between profile and job params). */
  adapter: Pick<AdapterDefinition, 'name' | 'base'> & Partial<Pick<AdapterDefinition, 'training'>>
  /** The relevant halves of the loaded saip.yaml (profile-resolved training block + adapter block). */
  config: {
    training?: Record<string, unknown>
    adapter?: { default_rank?: number; default_alpha?: number; target_modules?: string[] }
  }
  /** Directory the worker sees as /app/data. Defaults to the mount in training/docker-compose.yml. */
  dataDir?: string
  /**
   * Trained dataset files from `exportDataset`, in bucket order. Required: Axolotl's validator
   * rejects a config with no `datasets` entry, and weights whole datasets rather than rows — which is
   * why the export partitions by reward magnitude instead of writing a single file.
   */
  datasets: DatasetFile[]
  /** Container path of a staged parent adapter; emitted as `lora_model_dir` for a warm-start job. */
  warmStartLoraDir?: string
  /** Validation-split datasets; emitted as Axolotl `test_datasets` for evaluated checkpoint selection. */
  validationDatasets?: DatasetFile[]
}

export class AxolotlConfigError extends Error {
  constructor(message: string, readonly code: string) {
    super(message)
    this.name = 'AxolotlConfigError'
  }
}

/** Relative path of the dataset inside the job workspace — the same layout exportDataset writes. */
export function datasetPathInWorkspace(jobId: string, strategy: string): string {
  return `${jobRelPath(jobId)}/dataset/${strategy}.jsonl`
}

/** Conventional LoRA learning rate; overridable at profile, adapter or job level. */
export const DEFAULT_LEARNING_RATE = 0.0002

/**
 * SAIP's public param vocabulary → Axolotl's field names.
 *
 * `epochs` is what the Learning API reference, the adapter-definitions page and the training tutorial
 * all document, and it is not an Axolotl field: the trainer declares `num_epochs` and ignores anything
 * else. Translating here keeps the documented interface honest instead of quietly dropping the operator's
 * intent; renaming the public surface would have meant rewriting user-facing docs to describe a
 * third party's spelling.
 *
 * The trainer's own names always pass through unaliased — `num_epochs` in a job param is valid, and the
 * test below pins which form produced which line.
 */
export const PARAM_ALIASES: Readonly<Record<string, string>> = {
  epochs: 'num_epochs',
}

/**
 * Reject a key the trainer would silently drop.
 *
 * The error names the entrance it came from, because the fix differs: a job param is a one-off
 * experiment typo, an adapter param is committed configuration affecting every job for that adapter.
 */
/**
 * Names this platform consumes itself, and therefore must not be rejected as unknown Axolotl fields
 * (#322, found by the first live knowledge run).
 *
 * `chunk_chars` sets the row size for `knowledge_embedding` pretraining rows
 * (`training/src/plugins/strategy-knowledge-embedding.ts`). It is deliberately NOT an Axolotl field, so
 * putting it in `adapters[].training.params` — the natural place for a per-adapter training knob, and where
 * `saip.yaml` documents it — tripped the `unknown_field` guard. The guard is correct in principle (a typo'd
 * trainer field must not be silently ignored, #230) and simply needed to know which names are ours.
 *
 * Additions here must be read by some SAIP code path AND excluded from the emitted config; a name in this
 * set that nothing reads is the exact defect the guard exists to catch.
 */
const SAIP_STRATEGY_PARAMS = new Set(['chunk_chars', 'code_weight', 'boost_docs', 'include_improved_response', 'graph_context', 'graph_table_projection', 'warm_start', 'warm_start_parent', 'replay_fraction', 'min_rows', 'min_reviews', 'validation_fraction', 'early_stopping_patience', 'graph_header_max_chars', 'max_chunks_per_document', 'min_selection_rows', 'max_selection_rows', 'focus_documents', 'focus_chunks', 'replay_focus_chunks', 'raw_only', 'cloze_count', 'abstention_augment', 'refusal_count', 'reference_style_replay', 'reference_style_preference_replay', 'replay_weight', 'clean_text', 'clean_mix', 'training_format', 'cloze_augment', 'cloze_max_examples', 'heldout_answers', 'heldout_questions', 'evaluation_collections', 'cloze_exclude_answers', 'cloze_exclude_questions'])

function assertKnownField(key: string, origin: string): void {
  if (SAIP_STRATEGY_PARAMS.has(key)) return
  if (!AXOLOTL_FIELDS.has(key)) {
    throw new AxolotlConfigError(
      `unknown_field: ${origin} "${key}" is not a field Axolotl declares (${AXOLOTL_SCHEMA.fields.length} known, captured ${AXOLOTL_SCHEMA.capturedAt} from ${AXOLOTL_SCHEMA.image}); it would be written into the config and ignored by the trainer`,
      'config_failed',
    )
  }
}

/**
 * The effective `sequence_len` for a job, using the same precedence the config generator writes:
 * profile-wide `training` < `training.methods.<strategy>` < adapter params < job params.
 *
 * Exported so `dataset-export` can budget instruction length against the number the trainer will actually
 * use. A second, hand-copied chain is how #230 shipped a profile key nothing read, and a dataset filtered
 * against one limit while the config writes another would be exactly that bug in a new place.
 */
export function resolveSequenceLen(
  config: Record<string, any>,
  job: { strategy?: string; params?: Record<string, unknown> },
  adapter?: Record<string, any>,
): number | undefined {
  const methods = (config.training?.methods ?? {}) as Record<string, Record<string, unknown>>
  const methodBlock = methods[job.strategy ?? ''] ?? {}
  const { methods: _unused, ...trainingBase } = config.training ?? {}
  const merged = {
    ...trainingBase,
    ...methodBlock,
    ...((adapter?.training?.params ?? {}) as Record<string, unknown>),
    ...(job.params ?? {}),
  }
  const v = merged.sequence_len
  return typeof v === 'number' && v > 0 ? v : undefined
}

/**
 * #297 — resolve `profiles.<tier>.training` into the training defaults, ONCE, at the composition root.
 *
 * The decision (issue box 1, option A): the tier block is the LOWEST layer of one precedence chain —
 *
 *   tier training  <  top-level `training:`  <  `training.methods.<strategy>`  <  adapter `training.params`  <  job `params`
 *
 * — merged into the same `training` object the generator already reads, so there is no second copy
 * (#230) and no second code path. Selection: `SAIP_SERVICE_PROFILE` (or the legacy `SAIP_PROFILE`), then
 * the top-level `serviceProfile:` key (or the legacy `profile:` when it names a hardware tier); with
 * neither, tier blocks stay inert AND a warning says so — a
 * declared-but-unread key is the exact failure mode #230 existed for, and it must never return silently.
 * Tier-declared `methods` are deliberately not merged: the tier schema (shared `TrainingArgs`) is flat,
 * and per-strategy tier overrides would need their own precedence decision nobody has made.
 */
export function applyTierTrainingDefaults<T extends {
  serviceProfile?: string
  serviceProfiles?: Record<string, { training?: Record<string, unknown> } | undefined>
  profile?: string
  training?: Record<string, unknown>
}>(config: T, env: Record<string, string | undefined>): T {
  const read = readServiceProfileConfig(config as Record<string, unknown>)
  for (const warning of read.deprecations) process.stderr.write(`[saip-training] WARNING: ${warning}\n`)
  const selected = env.SAIP_SERVICE_PROFILE ?? env.SAIP_PROFILE ?? read.profile
  const tiers = read.profiles as unknown as Record<string, { training?: Record<string, unknown> } | undefined>
  if (!selected) {
    const inert = Object.entries(tiers).filter(([, t]) => t?.training && Object.keys(t.training).length > 0)
    if (inert.length) {
      process.stderr.write(`[saip-training] WARNING: serviceProfiles.{${inert.map(([n]) => n).join(', ')}} declare`
        + ' training defaults but no service profile is selected (set the top-level `serviceProfile:` key or'
        + ' SAIP_SERVICE_PROFILE; the legacy `profile:`/`SAIP_PROFILE` spellings still work);'
        + ' tier training defaults are NOT applied (#297)\n')
    }
    return config
  }
  const tier = tiers[selected]
  if (!tier) {
    throw new Error(`service profile "${selected}" is not declared under serviceProfiles: — refusing to train with`
      + ' defaults nobody chose (#297)')
  }
  const { methods: _tierMethods, ...tierTraining } = (tier.training ?? {}) as Record<string, unknown>
  if (Object.keys(tierTraining).length === 0) return config
  return { ...config, training: { ...tierTraining, ...(config.training ?? {}) } }
}

export function buildAxolotlConfig(input: AxolotlConfigInput): string {
  const { job, adapter, config, datasets: opts_datasets } = input
  void input.dataDir // retained on the input type for callers that mirror; the config never embeds it

  if (!adapter.base) {
    // Not falling back to `model.base`: that is the *serving* checkpoint, which on this platform is a
    // quantized build, and silently training a bf16 LoRA against "whatever the engine loads" is the
    // kind of assumption that produces an adapter nobody can load.
    throw new AxolotlConfigError(
      `no_base_model: adapter "${adapter.name}" declares no base checkpoint, so a training config cannot be materialized. Set adapters[].base to the bf16 checkpoint Axolotl should train against.`,
      'no_base_model',
    )
  }

  // `training.methods.<strategy>` sits between the profile-wide `training` block and the adapter's own
  // params: the profile's per-method settings describe THIS job's strategy, so they must win over the
  // generic block while still yielding to adapter/job intent. Nothing read this section before #230,
  // which is how `saip.yaml` could declare `sequence_len: 4096` for a run that used Axolotl's default.
  const methods = (config.training?.methods ?? {}) as Record<string, Record<string, unknown>>
  const methodBlock = methods[job.strategy] ?? {}
  const { methods: _alsoUnused, ...trainingBase } = config.training ?? {}
  const training = { ...trainingBase, ...methodBlock }
  const defaults = config.adapter ?? {}
  // `adapters[].training.params` are the strategy defaults for jobs targeting that adapter, so they sit
  // between the profile and an explicit job param — the same precedence the record defines.
  const adapterParams = (adapter.training?.params ?? {}) as Record<string, unknown>
  // Job params are screened at the API, but `adapters[].training.params` comes from the committed
  // config and never passes through it — so an operator adding `params: {token: …}` there would publish
  // a credential into a bucket that replication sends to cloud storage. Same rule, applied at the other
  // entrance, named so the fix is obvious.
  const adapterSecret = findSecretParam(adapterParams)
  if (adapterSecret) {
    throw new AxolotlConfigError(
      `config_failed: adapters[].training.params must not contain "${adapterSecret}" — the materialized config is mirrored into the job bucket; reference secrets by name; the worker gets its Hugging Face credential from the container environment, never from this file`,
      'config_failed',
    )
  }

  // Axolotl's schema requires exactly two fields: `base_model` (above) and `learning_rate`. Nothing in
  // saip.yaml supplied the latter, so the first real run died with `learning_rate: Field required`
  // after ~20 seconds of model loading. The default is the conventional LoRA figure and is named here
  // rather than buried in a template, so a profile that means something else says so explicitly.
  const learningRate = training.learning_rate ?? adapterParams.learning_rate ?? DEFAULT_LEARNING_RATE

  // Built as an ordered object, then serialized: field order is part of byte-determinism, and YAML
  // emitted from a spread of unknowns would make two runs of the same job differ.
  const doc0Batch = input.job.params?.micro_batch_size ?? adapterParams.micro_batch_size ?? input.job.params?.batch_size ?? adapterParams.batch_size ?? 1
  const ktoCfg = ((config as { training?: { methods?: Record<string, Record<string, unknown>> } } | undefined)
    ?.training?.methods?.weighted_kto ?? {}) as Record<string, unknown>
  // KTO needs a real per-device batch, not merely a large effective one. The exact gate is
  // `trl/trainer/kto_trainer.py:896`:
  //     if self.calculate_KL and args.per_device_train_batch_size <= 1: raise ValueError(...)
  // which axolotl fills from `batch_size`, so a KTO config must set that > 1:
  //   "Actual (not effective) batch size must be > 1. KTO will not work properly because the KL term will
  //    be equivalent to the implied reward."
  // `gradient_accumulation_steps` does NOT satisfy it (that sets the *effective* batch), and a batch of 1
  // would optimise a degenerate objective that still reports success — which is why the value is set here rather than inherited from
  // the LoRA default of 1. It is a floor, not a preference: `training.methods.weighted_kto.batch_size`
  // overrides it. VRAM cost on this card is NOT yet measured; the §D KTO run with this change is what
  // produces that number, and until then no memory claim belongs in this comment.
  const ktoMethods = (input.config as { training?: { methods?: Record<string, Record<string, unknown>> } })
    ?.training?.methods?.weighted_kto ?? {}
  const ktoBatchSize = Number(ktoMethods.batch_size ?? (input.job.strategy === 'weighted_kto' ? 2 : 1))
  const knowledgeRowCount = opts_datasets.reduce((n, d) => n + Number(d.records ?? 0), 0)
  const knowledgeMaxSteps = Math.max(1, Math.floor(
    (knowledgeRowCount
      * Number(adapterParams.num_epochs ?? training.num_epochs ?? 1))
    / (Math.max(1, Number(doc0Batch ?? 1)) * Math.max(1, Number(adapterParams.gradient_accumulation_steps ?? training.gradient_accumulation_steps ?? 1)))))
  const hasValidation = (input.validationDatasets?.length ?? 0) > 0
  const requestedEvalSteps = Number(job.params?.eval_steps ?? job.params?.validation_eval_steps)
  const evalSteps = Math.max(1, Math.floor(Number.isFinite(requestedEvalSteps) && requestedEvalSteps > 0
    ? requestedEvalSteps
    : Math.max(1, Math.floor((Number(job.params?.max_steps) || knowledgeMaxSteps) / 4))))
  const earlyStoppingPatience = Math.max(1, Math.floor(Number(job.params?.early_stopping_patience ?? 3)))

  const doc: Record<string, unknown> = {
    base_model: adapter.base,
    adapter: 'lora',
    // Entries carry the container-side path (the worker opens them) plus the bucket weight.
    // Rejected rows are deliberately absent: the export writes them to `rejected.jsonl` for provenance
    // and for a future preference strategy, and listing one here would train the model on its own
    // mistakes at full weight.
    // #322/#317: a knowledge job's files live under **`pretraining_dataset`**, not `datasets`. Proved by
    // the live run's traceback, not by the schema: `prompt_strategies/pretrain.py:61` reads
    //     text_column=cfg.pretraining_dataset[0]["text_column"] or "text"
    // so declaring `type: pretrain` inside `datasets` leaves `pretraining_dataset` None and Axolotl dies
    // with `TypeError: 'NoneType' object is not subscriptable`. The field name existed in the 418-field
    // capture, which is exactly why the capture is not a contract (#199, third time this goal).
    ...(job.strategy === 'knowledge_embedding' ? {
      // `utils/data/sft.py:252-258` calls
      //     load_dataset(pretraining_config["path"], split=…, data_files=pretraining_config["data_files"])
      // so `path` is a HF **builder name**, not a file: passing the jsonl path there produced
      //   FileNotFoundError: Couldn't find any data file at /app/data/jobs/<id>/dataset/….jsonl
      // while the file was mounted and readable — verified by `docker exec ls` in the worker, not assumed.
      // Local JSONL therefore goes as `path: json` + `data_files: <the file>`. `text_column: text` is
      // Axolotl's own default (`datasets.py:270`) but stated, so a renamed column fails loudly instead of
      // loading an empty stream.
      pretraining_dataset: opts_datasets.map((d) => ({
        path: 'json',
        data_files: containerPath(job.id, `dataset/${d.key.split('/').pop()}`),
        type: 'pretrain',
        text_column: 'text',
      })),
      // #322: Axolotl refuses an iterable pretraining dataset without a step budget —
      //   "max_steps must be set when using iterable pretraining_dataset, Trainer can't infer length and
      //    schedule optimizer/learning rate without it!"
      // The export already knows how many rows it wrote, so the number is derived from the artifact rather
      // than guessed from a config default: rows × epochs ÷ (per-device batch × gradient accumulation).
      // Flooring to 1 keeps a single-row corpus trainable instead of producing max_steps=0, which the
      // trainer would treat as "do nothing" and report as success.
      max_steps: knowledgeMaxSteps,
      ...(hasValidation ? {
        // Axolotl's pretraining collator returns None for eval; disabling concatenation gives the
        // held-out eval dataloader a real Seq2Seq collator so eval_loss can be computed.
        pretraining_sample_concatenation: false,
        // Axolotl rejects val_set_size with pretraining_dataset; evaluation must be an explicit
        // test_datasets list. The runner splits the exported rows deterministically and mounts the
        // validation file alongside the training file.
        test_datasets: (input.validationDatasets ?? []).map((d) => ({
          // SFT/test_datasets treats data_files as a Hub filename; a local validation file goes in
          // `path` so Axolotl's local loader opens it (the pretraining_dataset branch uses data_files).
          path: containerPath(job.id, `dataset/${d.key.split('/').pop()}`),
          type: 'alpaca',
        })),
        eval_strategy: 'steps',
        eval_steps: evalSteps,
        save_strategy: 'steps',
        save_steps: evalSteps,
        load_best_model_at_end: true,
        metric_for_best_model: 'eval_loss',
        greater_is_better: false,
        early_stopping_patience: earlyStoppingPatience,
        save_total_limit: Math.max(2, earlyStoppingPatience + 1),
      } : {}),
    } : {
    datasets: opts_datasets.map((d) => ({
      path: containerPath(job.id, `dataset/${d.key.split('/').pop()}`),
      // #307: a preference file declares its own type; defaulting everything to alpaca
      // would hand the trainer labelled pairs it reads as instruction data — silently wrong, and
      // exactly what `rl: kto` plus KTODataset exists to avoid.
      // Preference files declare their type; a weighted_kto job whose entries forgot to say so still
      // Dataset type is the trainer's contract, and two strategies need it stated (#307, #317).
      //
      // KTO: `type` is NOT a strategy name. `utils/data/rl.py:369-370` reads
      //     if isinstance(_type, DictDefault): _type = "user_defined.default"
      // so the transform is selected by `type` being a **mapping**, which is then re-read as the column
      // configuration (`kto/user_defined.py:6-15` raises "User-defined dataset type must be a dictionary"
      // for any string). Three spellings failed on hardware before that was understood: `kto` and
      // `kto.user_defined` both resolved to the non-existent module `…prompt_strategies.kto.kto`, and the
      // bare string `user_defined` loaded and then rejected itself. The keys are written out rather than
      // `{}` so a silent column rename upstream cannot change what our rows mean unnoticed.
      //
      // knowledge_embedding: Axolotl's continued-pretraining type is `pretrain`, whose row is one `text`
      // field. Defaulting these files to `alpaca` would feed pretraining text to the instruction formatter
      // and train the wrong objective while the manifest named the right one.
      //
      //
      // **`d.type` is deliberately ignored for `weighted_kto`** (#327): the KTO type must be a mapping, and
      // a file-level string cannot express it — an exporter that set `type: 'user_defined'` won through
      // `d.type ?? …` in production and the trainer refused the job. Everywhere else the export's own
      // declared type wins, because it is that file's statement about its own rows.
      type: (job.strategy === 'weighted_kto'
        ? { field_prompt: 'prompt', field_completion: 'completion', field_label: 'label' }
        : job.strategy === 'knowledge_embedding' ? 'pretrain' : 'alpaca'),
      weight: d.weight,
    })),
    }),
    // The adapter-output volume, not the job workspace: the runner harvests host
    // <SAIP_ADAPTER_OUTPUT_DIR>/<jobId>, so writing inside /app/data produced a trained adapter that
    // the harvest could not find and the job reported `no_artifact` after a successful 112-second run.
    output_dir: containerOutputPath(job.id),
    // Preference tuning (#307/#422). `rl: kto` is the switch (`validation.py:1187`), it REQUIRES
    // `remove_unused_columns: false` (`validation.py:1193` otherwise raises), and it rejects
    // `sample_packing`. There is no top-level `dataset_type: kto`. Stock TRL has only the two global
    // class factors (`config.py:1457-1462`), so the worker image ships a SAIP subclass selected by
    // `trainer_cls`; it reads each row's `weight` and applies it to that example's KTO loss.
    ...(job.strategy === 'weighted_kto' ? {
      rl: 'kto',
      remove_unused_columns: false,
      sample_packing: false,
      trainer_cls: 'saip_kto.SaipKTOTrainer',
      kto_desirable_weight: Number(ktoCfg.kto_desirable_weight ?? 1.0),
      kto_undesirable_weight: Number(ktoCfg.kto_undesirable_weight ?? 1.0),
    } : {}),
    learning_rate: learningRate,
    // The image ships no flash-attention kernel (it would have to be compiled against this exact
    // torch/cuda pair), so the generated config asks for SDPA explicitly instead of letting axolotl
    // resolve a backend that is absent. Field name and value verified against the installed schema:
    // `attn_implementation`, canonical values include `sdpa` (see training/Dockerfile.worker).
    // A profile can override it via `training.attn_implementation`.
    attn_implementation: (training.attn_implementation as string) ?? 'sdpa',
    // `4bit` is QLoRA: bf16 compute over a 4-bit base. The nested names are deliberate —
    // `bnb_4bit_quant_type` and friends are *not* top-level fields in the captured 418-field schema, and
    // the `unknown_field` guard below would (correctly) throw on them. Emitting them flat is the #230 class
    // of bug: the config looks right and the trainer ignores it, producing a bf16 run labelled QLoRA.
    ...(training.precision
      ? { bf16: training.precision === 'bf16' || training.precision === '4bit', fp16: training.precision === 'fp16' }
      : {}),
    ...(training.precision === '4bit'
      ? {
          // `adapter: qlora`, not `adapter: lora` plus a quantization string. Verified against the
          // installed package, not recalled: `axolotl/utils/schemas/config.py` gates on
          // `adapter == "qlora" and data.get("load_in_4bit")`, and its `quantization` field is a
          // **PTQConfig model** (torchao fake-quant, `weight_dtype`/`activation_dtype`) — passing the
          // string 'bitsandbytes' there fails with
          //   ValidationError: quantization Input should be a valid dictionary or instance of PTQConfig
          // which is how this was discovered: a live job, not a mock.
          adapter: 'qlora',
          load_in_4bit: true,
          bnb_config_kwargs: {
            bnb_4bit_quant_type: 'nf4',
            bnb_4bit_compute_dtype: 'bfloat16',
            bnb_4bit_use_double_quant: true,
          },
        }
      : {}),
    ...(training.sequence_len !== undefined ? { sequence_len: training.sequence_len } : {}),
    ...(training.gradient_checkpointing !== undefined ? { gradient_checkpointing: training.gradient_checkpointing } : {}),
    ...(training.optimizer ? { optimizer: training.optimizer } : {}),
    // Warm-start continuation (#577): the runner stages the accepted adapter from storage into
    // this job's workspace and passes that container path. The SAIP-owned `warm_start` strategy
    // parameter is consumed by the runner and never emitted; only Axolotl's own field lands here.
    ...(input.warmStartLoraDir ? { lora_model_dir: input.warmStartLoraDir } : {}),
    // Key names are axolotl's, not the platform's. Verified against the installed schema
    // (`AxolotlInputConfig.model_fields`): axolotl knows `lora_r` / `lora_alpha` /
    // `lora_target_modules`, and silently IGNORES `r` and `target_modules`. That is not a cosmetic
    // difference — with `target_modules` the LoRA injection raised
    // `NoMatchingPeftModuleError` only after ~30 s of model loading, and with `r` the rank would have
    // quietly fallen back to axolotl's own default. The profile keeps its vocabulary
    // (`adapter.default_rank` / `target_modules`); this is where it becomes the trainer's.
    ...(defaults.default_rank !== undefined ? { lora_r: defaults.default_rank } : {}),
    ...(defaults.default_alpha !== undefined ? { lora_alpha: defaults.default_alpha } : {}),
    ...(defaults.target_modules ? { lora_target_modules: defaults.target_modules } : {}),
    // No token reference here on purpose. Axolotl has no `hf_token_env` field, so the previous line was
    // written, mirrored, replicated — and ignored by every consumer. The credential reaches training
    // through the container environment instead (`docker exec -e HF_TOKEN`, forwarded by name by
    // AxolotlRunnerService), which is where huggingface_hub actually looks.
  }

  // Adapter defaults next, then job params last: the operator's explicit override for one experiment.
  //
  // Both are checked against the field names the training image declares. Axolotl does not reject
  // unknown keys — it ignores them — so a typo'd param (`lora_rank` for `lora_r`) previously produced a
  // config that trained at the default and a job record claiming otherwise. Refusing is the only way an
  // ignored key becomes visible; the same reason `r` and `target_modules` had to be renamed by hand
  // after a real run failed 30 seconds in (#230).
  for (const [k, v] of Object.entries(adapterParams)) {
    const mapped = PARAM_ALIASES[k] ?? k
    assertKnownField(mapped, 'adapters[].training.params')
    // SAIP-owned knobs are validated but never emitted: the trainer would ignore them, and a config that
    // carries them makes the job record look as though Axolotl was told something it was not.
    if (SAIP_STRATEGY_PARAMS.has(mapped)) continue
    doc[mapped] = v
  }
  

  for (const [k, v] of Object.entries(job.params ?? {})) {
    const mapped = PARAM_ALIASES[k] ?? k
    assertKnownField(mapped, 'job params')
    if (SAIP_STRATEGY_PARAMS.has(mapped)) continue
    doc[mapped] = v
  }

  // #307 — the KTO batch floor, after BOTH param merges, because that is where four identical live failures
  // hid. `batch_size: 1` can arrive twice: from `adapters[].training.params` (measured for a 4B LoRA beside a
  // desktop session, #197b) and from `job.params`. Whether the API copies adapter params into a job record is
  // NOT established by reading `learning-api.ts` — it records `params: job.params ?? {}` — but the observed
  // runs behaved as if the second merge carried the value, and a floor that must survive *either* source
  // belongs last regardless. So: placed after both loops, and the claim about the API is left as an open
  // question rather than written into the code as fact.
  // It is a trainer requirement, not a tunable default: TRL raises when
  // `per_device_train_batch_size <= 1` while computing the KL term (`kto_trainer.py:896`), leaving a
  // degenerate objective that still reports success. `training.methods.weighted_kto.batch_size` may raise
  // the floor further, never below it. `corrective_sft` keeps its measured `batch_size: 1`.
  if (job.strategy === 'weighted_kto') {
    // The gate is on `per_device_train_batch_size`, which axolotl fills from **`micro_batch_size`**
    // (`core/trainer_builder.py:1049`), not from `batch_size`. Setting only `batch_size` — what #312 and
    // two follow-ups did — produced a config with `batch_size: 2, micro_batch_size: 1` that TRL still
    // refused, which is why five runs reported the identical error while every local render looked right.
    if (Number(doc.micro_batch_size ?? 1) < 2) doc.micro_batch_size = ktoBatchSize
    // `batch_size` is the global batch = micro × grad-accum × world; keep it a consistent multiple rather
    // than leaving a value that contradicts the per-device one.
    if (Number(doc.batch_size ?? 1) < Number(doc.micro_batch_size)) doc.batch_size = Number(doc.micro_batch_size)
  }

  // #307 — the KTO batch floor, applied after BOTH param merges. Getting it here took four identical live
  // failures and two wrong diagnoses, so the mechanism is worth stating:
  //   * `adapters[].training.params` sets `batch_size: 1` (`saip.yaml`, measured for a 4B LoRA beside a
  //     desktop session, #197b) and merges over the document body at :289.
  //   * `job.params` then merges at :306 — and the job record inherits the adapter's params, so the SAME
  //     `batch_size: 1` arrives a second time, from a source a fix at the first merge cannot outrank.
  // Placing the floor before either merge loses; that is what shipped in #312 and #315's predecessor.
  // A trainer-mandated minimum is not a tunable default: TRL raises when
  // `per_device_train_batch_size <= 1` while computing the KL term (`kto_trainer.py:896`), yielding a
  // degenerate objective that still reports success. `training.methods.weighted_kto.batch_size` may raise
  // the value further, never below the floor. `corrective_sft` keeps its measured `batch_size: 1`.


  // Guard the one case the redaction rule at the API could not see: a value-shaped param that
  // survived because its *name* was innocuous would still be written into a cloud object.
  const serialized = stringify(doc, { lineWidth: 0 })
  if (/hf_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}/.test(serialized)) {
    throw new AxolotlConfigError('config_failed: the materialized config appears to contain a credential value', 'config_failed')
  }
  return serialized
}

export interface MaterializeResult { key: string; sha256: string; mirror?: string }

export async function materializeConfig(opts: AxolotlConfigInput & {
  storage: StorageProvider
  mirrorDir?: string
}): Promise<MaterializeResult> {
  const body = buildAxolotlConfig(opts)
  const key = `${jobRelPath(opts.job.id)}/axolotl.yaml`
  const sha256 = createHash('sha256').update(body, 'utf8').digest('hex')
  await opts.storage.put(key, body)

  let mirror: string | undefined
  if (opts.mirrorDir) {
    const dir = hostPath(opts.mirrorDir, opts.job.id, '').replace(/\/$/, '')
    mkdirSync(dir, { recursive: true })
    mirror = join(dir, 'axolotl.yaml')
    writeFileSync(mirror, body, 'utf8')
  }
  return { key, sha256, mirror }
}
