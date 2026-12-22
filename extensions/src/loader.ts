/**
 * Resolve, validate and load installed extension packages.
 *
 * The loader never installs anything and never uses the network. It looks only under
 * `<rootDir>/node_modules`, validates each package's manifest before importing code, and loads
 * implementation target modules only when the caller asked for that target. Definitions are
 * always loaded because both gateways and the CLI need the merged entity graph.
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  EXTENSION_API_VERSION,
  EXTENSION_PEER_DEPENDENCY,
  EXTENSION_TARGETS,
  type ExtensionDefinitionContributions,
  type ExtensionDefinitions,
  type ExtensionLoadError,
  type ExtensionLoadOptions,
  type ExtensionLoadResult,
  type ExtensionPackageJson,
  type ExtensionPackageManifest,
  type ExtensionRegistrationContext,
  type ExtensionTarget,
  type ExtensionTargetContribution,
  type LoadedExtension,
} from './types.js'

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i
const DEFINITION_SECTIONS = ['collections', 'strategies', 'profiles', 'reviews', 'suites', 'strategyPlugins'] as const

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0

export interface ExtensionsRootOptions {
  /** Active saip.yaml path, when the caller knows it. */
  configPath?: string
  /** Environment used for the SAIP_EXTENSIONS_DIR override. */
  env?: NodeJS.ProcessEnv
}

/**
 * Resolve the controlled extension root without touching the filesystem or network.
 *
 * `SAIP_EXTENSIONS_DIR` wins when set; otherwise the root sits beside the active config so an
 * installed CLI reads the deployment's packages rather than the caller's current directory.
 */
export function resolveExtensionsRoot(options: ExtensionsRootOptions = {}): string {
  const env = options.env ?? process.env
  const configured = env.SAIP_EXTENSIONS_DIR
  if (isNonEmptyString(configured)) return resolve(configured)
  if (isNonEmptyString(options.configPath)) {
    return join(dirname(resolve(options.configPath)), '.saip', 'extensions')
  }
  return join(process.cwd(), '.saip', 'extensions')
}

function emptyDefinitions(): ExtensionDefinitions {
  return { collections: [], strategies: [], profiles: [], reviews: [], suites: [], strategyPlugins: {} }
}

function ingestStrategyPlugins(
  raw: unknown,
  basePath: string,
  source: string,
  merged: Record<string, readonly string[]>,
  accepted: Record<string, readonly string[]>,
  seen: Map<string, string>,
  errors: ExtensionLoadError[],
): void {
  if (raw === undefined) return
  if (!isRecord(raw)) {
    errors.push({ code: 'invalid_definition', path: basePath, message: 'strategyPlugins must be an object' })
    return
  }
  for (const [plugin, scopes] of Object.entries(raw)) {
    const path = `${basePath}.${plugin}`
    if (!isNonEmptyString(plugin)) {
      errors.push({ code: 'invalid_definition', path, message: 'strategy plugin names must be non-empty' })
      continue
    }
    if (!Array.isArray(scopes) || scopes.some((scope) => !isNonEmptyString(scope))) {
      errors.push({ code: 'invalid_definition', path, message: 'strategy plugin scopes must be a list of names' })
      continue
    }
    const key = `strategyPlugins:${plugin}`
    const prior = seen.get(key)
    if (prior) {
      errors.push({
        code: 'duplicate_definition',
        path,
        message: `strategy plugin "${plugin}" already contributed by ${prior}`,
      })
      continue
    }
    seen.set(key, source)
    merged[plugin] = scopes as string[]
    accepted[plugin] = scopes as string[]
  }
}

