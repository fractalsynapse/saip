/**
 * saip benchmark — run and manage knowledge retention benchmarks.
 *
 * Integrated with the training gateway's BenchmarkService via Cordis.
 * Supports running recall benchmarks, comparing results across adapter
 * versions, viewing longitudinal history, and generating retraining data.
 */

import type { Context } from 'cordis'
import type { CommandSpec } from '../lib/command-registry.js'

const benchmarkSpec: CommandSpec = {
  name: 'benchmark',
  description: 'Run and manage knowledge retention benchmarks for trained adapters',
  positional: '<action> [adapter]',
  positionalDescription: 'run, compare, history, reinforce, or status',
  options: [
    { flag: '--sample <n>', description: 'Number of test cases to sample (default: 30)' },
    { flag: '--url <url>', description: 'Training gateway URL (default: http://localhost:8001)' },
    { flag: '--json', description: 'Output results as JSON' },
  ],
  action: async (ctx: Context, options: Record<string, unknown>, positional?: string[]) => {
    const action = positional?.[0]
    const adapter = positional?.[1] ?? 'engineer'
    const url = String(options.url ?? process.env.SAIP_TRAINING_URL ?? 'http://localhost:8001')
    const sample = Number(options.sample ?? 30)
    const jsonOutput = Boolean(options.json)

    if (!action || !['run', 'compare', 'history', 'reinforce', 'status'].includes(action)) {
      process.stdout.write('Usage: saip benchmark <run|compare|history|reinforce|status> [adapter] [options]\n\n')
      process.stdout.write('Actions:\n')
      process.stdout.write('  run        Run a recall benchmark against an adapter\n')
      process.stdout.write('  compare    Compare two benchmark runs for improvement tracking\n')
      process.stdout.write('  history    Show longitudinal benchmark history for an adapter\n')
      process.stdout.write('  reinforce  Generate SFT reinforcement data from weak spots\n')
      process.stdout.write('  status     Show latest benchmark status for an adapter\n')
      return
    }

    const token = process.env.SAIP_GATEWAY_TOKEN ?? ''
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (token) headers['Authorization'] = `Bearer ${token}`

    switch (action) {
      case 'run': {
        process.stdout.write(`[saip] Running recall benchmark on ${adapter} (sample=${sample})...\n`)
        try {
          const res = await fetch(`${url}/v1/benchmark/run`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ adapterId: adapter, sampleSize: sample }),
          })
          const data = await res.json() as any
          if (!res.ok) {
            process.stderr.write(`[saip] Benchmark failed: ${data.error?.message ?? res.statusText}\n`)
            process.exitCode = 1
            return
          }
          if (jsonOutput) {
            process.stdout.write(JSON.stringify(data, null, 2) + '\n')
          } else {
            printBenchmarkResult(data)
          }
        } catch (e: any) {
          process.stderr.write(`[saip] Cannot reach training gateway at ${url}: ${e.message}\n`)
          process.exitCode = 1
        }
        break
      }

      case 'history': {
        try {
          const res = await fetch(`${url}/v1/benchmark/history?adapter=${adapter}`, { headers })
          const data = await res.json() as any
          if (!res.ok) {
            process.stderr.write(`[saip] ${data.error?.message ?? res.statusText}\n`)
            process.exitCode = 1
            return
          }
          if (jsonOutput) {
            process.stdout.write(JSON.stringify(data, null, 2) + '\n')
          } else {
            const runs = data.runs ?? []
            if (runs.length === 0) {
              process.stdout.write(`[saip] No benchmark history for ${adapter}.\n`)
              return
            }
            process.stdout.write(`Benchmark history for ${adapter} (${runs.length} runs):\n\n`)
            for (const run of runs) {
              const date = run.timestamp?.slice(0, 10) ?? '?'
              const fidelity = ((run.meanFidelity ?? 0) * 100).toFixed(1)
              const coverage = ((run.meanCoverage ?? 0) * 100).toFixed(1)
              const halluc = ((run.meanHallucinationRate ?? 0) * 100).toFixed(1)
              process.stdout.write(`  ${date}  fidelity=${fidelity}%  coverage=${coverage}%  hallucination=${halluc}%  tests=${run.totalQuestions}\n`)
            }
          }
        } catch (e: any) {
          process.stderr.write(`[saip] Cannot reach training gateway: ${e.message}\n`)
          process.exitCode = 1
        }
        break
      }

      case 'status': {
        try {
          const res = await fetch(`${url}/v1/benchmark/latest?adapter=${adapter}`, { headers })
          const data = await res.json() as any
          if (!res.ok || !data.result) {
            process.stdout.write(`[saip] No benchmark results for ${adapter}.\n`)
            return
          }
          if (jsonOutput) {
            process.stdout.write(JSON.stringify(data.result, null, 2) + '\n')
          } else {
            printBenchmarkResult(data.result)
          }
        } catch (e: any) {
          process.stderr.write(`[saip] Cannot reach training gateway: ${e.message}\n`)
          process.exitCode = 1
        }
        break
      }

      case 'compare': {
        process.stdout.write(`[saip] Comparing benchmark history for ${adapter}...\n`)
        try {
          const res = await fetch(`${url}/v1/benchmark/history?adapter=${adapter}`, { headers })
          const data = await res.json() as any
          const runs = data.runs ?? []
          if (runs.length < 2) {
            process.stdout.write(`[saip] Need at least 2 benchmark runs to compare. Found ${runs.length}.\n`)
            return
          }
          const before = runs[runs.length - 2]
          const after = runs[runs.length - 1]
          const delta = ((after.meanFidelity - before.meanFidelity) * 100).toFixed(1)
          const sign = Number(delta) >= 0 ? '+' : ''
          process.stdout.write(`\n  Before: ${(before.meanFidelity * 100).toFixed(1)}% (${before.timestamp?.slice(0, 10)})\n`)
          process.stdout.write(`  After:  ${(after.meanFidelity * 100).toFixed(1)}% (${after.timestamp?.slice(0, 10)})\n`)
          process.stdout.write(`  Delta:  ${sign}${delta}%\n\n`)

          // Category breakdown
          const allCats = new Set([...Object.keys(before.scoresByCategory ?? {}), ...Object.keys(after.scoresByCategory ?? {})])
          for (const cat of allCats) {
            const b = (before.scoresByCategory?.[cat]?.fidelity ?? 0) * 100
            const a = (after.scoresByCategory?.[cat]?.fidelity ?? 0) * 100
            const d = (a - b).toFixed(1)
            const arrow = Number(d) > 0 ? '↑' : Number(d) < 0 ? '↓' : '→'
            process.stdout.write(`  ${cat.padEnd(25)} ${b.toFixed(1)}% → ${a.toFixed(1)}% (${arrow}${Math.abs(Number(d)).toFixed(1)}%)\n`)
          }
        } catch (e: any) {
          process.stderr.write(`[saip] Cannot reach training gateway: ${e.message}\n`)
          process.exitCode = 1
        }
        break
      }

      case 'reinforce': {
        process.stdout.write(`[saip] Generating reinforcement data for ${adapter}...\n`)
        try {
          const res = await fetch(`${url}/v1/benchmark/reinforce`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ adapterId: adapter }),
          })
          const data = await res.json() as any
          if (!res.ok) {
            process.stderr.write(`[saip] ${data.error?.message ?? res.statusText}\n`)
            process.exitCode = 1
            return
          }
          const pairs = data.pairs ?? []
          process.stdout.write(`Generated ${pairs.length} reinforcement pairs.\n`)
          if (jsonOutput) {
            process.stdout.write(JSON.stringify(data, null, 2) + '\n')
          } else {
            const totalWeight = pairs.reduce((s: number, p: any) => s + (p.weight ?? 1), 0)
            process.stdout.write(`Total weight: ${totalWeight}\n`)
            process.stdout.write(`\nTo use: queue a corrective_sft job with this data as additional training input.\n`)
          }
        } catch (e: any) {
          process.stderr.write(`[saip] Cannot reach training gateway: ${e.message}\n`)
          process.exitCode = 1
        }
        break
      }
    }
  },
}

