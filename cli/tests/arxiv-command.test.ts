import { describe, it, expect } from 'vitest'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { Context } from 'cordis'
import { CommandRegistryService } from '../src/lib/command-registry.js'
import arxivPlugin from '../src/commands/arxiv.js'

const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url))
const built = existsSync(BIN)

describe('saip arxiv command', () => {
  it('registers arXiv-specific compare/trial/check actions', async () => {
    const ctx = new Context()
    await ctx.plugin(CommandRegistryService)
    await ctx.plugin(arxivPlugin as any)
    const spec = ctx.commandRegistry!.get('arxiv')
    expect(spec).toMatchObject({ name: 'arxiv', positional: '<action>', allowUnknownOptions: true })
    expect((spec?.options ?? []).map((o) => o.flag)).toEqual(expect.arrayContaining(['--provider <name>', '--ids <revisions>', '--out <dir>']))
  })

  it.skipIf(!built)('is visible through the built saip program', () => {
    const result = spawnSync(process.execPath, [BIN, 'arxiv', '--help'], { encoding: 'utf8', timeout: 20_000 })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('saip arxiv')
    expect(result.stdout).toContain('compare, trial, or check')
  })
})
