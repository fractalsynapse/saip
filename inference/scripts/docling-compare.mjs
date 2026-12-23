#!/usr/bin/env node
/**
 * Bounded live comparison harness for the Docling V2 PDF parser (#489).
 *
 * Preconditions:
 *   - `pnpm -r build` has produced `inference/dist` and `shared/dist`.
 *   - The live gateway has read access to the source PDF keys (R2 env loaded with --env-file=.env).
 *   - The Docling service is reachable at SAIP_DOCLING_BASE_URL, or --start is passed after the
 *     preflight grants enough RAM/VRAM headroom.
 *
 * The harness never mutates the live knowledge collections: both parsers run through an in-process
 * gateway with MemoryStorage, while the source PDF bytes are read from R2. That keeps the trial
 * bounded and lets us compare PDF.js and Docling on the exact same source bytes.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { freemem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, '../..')
const composePath = join(repoRoot, 'inference/docker-compose.yml')
const configPath = join(repoRoot, 'saip.yaml')
const extensionsDir = join(repoRoot, '.saip/extensions')

const DEFAULT_IDS = '2602.07590v1,2603.11249v4'
const DEFAULT_OUT = 'var/docling-comparison'
const DEFAULT_MIN_AVAILABLE_MB = 12 * 1024
const DEFAULT_MIN_FREE_VRAM_MB = 4 * 1024

const help = `Usage: node --env-file=.env inference/scripts/docling-compare.mjs [options]

Options:
  --ids <rev,rev>            arXiv source revisions to compare (default: ${DEFAULT_IDS})
  --out <dir>                Output directory (default: ${DEFAULT_OUT})
  --gateway <url>            Live gateway URL (default: SAIP_GATEWAY_URL or http://127.0.0.1:8711)
  --base-url <url>           Docling base URL (default: SAIP_DOCLING_BASE_URL or http://127.0.0.1:5001)
  --preset <preset>          Docling VLM preset (default: SAIP_DOCLING_VLM_PRESET or granite_docling_v2_500m)
  --min-available-mb <mb>    Required MemAvailable (default: ${DEFAULT_MIN_AVAILABLE_MB})
  --min-free-vram-mb <mb>    Required free VRAM if nvidia-smi is available (default: ${DEFAULT_MIN_FREE_VRAM_MB})
  --check                    Print preflight headroom and exit; never starts anything
  --start                    Start the pinned docling Compose profile after preflight grants headroom
  --help                     Show this help

Low headroom refuses both --start and the comparison; it never silently runs the model under
memory pressure. The comparison reads source PDFs from R2 and writes processed Markdown, structure,
assets and metrics under --out for each parser.
`

function parseArgs(argv) {
  const args = {
    ids: DEFAULT_IDS, out: DEFAULT_OUT, gateway: process.env.SAIP_GATEWAY_URL || 'http://127.0.0.1:8711',
    baseUrl: process.env.SAIP_DOCLING_BASE_URL || 'http://127.0.0.1:5001',
    preset: process.env.SAIP_DOCLING_VLM_PRESET || 'granite_docling_v2_500m',
    minAvailableMB: Number(process.env.SAIP_DOCLING_MIN_AVAILABLE_MB || DEFAULT_MIN_AVAILABLE_MB),
    minFreeVramMB: Number(process.env.SAIP_DOCLING_MIN_FREE_VRAM_MB || DEFAULT_MIN_FREE_VRAM_MB),
    check: false, start: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`)
      return argv[++i]
    }
    if (arg === '--help' || arg === '-h') { console.log(help); process.exit(0) }
    else if (arg === '--check') args.check = true
    else if (arg === '--start') args.start = true
    else if (arg === '--ids') args.ids = next()
    else if (arg === '--out') args.out = next()
    else if (arg === '--gateway') args.gateway = next()
    else if (arg === '--base-url') args.baseUrl = next()
    else if (arg === '--preset') args.preset = next()
    else if (arg === '--min-available-mb') args.minAvailableMB = Number(next())
    else if (arg === '--min-free-vram-mb') args.minFreeVramMB = Number(next())
    else throw new Error(`unknown argument: ${arg}`)
  }
  args.gateway = args.gateway.replace(/\/+$/, '')
  args.baseUrl = args.baseUrl.replace(/\/+$/, '')
  args.ids = args.ids.split(',').map((id) => id.trim()).filter(Boolean)
  if (!args.ids.length) throw new Error('at least one arXiv source revision is required')
  if (!Number.isFinite(args.minAvailableMB) || args.minAvailableMB < 0) throw new Error('invalid --min-available-mb')
  if (!Number.isFinite(args.minFreeVramMB) || args.minFreeVramMB < 0) throw new Error('invalid --min-free-vram-mb')
  return args
}

function availableMemoryMB() {
  try {
    const match = readFileSync('/proc/meminfo', 'utf8').match(/^MemAvailable:\s+(\d+)\s+kB$/m)
    if (match) return Math.round(Number(match[1]) / 1024)
  } catch { /* fall back below */ }
  return Math.round(freemem() / 1024 / 1024)
}