function ingestSection<T>(
  raw: unknown,
  section: string,
  basePath: string,
  source: string,
  merged: T[],
  accepted: T[],
  seen: Map<string, string>,
  errors: ExtensionLoadError[],
  idField: 'name' | 'id',
): void {
  if (raw === undefined) return
  if (!Array.isArray(raw)) {
    errors.push({ code: 'invalid_definition', path: `${basePath}.${section}`, message: `${section} must be a list` })
    return
  }
  raw.forEach((item, i) => {
    const path = `${basePath}.${section}[${i}]`
    if (!isRecord(item)) {
      errors.push({ code: 'invalid_definition', path, message: 'definition entry must be an object' })
      return
    }
    const id = item[idField]
    if (!isNonEmptyString(id)) {
      errors.push({ code: 'invalid_definition', path: `${path}.${idField}`, message: `${section} entry requires a non-empty ${idField}` })
      return
    }
    const key = `${section}:${id}`
    const prior = seen.get(key)
    if (prior) {
      errors.push({
        code: 'duplicate_definition',
        path,
        message: `${section} "${id}" already contributed by ${prior}`,
      })
      return
    }
    seen.set(key, source)
    merged.push(item as T)
    accepted.push(item as T)
  })
}

function ingestDefinitions(
  value: unknown,
  basePath: string,
  source: string,
  merged: ExtensionDefinitions,
  seen: Map<string, string>,
  errors: ExtensionLoadError[],
): ExtensionDefinitions {
  const accepted = emptyDefinitions()
  if (value === undefined) return accepted
  if (!isRecord(value)) {
    errors.push({ code: 'invalid_definitions', path: basePath, message: 'definitions must be an object' })
    return accepted
  }
  for (const key of Object.keys(value)) {
    if (!(DEFINITION_SECTIONS as readonly string[]).includes(key)) {
      errors.push({ code: 'unknown_definition_section', path: `${basePath}.${key}`, message: `unknown definition section: ${key}` })
    }
  }
  ingestSection(value.collections, 'collections', basePath, source, merged.collections, accepted.collections, seen, errors, 'name')
  ingestSection(value.strategies, 'strategies', basePath, source, merged.strategies, accepted.strategies, seen, errors, 'name')
  ingestSection(value.profiles, 'profiles', basePath, source, merged.profiles, accepted.profiles, seen, errors, 'name')
  ingestSection(value.reviews, 'reviews', basePath, source, merged.reviews, accepted.reviews, seen, errors, 'name')
  ingestSection(value.suites, 'suites', basePath, source, merged.suites, accepted.suites, seen, errors, 'id')
  ingestStrategyPlugins(
    value.strategyPlugins,
    `${basePath}.strategyPlugins`,
    source,
    merged.strategyPlugins,
    accepted.strategyPlugins,
    seen,
    errors,
  )
  return accepted
}

function resolvePackageDir(rootDir: string, packageName: string): string {
  return join(rootDir, 'node_modules', ...packageName.split('/'))
}

function validateManifestEntries(
  packageDir: string,
  packageName: string,
  manifest: ExtensionPackageManifest,
  errors: ExtensionLoadError[],
): { definitions?: string; inference?: string; training?: string } {
  const out: { definitions?: string; inference?: string; training?: string } = {}
  for (const field of ['definitions', 'inference', 'training'] as const) {
    const raw = manifest[field]
    if (raw === undefined) continue
    const path = `extensions[${packageName}].saip.${field}`
    if (!isNonEmptyString(raw)) {
      errors.push({ code: 'invalid_manifest_entry', path, message: `${field} must be a non-empty relative path` })
      continue
    }
    const resolved = resolve(packageDir, raw)
    const rel = relative(packageDir, resolved)
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      errors.push({ code: 'invalid_manifest_entry', path, message: `${field} must resolve inside the package directory` })
      continue
    }
    out[field] = resolved
  }
  return out
}

async function importModule(
  file: string,
  path: string,
  errors: ExtensionLoadError[],
): Promise<Record<string, unknown> | null> {
  try {
    return await import(pathToFileURL(file).href) as Record<string, unknown>
  } catch (error) {
    errors.push({
      code: 'module_load_failed',
      path,
      message: `cannot load ${file}: ${(error as Error).message}`,
    })
    return null
  }
}

