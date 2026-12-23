/**
 * saip import — plugin-dispatched collection imports (#489).
 *
 * Import sources are first-class actions (`import github`, `import arxiv`, ...), not a provider
 * selected behind the scenes. Each plugin declares its accepted options and receives the collection
 * plus positional targets. Original file bytes are retained by the ingestion path (`source_key`).
 */
import { resolveConfigFile, mergedShellEnv } from '@saip/shared'
import type { Context } from 'cordis'
import type { CommandSpec } from '../lib/command-registry.js'
import { parseProviderArgs } from '../lib/provider-options.js'

async function importOperations(env: Record<string, string | undefined>) {
  const configPath = resolveConfigFile('saip.yaml', { envVar: 'SAIP_CONFIG' }).path ?? 'saip.yaml'
  const { createApp } = await import('@saip/inference')
  const ctx = await createApp({ configPath, env })
  const imports = (ctx as any).importOperations
  if (!imports) throw new Error('inference app did not expose the importOperations service')
  return imports
}

const spec: CommandSpec = {
  name: 'import',
  description: 'Import GitHub repositories or arXiv searches into a knowledge collection',
  allowUnknownOptions: true,
  positional: '<source> [collection] [targets...]',
  positionalDescription: 'source (github, arxiv), collection name, and one or more repos or queries',
  action: async (ctx: Context, options: Record<string, unknown>, positional?: string[], rawArgs?: string[]) => {
    const ui = (ctx as any).ui
    const env: Record<string, string | undefined> = mergedShellEnv()
    for (const [key, value] of Object.entries(env)) {
      if (value !== undefined && process.env[key] === undefined) process.env[key] = value
    }
    const operations = await importOperations(env)
    const raw = rawArgs ?? positional ?? []
    const source = raw[0]
    if (!source || source === 'providers') {
      const providers = operations.listProviders()
      ui?.show({ kind: 'raw', lines: providers.length
        ? providers.flatMap((provider: any) => [
            `${provider.name}${provider.description ? ` — ${provider.description}` : ''}`,
            ...(provider.options?.length ? [`  options: ${provider.options.map((option: any) => `--${option.flag ?? String(option.name).replace(/[A-Z]/g, (c: string) => `-${c.toLowerCase()}`)} <${option.type}>`).join(', ')}`] : []),
          ])
        : ['no import providers registered'] })
      return
    }
    const provider = operations.getProvider(source)
    if (!provider) {
      const names = operations.listProviders().map((candidate: any) => candidate.name).join(', ')
      throw new Error(`unknown import source "${source}"${names ? `; available: ${names}` : ''}`)
    }
    const parsed = parseProviderArgs(raw.slice(1), provider)
    const collection = parsed.positionals[0]
    const targets = parsed.positionals.slice(1)
    if (!collection) throw new Error('collection is required: saip import <source> <collection> <targets...>')
    if (targets.length === 0) throw new Error(`at least one ${source} target is required`)
    const result = await operations.run(source, { collection, targets, options: parsed.options })
    ui?.show({ kind: 'raw', lines: JSON.stringify(result, null, 2).split('\n') })
    process.exitCode = result.ok ? 0 : 2
  },
}

function createImportPlugin() {
  return {
    name: 'importCommand',
    inject: ['commandRegistry'] as const,
    apply(ctx: Context) {
      ctx.commandRegistry!.register(spec)
    },
  }
}

export default createImportPlugin()
