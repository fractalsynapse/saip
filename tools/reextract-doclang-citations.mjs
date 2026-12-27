#!/usr/bin/env node
/**
 * Re-extract selected DocLang citation identifiers from stored source PDFs (#567).
 *
 * The stored DocLang XML is the graph input. This maintenance tool reads the stored
 * source PDF with the local pdftotext utility, proposes reference-window identifier
 * repairs, validates the committed repair plan against those local proposals, and
 * updates the stored DocLang XML plus its manifest checksum when --apply is passed.
 * It never invokes Docling and never changes a document that has no planned repair.
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../inference/dist/lib/config.js'
import { storageProviderFor } from '../shared/dist/storage.js'
import { repairDocLangCitationIdentifiers } from '../inference/dist/lib/doclang-citation-repair.js'

const DEFAULT_PLAN = 'docs/reports/2026-12-27-graph-precision-phase6-doclang-repairs.json'
const DEFAULT_OUT = 'docs/reports/2026-12-27-graph-precision-phase6-doclang-reextraction.json'
const opts = { plan: DEFAULT_PLAN, out: undefined, apply: false, help: false }
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i]
  const value = () => process.argv[++i]
  if (arg === '--plan') opts.plan = value()
  else if (arg.startsWith('--plan=')) opts.plan = arg.slice('--plan='.length)
  else if (arg === '--out') opts.out = value()
  else if (arg.startsWith('--out=')) opts.out = arg.slice('--out='.length)
  else if (arg === '--apply') opts.apply = true
  else if (arg === '--help' || arg === '-h') opts.help = true
}
if (opts.help) {
  console.log('Usage: node tools/reextract-doclang-citations.mjs [--plan <file>] [--out <file>] [--apply]')
  process.exit(0)
}
for (const line of readFileSync('.env', 'utf8').split('\n')) {
  const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim())
  if (!match) continue
  let value = match[2].trim()
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1)
  process.env[match[1]] ??= value
}

function pdfText(bytes) {
  const dir = mkdtempSync(join(tmpdir(), 'saip-doclang-'))
  const path = join(dir, 'source.pdf')
  try {
    writeFileSync(path, bytes)
    return execFileSync('pdftotext', [path, '-'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const plan = JSON.parse(readFileSync(opts.plan, 'utf8'))
const storage = await storageProviderFor({ config: loadConfig('saip.yaml') })
try {
  const documentIds = [...new Set([...plan.documents, ...plan.repairs.map((repair) => repair.document_id)])]
  const evidence = {
    schema: 'saip.graph-doclang-citation-reextraction.v1',
    issue: plan.issue,
    phase: plan.phase,
    applied: opts.apply,
    plan: opts.plan,
    method: plan.method,
    documents: [],
    repairs: [],
    rejected: [],
  }
  for (const documentId of documentIds) {
    const manifestKey = `knowledge/${documentId}/manifest.json`
    const manifestRaw = await storage.get(manifestKey)
    if (!manifestRaw) throw new Error(`missing manifest ${manifestKey}`)
    const manifest = JSON.parse(manifestRaw)
    const doclangKey = typeof manifest.doclang_key === 'string' ? manifest.doclang_key : `knowledge/${documentId}/doclang.dclg.xml`
    const sourceKey = typeof manifest.source_key === 'string' ? manifest.source_key : undefined
    if (!sourceKey) throw new Error(`missing source_key for ${documentId}`)
    const xml = await storage.get(doclangKey)
    const sourceBytes = await storage.getBytes(sourceKey)
    if (xml === undefined || !sourceBytes) throw new Error(`missing stored source/DocLang for ${documentId}`)
    const sourceText = pdfText(sourceBytes)
    const candidates = repairDocLangCitationIdentifiers(xml, sourceText)
    const planned = plan.repairs.filter((repair) => repair.document_id === documentId)
    const accepted = []
    for (const repair of planned) {
      const found = candidates.repairs.some((candidate) => candidate.from === repair.from && candidate.to === repair.to)
      if (!found) evidence.rejected.push({ document_id: documentId, reason: 'not a local source-window candidate', ...repair })
      else accepted.push({ from: repair.from, to: repair.to })
    }
    if (accepted.length === 0) {
      evidence.documents.push({ document_id: documentId, doclang_key: doclangKey, changed: false, repairs: 0 })
      continue
    }
    const result = repairDocLangCitationIdentifiers(xml, sourceText, (repair) => accepted.some((item) => item.from === repair.from && item.to === repair.to))
    if (!result.changed || result.repairs.length !== accepted.length) throw new Error(`planned repairs did not apply cleanly for ${documentId}`)
    const beforeSha = createHash('sha256').update(xml).digest('hex')
    const afterSha = createHash('sha256').update(result.xml).digest('hex')
    evidence.documents.push({ document_id: documentId, doclang_key: doclangKey, changed: true, before_sha256: beforeSha, after_sha256: afterSha, repairs: result.repairs.length })
    for (const repair of result.repairs) evidence.repairs.push({ document_id: documentId, ...repair })
    if (opts.apply) {
      await storage.put(doclangKey, result.xml)
      manifest.doclang_sha256 = afterSha
      await storage.put(manifestKey, `${JSON.stringify(manifest, null, 2)}\n`)
    }
  }
  if (evidence.rejected.length) {
    throw new Error(`repair plan contains ${evidence.rejected.length} non-local candidate(s)`)
  }
  const out = opts.out ?? (opts.apply ? DEFAULT_OUT : undefined)
  if (out) writeFileSync(out, `${JSON.stringify(evidence, null, 2)}\n`)
  console.log(JSON.stringify({ out, applied: opts.apply, documents: evidence.documents, repairs: evidence.repairs.length }, null, 2))
} finally {
  await storage.close?.()
}
