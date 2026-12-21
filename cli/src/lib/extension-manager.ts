/**
 * Extension package management for the operator CLI (#422).
 *
 * Installation and removal are explicit operator actions; boot remains install-free and offline.
 * The package manager is an injectable runner so the command path is exercised through a fake
 * process in tests. Config edits use the YAML document API so unrelated comments and sections
 * survive a package being added or removed.
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse, parseDocument } from 'yaml'
import {
  loadExtensions,
  resolveExtensionsRoot,
  type ExtensionDefinitionContributions,
  type ExtensionLoadResult,
} from '@saip/extensions'

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i

export interface PackageRunnerResult {
  code: number
  stdout: string
  stderr: string
}

export interface PackageManagerRunner {
  run(args: string[], opts?: { env?: NodeJS.ProcessEnv }): Promise<PackageRunnerResult>
}

/** npm is only ever invoked through this runner, and only by `saip extensions add/remove`. */
export function defaultPackageManagerRunner(env: NodeJS.ProcessEnv = process.env): PackageManagerRunner {
  return {
    run(args, opts = {}) {
      return new Promise((resolve, reject) => {
        const child = spawn('npm', args, { env: opts.env ?? env, stdio: ['ignore', 'pipe', 'pipe'] })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (chunk) => { stdout += String(chunk) })
        child.stderr.on('data', (chunk) => { stderr += String(chunk) })
        child.on('error', reject)
        child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }))
      })
    },
  }
}

export function assertExtensionPackageName(packageName: string): void {
  if (!PACKAGE_NAME.test(packageName)) throw new Error(`invalid extension package name: ${packageName}`)
}

export interface ParsedExtensionsConfig {
  raw: any
  names: string[]
}

/** Read the `extensions:` list from config text without interpolating or validating other sections. */
export function parseExtensionsConfig(text: string): ParsedExtensionsConfig {
  let raw: any
  try {
    raw = parse(text)
  } catch (error) {
    throw new Error(`config does not parse: ${(error as Error).message}`)
  }
  if (!raw || typeof raw !== 'object') raw = {}
  const value = raw.extensions
  if (value === undefined) return { raw, names: [] }
  if (!Array.isArray(value)) throw new Error('extensions must be a list')
  if (!value.every((item) => typeof item === 'string' && item.trim().length > 0)) {
    throw new Error('extensions entries must be package names')
  }
  return { raw, names: value as string[] }
}

function namesFrom(source: string): { doc: ReturnType<typeof parseDocument>; names: string[] } {
  const doc = parseDocument(source)
  if (doc.errors.length) throw new Error(`config does not parse: ${doc.errors[0].message}`)
  const raw = doc.toJS() as any
  const value = raw?.extensions
  if (value !== undefined && !Array.isArray(value)) throw new Error('extensions must be a list')
  if (Array.isArray(value) && !value.every((item) => typeof item === 'string' && item.trim().length > 0)) {
    throw new Error('extensions entries must be package names')
  }
  return { doc, names: (value ?? []) as string[] }
}

export function withExtensionPackage(source: string, packageName: string): string {
  assertExtensionPackageName(packageName)
  const { doc, names } = namesFrom(source)
  if (names.includes(packageName)) return source
  doc.set('extensions', [...names, packageName])
  return String(doc)
}

export function withoutExtensionPackage(source: string, packageName: string): string {
  assertExtensionPackageName(packageName)
  const { doc, names } = namesFrom(source)
  if (!names.includes(packageName)) return source
  const next = names.filter((name) => name !== packageName)
  if (next.length === 0) doc.delete('extensions')
  else doc.set('extensions', next)
  return String(doc)
}

export function existingDefinitionsFromConfig(raw: any): ExtensionDefinitionContributions {
  const list = (value: unknown): any[] => (Array.isArray(value) ? value : [])
  return {
    collections: list(raw?.collections),
    strategies: list(raw?.strategies),
    // A mapping under `profiles` is the legacy hardware-tier alias, not model profiles.
    profiles: Array.isArray(raw?.profiles) ? raw.profiles : [],
    reviews: list(raw?.reviews),
    suites: list(raw?.suites),
  }
}

export function readExtensionsConfig(filePath: string): ParsedExtensionsConfig {
  return parseExtensionsConfig(readFileSync(filePath, 'utf8'))
}

export function addExtensionToConfig(filePath: string, packageName: string): boolean {
  const source = readFileSync(filePath, 'utf8')
  const next = withExtensionPackage(source, packageName)
  if (next === source) return false
  writeFileSync(filePath, next)
  return true
}

export function removeExtensionFromConfig(filePath: string, packageName: string): boolean {
  const source = readFileSync(filePath, 'utf8')
  const next = withoutExtensionPackage(source, packageName)
  if (next === source) return false
  writeFileSync(filePath, next)
  return true
}

/** Create a root with a minimal private package.json so npm installs into it deterministically. */
export function ensureExtensionRoot(rootDir: string): void {
  mkdirSync(rootDir, { recursive: true })
  const pkgPath = join(rootDir, 'package.json')
  if (!existsSync(pkgPath)) {
    writeFileSync(pkgPath, `${JSON.stringify({ name: 'saip-extensions', private: true, version: '0.0.0' }, null, 2)}\n`)
  }
}

function failure(action: string, packageName: string, result: PackageRunnerResult): Error {
  const detail = (result.stderr || result.stdout).trim().split('\n').slice(-3).join(' / ')
  return new Error(`package manager failed to ${action} ${packageName}: ${detail || `exit ${result.code}`}`)
}

export async function installExtension(options: {
  rootDir: string
  packageName: string
  version?: string
  runner: PackageManagerRunner
  env?: NodeJS.ProcessEnv
}): Promise<void> {
  assertExtensionPackageName(options.packageName)
  ensureExtensionRoot(options.rootDir)
  const spec = options.version ? `${options.packageName}@${options.version}` : options.packageName
  const result = await options.runner.run([
    'install', '--prefix', options.rootDir, '--no-audit', '--no-fund', '--legacy-peer-deps', spec,
  ], { env: options.env })
  if (result.code !== 0) throw failure('install', options.packageName, result)
}

export async function uninstallExtension(options: {
  rootDir: string
  packageName: string
  runner: PackageManagerRunner
  env?: NodeJS.ProcessEnv
}): Promise<void> {
  assertExtensionPackageName(options.packageName)
  const result = await options.runner.run([
    'uninstall', '--prefix', options.rootDir, '--no-audit', '--no-fund', '--legacy-peer-deps', options.packageName,
  ], { env: options.env })
  if (result.code !== 0) throw failure('uninstall', options.packageName, result)
}

export interface ExtensionInspection {
  configPath: string
  rootDir: string
  names: string[]
  raw: any
  result: ExtensionLoadResult
}

/** Resolve configured packages through the loader for `list`/`doctor`; no installation or network. */
export async function inspectExtensions(options: {
  configPath: string
  env?: NodeJS.ProcessEnv
}): Promise<ExtensionInspection> {
  const env = options.env ?? process.env
  const parsed = readExtensionsConfig(options.configPath)
  const rootDir = resolveExtensionsRoot({ configPath: options.configPath, env })
  const result = await loadExtensions({
    rootDir,
    packages: parsed.names,
    targets: ['inference', 'training'],
    existingDefinitions: existingDefinitionsFromConfig(parsed.raw),
    existingSource: options.configPath,
  })
  return { configPath: options.configPath, rootDir, names: parsed.names, raw: parsed.raw, result }
}
