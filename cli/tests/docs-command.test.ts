import { describe, it, expect } from 'vitest'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { Context } from 'cordis'
import { CommandRegistryService } from '../src/lib/command-registry.js'
import docsPlugin from '../src/commands/docs.js'

const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url))
const built = existsSync(BIN)

describe('saip docs command', () => {
  it('registers the integrated compare/reprocess actions', async () => {
    const ctx = new Context()
    await ctx.plugin(CommandRegistryService)
    await ctx.plugin(docsPlugin as any)
    const spec = ctx.commandRegistry!.get('docs')
    expect(spec).toMatchObject({ name: 'docs', positional: '<action>' })
    const flags = (spec?.options ?? []).map((option) => option.flag)
    expect(flags).toEqual(expect.arrayContaining([
      '--comparison <path>', '--batch-size <n>', '--dry-run', '--provider <name>', '--provider-options <json>',
    ]))
  })

  it.skipIf(!built)('is visible through the built saip program', () => {
    const result = spawnSync(process.execPath, [BIN, 'docs', '--help'], { encoding: 'utf8', timeout: 20_000 })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('saip docs')
    expect(result.stdout).toContain('compare, bounded, check, reprocess, or providers')
    expect(result.stdout).toContain('--batch-size')
  })
})
