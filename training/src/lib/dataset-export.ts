/**
 * Dataset export (#196b, design record §3 P3 as amended 2026-11-28).
 *
 * Two jobs, and they are genuinely different from what the record first described:
 *
 * 1. **Shape rows for a trainer that reads a fixed schema.** Axolotl's `alpaca` preprocessor takes
 *    `instruction` / `input` / `output`. Our signal is a conversation with per-turn ratings, so the
 *    preceding turns are folded into `instruction` and the rated assistant turn becomes `output`. The
 *    rating, label and provenance stay on the row as an audit trail even though the preprocessor
 *    ignores them — a dataset that cannot be traced back to the session that produced it cannot be
 *    debugged when the adapter gets worse.
 * 2. **Weight at the granularity the trainer can express.** Axolotl weights *datasets*, not rows, so
 *    targets are partitioned into magnitude buckets, each a separate file with its own weight.
 *
 * And one thing it must not do: **train on a wrong answer.** `label: 'corrected'` marks a turn the user
 * rated negatively, and the feedback record carries a note rather than a replacement completion. Fed to
 * SFT with the maximal weight its magnitude implies, that teaches the model to make the mistake on
 * purpose. Those rows go to `rejected.jsonl` — mirrored, hashed, and never listed in the config — which
 * is also the `rejected` half of the pair a future preference strategy needs.
 *
 * Determinism is unchanged in kind: rows sorted, keys ordered, and `sha256` covers the canonical
 * concatenation of the trained buckets. The canary in `tests/corrective-sft.test.ts` proves the comparison
 * can fail; `unsortForCanary` reverses rows and the hash must change.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runCorrelationFor, type KnowledgeCursor, type LearningJobRecord, type RunCorrelation, type StorageProvider } from '@saip/shared'
import { canonicalReview, compareRows, findStrategy, type StrategyReview, type StrategyRow, type TrainingStrategyPlugin } from './strategy.js'
import { hostPath } from './workspace.js'

/** One exported file, target bucket or rejected sidecar. */
export interface DatasetFile {
  key: string
  sha256: string
  records: number
  weight?: number
  role: 'target' | 'rejected'
  /**
   * Axolotl dataset type for this file, when the export has one to declare (#307, #317).
   *
   * Currently only continued-pretraining files set it, to `'pretrain'`, because their rows carry a single
   * `text` field and the trainer must not read them as instruction pairs.
   *
   * It is deliberately **absent on KTO files**. For `rl: kto` the trainer's dataset `type` is not a string
   * at all — `utils/data/rl.py:369-370` turns a *mapping* into `user_defined.default` — and
   * `axolotl-config.ts` emits that mapping itself, ignoring `d.type` for KTO. An earlier version of this
   * comment claimed KTO files "say `'kto'`", which was untrue in three ways: `'kto'` is not a loadable
   * value, no KTO file ever set it, and a file-level string cannot express it. Five live runs established
   * all of that; the comment was corrected rather than left to mislead the next reader (#230's class — a
   * documented claim nothing implements).
   */
  type?: string
}

/** Backwards-compatible alias kept for callers written against the first draft. */
export type DatasetFileEntry = DatasetFile

// (shape now declared once as DatasetFile above)

