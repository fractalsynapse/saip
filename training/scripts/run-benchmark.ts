/**
 * Run the SAIP+ML benchmark against a trained adapter.
 * Usage: npx tsx training/scripts/run-benchmark.ts [adapter-name]
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createSaipMlBenchmarkSuite, runBenchmark } from '../src/lib/benchmark.js'

const repoRoot = join(import.meta.dirname, '..', '..')
const envContent = readFileSync(join(repoRoot, '.env'), 'utf8')
const tokenMatch = envContent.match(/^SAIP_GATEWAY_TOKEN=(.+)$/m)
const token = tokenMatch?.[1]?.trim()
if (!token) { console.error('SAIP_GATEWAY_TOKEN not found in .env'); process.exit(1) }

const adapterId = process.argv[2] ?? 'general'
const gatewayUrl = process.env.SAIP_GATEWAY_URL ?? 'http://localhost:8711'

console.log(`Running SAIP+ML Benchmark against ${adapterId} at ${gatewayUrl}`)
console.log()

const questions = createSaipMlBenchmarkSuite()
console.log(`Suite: ${questions.length} questions across ${new Set(questions.map(q => q.category)).size} categories`)
console.log()

const result = await runBenchmark(questions, {
  gatewayUrl,
  authToken: token,
  adapterId,
  maxTokens: 512,
  temperature: 0.3,
})

console.log('═══════════════════════════════════════════════════')
console.log(`  Overall Score: ${(result.overallScore * 100).toFixed(1)}%`)
console.log(`  Answered: ${result.answeredCount}/${result.totalQuestions}`)
console.log('═══════════════════════════════════════════════════')
console.log()

console.log('By Category:')
for (const [cat, score] of Object.entries(result.scoresByCategory).sort((a, b) => b[1] - a[1])) {
  const bar = '█'.repeat(Math.round(score * 30)) + '░'.repeat(30 - Math.round(score * 30))
  console.log(`  ${cat.padEnd(25)} [${bar}] ${(score * 100).toFixed(1)}%`)
}
console.log()

console.log('By Difficulty:')
for (const [diff, score] of Object.entries(result.scoresByDifficulty).sort((a, b) => b[1] - a[1])) {
  const bar = '█'.repeat(Math.round(score * 30)) + '░'.repeat(30 - Math.round(score * 30))
  console.log(`  ${diff.padEnd(15)} [${bar}] ${(score * 100).toFixed(1)}%`)
}
console.log()

console.log('Per-Question Results:')
for (const r of result.results.sort((a, b) => b.score - a.score)) {
  const q = questions.find(q => q.id === r.questionId)
  const bar = '█'.repeat(Math.round(r.score * 20)) + '░'.repeat(20 - Math.round(r.score * 20))
  const pct = (r.score * 100).toFixed(0).padStart(3)
  console.log(`  [${bar}] ${pct}% ${r.questionId.padEnd(18)} ${(q?.question ?? '').slice(0, 55)}`)
}

// Save results
const outPath = join(repoRoot, 'var', `benchmark-${result.id}.json`)
import { mkdirSync, writeFileSync } from 'node:fs'
mkdirSync(join(repoRoot, 'var'), { recursive: true })
writeFileSync(outPath, JSON.stringify(result, null, 2))
console.log()
console.log(`Results saved to: ${outPath}`)
