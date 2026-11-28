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
import type { LearningJobRecord, StorageProvider } from '@saip/shared'
import { canonicalRow, compareRows, findStrategy, type StrategyRow, type TrainingStrategyPlugin } from './strategy.js'
import { hostPath } from './workspace.js'

/** One exported file, target bucket or rejected sidecar. */
export interface DatasetFile {
  key: string
  sha256: string
  records: number
  weight?: number
  role: 'target' | 'rejected'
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
  mirror?: string
}

export interface DatasetExportOptions {
  job: LearningJobRecord
  storage: StorageProvider
  strategies: TrainingStrategyPlugin[]
  /** Directory mirroring the worker's `/app/data`, e.g. `SAIP_TRAINING_DATA_DIR`. */
  mirrorDir?: string
  /** Test-only: reverse row order to prove the determinism check can fail. */
  unsortForCanary?: boolean
}

/**
 * Magnitude buckets. Three, not a continuous scale: a scalar weight per file is all the trainer
 * accepts, and an arbitrary number of near-identical files would buy nothing but complexity.
 * Thresholds are on `weight = |reward| / 3`, so they read as reward magnitudes of 2 and 1.
 */
const BUCKETS: Array<{ name: string; weight: number; min: number }> = [
  { name: 'strong', weight: 1.0, min: 2 / 3 },
  { name: 'moderate', weight: 0.6, min: 1 / 3 },
  { name: 'light', weight: 0.3, min: 0 },
]

/** Alpaca row plus the audit fields the preprocessor ignores. */
interface AlpacaRow {
  instruction: string
  input: string
  output: string
  weight?: number
  label?: string
  provenance?: Record<string, string>
  created_at: string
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
  return JSON.stringify(out)
}

/**
 * Fold the conversation into alpaca targets.

 * Context turns (no label) are never targets; they accumulate into the next target's `instruction` so
 * the model still sees what was asked. Rejected turns are emitted separately and excluded from training.
 */
function shape(rows: StrategyRow[]): { targets: Map<string, AlpacaRow[]>; rejected: AlpacaRow[] } {
  const targets = new Map<string, AlpacaRow[]>(BUCKETS.map((b) => [b.name, []]))
  const rejected: AlpacaRow[] = []
  const context: string[] = []

  for (const row of rows) {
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
    const alpaca: AlpacaRow = {
      instruction: render() + row.content,
      input: '',
      output: row.content,
      created_at: row.created_at,
      ...(row.provenance ? { provenance: { ...row.provenance } } : {}),
      ...(row.weight !== undefined ? { weight: row.weight } : {}),
      label: row.label,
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
  return { targets, rejected }
}

export async function exportDataset(opts: DatasetExportOptions): Promise<DatasetExportResult> {
  const plugin = findStrategy(opts.strategies, opts.job.strategy)
  if (!plugin) {
    throw new Error(`no strategy plugin registered for "${opts.job.strategy}" — available: ${opts.strategies.map((s) => s.name).join(', ') || 'none'}`)
  }

  const rows = await plugin.build({ storage: opts.storage, job: opts.job })
  const ordered = opts.unsortForCanary ? [...rows].reverse() : [...rows].sort(compareRows)
  const { targets, rejected } = shape(ordered)

  const dir = `jobs/${opts.job.id}/dataset`
  const files: DatasetFileEntry[] = []
  const written = new Map<string, string>()
  const digest = createHash('sha256')
  let totalTargets = 0

  // Buckets in fixed order: the hash must not depend on which ones happened to be populated first.
  for (const bucket of BUCKETS) {
    const rowsIn = targets.get(bucket.name) ?? []
    if (!rowsIn.length) continue
    const body = rowsIn.map(alpacaLine).join('\n') + '\n'
    const key = `${dir}/corrective_sft.${bucket.name}.jsonl`
    written.set(key, body)
    files.push({ key, sha256: createHash('sha256').update(body, 'utf8').digest('hex'), records: rowsIn.length, weight: bucket.weight, role: 'target' })
    digest.update(body)
    totalTargets += rowsIn.length
  }

  if (!totalTargets) {
    // An export with nothing to learn from is exactly the silent failure this stage exists to stop:
    // the job would "succeed" and the adapter would shift toward forgetting.
    throw new Error(`${plugin.name}: no positively-rated turns in the resolved corpus (${rejected.length} rejected) — refusing to export an empty training set`)
  }

  // Rejected sidecar: mirrored and hashed for audit, never referenced by the generated config.
  const rejectedBody = rejected.map(alpacaLine).join('\n') + (rejected.length ? '\n' : '')
  const rejectedKey = `${dir}/rejected.jsonl`
  if (rejected.length) {
    written.set(rejectedKey, rejectedBody)
    files.push({ key: rejectedKey, sha256: createHash('sha256').update(rejectedBody, 'utf8').digest('hex'), records: rejected.length, role: 'rejected' })
  }

  const sha256 = digest.digest('hex')
  const manifestKey = `${dir}/manifest.json`
  const manifestBody = JSON.stringify(
    {
      key: manifestKey,
      sha256,
      records: totalTargets,
      format: plugin.format,
      strategy: plugin.name,
      files,
      rejected_records: rejected.length,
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

  return { key: manifestKey, sha256, records: totalTargets, format: plugin.format, files, mirror }
}
