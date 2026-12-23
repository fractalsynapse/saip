import { describe, it, expect } from 'vitest'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { Context } from 'cordis'
import { CommandRegistryService } from '../src/lib/command-registry.js'
import importPlugin from '../src/commands/import.js'

const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url))
const built = existsSync(BIN)

describe('saip import command', () => {
  it('registers the plugin-dispatched import namespace', async () => {
    const ctx = new Context()
    await ctx.plugin(CommandRegistryService)
    await ctx.plugin(importPlugin as any)
    const spec = ctx.commandRegistry!.get('import')
    expect(spec).toMatchObject({ name: 'import', positional: '<source> [collection] [targets...]', allowUnknownOptions: true })
  })

  it.skipIf(!built)('is visible through the built saip program', () => {
    const result = spawnSync(process.execPath, [BIN, 'import', '--help'], { encoding: 'utf8', timeout: 20_000 })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('saip import')
    expect(result.stdout).toContain('[targets...]')
  })
})
