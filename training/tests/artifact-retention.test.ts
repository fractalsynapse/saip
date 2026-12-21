/**
 * Artifact retention (#409): the selector and the tree walk, proven on synthetic trees.
 *
 * The disk-full incident's manual cleanup established the keep-list by hand; these tests make it
 * law. Only two kinds of thing are ever deletable — optimizer `checkpoint-*` directories and merged
 * `model.safetensors` full-model weights — and only for jobs whose adapter was published, outside
 * the keep-last-N window. Every LoRA adapter file, manifest, and provenance record survives at any
 * age, and an unpublished job is never pruned no matter how old.
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { selectPrunable, runRetention, type RetentionEntry } from '../src/lib/artifact-retention.js'

/** A synthetic job output: adapter files + manifest always; checkpoint/merged weights optional. */
function jobDir(root: string, jobId: string, opts: { checkpoint?: boolean; merged?: boolean; ageSec?: number } = {}) {
  const dir = join(root, jobId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'adapter_model.safetensors'), 'LORA-BYTES')
  writeFileSync(join(dir, 'adapter_config.json'), '{"r":32}')
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ training_run: jobId }))
  writeFileSync(join(dir, 'debug.log'), 'log')
  if (opts.checkpoint) {
    const ck = join(dir, 'checkpoint-79')
    mkdirSync(ck, { recursive: true })
    writeFileSync(join(ck, 'optimizer.pt'), 'X'.repeat(4096))
    writeFileSync(join(ck, 'scheduler.pt'), 'Y'.repeat(1024))
  }
  if (opts.merged) writeFileSync(join(dir, 'model.safetensors'), 'Z'.repeat(8192))
  if (opts.ageSec) {
    const t = new Date(Date.now() - opts.ageSec * 1000)
    utimesSync(dir, t, t)
  }
  return dir
}

const entry = (jobId: string, mtimeMs: number, promoted: boolean): RetentionEntry =>
  ({ jobId, dir: `/fake/${jobId}`, mtimeMs, promoted })

describe('selectPrunable — the keep-list is law', () => {
  it('keeps the newest N intact regardless of promotion, prunes only promoted older ones', () => {
    const entries = [
      entry('old-promoted', 1000, true),
      entry('old-unpromoted', 2000, false),
      entry('new-promoted', 3000, true),
      entry('newest-unpromoted', 4000, false),
    ]
    const prunable = selectPrunable(entries, 2)
    expect(prunable.map((e) => e.jobId)).toEqual(['old-promoted'])
  })

  it('an unpublished job is NEVER prunable, at any age, with any keep-last-N', () => {
    const entries = [entry('ancient-unpromoted', 1, false), entry('recent-promoted', 2, true)]
    // keepLastN=0 exposes everything to eligibility: only the promoted one may be selected.
    expect(selectPrunable(entries, 0).map((e) => e.jobId)).toEqual(['recent-promoted'])
    expect(selectPrunable([entry('ancient-unpromoted', 1, false)], 0)).toEqual([])
  })

  it('keepLastN larger than the population keeps everything', () => {
    const entries = [entry('a', 1, true), entry('b', 2, true)]
    expect(selectPrunable(entries, 10)).toEqual([])
  })

  it('ordering is by mtime, not input order (a readdir must not decide what survives)', () => {
    const entries = [entry('newest', 3000, true), entry('oldest', 1000, true), entry('middle', 2000, true)]
    expect(selectPrunable(entries, 1).map((e) => e.jobId)).toEqual(['middle', 'oldest']) // newest-first, deterministic
  })
})