export interface DatasetExportResult {
  /** The manifest describing the export; individual buckets are in `files`. */
  key: string
  /** SHA-256 over the canonical concatenation of the trained bucket files. */
  sha256: string
  /** Rows the trainer will actually read (targets only, never rejected). */
  records: number
  format: string
  files: DatasetFileEntry[]
  /** The two KTO loss-weight factors actually applied (#307); absent for non-preference strategies. */
  kto_weights?: { desirable: number; undesirable: number }
  /** How KTO per-example row weights are applied (#422); absent outside KTO exports. */
  kto_weight_semantics?: {
    field: 'weight'
    applied: string
    global_factors: string[]
    sampling_fractions_used: false
  }
  /** Rows carrying non-empty reviewer guidance (#422). */
  guidance_records?: number
  /** Rows whose content is a reviewer-improved response rather than the original (#422). */
  improved_response_records?: number
  /** Sidecar carrying per-row review guidance/provenance; audit metadata, never passed to the trainer. */
  review_metadata?: { key: string; sha256: string; records: number }
  mirror?: string
  /**
   * Rows dropped before export, each with its length and the limit that removed it (#255). Written into the
   * manifest too, so the job record alone explains a `num_samples=0` instead of an operator having to
   * reproduce the training command inside the worker container to learn why.
   */
  skipped?: Array<{ message_id: string; chars: number; limit: number; reason: string }>
  /**
   * What the strategy ignored, from `TrainingStrategyPlugin.notes` (#327) — e.g. a verdict attached to a
   * user message, which can never be a training target.
   */
  strategy_notes?: string[]
  /** Rows whose older context was shed to fit the budget, with the pre-trim length (#255). */
  truncated?: Array<{ message_id: string; from: number; to: number }>
  /** Graph-context snapshot, coverage and used/unused counts from a strategy metadata build (#506). */
  graph_context?: Record<string, unknown>
  /** Proposed knowledge data cursor for this job (#579); committed to lineage only by the leaf gate. */
  cursor?: KnowledgeCursor
  /** Cross-system correlation identity for this training cycle (#581 Phase 0). */
  correlation?: RunCorrelation
  /** Strategy data-quality measures (chunk sizes, graph-envelope ratio, truncation risk) (#581 Phase 2). */
  data_quality?: Record<string, unknown>
}

export interface DatasetExportOptions {
  job: LearningJobRecord
  storage: StorageProvider
  strategies: TrainingStrategyPlugin[]
  /** Directory mirroring the worker's `/app/data`, e.g. `SAIP_TRAINING_DATA_DIR`. */
  mirrorDir?: string
  /** Resolved deployment config, so a strategy can read its method settings (#307). */
  config?: { training?: { methods?: Record<string, Record<string, unknown>> } }
  /**
   * `training.methods.weighted_kto.magnitude_weights`: per-reward-magnitude multipliers from the
   * deployment config. Axolotl weights whole datasets, so these become the bucket weights; when absent
   * the documented defaults apply and the manifest says so rather than leaving the source ambiguous (#230).
   */
  magnitudeWeights?: Record<string | number, number>
  /** Test-only: reverse row order to prove the determinism check can fail. */
  unsortForCanary?: boolean
  /**
   * Character budget for a row's `instruction`, from the resolved `sequence_len` (#255). A row over it is
   * dropped **and reported**: axolotl filters over-length samples silently and then dies with
   * `num_samples=0`, which cost §D's first real loop run its whole diagnosis, because the log said only
   * `axolotl exited 1`. Omitting this keeps today's behaviour and the manifest stays honest either way.
   */
  maxInstructionChars?: number
}

/**
 * Magnitude buckets. Three, not a continuous scale: a scalar weight per file is all the trainer
 * accepts, and an arbitrary number of near-identical files would buy nothing but complexity.
 * Thresholds are on `weight = |reward| / 3`, so they read as reward magnitudes of 2 and 1.
 */
const BUCKETS: Array<{ name: string; min: number }> = [
  { name: 'strong', min: 2 / 3 },
  { name: 'moderate', min: 1 / 3 },
  { name: 'light', min: 0 },
]

