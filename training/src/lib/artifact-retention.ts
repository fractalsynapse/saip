/**
 * Artifact retention (#409) — the automated form of the disk-full incident's manual cleanup.
 *
 * Every knowledge_embedding job writes a ~3.2 GiB merged full model and optimizer checkpoints next
 * to the ~41 MiB LoRA adapter that is the actual artifact. Nothing pruned them; the root filesystem
 * hit ENOSPC during an image pull and the docker daemon's name index corrupted. This module closes
 * that accumulation path with two hard invariants, proven on synthetic trees in the tests:
 *
 * 1. Only two kinds of thing are EVER deletable: top-level `checkpoint-*` directories (optimizer
 *    state, useful only mid-run) and the top-level merged `model.safetensors` (reproducible from
 *    base + adapter; no code reads it). Every LoRA adapter file, manifest, and provenance record
 *    survives at any age.
 * 2. Only jobs whose adapter was PUBLISHED are eligible, and the newest `keepLastN` job outputs
 *    keep everything regardless. An unpublished job's raw output may be the only copy of its
 *    adapter — pruning it would destroy the artifact, which is the opposite of this module's job.
 *
 * Retention is maintenance, not a verdict: callers run it best-effort and a failure here must never
 * fail a training job.
 */
import { readdirSync, statSync, lstatSync, rmSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

export interface RetentionEntry {
  jobId: string
  dir: string
  mtimeMs: number
  promoted: boolean
}

/**
 * The keep-list, pure: newest `keepLastN` entries (by mtime, across all roots) stay intact; among
 * the rest, only promoted entries are prunable. Input order never decides what survives.
 */
export function selectPrunable(entries: RetentionEntry[], keepLastN: number): RetentionEntry[] {
  const sorted = [...entries].sort((a, b) => b.mtimeMs - a.mtimeMs)
  const keep = Math.max(0, keepLastN)
  return sorted.slice(keep).filter((e) => e.promoted)
}

export interface Deletion {
  path: string
  kind: 'checkpoint-dir' | 'merged-weights'
  bytes: number
}

export interface JobPlan {
  jobId: string
  dir: string
  deletions: Deletion[]
  bytes: number
}

export interface RetentionReport {
  dryRun: boolean
  /** Job ids inside the keep window or unpublished — everything of theirs survives. */
  kept: string[]
  pruned: JobPlan[]
  totalBytes: number
  skippedRoots: string[]
}

export interface RetentionOptions {
  keepLastN?: number
  dryRun?: boolean
  /** Promotion evidence, injected: production reads the registry, tests say yes/no directly. */
  isPromoted: (jobId: string) => Promise<boolean> | boolean
}

/** Recursive byte size of a directory, never following symlinks out of the tree. */
function dirBytes(dir: string): number {
  let total = 0
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name)
    if (ent.isSymbolicLink()) continue
    if (ent.isDirectory()) total += dirBytes(p)
    else if (ent.isFile()) total += statSync(p).size
  }
  return total
}

/**
 * The deletable set of one job dir: top-level `checkpoint-*` directories and the top-level merged
 * `model.safetensors`. Nothing else is ever listed — the adapter, config, manifests, tokenizer,
 * and logs are the artifact's provenance and survive every sweep.
 */
function deletionsFor(dir: string): Deletion[] {
  const out: Deletion[] = []
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name)
    if (ent.isDirectory() && /^checkpoint-/.test(ent.name)) {
      out.push({ path: p, kind: 'checkpoint-dir', bytes: dirBytes(p) })
    } else if (ent.isFile() && ent.name === 'model.safetensors') {
      out.push({ path: p, kind: 'merged-weights', bytes: lstatSync(p).size })
    }
  }
  return out
}

/**
 * Scan the roots, apply the keep-list, and (unless dry-run) delete exactly the planned paths.
 * A missing root is skipped, not an error — deployments without the legacy tree still sweep.
 */
export async function runRetention(roots: string[], opts: RetentionOptions): Promise<RetentionReport> {
  const keepLastN = opts.keepLastN ?? 3
  const dryRun = opts.dryRun ?? false
  const report: RetentionReport = { dryRun, kept: [], pruned: [], totalBytes: 0, skippedRoots: [] }

  const entries: RetentionEntry[] = []
  for (const root of roots) {
    let ents
    try {
      ents = readdirSync(root, { withFileTypes: true })
    } catch {
      report.skippedRoots.push(root)
      continue
    }
    for (const ent of ents) {
      if (!ent.isDirectory() || ent.isSymbolicLink()) continue
      const dir = join(root, ent.name)
      entries.push({ jobId: ent.name, dir, mtimeMs: statSync(dir).mtimeMs, promoted: false })
    }
  }

  // Resolve promotion only for candidates outside the keep window — recent jobs need no registry read.
  const sorted = [...entries].sort((a, b) => b.mtimeMs - a.mtimeMs)
  const keep = Math.max(0, keepLastN)
  for (const e of sorted.slice(keep)) {
    e.promoted = await opts.isPromoted(e.jobId)
  }
  const prunable = selectPrunable(entries, keep)
  const prunableIds = new Set(prunable.map((e) => e.jobId))
  report.kept = entries.filter((e) => !prunableIds.has(e.jobId)).map((e) => e.jobId)

  for (const e of prunable) {
    const deletions = deletionsFor(e.dir)
    if (!deletions.length) continue
    const bytes = deletions.reduce((a, d) => a + d.bytes, 0)
    report.pruned.push({ jobId: e.jobId, dir: e.dir, deletions, bytes })
    report.totalBytes += bytes
    if (!dryRun) {
      for (const d of deletions) {
        if (d.kind === 'checkpoint-dir') rmSync(d.path, { recursive: true, force: true })
        else unlinkSync(d.path)
      }
    }
  }
  return report
}
