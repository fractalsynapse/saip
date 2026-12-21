/**
 * `saip extensions` — install, inspect, remove and diagnose extension packages (#422).
 *
 * Installation/removal are the only network-capable actions and only happen when the operator asks
 * for them. Boot and `list`/`doctor` resolve already-installed packages under the controlled root.
 */

import type { Context } from 'cordis'
import { resolveConfigFile } from '@saip/shared'
import { resolveExtensionsRoot } from '@saip/extensions'
import type { CommandSpec } from '../lib/command-registry.js'
import { uiOr } from '../ui/output.js'
import {
  addExtensionToConfig,
  assertExtensionPackageName,
  defaultPackageManagerRunner,
  inspectExtensions,
  installExtension,
  removeExtensionFromConfig,
  uninstallExtension,
  type PackageManagerRunner,
} from '../lib/extension-manager.js'

export type ExtensionEmit = (text: string, data?: Record<string, unknown>, level?: 'info' | 'warn' | 'error') => void

export interface ExtensionsRunDeps {
  env?: NodeJS.ProcessEnv
  runner?: PackageManagerRunner
  /** Explicit config path, used by tests; otherwise resolved like every other command. */
  configPath?: string
  emit?: ExtensionEmit
}

const ACTIONS = ['add', 'list', 'remove', 'doctor'] as const

function usage(emit: ExtensionEmit, level: 'info' | 'error' = 'info'): void {
  emit('Usage: saip extensions <add|list|remove|doctor> [package] [--version <version>]', {
    ok: level !== 'error', code: level === 'error' ? 'unknown_action' : 'usage', action: null,
  }, level)
}

function errorLine(emit: ExtensionEmit, message: string, code: string, extra: Record<string, unknown> = {}): number {
  emit(message, { ok: false, code, ...extra }, 'error')
  return 1
}

/** Resolve the config path the same way every command does, unless a test injects one. */
function resolveConfig(deps: ExtensionsRunDeps, options: Record<string, unknown>): { path?: string; error?: string } {
  if (deps.configPath) return { path: deps.configPath }
  return resolveConfigFile('saip.yaml', {
    explicit: typeof options.config === 'string' ? options.config : undefined,
    env: deps.env ?? process.env,
    envVar: 'SAIP_CONFIG',
  })
}

export async function runExtensions(
  action: string | undefined,
  packageName: string | undefined,
  options: Record<string, unknown>,
  deps: ExtensionsRunDeps = {},
): Promise<number> {
  const emit: ExtensionEmit = deps.emit ?? ((text) => { process.stdout.write(`${text}\n`) })
  if (!action || !(ACTIONS as readonly string[]).includes(action)) {
    usage(emit, 'error')
    return 1
  }
  const resolved = resolveConfig(deps, options)
  if (!resolved.path) return errorLine(emit, `extensions: ${resolved.error ?? 'no saip.yaml found'}`, 'config_not_found')

  const configPath = resolved.path
  const env = deps.env ?? process.env
  const rootDir = resolveExtensionsRoot({ configPath, env })
  const runner = deps.runner ?? defaultPackageManagerRunner(env)

  if (action === 'add') {
    if (!packageName) return errorLine(emit, 'extensions add requires a package name', 'missing_package')
    const version = typeof options.version === 'string' ? options.version : undefined
    try {
      assertExtensionPackageName(packageName)
      await installExtension({ rootDir, packageName, version, runner, env })
      const recorded = addExtensionToConfig(configPath, packageName)
      emit(`Installed ${packageName}${version ? `@${version}` : ''} into ${rootDir} and recorded it in ${configPath}`, {
        ok: true, action: 'add', package: packageName, ...(version ? { version } : {}), rootDir, recorded,
      })
      return 0
    } catch (error) {
      return errorLine(emit, `extensions add: ${(error as Error).message}`, 'add_failed', { package: packageName })
    }
  }

  if (action === 'remove') {
    if (!packageName) return errorLine(emit, 'extensions remove requires a package name', 'missing_package')
    try {
      assertExtensionPackageName(packageName)
      const removedFromConfig = removeExtensionFromConfig(configPath, packageName)
      await uninstallExtension({ rootDir, packageName, runner, env })
      emit(`Removed ${packageName} from ${rootDir}${removedFromConfig ? ` and ${configPath}` : ' (it was not recorded in config)'}`, {
        ok: true, action: 'remove', package: packageName, rootDir, removed_from_config: removedFromConfig,
      })
      return 0
    } catch (error) {
      return errorLine(emit, `extensions remove: ${(error as Error).message}`, 'remove_failed', { package: packageName })
    }
  }

  let inspection
  try {
    inspection = await inspectExtensions({ configPath, env })
  } catch (error) {
    return errorLine(emit, `extensions ${action}: ${(error as Error).message}`, 'inspection_failed')
  }

  for (const extension of inspection.result.extensions) {
    const entries = Object.entries(extension.manifest)
      .filter(([key, value]) => key !== 'apiVersion' && typeof value === 'string')
      .map(([key]) => key)
    const definitions = {
      collections: extension.definitions.collections.length,
      strategies: extension.definitions.strategies.length,
      profiles: extension.definitions.profiles.length,
      reviews: extension.definitions.reviews.length,
      suites: extension.definitions.suites.length,
    }
    const contributions = {
      inference: extension.inference.map((contribution) => `${contribution.kind}:${contribution.name}`),
      training: extension.training.map((contribution) => `${contribution.kind}:${contribution.name}`),
    }
    emit(
      `${extension.packageName}@${extension.packageVersion || '?'} (api ${extension.apiVersion})`
        + ` entries=${entries.join(',') || 'none'}`
        + ` definitions=${Object.entries(definitions).map(([key, count]) => `${key}:${count}`).join(',')}`
        + ` contributions=${[...contributions.inference, ...contributions.training].join(',') || 'none'}`,
      {
        ok: true,
        action,
        packageName: extension.packageName,
        packageVersion: extension.packageVersion,
        apiVersion: extension.apiVersion,
        entries,
        definitions,
        contributions,
      },
    )
  }
  if (inspection.result.extensions.length === 0) {
    emit('No extension packages are configured.', { ok: true, action, extensions: [] })
  }
  for (const error of inspection.result.errors) {
    emit(`${error.code}@${error.path}: ${error.message}`, { ok: false, code: error.code, path: error.path, message: error.message }, 'error')
  }
  if (!inspection.result.valid) return 1
  if (action === 'doctor') {
    emit(`Extension resolution valid: ${inspection.result.extensions.length} package(s) under ${inspection.rootDir}`, {
      ok: true,
      action: 'doctor',
      packages: inspection.result.extensions.length,
      rootDir: inspection.rootDir,
    })
  }
  return 0
}

const spec: CommandSpec = {
  name: 'extensions',
  description: 'Install, inspect, remove and diagnose extension packages',
  positional: '<action> [package]',
  positionalDescription: 'add, list, remove, or doctor',
  options: [
    { flag: '--version <version>', description: 'Package version or range to install with add (default: latest)' },
  ],
  action: async (ctx: Context, options, positional) => {
    const ui: any = (ctx as any).ui ?? uiOr(ctx)
    if (options.json) ui.useRenderer?.('jsonl')
    const code = await runExtensions(positional?.[0], positional?.[1], options, {
      emit: (text, data, level = 'info') => ui.show({ kind: 'line', text, level, data } as never),
    })
    if (code !== 0) process.exitCode = code
  },
}

export default {
  inject: ['commandRegistry'] as const,
  apply(ctx: Context) { ctx.commandRegistry!.register(spec) },
}