/**
 * What Axolotl's dataset `weight` actually is, learned the hard way (#230).
 *
 * The installed schema (`axolotl/utils/schemas/datasets.py`) declares `weight: float | None`,
 * `gt=0.0, le=1.0`, described as: *"Sampling weight for dataset mixing… when set, the dataset is shuffled
 * and subsampled to (weight * dataset_size) examples."* It is a **sampling fraction**, not a loss weight.
 *
 * #229 read it as the latter and shipped bucket weights 1.0 / 0.6 / 0.3, which did not "trust weak
 * corrections less" — it randomly deleted 40% of the moderate rows and 70% of the light ones. With the
 * small corpora this platform produces (the acceptance corpus is 4 rows), that is most of a signal
 * vanishing, and no test noticed because the hermetic loop never asks Axolotl to subsample. The real
 * run only failed because a declared magnitude of 1.5 exceeded `le=1.0`; the silently-lossy defaults
 * would have "succeeded".
 *
 * So: default is 1.0 for every bucket — keep every positively-rated row, which is the conservative
 * reading and never loses data. A profile may still declare a fraction in (0, 1] to deliberately
 * subsample a bucket. Values above 1 are clamped to 1.0 rather than dropped, because Axolotl cannot
 * upweight, and the strongest corrections must never be the ones that disappear. What the profile asked
 * for, what was applied, and what the number means are all recorded in the manifest, so a dataset can
 * never again imply a weighting mechanism that the trainer does not have. Per-turn loss weighting needs a
 * custom Axolotl preprocessor and remains open in #196.
 */
function resolveWeights(declared?: Record<string | number, number>): {
  applied: Record<string, number>
  requested: Record<string, number>
  clamped: string[]
} {
  const rep: Record<string, number> = { strong: 3, moderate: 2, light: 1 }
  const applied: Record<string, number> = {}
  const requested: Record<string, number> = {}
  const clamped: string[] = []
  for (const b of BUCKETS) {
    const raw = declared?.[rep[b.name]] ?? declared?.[String(rep[b.name])]
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      requested[b.name] = raw
      if (raw > 1) {
        applied[b.name] = 1
        clamped.push(b.name)
      } else {
        applied[b.name] = raw
      }
    } else {
      requested[b.name] = 1
      applied[b.name] = 1
    }
  }
  return { applied, requested, clamped }
}

/** Alpaca row plus the audit fields the preprocessor ignores. */
interface AlpacaRow {
  instruction: string
  input: string
  output: string
  weight?: number
  label?: string
  provenance?: Record<string, string>
  created_at: string
  /** Set when older context was shed to fit `sequence_len` (#255). */
  truncated?: boolean
  /** Model-review provenance and guidance for this target (#422). */
  review?: StrategyReview
}

function alpacaLine(row: AlpacaRow): string {
  const out: Record<string, unknown> = {
    instruction: row.instruction,
    input: row.input,
    output: row.output,
    created_at: row.created_at,
  }
  if (row.provenance) out.provenance = row.provenance
  if (row.weight !== undefined) out.weight = Number(row.weight.toFixed(6))
  if (row.label) out.label = row.label
  // Explicitly carried, because this serializer is an allowlist: a field absent here is silently lost, and a
  // dataset assembled from trimmed context would otherwise look identical to one built from the whole
  // conversation — the manifest claiming a fidelity the rows do not have (#255).
  if (row.truncated) out.truncated = true
  if (row.review) out.review = canonicalReview(row.review)
  return JSON.stringify(out)
}

/**
 * Fold the conversation into alpaca targets.

 * Context turns (no label) are never targets; they accumulate into the next target's `instruction` so
 * the model still sees what was asked. Rejected turns are emitted separately and excluded from training.
 */