describe('runRetention — synthetic trees', () => {
  it('dry-run reports the exact plan and touches NOTHING', async () => {
    const root = mkdtempSync(join(tmpdir(), 'saip-ret-'))
    const old = jobDir(root, 'train-old', { checkpoint: true, merged: true, ageSec: 9000 })
    jobDir(root, 'train-new', { checkpoint: true, merged: true })
    const report = await runRetention([root], { keepLastN: 1, dryRun: true, isPromoted: async (id) => id === 'train-old' })
    expect(report.dryRun).toBe(true)
    expect(report.pruned.map((p) => p.jobId)).toEqual(['train-old'])
    const paths = report.pruned[0].deletions.map((d) => d.path).sort()
    expect(paths).toEqual([join(old, 'checkpoint-79'), join(old, 'model.safetensors')].sort())
    expect(report.pruned[0].bytes).toBeGreaterThan(0)
    // nothing deleted
    expect(existsSync(join(old, 'checkpoint-79', 'optimizer.pt'))).toBe(true)
    expect(existsSync(join(old, 'model.safetensors'))).toBe(true)
    rmSync(root, { recursive: true, force: true })
  })

  it('apply deletes ONLY checkpoint dirs and merged weights; adapter, config, manifest, log survive', async () => {
    const root = mkdtempSync(join(tmpdir(), 'saip-ret-'))
    const old = jobDir(root, 'train-old', { checkpoint: true, merged: true, ageSec: 9000 })
    const newer = jobDir(root, 'train-new', { checkpoint: true, merged: true })
    const report = await runRetention([root], { keepLastN: 1, isPromoted: async () => true })
    expect(report.pruned.map((p) => p.jobId)).toEqual(['train-old'])
    expect(existsSync(join(old, 'checkpoint-79'))).toBe(false)
    expect(existsSync(join(old, 'model.safetensors'))).toBe(false)
    for (const f of ['adapter_model.safetensors', 'adapter_config.json', 'manifest.json', 'debug.log']) {
      expect(existsSync(join(old, f)), `${f} must survive`).toBe(true)
    }
    // the keep-window job is untouched, wholesale
    expect(existsSync(join(newer, 'checkpoint-79', 'optimizer.pt'))).toBe(true)
    expect(existsSync(join(newer, 'model.safetensors'))).toBe(true)
    rmSync(root, { recursive: true, force: true })
  })

  it('an unpublished old job keeps its checkpoints and merged weights', async () => {
    const root = mkdtempSync(join(tmpdir(), 'saip-ret-'))
    const old = jobDir(root, 'train-unpublished', { checkpoint: true, merged: true, ageSec: 9000 })
    jobDir(root, 'train-new', {})
    const report = await runRetention([root], { keepLastN: 1, isPromoted: async () => false })
    expect(report.pruned).toEqual([])
    expect(existsSync(join(old, 'checkpoint-79'))).toBe(true)
    expect(existsSync(join(old, 'model.safetensors'))).toBe(true)
    rmSync(root, { recursive: true, force: true })
  })

  it('multiple roots pool into one keep-last-N window (newest across roots survives)', async () => {
    const a = mkdtempSync(join(tmpdir(), 'saip-ret-a-'))
    const b = mkdtempSync(join(tmpdir(), 'saip-ret-b-'))
    jobDir(a, 'train-a-old', { checkpoint: true, ageSec: 9000 })
    const newest = jobDir(b, 'train-b-new', { checkpoint: true })
    const report = await runRetention([a, b], { keepLastN: 1, isPromoted: async () => true })
    expect(report.pruned.map((p) => p.jobId)).toEqual(['train-a-old'])
    expect(existsSync(join(newest, 'checkpoint-79'))).toBe(true)
    rmSync(a, { recursive: true, force: true })
    rmSync(b, { recursive: true, force: true })
  })

  it('a missing root is skipped, not an error; files at root level are not job dirs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'saip-ret-'))
    writeFileSync(join(root, 'stray-file.txt'), 'x')
    const report = await runRetention([root, join(root, 'does-not-exist')], { keepLastN: 0, isPromoted: async () => true })
    expect(report.skippedRoots.length).toBe(1)
    expect(report.pruned).toEqual([])
    expect(existsSync(join(root, 'stray-file.txt'))).toBe(true)
    rmSync(root, { recursive: true, force: true })
  })

  it('a job dir with nothing deletable produces no prune entry (adapter-only outputs stay whole)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'saip-ret-'))
    jobDir(root, 'train-adapter-only', { ageSec: 9000 })
    const report = await runRetention([root], { keepLastN: 0, isPromoted: async () => true })
    expect(report.pruned).toEqual([])
    rmSync(root, { recursive: true, force: true })
  })
})
