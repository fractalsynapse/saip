import { describe, it, expect } from 'vitest'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { Context } from 'cordis'
import { CommandRegistryService } from '../src/lib/command-registry.js'
import docsPlugin, { parseProviderOptions } from '../src/commands/docs.js'

const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url))
const built = existsSync(BIN)

describe('saip docs command', () => {
  it('registers the integrated process/providers actions', async () => {
    const ctx = new Context()
    await ctx.plugin(CommandRegistryService)
    await ctx.plugin(docsPlugin as any)
    const spec = ctx.commandRegistry!.get('docs')
    expect(spec).toMatchObject({ name: 'docs', positional: '<action>' })
    expect(spec?.positionalDescription).toContain('repair')
    const flags = (spec?.options ?? []).map((option) => option.flag)
    expect(flags).toEqual(expect.arrayContaining([
      '--comparison <path>', '--batch-size <n>', '--dry-run', '--provider <name>', '--rebuild',
      '--prune', '--apply', '--keep-snapshots <n>', '--tombstone-age-days <n>',
      '--node <id>', '--neighbors <id>', '--subgraph <id>', '--direction <both|in|out>', '--limit <n>', '--depth <n>', '--edge-types <csv>',
    ]))
    expect(spec?.allowUnknownOptions).toBe(true)
  })

  it('maps arbitrary CLI flags onto provider-declared options', () => {
    const provider = {
      name: 'fake',
      options: [
        { name: 'baseUrl', flag: 'base-url', type: 'string' },
        { name: 'start', type: 'boolean' },
        { name: 'boundedCpus', type: 'number' },
      ],
    }
    expect(parseProviderOptions(['compare', '--base-url', 'http://x', '--start', '--bounded-cpus=4'], provider))
      .toEqual({ baseUrl: 'http://x', start: true, boundedCpus: 4 })
    expect(() => parseProviderOptions(['compare', '--unknown'], provider)).toThrow(/unknown option --unknown/)
  })

  it.skipIf(!built)('is visible through the built saip program', () => {
    const result = spawnSync(process.execPath, [BIN, 'docs', '--help'], { encoding: 'utf8', timeout: 20_000 })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('saip docs')
    expect(result.stdout).toContain('process, status, backfill-structure or')
    expect(result.stdout).toContain('repair')
    expect(result.stdout).toContain('--batch-size')
    expect(result.stdout).toContain('--status')
    expect(result.stdout).toContain('--prune')
    expect(result.stdout).toContain('--subgraph')
  })
})