function shape(rows: StrategyRow[], maxInstructionChars?: number): { targets: Map<string, AlpacaRow[]>; rejected: AlpacaRow[]; skipped: Array<{ message_id: string; chars: number; limit: number; reason: string }>; trimmed: Array<{ message_id: string; from: number; to: number }> } {
  const targets = new Map<string, AlpacaRow[]>(BUCKETS.map((b) => [b.name, []]))
  const rejected: AlpacaRow[] = []
  const skipped: Array<{ message_id: string; chars: number; limit: number; reason: string }> = []
  const trimmed: Array<{ message_id: string; from: number; to: number }> = []
  // #351: one context PER SESSION, not one global stream. Rows from every resolved session arrive in a
  // single list sorted globally by created_at, so sessions with overlapping timestamps INTERLEAVE — a
  // sequential "reset when the session id changes" pass clears mid-session (my first cut: the red test
  // caught it producing empty instructions, which reasoning about the happy path had not). Measured
  // consequence of the old single stream: a target exported from session B carried session A's tail in its
  // instruction (`assistant: CODENAME=BISTRE-94` prefacing an unrelated question), and a 50-session recall
  // corpus installed exactly ONE fact — the first session, the only one clean by position. The trim policy
  // (#255) bounded instruction LENGTH; this bounds instruction MEMBERSHIP. Rows without provenance share
  // one default context (the old behaviour) rather than inventing a boundary nothing can evidence.
  const contexts = new Map<string | undefined, string[]>()

  for (const row of rows) {
    const sid = row.provenance?.session_id
    let context = contexts.get(sid)
    if (!context) { context = []; contexts.set(sid, context) }
    // Only *preceding* turns are context. `render()` used to be followed by `row.content`, which put the
    // target's own answer inside its instruction (`instruction.endsWith(output)` was true on the first
    // real §D export, at 70,025 chars). Training on that rewards copying the prompt instead of producing
    // the response, and destroys the very signal the strategy exists to capture — the fact that a human
    // rated this answer. The answer still reaches the model exactly once, as the target `output`.
    const render = (): string => (context.length ? `${context.join('\n')}\nquestion: ` : '')
    if (row.role !== 'assistant') {
      context.push(`${row.role}: ${row.content}`)
      continue
    }
    if (!row.label) {
      // An unrated assistant turn is context for what follows, never a target of its own.
      context.push(`assistant: ${row.content}`)
      continue
    }
    // Length policy (#255): axolotl drops over-`sequence_len` samples with no log line at all, so a
    // 70,025-char instruction surfaced as `num_samples=0` three layers away from its cause.
    //
    // The cut falls on the **context**, never on the signal. A dsh session's early turns legitimately carry
    // tens of kilobytes of system instructions; the rated question and answer are what the platform learns
    // from and are usually short. So oldest context lines are shed until the row fits — which is what makes
    // §D trainable — and a row whose own question still busts the budget is dropped and reported rather
    // than silently mangled. Skipping everything (my first attempt) left §D with an empty corpus: a correct
    // refusal, but a dead loop.
    // #350: an explicit instruction_context (recall extraction) replaces the accumulated conversation for
    // THIS target only; subsequent rows keep accumulating from the untouched context. The line format and
    // `question:` suffix stay owned here, so the strategy cannot drift the shape (#255's single-owner rule).
    const src = row.instruction_context
      ? row.instruction_context.map((m) => `${m.role}: ${m.content}`)
      : context
    let kept = src.slice()
    let instruction = kept.length ? `${kept.join('\n')}\nquestion: ` : ''
    let truncated = false
    if (maxInstructionChars && instruction.length > maxInstructionChars) {
      while (kept.length > 1 && `${kept.join('\n')}\nquestion: `.length > maxInstructionChars) kept.shift()
      instruction = kept.length ? `${kept.join('\n')}\nquestion: ` : ''
      truncated = true
      trimmed.push({ message_id: row.provenance?.message_id ?? '(unknown)', from: render().length, to: instruction.length })
    }
    if (maxInstructionChars && instruction.length > maxInstructionChars) {
      skipped.push({
        message_id: row.provenance?.message_id ?? '(unknown)',
        chars: instruction.length,
        limit: maxInstructionChars,
        reason: `instruction of ${instruction.length} chars exceeds sequence_len budget ${maxInstructionChars} even after shedding context; the trainer would drop it without a log line`,
      })
      context.push(`assistant: ${row.content}`)
      continue
    }
    const alpaca: AlpacaRow = {
      instruction,
      input: '',
      output: row.content,
      created_at: row.created_at,
      ...(row.provenance ? { provenance: { ...row.provenance } } : {}),
      ...(row.weight !== undefined ? { weight: row.weight } : {}),
      ...(row.review ? { review: row.review } : {}),
      // Recorded so a dataset built from trimmed context is distinguishable from one built from the whole
      // conversation — otherwise the manifest would claim a fidelity it does not have.
      ...(truncated ? { truncated: true } : {}),
      label: typeof row.label === 'boolean' ? String(row.label) : row.label,
    }
    if (row.label === 'corrected') {
      // The wrong answer. Kept for provenance and for a future preference strategy; excluded here.
      rejected.push(alpaca)
      context.push(`assistant: ${row.content}`)
      continue
    }
    const bucket = BUCKETS.find((b) => (row.weight ?? 0) >= b.min) ?? BUCKETS[BUCKETS.length - 1]
    targets.get(bucket.name)!.push(alpaca)
    context.push(`assistant: ${row.content}`)
  }
  return { targets, rejected, skipped, trimmed }
}

