/**
 * Public extension package contract (#422).
 *
 * Decisions here stay intentionally narrow: an extension is an installed NPM package with a
 * versioned `saip` manifest; definitions are plain data, and implementation targets register
 * opaque contributions through a callback. Host packages keep ownership of validating those
 * contributions for their own registries.
 */

import type {
  CollectionDefinition,
  ProfileDefinition,
  ReviewDefinition,
  StrategyDefinition,
} from '@saip/shared'

/** Wire contract between a package manifest and the loader. Bump for breaking changes. */
export const EXTENSION_API_VERSION = 1

/** The peer dependency every extension package must declare. */
export const EXTENSION_PEER_DEPENDENCY = '@saip/extensions'

export const EXTENSION_TARGETS = ['inference', 'training'] as const
export type ExtensionTarget = typeof EXTENSION_TARGETS[number]

/** Contents of the `saip` block in an extension package's package.json. */
export interface ExtensionPackageManifest {
  apiVersion: number
  /** Module whose default export is `ExtensionDefinitionContributions`. */
  definitions?: string
  /** Module whose default export registers inference contributions. */
  inference?: string
  /** Module whose default export registers training contributions. */
  training?: string
}

export interface ExtensionPackageJson {
  name?: string
  version?: string
  peerDependencies?: Record<string, string>
  saip?: ExtensionPackageManifest
}

/**
 * Benchmark suites contributed by an extension. Only `id` is required by the shared
 * composition compiler; the full spec is the training gateway's contract.
 */
export interface ExtensionSuiteDefinition {
  id: string
  [key: string]: unknown
}

/** Plain-data definition contributions, merged with config and compiled by `@saip/shared`. */
export interface ExtensionDefinitionContributions {
  collections?: CollectionDefinition[]
  strategies?: StrategyDefinition[]
  profiles?: ProfileDefinition[]
  reviews?: ReviewDefinition[]
  suites?: ExtensionSuiteDefinition[]
  /** Data scopes for extension-contributed strategy plugin names. */
  strategyPlugins?: Record<string, readonly string[]>
}

/** Merged definitions with every section present. */
export interface ExtensionDefinitions {
  collections: CollectionDefinition[]
  strategies: StrategyDefinition[]
  profiles: ProfileDefinition[]
  reviews: ReviewDefinition[]
  suites: ExtensionSuiteDefinition[]
  strategyPlugins: Record<string, readonly string[]>
}

/**
 * An implementation contribution. The loader validates identity and duplicates; the target
 * gateway validates and registers `value`.
 */
export interface ExtensionTargetContribution {
  kind: string
  name: string
  value: unknown
}

export interface ExtensionRegistrationContext {
  target: ExtensionTarget
  packageName: string
  add(kind: string, name: string, value: unknown): void
}

export type ExtensionTargetRegistration = (
  context: ExtensionRegistrationContext,
) => void | Promise<void>

export interface LoadedExtension {
  packageName: string
  packageVersion: string
  apiVersion: number
  packageDir: string
  manifest: ExtensionPackageManifest
  definitions: ExtensionDefinitions
  inference: ExtensionTargetContribution[]
  training: ExtensionTargetContribution[]
}

export interface ExtensionLoadError {
  code: string
  path: string
  message: string
}

export interface ExtensionLoadOptions {
  /** Directory whose `node_modules` is the controlled extension root. */
  rootDir: string
  /** Installed package names to load, in order. */
  packages: string[]
  /** Implementation targets to load; definitions are always loaded. */
  targets?: ExtensionTarget[]
  /** Config definitions to merge with package definitions and check for collisions. */
  existingDefinitions?: ExtensionDefinitionContributions
  /** Source label used in collision messages for `existingDefinitions`. */
  existingSource?: string
}

export interface ExtensionLoadResult {
  valid: boolean
  errors: ExtensionLoadError[]
  extensions: LoadedExtension[]
  definitions: ExtensionDefinitions
  inferenceContributions: ExtensionTargetContribution[]
  trainingContributions: ExtensionTargetContribution[]
}
