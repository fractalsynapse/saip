#!/usr/bin/env node
/**
 * retention-sweep.mjs — the operator's manual artifact sweep (#409).
 *
 * Runs INSIDE the training gateway container, where both roots are visible (/app/output is the
 * adapter-output volume, /app/legacy-output the bind-mounted host var/adapter-output tree) and the
 * R2 registry credentials are present. The automatic sweep on job completion uses the same module
 * and the same promotion evidence; this script is for reclaiming space NOW without waiting for a
 * job, and for inspecting the plan before touching disk.
 *
 * Invocation (from the repo root):
 *   docker cp training/scripts/retention-sweep.mjs training-training-api-1:/tmp/retention-sweep.mjs
 *   # dry-run (default): print the exact plan, touch nothing
 *   docker exec training-training-api-1 node /tmp/retention-sweep.mjs
 *   # apply: delete exactly the planned paths
 *   docker exec training-training-api-1 node /tmp/retention-sweep.mjs --apply
 *   # options: --keep-last N (default 3), --roots /app/output:/app/legacy-output
 *
 * Promotion evidence is the REAL registry: a job is prunable only when a published version's
 * manifest names it as training_run. The bucket is passed explicitly from the container env —
 * storageProviderFor reads it from config, not from the environment directly.
 *
 * Safety contract (enforced by lib/artifact-retention.ts, proven by its synthetic-tree tests):
 * only top-level checkpoint-* dirs and merged model.safetensors are ever deleted; every adapter
 * file, config, manifest, and provenance record survives; unpublished jobs are never pruned.
 */
import { storageProviderFor } from '/app/shared/dist/index.js'
import { runRetention } from '/app/training/dist/lib/artifact-retention.js'

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const opt = (name, dflt) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : dflt
}
const apply = flag('--apply')
const keepLastN = Number(opt('--keep-last', '3'))
const roots = opt('--roots', '/app/output:/app/legacy-output').split(':').filter(Boolean)

const storage = await storageProviderFor({
  log: () => {},
  config: { storage: { r2: { bucket: process.env.SAIP_R2_BUCKET, endpoint: process.env.SAIP_R2_ENDPOINT } } },
})
const idx = JSON.parse((await storage.get('adapters/_index.json')) ?? '{}')
const promotedJobs = new Set()
let versions = 0
for (const [name, entry] of Object.entries(idx.adapters ?? {})) {
  for (const v of Object.keys(entry.versions ?? {})) {
    const raw = await storage.get(`adapters/${name}/v${String(v).padStart(6, '0')}/manifest.json`)
    if (!raw) continue
    versions++
    try {
      const m = JSON.parse(raw)
      if (m.training_run) promotedJobs.add(m.training_run)
    } catch { /* corrupt manifest is not evidence */ }
  }
}
console.log(`registry evidence: ${versions} published versions, ${promotedJobs.size} distinct training runs`)
console.log(`mode: ${apply ? 'APPLY' : 'DRY-RUN'} | keep-last: ${keepLastN} | roots: ${roots.join(', ')}`)

const report = await runRetention(roots, {
  keepLastN,
  dryRun: !apply,
  isPromoted: async (id) => promotedJobs.has(id),
})
console.log(`roots skipped: ${JSON.stringify(report.skippedRoots)}`)
console.log(`job dirs kept intact: ${report.kept.length}`)
console.log(`prunable jobs: ${report.pruned.length} | ${apply ? 'reclaimed' : 'reclaimable'}: ${(report.totalBytes / 1024 ** 3).toFixed(2)} GiB`)
let checkpoints = 0
let merged = 0
for (const p of report.pruned) {
  for (const d of p.deletions) {
    if (d.kind === 'checkpoint-dir') checkpoints++
    else merged++
  }
  console.log(`  ${p.jobId}: ${(p.bytes / 1024 ** 3).toFixed(2)} GiB [${p.deletions.map((d) => `${d.kind}:${d.path.split('/').pop()}`).join(', ')}]`)
}
console.log(`deletion kinds: checkpoint-dir=${checkpoints} merged-weights=${merged}`)
if (!apply) console.log('dry-run: nothing was deleted. Re-run with --apply to execute exactly this plan.')