/**
 * KTO dataset files (#307/#422): grouped by class × magnitude bucket for deterministic naming and
 * audit, but each row carries the per-example loss `weight` read by the worker's custom
 * `saip_kto.SaipKTOTrainer`. There is no dataset-level sampling weight for KTO. Row keys are the names
 * `KTODataset` documents (`prompt`, `completion`, `label`) plus SAIP's `weight`.
 */
function ktoFiles(rows: StrategyRow[]): Record<string, string> {
  const files: Record<string, string> = {}
  for (const row of rows) {
    const cls = row.label === true ? 'desirable' : 'undesirable'
    const bucket = String(row.bucket ?? 'light')
    const key = `kto_${cls}_${bucket}`
    const weight = typeof row.weight === 'number' && Number.isFinite(row.weight) ? Number(row.weight.toFixed(6)) : 1
    const line = JSON.stringify({
      prompt: String(row.prompt ?? ''),
      completion: row.content,
      label: row.label === true,
      weight,
    })
    files[key] = (files[key] ? files[key] + '\n' : '') + line
  }
  const out: Record<string, string> = {}
  for (const k of Object.keys(files).sort()) out[k] = files[k].endsWith('\n') ? files[k] : files[k] + '\n'
  return out
}

/**
 * Continued-pretraining files (#317). Axolotl's `pretrain` dataset type takes a single `text` column —
 * verified in the installed schemas — so this writes exactly that. Shaping these rows through `shape()`
 * would emit `instruction`/`output` and train instruction-following while the manifest claimed knowledge,
 * which is the same silent-mismatch class as #230 and #307: the file exists, the trainer reads something
 * else. Provenance rides in the file but NOT inside the row object, because the row keys are the trainer's
 * contract; the manifest records the per-document chunk counts.
 */
function pretrainFiles(rows: StrategyRow[]): { name: string; body: string; perDoc: Record<string, number> } {
  const perDoc: Record<string, number> = {}
  const lines: string[] = []
  for (const row of rows) {
    const id = String((row.provenance as { doc_id?: string } | undefined)?.doc_id ?? 'unknown')
    perDoc[id] = (perDoc[id] ?? 0) + 1
    lines.push(JSON.stringify({ text: row.content }))
  }
  return { name: 'knowledge_embedding', body: lines.join('\n') + (lines.length ? '\n' : ''), perDoc }
}

/** The two KTO loss-weight factors from config; defaults are axolotl's own 1.0. */
function ktoLossWeights(config?: { training?: { methods?: Record<string, Record<string, unknown>> } }): { desirable: number; undesirable: number } {
  const w = config?.training?.methods?.weighted_kto ?? {}
  const num = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : d)
  return { desirable: num(w.kto_desirable_weight, 1), undesirable: num(w.kto_undesirable_weight, 1) }
}

function ktoWeightSemantics(): NonNullable<DatasetExportResult['kto_weight_semantics']> {
  return {
    field: 'weight',
    applied: 'per-example loss multiplier before nanmean',
    global_factors: ['kto_desirable_weight', 'kto_undesirable_weight'],
    sampling_fractions_used: false,
  }
}

