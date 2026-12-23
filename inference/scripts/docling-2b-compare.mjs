#!/usr/bin/env node
/**
 * Isolated Granite Docling 2B validation/compare harness (#489).
 *
 * Modes:
 *   --self-check                  compare the saved 500M comparison against itself (hermetic diff self-check)
 *   --diff [--base dir] [--candidate dir]   compare an existing candidate output to the saved 500M results
 *   --run                         stop 500M, start 2B under the same compose isolation, run the comparison,
 *                                 sample nvidia-smi VRAM, restore 500M in a finally block
 *
 * Structural fidelity is derived from each side's persisted processed Markdown and manifest assets with
 * the current structure extractor, not from the historical structure.json sidecar, so the 500M results
 * saved before the structure-persistence fix remain directly comparable.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, '../..')
const savedComparisonDir = join(repoRoot, 'var', 'docling-comparison')
const reportDir = join(savedComparisonDir, '2b')
const candidateDirDefault = join(reportDir, 'candidate')
const dockerComposeFiles = [
  join(repoRoot, 'inference', 'docker-compose.yml'),
  join(repoRoot, 'inference', 'docker-compose.gpu.yml'),
]
const CATEGORIES = ['sections', 'paragraphs', 'tables', 'formulas', 'figures', 'page_provenance', 'image_assets']
const PRESET_500M = 'granite_docling_v2_500m'
const PRESET_2B = 'granite_docling_v2_2b'
const SERVICE_CONTAINER = 'inference-docling-1'
const SERVICE_URL = 'http://127.0.0.1:5001'

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))
const ensureDir = (path) => mkdirSync(path, { recursive: true })

function usage() {
  return [
    'Usage: node inference/scripts/docling-2b-compare.mjs <mode> [options]',
    '',
    'Modes (choose one):',
    '  --self-check                         Feed saved 500M results as both sides and require exact structural match',
    '  --diff                               Compare existing candidate output with saved 500M results',
    '  --run                                Isolated lifecycle: stop 500M, start 2B, compare, sample VRAM, restore 500M',
    '',
    'Options:',
    '  --base <dir>                         Saved 500M comparison directory (default var/docling-comparison)',
    '  --candidate <dir>                    Candidate comparison directory (default var/docling-comparison/2b/candidate)',
    '  --ids <rev[,rev]>                    arXiv source revisions for --run (default: papers in base comparison.json)',
    '  --out <path>                         JSON report path (default var/docling-comparison/2b/<mode>.json)',
    '  --timeout-ms <n>                     Docling comparison timeout for --run (default 3600000)',
    '  --sample-ms <n>                      nvidia-smi VRAM sampling interval for --run (default 500)',
    '  --help                               Show this usage',
  ].join('\n')
}

function parseArgs(argv) {
  const args = { mode: undefined }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    const value = () => {
      if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) throw new Error(`${token} requires a value`)
      return argv[++i]
    }
    if (token === '--') continue
    else if (token === '--help' || token === '-h') args.help = true
    else if (token === '--self-check') args.mode = 'self-check'
    else if (token === '--diff') args.mode = 'diff'
    else if (token === '--run') args.mode = 'run'
    else if (token === '--base') args.base = resolve(value())
    else if (token === '--candidate') args.candidate = resolve(value())
    else if (token === '--ids') args.ids = value().split(',').map((id) => id.trim()).filter(Boolean)
    else if (token === '--out') args.out = resolve(value())
    else if (token === '--timeout-ms') args.timeoutMs = Number(value())
    else if (token === '--sample-ms') args.sampleMs = Number(value())
    else throw new Error(`unknown argument: ${token}`)
  }
  return args
}

async function loadExtractor() {
  const module = await import(new URL('../dist/lib/structure-extractor.js', import.meta.url))
  if (typeof module.extractDocumentGraph !== 'function') throw new Error('inference dist is missing extractDocumentGraph; run pnpm --filter @saip/inference build')
  return module.extractDocumentGraph
}

function analyzePaper(baseDir, revision, extractDocumentGraph) {
  const paperDir = join(baseDir, 'papers', revision, 'docling')
  const processedPath = join(paperDir, 'processed.md')
  const manifestPath = join(paperDir, 'manifest.json')
  if (!existsSync(processedPath) || !existsSync(manifestPath)) {
    throw new Error(`missing processed.md or manifest.json for ${revision} under ${baseDir}`)
  }
  const processed = readFileSync(processedPath, 'utf8')
  const manifest = readJson(manifestPath)
  const manifestAssets = (Array.isArray(manifest.assets) ? manifest.assets : [])
    .map((asset) => ({
      key: String(asset.key ?? ''),
      mime: String(asset.mime ?? ''),
      sha256: String(asset.sha256 ?? ''),
      size_bytes: Number(asset.size_bytes ?? 0),
      alt: asset.alt ?? null,
    }))
    .sort((a, b) => a.key.localeCompare(b.key))
  const storedFiles = existsSync(join(paperDir, 'assets'))
    ? readdirSync(join(paperDir, 'assets')).sort()
    : []
  const graph = extractDocumentGraph(processed, '.pdf', {
    ...(manifestAssets.length ? { assets: manifestAssets.map((asset) => ({ key: asset.key, mime: asset.mime, ...(asset.alt ? { alt: asset.alt } : {}) })) } : {}),
  })
  const nodes = Array.isArray(graph.nodes) ? graph.nodes : []
  const ofType = (type) => nodes.filter((node) => node.type === type)
  const pageNumbers = ofType('page').map((node) => Number(node.page ?? 0)).filter((page) => page > 0)
  const pages = pageNumbers.length ? Math.max(...pageNumbers) : 0
  const categories = {
    sections: ofType('heading').map((node) => ({ depth: node.depth ?? null, title: node.title ?? null })),
    paragraphs: ofType('paragraph').map((node) => String(node.text ?? '')),
    tables: ofType('table').map((node) => ({ rows: node.rows ?? null, columns: node.columns ?? null, title: node.title ?? null })),
    formulas: ofType('formula').map((node) => String(node.formula ?? '')),
    figures: ofType('asset').map((node) => ({ asset_key: node.asset_key ?? null, caption: node.caption ?? null })),
    page_provenance: pageNumbers,
    image_assets: { manifest: manifestAssets, stored_files: storedFiles },
  }
  return { dir: paperDir, pages, categories, processedBytes: Buffer.byteLength(processed) }
}

function categoryCount(category, value) {
  if (category === 'image_assets') return { manifest: value.manifest.length, stored_files: value.stored_files.length }
  return Array.isArray(value) ? value.length : null
}

function firstDifference(base, candidate) {
  if (Array.isArray(base) && Array.isArray(candidate)) {
    const length = Math.max(base.length, candidate.length)
    for (let i = 0; i < length; i += 1) {
      if (JSON.stringify(base[i]) !== JSON.stringify(candidate[i])) return { index: i, base: base[i] ?? null, candidate: candidate[i] ?? null }
    }
  }
  return null
}

function comparePaper(baseDir, candidateDir, revision, extractDocumentGraph) {
  const base = analyzePaper(baseDir, revision, extractDocumentGraph)
  const candidate = analyzePaper(candidateDir, revision, extractDocumentGraph)
  const categories = {}
  let identical = true
  for (const key of CATEGORIES) {
    const exact = JSON.stringify(base.categories[key]) === JSON.stringify(candidate.categories[key])
    if (!exact) identical = false
    const baseCount = categoryCount(key, base.categories[key])
    const candidateCount = categoryCount(key, candidate.categories[key])
    categories[key] = {
      exact,
      base_count: baseCount,
      candidate_count: candidateCount,
      ...(exact ? {} : { first_difference: firstDifference(base.categories[key], candidate.categories[key]) }),
    }
  }
  return {
    sourceRevision: revision,
    identical,
    base: { dir: base.dir, pages: base.pages, processed_bytes: base.processedBytes },
    candidate: { dir: candidate.dir, pages: candidate.pages, processed_bytes: candidate.processedBytes },
    categories,
  }
}

function comparisonLatency(dir, revision, pages, comparison = undefined) {
  const comparisonPath = join(dir, 'comparison.json')
  const parsed = comparison ?? (existsSync(comparisonPath) ? readJson(comparisonPath) : undefined)
  const paper = parsed?.papers?.find((entry) => entry.sourceRevision === revision)
  const elapsedMs = paper?.captures?.docling?.elapsedMs
  if (typeof elapsedMs !== 'number') return { total_ms: null, pages: pages || null, per_page_ms: null }
  const pageCount = pages || 1
  return { total_ms: elapsedMs, pages: pageCount, per_page_ms: Number((elapsedMs / pageCount).toFixed(2)) }
}

function aggregate(papers) {
  return {
    papers: papers.length,
    all_identical: papers.every((paper) => paper.identical),
    categories: Object.fromEntries(CATEGORIES.map((key) => {
      const exact = papers.filter((paper) => paper.categories[key].exact).length
      return [key, { exact_papers: exact, total_papers: papers.length, all_exact: exact === papers.length }]
    })),
  }
}

function renderMarkdown(report) {
  const lines = [
    `# Docling 2B structural comparison`,
    '',
    `Generated ${report.generated_at}; mode \`${report.mode}\`; base \`${report.base_dir}\`; candidate \`${report.candidate_dir}\`.`,
    '',
    `Structural result: **${report.structural.summary.all_identical ? 'exact match' : 'differences found'}** across ${report.structural.summary.papers} paper(s).`,
    '',
    '| Paper | Identical | sections | paragraphs | tables | formulas | figures/captions | page provenance | image assets |',
    '|---|---|---|---|---|---|---|---|---|',
    ...report.structural.papers.map((paper) => [
      paper.sourceRevision,
      paper.identical ? 'yes' : 'no',
      ...CATEGORIES.map((key) => {
        const entry = paper.categories[key]
        const count = typeof entry.base_count === 'object' ? `${entry.base_count.manifest}/${entry.base_count.stored_files}` : entry.base_count
        return `${entry.exact ? 'exact' : 'diff'} (${count})`
      }),
    ].join(' | ')).map((row) => `| ${row} |`),
  ]
  if (report.latency) {
    lines.push('', '## Latency', '', '| Paper | 500M ms | 500M ms/page | 2B ms | 2B ms/page |', '|---|---:|---:|---:|---:|')
    for (const [revision, entry] of Object.entries(report.latency.papers)) {
      lines.push(`| ${revision} | ${entry.base.total_ms ?? 'n/a'} | ${entry.base.per_page_ms ?? 'n/a'} | ${entry.candidate.total_ms ?? 'n/a'} | ${entry.candidate.per_page_ms ?? 'n/a'} |`)
    }
  }
  if (report.vram) {
    lines.push('', `## VRAM`, '', `Peak used ${report.vram.peak_used_mb ?? 'n/a'} MiB of ${report.vram.total_mb ?? 'n/a'} MiB across ${report.vram.samples} sample(s); average ${report.vram.average_used_mb ?? 'n/a'} MiB.`)
  }
  return `${lines.join('\n')}\n`
}

function writeReport(report, outPath) {
  ensureDir(dirname(outPath))
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`)
  const markdownPath = outPath.replace(/\.json$/i, '.md')
  writeFileSync(markdownPath, renderMarkdown(report))
  return markdownPath
}

function baseRevisions(baseDir) {
  const comparisonPath = join(baseDir, 'comparison.json')
  if (!existsSync(comparisonPath)) throw new Error(`missing saved comparison.json at ${comparisonPath}`)
  return readJson(comparisonPath).papers.map((paper) => paper.sourceRevision)
}

function compose(args, env = process.env) {
  const result = spawnSync('docker', ['compose', '-f', dockerComposeFiles[0], '-f', dockerComposeFiles[1], '--profile', 'docling', ...args], {
    cwd: repoRoot, env: { ...process.env, ...env }, encoding: 'utf8',
  })
  if (result.status !== 0) throw new Error(`docker compose ${args.join(' ')} failed: ${(result.stderr || result.stdout || '').trim()}`)
  return (result.stdout ?? '').trim()
}

function inspectContainer(format) {
  const result = spawnSync('docker', ['inspect', SERVICE_CONTAINER, '--format', format], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`cannot inspect ${SERVICE_CONTAINER}: ${(result.stderr || '').trim()}`)
  return result.stdout.trim()
}

async function waitReady(timeoutMs = 900_000) {
  const deadline = Date.now() + timeoutMs
  let last = ''
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${SERVICE_URL}/ready`, { signal: AbortSignal.timeout(5_000) })
      last = await response.text()
      if (response.ok) return last
    } catch (error) {
      last = error?.message ?? String(error)
    }
    await sleep(5_000)
  }
  throw new Error(`Docling service did not become ready within ${timeoutMs} ms: ${last}`)
}

function assertPreset(preset) {
  const env = inspectContainer('{{range .Config.Env}}{{println .}}{{end}}')
  if (!env.includes(`DOCLING_SERVE_DEFAULT_VLM_PRESET=${preset}`)) {
    throw new Error(`${SERVICE_CONTAINER} is not configured with DOCLING_SERVE_DEFAULT_VLM_PRESET=${preset}`)
  }
}

async function assertNoMigrationLock() {
  let shared
  try { shared = await import('@saip/shared') } catch (error) {
    throw new Error(`cannot load @saip/shared for migration lock check: ${error?.message ?? error}`)
  }
  if (!shared.R2StorageProvider) throw new Error('R2StorageProvider is unavailable; cannot verify the migration lock')
  const endpoint = process.env.SAIP_R2_ENDPOINT
  const bucket = process.env.SAIP_R2_BUCKET
  const accessKeyId = process.env.SAIP_R2_ACCESS_KEY_ID
  const secretAccessKey = process.env.SAIP_R2_SECRET_ACCESS_KEY
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    throw new Error('R2 credentials are missing; run with node --env-file=.env so the migration apply lock can be checked')
  }
  const storage = new shared.R2StorageProvider({ endpoint, bucket, accessKeyId, secretAccessKey })
  const lockKey = 'reprocess/arxiv-ml-methods/apply.lock.json'
  if (await storage.exists(lockKey)) throw new Error(`migration lock is present at ${lockKey}; wait for the job to exit before 2B validation`)
}

function startVramSampler(intervalMs = 500) {
  const samples = []
  const errors = []
  const sampler = () => {
    try {
      const out = execFileSync('nvidia-smi', ['--query-gpu=memory.used,memory.total', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 5_000 }).trim().split('\n')[0]
      const [used, total] = out.split(',').map((part) => Number(part.trim()))
      if (Number.isFinite(used) && Number.isFinite(total)) samples.push({ at: new Date().toISOString(), used_mb: used, total_mb: total })
    } catch (error) {
      if (errors.length < 3) errors.push(error?.message ?? String(error))
    }
  }
  sampler()
  const timer = setInterval(sampler, intervalMs)
  return {
    stop() {
      clearInterval(timer)
      sampler()
      const used = samples.map((sample) => sample.used_mb)
      return {
        samples: samples.length,
        peak_used_mb: used.length ? Math.max(...used) : null,
        average_used_mb: used.length ? Math.round(used.reduce((a, b) => a + b, 0) / used.length) : null,
        total_mb: samples.at(-1)?.total_mb ?? null,
        ...(errors.length ? { errors } : {}),
      }
    },
  }
}

function runCompare(candidateDir, ids, timeoutMs) {
  const cliBin = join(repoRoot, 'cli', 'dist', 'bin.js')
  if (!existsSync(cliBin)) throw new Error(`missing ${cliBin}; run pnpm --filter @saip/cli build`)
  const logPath = join(reportDir, 'candidate-run.log')
  ensureDir(reportDir)
  writeFileSync(logPath, '')
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [
      cliBin, 'arxiv', 'compare', '--provider', 'docling', '--ids', ids.join(','), '--out', candidateDir,
      '--preset', PRESET_2B, '--base-url', SERVICE_URL, '--timeout-ms', String(timeoutMs),
    ], {
      cwd: repoRoot,
      env: { ...process.env, SAIP_PDF_PARSER: 'docling', SAIP_DOCLING_BASE_URL: SERVICE_URL, SAIP_DOCLING_VLM_PRESET: PRESET_2B, SAIP_DOCLING_TIMEOUT_MS: String(timeoutMs) },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let tail = ''
    const capture = (chunk) => {
      const text = chunk.toString()
      tail = (tail + text).slice(-4_000)
      writeFileSync(logPath, text, { flag: 'a' })
    }
    child.stdout.on('data', capture)
    child.stderr.on('data', capture)
    child.on('error', rejectRun)
    child.on('close', (code) => {
      if (code !== 0) rejectRun(new Error(`2B comparison command exited ${code}; see ${logPath}: ${tail.slice(-1200)}`))
      else resolveRun({ logPath, candidateDir })
    })
  })
}

async function runIsolated(args) {
  const baseDir = args.base ?? savedComparisonDir
  const candidateDir = args.candidate ?? candidateDirDefault
  const ids = args.ids ?? baseRevisions(baseDir)
  if (!ids.length) throw new Error('no arXiv revisions found in the saved comparison')
  const extractDocumentGraph = await loadExtractor()
  await assertNoMigrationLock()
  inspectContainer('{{.State.Running}}')
  if (inspectContainer('{{.State.Running}}') !== 'true') throw new Error(`${SERVICE_CONTAINER} is not running; expected the 500M default service before the isolated switch`)

  let sampler
  let vram
  let comparisonError
  let lifecycleNote = ''
  try {
    compose(['stop', 'docling'])
    if (inspectContainer('{{.State.Running}}') === 'true') throw new Error(`${SERVICE_CONTAINER} is still running after stop`)
    compose(['up', '-d', '--force-recreate', 'docling'], { SAIP_DOCLING_VLM_PRESET: PRESET_2B })
    assertPreset(PRESET_2B)
    await waitReady()
    lifecycleNote = '500M stopped; 2B started; comparison running'
    sampler = startVramSampler(args.sampleMs ?? 500)
    await runCompare(candidateDir, ids, args.timeoutMs ?? 3_600_000)
    vram = sampler.stop()
    sampler = undefined
  } catch (error) {
    comparisonError = error
  } finally {
    if (sampler) vram = sampler.stop()
    try {
      compose(['up', '-d', '--force-recreate', 'docling'], { SAIP_DOCLING_VLM_PRESET: PRESET_500M })
      assertPreset(PRESET_500M)
      await waitReady()
    } catch (error) {
      comparisonError = new Error(`${comparisonError ? `${comparisonError.message}; ` : ''}500M restore failed: ${error?.message ?? error}`)
    }
  }
  if (comparisonError) throw comparisonError

  const papers = ids.map((revision) => comparePaper(baseDir, candidateDir, revision, extractDocumentGraph))
  const latency = {}
  for (const paper of papers) {
    const revision = paper.sourceRevision
    latency[revision] = {
      base: comparisonLatency(baseDir, revision, paper.base.pages),
      candidate: comparisonLatency(candidateDir, revision, paper.candidate.pages),
    }
  }
  const report = {
    generated_at: new Date().toISOString(),
    mode: 'isolated-2b-validation',
    lifecycle: lifecycleNote,
    base_dir: baseDir,
    candidate_dir: candidateDir,
    base_preset: PRESET_500M,
    candidate_preset: PRESET_2B,
    service: { container: SERVICE_CONTAINER, url: SERVICE_URL, isolation: 'compose gpu override, single worker, 16GB memory/4 CPU caps from compose' },
    structural: { papers, summary: aggregate(papers) },
    latency: { papers: latency },
    vram,
  }
  const out = args.out ?? join(reportDir, '2b-comparison.json')
  const markdown = writeReport(report, out)
  return { report, out, markdown }
}

async function selfCheck(args) {
  const baseDir = args.base ?? savedComparisonDir
  const extractDocumentGraph = await loadExtractor()
  const revisions = baseRevisions(baseDir)
  const papers = revisions.map((revision) => comparePaper(baseDir, baseDir, revision, extractDocumentGraph))
  const report = {
    generated_at: new Date().toISOString(),
    mode: 'self-check',
    note: 'The saved 500M comparison is fed as both base and candidate; structural equality must be exact and no Docker/GPU/R2 action is taken.',
    base_dir: baseDir,
    candidate_dir: baseDir,
    structural: { papers, summary: aggregate(papers) },
  }
  const out = args.out ?? join(reportDir, 'self-check.json')
  const markdown = writeReport(report, out)
  return { report, out, markdown }
}

async function diffExisting(args) {
  const baseDir = args.base ?? savedComparisonDir
  const candidateDir = args.candidate ?? candidateDirDefault
  const extractDocumentGraph = await loadExtractor()
  const revisions = baseRevisions(baseDir)
  const papers = revisions.map((revision) => comparePaper(baseDir, candidateDir, revision, extractDocumentGraph))
  const latency = {}
  for (const paper of papers) {
    const revision = paper.sourceRevision
    latency[revision] = {
      base: comparisonLatency(baseDir, revision, paper.base.pages),
      candidate: comparisonLatency(candidateDir, revision, paper.candidate.pages),
    }
  }
  const report = {
    generated_at: new Date().toISOString(),
    mode: 'diff',
    base_dir: baseDir,
    candidate_dir: candidateDir,
    structural: { papers, summary: aggregate(papers) },
    latency: { papers: latency },
  }
  const out = args.out ?? join(reportDir, '2b-comparison.json')
  const markdown = writeReport(report, out)
  return { report, out, markdown }
}

const args = parseArgs(process.argv.slice(2))
if (args.help || !args.mode) {
  process.stdout.write(`${usage()}\n`)
  process.exit(args.help ? 0 : 2)
}
try {
  const result = args.mode === 'self-check'
    ? await selfCheck(args)
    : args.mode === 'run' ? await runIsolated(args) : await diffExisting(args)
  process.stdout.write(`${JSON.stringify({ mode: result.report.mode, all_identical: result.report.structural.summary.all_identical, papers: result.report.structural.summary.papers, report: result.out, markdown: result.markdown, ...(result.report.vram ? { vram: result.report.vram } : {}) }, null, 2)}\n`)
  process.exitCode = result.report.mode === 'self-check' && !result.report.structural.summary.all_identical ? 1 : 0
} catch (error) {
  process.stderr.write(`docling-2b-compare: ${error?.message ?? error}\n`)
  process.exitCode = 1
}