async function registerTarget(
  target: ExtensionTarget,
  packageName: string,
  registration: unknown,
  contributions: ExtensionTargetContribution[],
  seen: Map<string, string>,
  errors: ExtensionLoadError[],
): Promise<void> {
  const path = `extensions[${packageName}].${target}`
  if (typeof registration !== 'function') {
    errors.push({
      code: 'module_export_invalid',
      path,
      message: `${target} module must default-export a register(context) function`,
    })
    return
  }
  const context: ExtensionRegistrationContext = {
    target,
    packageName,
    add(kind, name, value) {
      if (!isNonEmptyString(kind) || !isNonEmptyString(name)) {
        errors.push({ code: 'invalid_contribution', path, message: 'contribution kind and name must be non-empty strings' })
        return
      }
      const key = `${target}:${kind}:${name}`
      const prior = seen.get(key)
      if (prior) {
        errors.push({
          code: 'duplicate_contribution',
          path,
          message: `${kind} "${name}" was already contributed by ${prior}`,
        })
        return
      }
      seen.set(key, packageName)
      contributions.push({ kind, name, value })
    },
  }
  try {
    await (registration as (context: ExtensionRegistrationContext) => void | Promise<void>)(context)
  } catch (error) {
    errors.push({ code: 'target_register_failed', path, message: (error as Error).message })
  }
}

/**
 * Load installed extension packages.
 *
 * Definitions are always merged; implementation target modules are imported only when named in
 * `targets`. Any error makes `valid: false`; gateways should refuse to start rather than serve a
 * partial extension graph.
 */
