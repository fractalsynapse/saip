/**
 * saip arxiv — arXiv-paper validation commands for document-parser providers (#489).
 *
 * These are deliberately not part of `saip docs`: the comparison/trial harness uses arXiv source
 * revisions and PDFs, so it is an arXiv/PDF provider validation surface rather than a generic
 * collection operation. Collection processing remains `saip docs process`.
 */
import { resolveConfigFile, mergedShellEnv } from '@saip/shared'
import type { Context } from 'cordis'
import type { CommandSpec } from '../lib/command-registry.js'
import { parseProviderOptions } from '../lib/provider-options.js'

async function documentOperations(env: Record<string, string | undefined>) {
  const configPath = resolveConfigFile('saip.yaml', { envVar: 'SAIP_CONFIG' }).path ?? 'saip.yaml'
  const { createApp } = await import('@saip/inference')
  const ctx = await createApp({ configPath, env })
  const operations = (ctx as any).documentOperations
  if (!operations) throw new Error('inference app did not expose the documentOperations service')
  return operations
}

const spec: CommandSpec = {
  name: 'arxiv',
  description: 'Validate document-parser providers on arXiv source papers (compare, trial, or check)',
  allowUnknownOptions: true,
  positional: '<action>',
  positionalDescription: 'compare, trial, or check',
  options: [
    { flag: '--provider <name>', description: 'Document-operation provider (default: configured provider)' },
    { flag: '--ids <revisions>', description: 'arXiv source revisions to use (comma-separated)' },
    { flag: '--out <dir>', description: 'Comparison evidence output directory' },
  ],
  action: async (ctx: Context, options: Record<string, unknown>, positional?: string[], rawArgs?: string[]) => {
    const ui = (ctx as any).ui
    const action = positional?.[0]
    if (!action || !['compare', 'trial', 'check'].includes(action)) {
      ui?.show({ kind: 'raw', lines: ['Usage: saip arxiv <compare|trial|check> [options]'] })
      return
    }
    const env: Record<string, string | undefined> = mergedShellEnv()
    for (const [key, value] of Object.entries(env)) {
      if (value !== undefined && process.env[key] === undefined) process.env[key] = value
    }
    const operations = await documentOperations(env)
    const providers = operations.listProviders()
    const configured = operations.defaultProvider?.()
    const providerName = options.provider
      ? String(options.provider)
      : (configured ?? (providers.length === 1 ? providers[0].name : undefined))
    if (!providerName) throw new Error('no document-operation provider selected; pass --provider')
    const provider = operations.getProvider(providerName)
    if (!provider) throw new Error(`document-operation provider "${providerName}" is not registered`)
    const providerOptions = parseProviderOptions(rawArgs ?? [], provider)
    const code = await operations.compare(providerName, {
      ids: options.ids ? String(options.ids).split(',').map((id) => id.trim()).filter(Boolean) : undefined,
      out: options.out ? String(options.out) : undefined,
      check: action === 'check',
      bounded: action === 'trial',
      providerOptions,
    })
    process.exitCode = Number(code) || 0
  },
}

function createArxivPlugin() {
  return {
    name: 'arxivCommand',
    inject: ['commandRegistry'] as const,
    apply(ctx: Context) {
      ctx.commandRegistry!.register(spec)
    },
  }
}

export default createArxivPlugin()