export async function exportDataset(opts: DatasetExportOptions): Promise<DatasetExportResult> {
  const plugin = findStrategy(opts.strategies, opts.job.strategy)
  if (!plugin) {
    throw new Error(`no strategy plugin registered for "${opts.job.strategy}" — available: ${opts.strategies.map((s) => s.name).join(', ') || 'none'}`)
  }

  const { applied: weights, requested: weightsRequested, clamped: weightsClamped } = resolveWeights(opts.magnitudeWeights)
  const built = plugin.buildWithMetadata
    ? await plugin.buildWithMetadata({ storage: opts.storage, job: opts.job })
    : { rows: await plugin.build({ storage: opts.storage, job: opts.job }) }
  const rows = built.rows
  const strategyMetadata = built.metadata
  // Sorted and de-duplicated (#327): a plugin rebuilt in one process must not make the manifest digest
  // drift, and an unreported skip is what let a one-sided KTO corpus look complete.
  const notes = [...new Set(plugin.notes ?? [])].sort()
  const ordered = opts.unsortForCanary ? [...rows].reverse() : [...rows].sort(compareRows)
  const isKto = plugin.format === 'kto'
  const isPretrain = plugin.format === 'pretrain'
  // A preference strategy does not go through alpaca shaping: its rows are pairs with a boolean label,
  // and forcing them through the SFT path would either coerce the boolean to a string or drop the
  // undesirable class entirely — which is how "weighted KTO" would silently become SFT again (#230).
  const shaped = (isKto || isPretrain) ? { targets: new Map<string, AlpacaRow[]>(), rejected: [] as AlpacaRow[], skipped: [], trimmed: [] }
    : shape(ordered, opts.maxInstructionChars ?? Infinity)
  const { targets, rejected, skipped, trimmed } = shaped
  const ktoOut = isKto ? ktoFiles(ordered) : {}
  const pretrainOut = isPretrain ? pretrainFiles(ordered) : undefined

  const dir = `jobs/${opts.job.id}/dataset`
  const files: DatasetFileEntry[] = []
  const written = new Map<string, string>()
  const digest = createHash('sha256')
  let totalTargets = 0

  // Review guidance is part of the dataset contract even for trainers that cannot read extra row
  // columns (KTO). Keep it in a sidecar referenced by the manifest; SFT rows also carry it directly.
  const reviewRows = ordered.filter((row) => row.review)
  const reviewMetadataRecords = reviewRows.map((row) => ({
    ...(row.provenance?.session_id ? { session_id: row.provenance.session_id } : {}),
    ...(row.provenance?.message_id ? { message_id: row.provenance.message_id } : {}),
    created_at: row.created_at,
    ...(row.label !== undefined ? { label: row.label } : {}),
    ...(row.weight !== undefined ? { weight: row.weight } : {}),
    ...(row.bucket ? { bucket: row.bucket } : {}),
    review: canonicalReview(row.review!),
  }))
  const guidanceRecords = reviewRows
    .filter((row) => typeof row.review?.guidance === 'string' && row.review.guidance.length > 0).length
  const improvedResponseRecords = ordered
    .filter((row) => row.review?.content_source === 'improved').length
  let reviewSidecar: DatasetExportResult['review_metadata']
  if (reviewMetadataRecords.length > 0) {
    const key = `${dir}/review_metadata.jsonl`
    const body = reviewMetadataRecords.map((record) => JSON.stringify(record)).join('\n') + '\n'
    written.set(key, body)
    reviewSidecar = {
      key,
      sha256: createHash('sha256').update(body, 'utf8').digest('hex'),
      records: reviewMetadataRecords.length,
    }
  }

  let graphContext: DatasetExportResult['graph_context']
  const rawGraphMetadata = strategyMetadata?.graph_context
  if (rawGraphMetadata && typeof rawGraphMetadata === 'object') {
    const rawRows = (strategyMetadata as Record<string, unknown>).graph_rows
    const graphRows = Array.isArray(rawRows)
      ? [...rawRows].filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object')
          .sort((a, b) => String(a.row_key ?? '').localeCompare(String(b.row_key ?? '')))
      : []
    let graphSidecar: { key: string; sha256: string; records: number } | undefined
    if (graphRows.length) {
      const key = `${dir}/graph_metadata.jsonl`
      const body = graphRows.map((record) => JSON.stringify(record)).join('\n') + '\n'
      written.set(key, body)
      graphSidecar = { key, sha256: createHash('sha256').update(body, 'utf8').digest('hex'), records: graphRows.length }
    }
    graphContext = {
      ...(rawGraphMetadata as Record<string, unknown>),
      ...(graphSidecar ? { metadata_sidecar: graphSidecar } : {}),
      ...(graphRows.length ? { context_records: graphRows.length } : {}),
    }
  }

  const cursor = strategyMetadata && typeof strategyMetadata === 'object'
    && (strategyMetadata as Record<string, unknown>).cursor
    && typeof (strategyMetadata as Record<string, unknown>).cursor === 'object'
    ? (strategyMetadata as Record<string, unknown>).cursor as KnowledgeCursor
    : undefined
  const dataQuality = strategyMetadata && typeof strategyMetadata === 'object'
    && (strategyMetadata as Record<string, unknown>).data_quality
    && typeof (strategyMetadata as Record<string, unknown>).data_quality === 'object'
    ? (strategyMetadata as Record<string, unknown>).data_quality as Record<string, unknown>
    : undefined

  // Buckets in fixed order: the hash must not depend on which ones happened to be populated first.
  for (const bucket of BUCKETS) {
    const rowsIn = targets.get(bucket.name) ?? []
    if (!rowsIn.length) continue
    const body = rowsIn.map(alpacaLine).join('\n') + '\n'
    const key = `${dir}/corrective_sft.${bucket.name}.jsonl`
    written.set(key, body)
    files.push({ key, sha256: createHash('sha256').update(body, 'utf8').digest('hex'), records: rowsIn.length, weight: weights[bucket.name], role: 'target' })
    digest.update(body)
    totalTargets += rowsIn.length
  }

  if (!totalTargets && !(isKto && Object.values(ktoOut).length) && !pretrainOut?.body) {
    // An export with nothing to learn from is exactly the silent failure this stage exists to stop:
    // the job would "succeed" and the adapter would shift toward forgetting.
    throw new Error(`${plugin.name}: no positively-rated turns in the resolved corpus (${rejected.length} rejected) — refusing to export an empty training set`)
  }

  // Rejected sidecar: mirrored and hashed for audit, never referenced by the generated config.
  if (pretrainOut && pretrainOut.body) {
    const key = `${dir}/dataset/${pretrainOut.name}.jsonl`
    written.set(key, pretrainOut.body)
    const records = pretrainOut.body.trim().split('\n').length
    files.push({ key, sha256: createHash('sha256').update(pretrainOut.body, 'utf8').digest('hex'), records, role: 'target', type: 'pretrain' })
    digest.update(key).update('\0').update(pretrainOut.body).update('\n')
    totalTargets += records
  }

  if (isKto) {
    for (const [name, body] of Object.entries(ktoOut)) {
      const key = `${dir}/dataset/${name}.jsonl`
      written.set(key, body)
      files.push({ key, sha256: createHash('sha256').update(body, 'utf8').digest('hex'), records: body.trim().split('\n').length, // No `type` here on purpose (#327/#307): for `rl: kto` the dataset type must be a MAPPING, and
      // `rl.py:369-370` selects it by that shape. A string written by the exporter (an earlier fix set
      // 'user_defined') silently outranked the generator's mapping via `d.type ?? …`, and the trainer
      // refused with "User-defined dataset type must be a dictionary" — the same field-name-vs-value gap,
      // now closed by making the config generator the single owner of KTO's dataset type.
      role: 'target' })
      digest.update(key).update('\0').update(body).update('\n')
      totalTargets += body.trim().split('\n').length
    }
  }

  const rejectedBody = rejected.map(alpacaLine).join('\n') + (rejected.length ? '\n' : '')
  const rejectedKey = `${dir}/rejected.jsonl`
  if (rejected.length) {
    written.set(rejectedKey, rejectedBody)
    files.push({ key: rejectedKey, sha256: createHash('sha256').update(rejectedBody, 'utf8').digest('hex'), records: rejected.length, role: 'rejected' })
  }

  const sha256 = digest.digest('hex')
  const manifestKey = `${dir}/manifest.json`
  // #581 Phase 0: one identity joins job, dataset, graph/cursor, Optuna and gate evidence.
  const correlation = runCorrelationFor({
    job: opts.job,
    dataset: { key: manifestKey, sha256, records: totalTargets },
    ...(cursor ? { cursor } : {}),
    ...(graphContext ? { graphContext: graphContext as Record<string, unknown> } : {}),
  })
  const manifestBody = JSON.stringify(
    {
      key: manifestKey,
      sha256,
      records: totalTargets,
      format: plugin.format,
      strategy: plugin.name,
      // SFT bucket sampling fractions. KTO has no dataset-level sampling weight; its per-example
      // row weight and global class factors are recorded below instead.
      ...(isKto ? {} : {
        weights,
        weights_semantics: 'axolotl dataset sampling fraction in (0,1]; 1.0 keeps every row',
        weights_requested: weightsRequested,
        weights_clamped: weightsClamped,
      }),
      // KTO records its global loss factors and per-example row-weight semantics; SFT records bucket
      // sampling fractions above. Neither is silently presented as the other.
      ...(isKto ? {
        kto_weights: ktoLossWeights(opts.config),
        kto_weight_semantics: ktoWeightSemantics(),
      } : {}),
      // #327: what the strategy ignored, so a manifest can never read as complete when a class of signal
      // silently produced nothing. Sorted and de-duplicated above for digest stability (#196b).
      ...(notes.length ? { strategy_notes: notes } : {}),
      ...(guidanceRecords ? { guidance_records: guidanceRecords } : {}),
      ...(improvedResponseRecords ? { improved_response_records: improvedResponseRecords } : {}),
      ...(reviewSidecar ? { review_metadata: reviewSidecar } : {}),
      ...(graphContext ? { graph_context: graphContext } : {}),
      ...(cursor ? { cursor } : {}),
      ...(correlation ? { correlation } : {}),
      ...(dataQuality ? { data_quality: dataQuality } : {}),
      files,
      rejected_records: rejected.length,
      // Rows this layer removed and why (#255). Without it, an export that produced *fewer* rows than the
      // corpus contains is indistinguishable from one that produced all of them, and the trainer's
      // downstream `num_samples=0` names neither the row nor the limit.
      skipped,
      truncated_records: trimmed.length,
      created_at: new Date().toISOString(),
    },
    null,
    2,
  )

  // Bytes first, then the manifest naming them (§1.4 ordering).
  for (const [key, body] of written) await opts.storage.put(key, body)
  await opts.storage.put(manifestKey, manifestBody)

  let mirror: string | undefined
  if (opts.mirrorDir) {
    // Written from the same values that went to storage, never re-read: a mirror that can diverge
    // from the hashed bytes is not evidence that the worker received them.
    const baseDir = hostPath(opts.mirrorDir, opts.job.id, 'dataset').replace(/\/$/, '')
    mkdirSync(baseDir, { recursive: true })
    for (const [key, body] of written) {
      const name = key.split('/').pop()!
      writeFileSync(join(baseDir, name), body, 'utf8')
    }
    writeFileSync(join(baseDir, 'manifest.json'), manifestBody, 'utf8')
    mirror = baseDir
  }

  return { key: manifestKey, sha256, records: totalTargets, format: plugin.format, files, mirror,
    ...(guidanceRecords ? { guidance_records: guidanceRecords } : {}),
    ...(improvedResponseRecords ? { improved_response_records: improvedResponseRecords } : {}),
    ...(reviewSidecar ? { review_metadata: reviewSidecar } : {}),
    ...(graphContext ? { graph_context: graphContext } : {}),
    ...(cursor ? { cursor } : {}),
    correlation,
    ...(dataQuality ? { data_quality: dataQuality } : {}),
    ...(skipped.length ? { skipped } : {}),
    ...(trimmed.length ? { truncated: trimmed } : {}),
    ...(isKto ? {
      kto_weights: ktoLossWeights(opts.config as never),
      kto_weight_semantics: ktoWeightSemantics(),
    } : {}),
    ...(notes.length ? { strategy_notes: notes } : {}) }
}
