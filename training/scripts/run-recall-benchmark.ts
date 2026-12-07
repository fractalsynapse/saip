/**
 * Run the Knowledge Recall Benchmark against a trained adapter.
 * Tests how faithfully the model can reproduce its training corpus.
 *
 * Usage: npx tsx training/scripts/run-recall-benchmark.ts [adapter-name] [--max-tests N]
 */
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { R2StorageProvider } from '@saip/shared'
import {
  generateRecallTests,
  runRecallBenchmark,
  type RecallBenchmarkConfig,
} from '../src/lib/knowledge-recall-benchmark.js'

const repoRoot = join(import.meta.dirname, '..', '..')

// Load credentials from .env
const envContent = readFileSync(join(repoRoot, '.env'), 'utf8')
const getEnv = (name: string): string => {
  const match = envContent.match(new RegExp(`^${name}=(.+)$`, 'm'))
  return match?.[1]?.trim() ?? ''
}

const token = getEnv('SAIP_GATEWAY_TOKEN')
const r2Bucket = getEnv('SAIP_R2_BUCKET')
const r2Endpoint = getEnv('SAIP_R2_ENDPOINT')
const r2AccessKey = getEnv('SAIP_R2_ACCESS_KEY_ID')
const r2SecretKey = getEnv('SAIP_R2_SECRET_ACCESS_KEY')

if (!token) { console.error('SAIP_GATEWAY_TOKEN not found in .env'); process.exit(1) }

const adapterId = process.argv[2] ?? 'general'
const maxTestsArg = process.argv.find(a => a.startsWith('--max-tests'))
const maxTestsPerDoc = maxTestsArg ? parseInt(maxTestsArg.split('=')[1] || process.argv[process.argv.indexOf(maxTestsArg) + 1]) : 2

console.log('╔═══════════════════════════════════════════════════╗')
console.log('║     SAIP Knowledge Recall Benchmark              ║')
console.log('╚═══════════════════════════════════════════════════╝')
console.log()
console.log(`Adapter: ${adapterId}`)
console.log(`Gateway: http://localhost:8711`)
console.log(`Max tests per doc: ${maxTestsPerDoc}`)
console.log()

// Connect to R2 storage to read documents
const storage = new R2StorageProvider({
  bucket: r2Bucket,
  endpoint: r2Endpoint,
  accessKeyId: r2AccessKey,
  secretAccessKey: r2SecretKey,
})

// Optional --sample N flag to limit total tests
const sampleArg = process.argv.find(a => a.startsWith('--sample'))
const maxSample = sampleArg ? parseInt(sampleArg.split('=')[1] || process.argv[process.argv.indexOf(sampleArg) + 1]) : undefined

console.log('Generating recall test cases from knowledge store...')
let tests = await generateRecallTests(storage, { maxTestsPerDoc })
if (maxSample && tests.length > maxSample) {
  // Evenly sample across the corpus
  const step = Math.floor(tests.length / maxSample)
  tests = tests.filter((_, i) => i % step === 0).slice(0, maxSample)
}
console.log(`Using ${tests.length} test cases across ${new Set(tests.map(t => t.category)).size} categories`)
console.log()

// Show category breakdown
const byCategory: Record<string, number> = {}
for (const t of tests) byCategory[t.category] = (byCategory[t.category] ?? 0) + 1
for (const [cat, count] of Object.entries(byCategory).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${cat.padEnd(20)} ${count} tests`)
}
console.log()

// Run benchmark
console.log('Running recall benchmark...')
const config: RecallBenchmarkConfig = {
  gatewayUrl: 'http://localhost:8711',
  authToken: token,
  adapterId,
  maxTokens: 1024,
  temperature: 0.1, // Low temp for faithful reproduction
}

const result = await runRecallBenchmark(tests, config)

// Display results
console.log()
console.log('═══════════════════════════════════════════════════')
console.log(`  Mean Fidelity:        ${(result.meanFidelity * 100).toFixed(1)}%`)
console.log(`  Mean Token Overlap:   ${(result.meanTokenOverlap * 100).toFixed(1)}%`)
console.log(`  Mean Coverage:        ${(result.meanCoverage * 100).toFixed(1)}%`)
console.log(`  Mean Hallucination:   ${(result.meanHallucinationRate * 100).toFixed(1)}%`)
console.log('═══════════════════════════════════════════════════')
console.log()

console.log('By Category:')
for (const [cat, scores] of Object.entries(result.scoresByCategory).sort((a, b) => b[1].fidelity - a[1].fidelity)) {
  const fBar = '█'.repeat(Math.round(scores.fidelity * 30)) + '░'.repeat(30 - Math.round(scores.fidelity * 30))
  console.log(`  ${cat.padEnd(20)} fidelity=[${fBar}] ${(scores.fidelity * 100).toFixed(1)}%  coverage=${(scores.coverage * 100).toFixed(1)}%  (n=${scores.count})`)
}
console.log()

if (result.weakSpots.length > 0) {
  console.log(`Weak Spots (${result.weakSpots.length} sections below threshold):`)
  for (const spot of result.weakSpots.slice(0, 10)) {
    console.log(`  ${(spot.fidelity * 100).toFixed(0).padStart(3)}% ${spot.documentId.padEnd(25)} ${spot.section ?? '(untitled)'}`)
  }
  console.log()
}

// Save results
mkdirSync(join(repoRoot, 'var'), { recursive: true })
const outPath = join(repoRoot, 'var', `recall-benchmark-${result.id}.json`)
writeFileSync(outPath, JSON.stringify(result, null, 2))
console.log(`Results saved to: ${outPath}`)

// Save weak spots for retraining
if (result.weakSpots.length > 0) {
  const weakPath = join(repoRoot, 'var', `recall-weak-spots-${result.id}.json`)
  writeFileSync(weakPath, JSON.stringify(result.weakSpots, null, 2))
  console.log(`Weak spots saved to: ${weakPath}`)
}