function vramFreeMB() {
  const result = spawnSync('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits'], { encoding: 'utf8' })
  if (result.status !== 0 || !result.stdout.trim()) return null
  const values = result.stdout.trim().split(/\s+/).map(Number).filter(Number.isFinite)
  return values.length ? Math.min(...values) : null
}

function qemuCount() {
  const result = spawnSync('pgrep', ['-c', 'qemu-system-x86'], { encoding: 'utf8' })
  if (result.status !== 0) return 0
  return Number(result.stdout.trim()) || 0
}

function preflight(args) {
  const availableMB = availableMemoryMB()
  const vramMB = vramFreeMB()
  const ok = availableMB !== null && availableMB >= args.minAvailableMB
    && (vramMB === null || vramMB >= args.minFreeVramMB)
  return {
    ok,
    availableMB,
    minAvailableMB: args.minAvailableMB,
    vramFreeMB: vramMB,
    minFreeVramMB: args.minFreeVramMB,
    qemuGuests: qemuCount(),
  }
}

function printPreflight(report) {
  console.log(JSON.stringify({ preflight: report }, null, 2))
  if (!report.ok) {
    console.error('Docling trial refused: not enough RAM/VRAM headroom; the Docling service was not started and no conversion ran.')
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function serviceReady(baseUrl, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/ready`, { signal: AbortSignal.timeout(5_000) })
      if (res.ok) return true
      if (res.status !== 404) { /* retry while the model warms */ }
    } catch { /* retry */ }
    await sleep(5_000)
  }
  return false
}

async function startService(args) {
  if (await serviceReady(args.baseUrl, 2_000)) return true
  let port = '5001'
  try { port = new URL(args.baseUrl).port || port } catch { /* use default */ }
  console.error(`Starting pinned docling Compose profile on host port ${port} ...`)
  const result = spawnSync('docker', ['compose', '-f', composePath, '--profile', 'docling', 'up', '-d', 'docling'], {
    stdio: 'inherit',
    env: { ...process.env, SAIP_DOCLING_PORT: process.env.SAIP_DOCLING_PORT || port },
  })
  if (result.status !== 0) throw new Error(`docker compose failed with exit ${result.status}`)
  return serviceReady(args.baseUrl, Number(process.env.SAIP_DOCLING_READY_TIMEOUT_MS || 900_000))
}

async function gatewayJson(args, path) {
  const token = process.env.SAIP_GATEWAY_TOKEN || process.env.SAIP_SUITE_TOKEN
  if (!token) throw new Error('SAIP_GATEWAY_TOKEN is required to read the live gateway index')
  const res = await fetch(`${args.gateway}${path}`, { headers: { authorization: `Bearer ${token}` } })
  if (!res.ok) throw new Error(`gateway ${path} returned ${res.status}`)
  return await res.json()
}

async function fetchAllDocuments(args) {
  const all = []
  for (let offset = 0; offset < 10_000; offset += 1000) {
    const page = await gatewayJson(args, `/v1/data/documents?limit=1000&offset=${offset}`)
    all.push(...(page.entries ?? []))
    if ((page.entries ?? []).length < 1000) break
  }
  return all
}

async function sourcePdf(rev, entries) {
  const entry = entries.find((candidate) => candidate.source_revision === rev)
  if (!entry) throw new Error(`arXiv revision ${rev} was not found in the live document index`)
  if (!entry.source_key) throw new Error(`document ${entry.id} has no source_key`)
  const { R2StorageProvider } = await import('../../shared/dist/index.js')
  const storage = new R2StorageProvider({
    endpoint: process.env.SAIP_R2_ENDPOINT,
    bucket: process.env.SAIP_R2_BUCKET,
    accessKeyId: process.env.SAIP_R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.SAIP_R2_SECRET_ACCESS_KEY,
  })
  const bytes = await storage.getBytes(entry.source_key)
  if (!bytes) throw new Error(`source PDF ${entry.source_key} is missing from R2`)
  return { entry, bytes: new Uint8Array(bytes) }
}

function metrics(processed, manifest, structure) {
  const headings = [...String(processed).matchAll(/^(#{1,6})\s+(.+)$/gm)].map((match) => ({
    depth: match[1].length, title: match[2].trim(),
  }))
  const isPageHeading = (title) => /^Page\s+\d+$/i.test(title)
  const structuralHeadings = (structure?.nodes ?? []).filter((node) => node.type === 'heading').map((node) => node.title)
  const tableSeparators = String(processed).match(/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/gm) ?? []
  const pipeRows = String(processed).match(/^\s*\|.*\|\s*$/gm) ?? []
  const formulaBlocks = String(processed).match(/^\$\$/gm) ?? []
  const latexCommands = String(processed).match(/\\[A-Za-z]+/g) ?? []
  const imageLinks = String(processed).match(/!\[[^\]]*\]\(assets\/[^)]+\)/g) ?? []
  const assets = manifest?.assets ?? []
  return {
    processedBy: manifest?.processed_by,
    docId: manifest?.id,
    bytes: Buffer.byteLength(String(processed)),
    headings: headings.length,
    semanticHeadings: headings.filter((heading) => !isPageHeading(heading.title)).length,
    pageHeadings: headings.filter((heading) => isPageHeading(heading.title)).length,
    structureHeadings: structuralHeadings.length,
    semanticStructureHeadings: structuralHeadings.filter((title) => !isPageHeading(String(title ?? ''))).length,
    pageMarkers: (String(processed).match(/<!--\s*page:\s*\d+\s*-->/g) ?? []).length,
    tableBlocks: tableSeparators.length,
    tableRows: pipeRows.length,
    formulaBlocks: formulaBlocks.length,
    latexCommands: latexCommands.length,
    imageLinks: imageLinks.length,
    assets: assets.length,
    firstHeadings: headings.slice(0, 20),
  }
}

const safe = (value) => String(value).replace(/[^A-Za-z0-9._-]+/g, '_') || 'document'

async function runParser(mode, rev, bytes, args) {
  const { MemoryStorage } = await import('../../shared/dist/index.js')
  const { createApp } = await import('../dist/index.js')
  const storage = new MemoryStorage()
  const env = {
    ...process.env,
    SAIP_STORAGE: 'memory',
    SAIP_EXTENSIONS_DIR: extensionsDir,
    SAIP_PDF_PARSER: mode,
    SAIP_DOCLING_BASE_URL: args.baseUrl,
    SAIP_DOCLING_VLM_PRESET: args.preset,
    SAIP_DOCLING_TIMEOUT_MS: process.env.SAIP_DOCLING_TIMEOUT_MS || '900000',
    SAIP_DOCLING_POLL_MS: process.env.SAIP_DOCLING_POLL_MS || '1000',
  }
  const ctx = await createApp({ configPath, storage, env })
  const service = ctx.dataDocuments
  const started = Date.now()
  const result = await service.ingestDocument({
    source: `${safe(rev)}.pdf`, source_type: 'document', content: bytes,
    collection: 'engineer-knowledge', origin: 'upload', max_bytes: 100 * 1024 * 1024,
  })
  const elapsedMs = Date.now() - started
  if (!result.ok) throw new Error(`${mode} parser failed: ${result.error.code}: ${result.error.message}`)
  const id = result.entry.id
  const processedKey = `knowledge/${id}/processed.md`
  const processed = (await storage.get(processedKey)) ?? ''
  const manifest = JSON.parse((await storage.get(`knowledge/${id}/manifest.json`)) ?? '{}')
  const structure = JSON.parse((await storage.get(`knowledge/${id}/structure.json`)) ?? '{}')
  return { id, processedKey, processed, manifest, structure, storage, elapsedMs }
}

async function writeCaptured(dir, rev, mode, capture) {
  const root = join(dir, 'papers', safe(rev), mode)
  mkdirSync(join(root, 'assets'), { recursive: true })
  writeFileSync(join(root, 'processed.md'), capture.processed)
  writeFileSync(join(root, 'manifest.json'), JSON.stringify(capture.manifest, null, 2))
  writeFileSync(join(root, 'structure.json'), JSON.stringify(capture.structure, null, 2))
  const assetKeys = await capture.storage.list(`knowledge/${capture.id}/assets/`)
  for (const key of assetKeys) {
    const data = await capture.storage.getBytes(key)
    if (!data) continue
    writeFileSync(join(root, 'assets', key.split('/').pop()), data)
  }
  return { root, assetKeys: assetKeys.map((key) => key.split('/').pop()) }
}

function summaryRow(rev, mode, metric, elapsedMs, processedBy) {
  return `| ${rev} | ${mode} | ${processedBy ?? ''} | ${metric.semanticHeadings} | ${metric.pageHeadings} | ${metric.pageMarkers} | ${metric.tableBlocks} | ${metric.tableRows} | ${metric.formulaBlocks} | ${metric.latexCommands} | ${metric.assets} | ${metric.imageLinks} | ${elapsedMs} |`
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const report = preflight(args)
  printPreflight(report)
  if (args.check) { process.exit(report.ok ? 0 : 2) }
  if (!report.ok) process.exit(2)
  if (args.start) {
    const ready = await startService(args)
    if (!ready) throw new Error(`Docling service did not become ready at ${args.baseUrl}/ready`)
  }
  if (!(await serviceReady(args.baseUrl))) {
    throw new Error(`Docling service is not ready at ${args.baseUrl}/ready; start the docling profile or pass --start`)
  }

  const outDir = resolve(repoRoot, args.out)
  mkdirSync(outDir, { recursive: true })
  const entries = await fetchAllDocuments(args)
  const rows = ['| Paper | Parser | processedBy | semantic headings | page headings | page markers | table blocks | pipe rows | formula blocks | LaTeX commands | assets | image links | ms |', '|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|']
  const evidence = []
  for (const rev of args.ids) {
    const { entry, bytes } = await sourcePdf(rev, entries)
    const pdfSha256 = createHash('sha256').update(bytes).digest('hex')
    const captures = {}
    for (const mode of ['pdfjs', 'docling']) {
      const capture = await runParser(mode, rev, bytes, args)
      const { assetKeys } = await writeCaptured(outDir, rev, mode, capture)
      const metric = metrics(capture.processed, capture.manifest, capture.structure)
      captures[mode] = { metric, elapsedMs: capture.elapsedMs, processedBy: capture.manifest.processed_by, id: capture.id, assetKeys }
      rows.push(summaryRow(rev, mode, metric, capture.elapsedMs, capture.manifest.processed_by))
    }
    const paper = {
      sourceRevision: rev, docId: entry.id, sourceKey: entry.source_key, pdfBytes: bytes.byteLength,
      pdfSha256, preset: args.preset, doclingBaseUrl: args.baseUrl, captures,
    }
    evidence.push(paper)
    writeFileSync(join(outDir, `comparison-${safe(rev)}.json`), JSON.stringify(paper, null, 2))
  }
  const stamp = new Date().toISOString()
  writeFileSync(join(outDir, 'comparison.json'), JSON.stringify({ generatedAt: stamp, preset: args.preset, papers: evidence }, null, 2))
  const summary = [
    '# Docling V2 vs PDF.js comparison', '',
    `Generated ${stamp}; preset \`${args.preset}\`; service \`${args.baseUrl}\`.`, '',
    ...rows, '',
    'Full processed Markdown, structure JSON, manifests and extracted assets are under `papers/<revision>/<parser>/`.',
    '',
  ].join('\n')
  writeFileSync(join(outDir, 'SUMMARY.md'), summary)
  console.log(summary)
  console.log(`Evidence written to ${outDir}`)
}

main().catch((error) => {
  console.error(error?.stack || String(error))
  process.exit(1)
})