export async function loadExtensions(options: ExtensionLoadOptions): Promise<ExtensionLoadResult> {
  const errors: ExtensionLoadError[] = []
  const merged = emptyDefinitions()
  const seenDefinitions = new Map<string, string>()
  const seenContributions = new Map<string, string>()
  const extensions: LoadedExtension[] = []
  const inferenceContributions: ExtensionTargetContribution[] = []
  const trainingContributions: ExtensionTargetContribution[] = []

  const rootDir = options?.rootDir
  if (!isNonEmptyString(rootDir)) {
    errors.push({ code: 'invalid_root', path: 'rootDir', message: 'rootDir must be a non-empty directory path' })
  }
  const packages = Array.isArray(options?.packages) ? options.packages : []
  if (!Array.isArray(options?.packages)) {
    errors.push({ code: 'invalid_packages', path: 'packages', message: 'packages must be a list of package names' })
  }

  const targets: ExtensionTarget[] = []
  if (options?.targets !== undefined) {
    if (!Array.isArray(options.targets)) {
      errors.push({ code: 'invalid_target', path: 'targets', message: 'targets must be a list' })
    } else {
      for (const target of options.targets) {
        if (!(EXTENSION_TARGETS as readonly string[]).includes(target)) {
          errors.push({ code: 'invalid_target', path: 'targets', message: `unknown extension target: ${String(target)}` })
        } else if (!targets.includes(target)) {
          targets.push(target)
        }
      }
    }
  }

  if (options?.existingDefinitions !== undefined) {
    ingestDefinitions(
      options.existingDefinitions,
      'existingDefinitions',
      options.existingSource ?? 'existing definitions',
      merged,
      seenDefinitions,
      errors,
    )
  }

  if (isNonEmptyString(rootDir)) {
    const seenPackages = new Set<string>()
    for (let i = 0; i < packages.length; i++) {
      const packageName = packages[i]
      if (!isNonEmptyString(packageName) || !PACKAGE_NAME.test(packageName)) {
        errors.push({ code: 'invalid_package_name', path: `packages[${i}]`, message: `invalid package name: ${String(packageName)}` })
        continue
      }
      if (seenPackages.has(packageName)) {
        errors.push({ code: 'duplicate_extension', path: `packages[${i}]`, message: `extension listed more than once: ${packageName}` })
        continue
      }
      seenPackages.add(packageName)

      const packageDir = resolvePackageDir(rootDir, packageName)
      const packageJsonPath = join(packageDir, 'package.json')
      if (!existsSync(packageJsonPath)) {
        errors.push({
          code: 'extension_not_found',
          path: `packages[${i}]`,
          message: `extension "${packageName}" is not installed under ${rootDir}/node_modules; install it explicitly — boot never installs packages`,
        })
        continue
      }

      let pkg: ExtensionPackageJson
      try {
        const parsed = JSON.parse(readFileSync(packageJsonPath, 'utf8'))
        if (!isRecord(parsed)) throw new Error('package.json must contain an object')
        pkg = parsed as ExtensionPackageJson
      } catch (error) {
        errors.push({ code: 'invalid_package_json', path: `extensions[${packageName}].package.json`, message: (error as Error).message })
        continue
      }

      if (pkg.name !== packageName) {
        errors.push({
          code: 'package_name_mismatch',
          path: `extensions[${packageName}].package.json`,
          message: `package declares name "${String(pkg.name)}" but was requested as "${packageName}"`,
        })
        continue
      }

      if (!isRecord(pkg.saip)) {
        errors.push({
          code: 'not_an_extension',
          path: `extensions[${packageName}].saip`,
          message: 'package.json has no saip manifest block',
        })
        continue
      }
      const manifest = pkg.saip as ExtensionPackageManifest

      const manifestErrorsBefore = errors.length
      if (manifest.apiVersion !== EXTENSION_API_VERSION) {
        errors.push({
          code: 'unsupported_api_version',
          path: `extensions[${packageName}].saip.apiVersion`,
          message: `extension API version ${String(manifest.apiVersion)} is not supported (expected ${EXTENSION_API_VERSION})`,
        })
      }
      if (!isRecord(pkg.peerDependencies) || !isNonEmptyString(pkg.peerDependencies[EXTENSION_PEER_DEPENDENCY])) {
        errors.push({
          code: 'missing_peer_dependency',
          path: `extensions[${packageName}].package.json`,
          message: `extension must declare ${EXTENSION_PEER_DEPENDENCY} in peerDependencies`,
        })
      }
      const entries = validateManifestEntries(packageDir, packageName, manifest, errors)
      if (errors.length > manifestErrorsBefore) continue

      const acceptedDefinitions = emptyDefinitions()
      if (entries.definitions) {
        const loaded = await importModule(entries.definitions, `extensions[${packageName}].definitions`, errors)
        if (loaded) {
          const definitions = ingestDefinitions(
            loaded.default,
            `extensions[${packageName}].definitions`,
            packageName,
            merged,
            seenDefinitions,
            errors,
          )
          Object.assign(acceptedDefinitions, definitions)
        }
      }

      const inference: ExtensionTargetContribution[] = []
      const training: ExtensionTargetContribution[] = []
      for (const target of EXTENSION_TARGETS) {
        if (!targets.includes(target)) continue
        const entry = target === 'inference' ? entries.inference : entries.training
        if (!entry) continue
        const loaded = await importModule(entry, `extensions[${packageName}].${target}`, errors)
        if (!loaded) continue
        const collected: ExtensionTargetContribution[] = []
        await registerTarget(target, packageName, loaded.default, collected, seenContributions, errors)
        if (target === 'inference') inference.push(...collected)
        else training.push(...collected)
      }

      extensions.push({
        packageName,
        packageVersion: isNonEmptyString(pkg.version) ? pkg.version : '',
        apiVersion: manifest.apiVersion,
        packageDir,
        manifest,
        definitions: acceptedDefinitions,
        inference,
        training,
      })
      inferenceContributions.push(...inference)
      trainingContributions.push(...training)
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    extensions,
    definitions: merged,
    inferenceContributions,
    trainingContributions,
  }
}