function printBenchmarkResult(result: any): void {
  process.stdout.write('\n═══════════════════════════════════════════════════\n')
  process.stdout.write(`  Adapter:       ${result.adapterId}\n`)
  process.stdout.write(`  Timestamp:     ${result.timestamp}\n`)
  process.stdout.write(`  Tests:         ${result.totalQuestions}\n`)
  process.stdout.write(`  Mean Fidelity: ${(result.meanFidelity * 100).toFixed(1)}%\n`)
  process.stdout.write(`  Token Overlap: ${(result.meanTokenOverlap * 100).toFixed(1)}%\n`)
  process.stdout.write(`  Coverage:      ${(result.meanCoverage * 100).toFixed(1)}%\n`)
  process.stdout.write(`  Hallucination: ${(result.meanHallucinationRate * 100).toFixed(1)}%\n`)
  process.stdout.write('═══════════════════════════════════════════════════\n\n')

  if (result.scoresByCategory) {
    process.stdout.write('By Category:\n')
    for (const [cat, scores] of Object.entries(result.scoresByCategory as Record<string, any>).sort((a, b) => (b[1].fidelity ?? 0) - (a[1].fidelity ?? 0))) {
      const f = ((scores.fidelity ?? 0) * 100).toFixed(1)
      const bar = '█'.repeat(Math.round((scores.fidelity ?? 0) * 30)) + '░'.repeat(30 - Math.round((scores.fidelity ?? 0) * 30))
      process.stdout.write(`  ${cat.padEnd(25)} [${bar}] ${f}%\n`)
    }
    process.stdout.write('\n')
  }

  if (result.weakSpots?.length > 0) {
    process.stdout.write(`Weak Spots (${result.weakSpots.length}):\n`)
    for (const spot of result.weakSpots.slice(0, 5)) {
      process.stdout.write(`  ${((spot.fidelity ?? 0) * 100).toFixed(0).padStart(3)}% ${spot.documentId} ${spot.section ?? ''}\n`)
    }
  }
}

function createBenchmarkPlugin() {
  return {
    name: 'benchmarkCommand',
    inject: ['commandRegistry'] as const,
    apply(ctx: Context) {
      ctx.commandRegistry!.register(benchmarkSpec)
    },
  }
}

export default createBenchmarkPlugin()
