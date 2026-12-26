/**
 * Module/export index for TypeScript/JavaScript workspace resolution (#547).
 *
 * Builds project-local package, tsconfig alias and source-file facts from the
 * knowledge corpus so bare specifiers (workspace packages and path aliases)
 * resolve to real source modules instead of being classified as external.
 * This index only decides module targets; export-name resolution lives in the
 * graph resolver where re-export chains can be followed recursively.
 */
import { posix } from 'node:path'
import type { StorageProvider } from '@saip/shared'

export interface ModuleIndexDocument {
  id: string
  source: string
}

export interface ModuleDiagnostic {
  code: string
  severity: 'error' | 'warning' | 'info'
  message: string
}

export type ModuleSpecifierResolution =
  | { status: 'resolved'; rule: string; source: string }
  | { status: 'unresolved'; rule: string; diagnostic: ModuleDiagnostic; candidates?: string[] }
  | { status: 'ambiguous'; rule: string; candidates: string[]; diagnostic: ModuleDiagnostic }

export interface ModuleIndex {
  /** Resolve a bare specifier for the importing source. Undefined means "not a workspace/alias owned specifier". */
  resolve(entry: Pick<ModuleIndexDocument, 'source'>, specifier: string): ModuleSpecifierResolution | undefined
}

interface PackageRecord {
  name: string
  dir: string
  projectPrefix: string
  exports: Map<string, string[]>
  main?: string
  module?: string
}

interface TsConfigRecord {
  source: string
  dir: string
  baseDir?: string
  paths: Record<string, string[]>
}

const TS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']
const INDEX_FILES = ['index.ts', 'index.tsx', 'index.mts', 'index.cts', 'index.js', 'index.jsx', 'index.mjs', 'index.cjs']
const CONDITION_ORDER = ['source', 'import', 'default', 'require', 'node', 'browser', 'module', 'types']

function normalizeSource(source: string): string {
  const normalized = posix.normalize(source.replace(/\\/g, '/')).replace(/^\.\//, '')
  return normalized === '.' ? '' : normalized
}

function sourceDir(source: string): string {
  const normalized = normalizeSource(source)
  const dir = posix.dirname(normalized)
  return dir === '.' ? '' : dir
}

function joinSource(dir: string, path: string): string {
  const joined = posix.normalize(posix.join(dir || '.', path)).replace(/^\.\//, '')
  return joined === '.' ? '' : joined
}

function projectPrefix(source: string): string {
  return normalizeSource(source).split('/')[0] ?? ''
}

function isUnder(source: string, dir: string): boolean {
  if (!dir) return true
  const normalized = normalizeSource(source)
  return normalized === dir || normalized.startsWith(`${dir}/`)
}

/** Strip JSONC comments and trailing commas while preserving string contents. */
function parseJsonc(text: string): Record<string, unknown> | undefined {
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    const next = text[i + 1]
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; out += ch; continue }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1
      if (i < text.length) out += '\n'
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1
      i += 1
      continue
    }
    out += ch
  }
  try {
    return JSON.parse(out.replace(/,\s*([}\]])/g, '$1')) as Record<string, unknown>
  } catch {
    return undefined
  }
}

async function readConfigText(storage: StorageProvider, id: string): Promise<string | undefined> {
  let manifest: Record<string, unknown> | undefined
  const rawManifest = await storage.get(`knowledge/${id}/manifest.json`)
  if (rawManifest) {
    try { manifest = JSON.parse(rawManifest) as Record<string, unknown> } catch { manifest = undefined }
  }
  const keys = [manifest?.processed_key, manifest?.source_key].filter((key): key is string => typeof key === 'string' && key.length > 0)
  for (const key of keys) {
    const raw = await storage.get(key)
    if (raw) return typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')
  }
  for (const key of [`knowledge/${id}/processed.md`, `knowledge/${id}/source.json`]) {
    const raw = await storage.get(key)
    if (raw) return typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')
  }
  return undefined
}

function collectConditionTargets(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.flatMap(collectConditionTargets)
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = [
      ...CONDITION_ORDER.filter((key) => key in record),
      ...Object.keys(record).filter((key) => !CONDITION_ORDER.includes(key)),
    ]
    return keys.flatMap((key) => collectConditionTargets(record[key]))
  }
  return []
}

function parseExportMap(raw: unknown): Map<string, string[]> {
  const map = new Map<string, string[]>()
  if (typeof raw === 'string' || Array.isArray(raw)) {
    map.set('.', collectConditionTargets(raw))
    return map
  }
  if (!raw || typeof raw !== 'object') return map
  const record = raw as Record<string, unknown>
  const subpaths = Object.keys(record).filter((key) => key.startsWith('.'))
  if (subpaths.length) {
    for (const key of subpaths) {
      const targets = collectConditionTargets(record[key])
      if (targets.length) map.set(key, targets)
    }
  } else {
    const targets = collectConditionTargets(record)
    if (targets.length) map.set('.', targets)
  }
  return map
}

function sourceVariants(base: string): string[] {
  const out = new Set<string>()
  const add = (value: string) => { out.add(normalizeSource(value)) }
  add(base)
  if (base.endsWith('.d.ts') || base.endsWith('.d.mts') || base.endsWith('.d.cts')) {
    const stem = base.replace(/\.d\.(?:ts|mts|cts)$/, '')
    for (const ext of TS_EXTENSIONS) add(`${stem}${ext}`)
    return [...out]
  }
  const ext = posix.extname(base)
  if (ext) {
    const stem = base.slice(0, -ext.length)
    for (const candidateExt of TS_EXTENSIONS) add(`${stem}${candidateExt}`)
  } else {
    for (const candidateExt of TS_EXTENSIONS) add(`${base}${candidateExt}`)
    for (const index of INDEX_FILES) add(joinSource(base, index))
  }
  return [...out]
}

function sourceCandidatesForTarget(packageDir: string, target: string, wildcard?: string): string[][] {
  const substituted = wildcard === undefined ? target : target.replace(/\*/g, wildcard)
  const relative = substituted.replace(/^\.\//, '')
  const base = joinSource(packageDir, relative)
  const groups: string[][] = [sourceVariants(base)]
  for (const marker of ['/dist/', '/lib/', '/build/']) {
    const at = base.indexOf(marker)
    if (at >= 0) {
      const swapped = `${base.slice(0, at)}/src/${base.slice(at + marker.length)}`
      groups.push(sourceVariants(swapped))
    }
  }
  return groups
}

function matchExportKey(map: Map<string, string[]>, specifierKey: string): { targets: string[]; wildcard?: string } | undefined {
  const exact = map.get(specifierKey)
  if (exact) return { targets: exact }
  let best: { prefix: string; suffix: string; targets: string[] } | undefined
  for (const [key, targets] of map) {
    if (!key.includes('*')) continue
    const [prefix, suffix] = key.split('*')
    if (!specifierKey.startsWith(prefix) || !specifierKey.endsWith(suffix)) continue
    if (specifierKey.length < prefix.length + suffix.length) continue
    if (!best || prefix.length > best.prefix.length || (prefix.length === best.prefix.length && suffix.length > best.suffix.length)) {
      best = { prefix, suffix, targets }
    }
  }
  if (!best) return undefined
  return {
    targets: best.targets,
    wildcard: specifierKey.slice(best.prefix.length, specifierKey.length - best.suffix.length),
  }
}

function splitBareSpecifier(specifier: string): { name: string; subpath: string } {
  const parts = specifier.split('/').filter(Boolean)
  if (specifier.startsWith('@')) {
    return { name: parts.slice(0, 2).join('/'), subpath: parts.slice(2).join('/') }
  }
  return { name: parts[0] ?? specifier, subpath: parts.slice(1).join('/') }
}

function commonPrefixLength(a: string, b: string): number {
  const left = a.split('/').filter(Boolean)
  const right = b.split('/').filter(Boolean)
  let count = 0
  while (count < left.length && count < right.length && left[count] === right[count]) count += 1
  return count
}

function matchingSources(groups: string[][], sourceSet: ReadonlySet<string>): string[] {
  for (const group of groups) {
    const matches = [...new Set(group.filter((candidate) => sourceSet.has(candidate)))].sort()
    if (matches.length) return matches
  }
  return []
}

function unresolvedSpecifier(rule: string, message: string, code = 'module_not_found', candidates?: string[]): ModuleSpecifierResolution {
  return {
    status: 'unresolved', rule,
    diagnostic: { code, severity: 'warning', message },
    ...(candidates?.length ? { candidates } : {}),
  }
}

function ambiguousSpecifier(rule: string, candidates: string[], message: string): ModuleSpecifierResolution {
  return {
    status: 'ambiguous', rule, candidates: [...new Set(candidates)].sort(),
    diagnostic: { code: 'ambiguous_module_target', severity: 'warning', message },
  }
}

interface ModuleIndexFacts {
  sources: ReadonlySet<string>
  packages: PackageRecord[]
  tsconfigs: TsConfigRecord[]
}

function resolveTsSpecifier(entry: Pick<ModuleIndexDocument, 'source'>, specifier: string, facts: ModuleIndexFacts): ModuleSpecifierResolution | undefined {
  const importerDir = sourceDir(entry.source)
  const applicable = facts.tsconfigs
    .filter((config) => isUnder(entry.source, config.dir))
    .sort((a, b) => b.dir.length - a.dir.length || (posix.basename(a.source) === 'tsconfig.json' ? -1 : 0) - (posix.basename(b.source) === 'tsconfig.json' ? -1 : 0))
  const config = applicable[0]
  if (!config) return undefined

  let best: { key: string; prefix: string; suffix: string; targets: string[]; wildcard?: string; exact: boolean } | undefined
  for (const [key, targets] of Object.entries(config.paths)) {
    if (!key.includes('*')) {
      if (specifier === key && (!best || !best.exact)) best = { key, prefix: key, suffix: '', targets, exact: true }
      continue
    }
    const [prefix, suffix] = key.split('*')
    if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix) || specifier.length < prefix.length + suffix.length) continue
    if (!best || (!best.exact && (prefix.length > best.prefix.length || (prefix.length === best.prefix.length && suffix.length > best.suffix.length)))) {
      best = { key, prefix, suffix, targets, exact: false, wildcard: specifier.slice(prefix.length, specifier.length - suffix.length) }
    }
  }
  if (best) {
    const baseDir = config.baseDir ?? config.dir
    const tried: string[] = []
    for (const target of best.targets) {
      const substituted = best.wildcard === undefined ? target : target.replace(/\*/g, best.wildcard)
      const base = joinSource(baseDir, substituted)
      const groups = [sourceVariants(base)]
      tried.push(...groups[0])
      const matches = matchingSources(groups, facts.sources)
      if (matches.length === 1) return { status: 'resolved', rule: 'tsconfig-path', source: matches[0] }
      if (matches.length > 1) return ambiguousSpecifier('tsconfig-path', matches, `tsconfig alias ${specifier} matches multiple source modules`)
    }
    return unresolvedSpecifier('tsconfig-path', `tsconfig alias ${specifier} matched ${best.key} but no source member was found`, 'module_not_found', tried)
  }

  if (config.baseDir) {
    const base = joinSource(config.baseDir, specifier)
    const matches = matchingSources([sourceVariants(base)], facts.sources)
    if (matches.length === 1) return { status: 'resolved', rule: 'tsconfig-base-url', source: matches[0] }
    if (matches.length > 1) return ambiguousSpecifier('tsconfig-base-url', matches, `tsconfig baseUrl path ${specifier} matches multiple source modules`)
  }
  return undefined
}

function resolveWorkspaceSpecifier(entry: Pick<ModuleIndexDocument, 'source'>, specifier: string, facts: ModuleIndexFacts): ModuleSpecifierResolution | undefined {
  const { name, subpath } = splitBareSpecifier(specifier)
  const candidates = facts.packages.filter((pkg) => pkg.name === name)
  if (!candidates.length) return undefined
  const importerDir = sourceDir(entry.source)
  const scored = candidates.map((pkg) => ({
    pkg,
    common: commonPrefixLength(importerDir, pkg.dir),
    sameProject: pkg.projectPrefix === projectPrefix(entry.source),
  }))
  scored.sort((a, b) => Number(b.sameProject) - Number(a.sameProject) || b.common - a.common || b.pkg.dir.length - a.pkg.dir.length)
  const best = scored[0]
  const sameBest = scored.filter((item) => item.sameProject === best.sameProject && item.common === best.common)
  if (sameBest.length > 1) {
    return ambiguousSpecifier('workspace-package', sameBest.map((item) => item.pkg.dir || '.'), `workspace package ${name} matches multiple packages`)
  }
  const pkg = best.pkg
  const key = subpath ? `./${subpath}` : '.'

  if (pkg.exports.size) {
    const match = matchExportKey(pkg.exports, key)
    if (!match) {
      return unresolvedSpecifier('workspace-package', `workspace package ${name} does not export ${key}`, 'module_not_found')
    }
    const tried: string[] = []
    for (const target of match.targets) {
      const groups = sourceCandidatesForTarget(pkg.dir, target, match.wildcard)
      tried.push(...groups.flat())
      const matches = matchingSources(groups, facts.sources)
      if (matches.length === 1) return { status: 'resolved', rule: 'workspace-package', source: matches[0] }
      if (matches.length > 1) return ambiguousSpecifier('workspace-package', matches, `workspace package ${name} export ${key} matches multiple source modules`)
    }
    return unresolvedSpecifier('workspace-package', `workspace package ${name} export ${key} has no source member in the corpus`, 'module_not_found', tried)
  }

  const explicitTargets = subpath ? [`./${subpath}`] : [pkg.main, pkg.module].filter((value): value is string => Boolean(value))
  const tried: string[] = []
  for (const target of explicitTargets) {
    const groups = sourceCandidatesForTarget(pkg.dir, target)
    tried.push(...groups.flat())
    const matches = matchingSources(groups, facts.sources)
    if (matches.length === 1) return { status: 'resolved', rule: 'workspace-package', source: matches[0] }
    if (matches.length > 1) return ambiguousSpecifier('workspace-package', matches, `workspace package ${name} target ${target} matches multiple source modules`)
  }
  if (!subpath) {
    const conventions = [
      './src/index.ts', './src/index.tsx', './src/index.js', './src/index.mjs',
      './index.ts', './index.tsx', './index.js', './index.mjs', './lib/index.js',
    ]
    for (const target of conventions) {
      const groups = sourceCandidatesForTarget(pkg.dir, target)
      tried.push(...groups.flat())
      const matches = matchingSources(groups, facts.sources)
      if (matches.length === 1) return { status: 'resolved', rule: 'workspace-package', source: matches[0] }
      if (matches.length > 1) return ambiguousSpecifier('workspace-package', matches, `workspace package ${name} convention ${target} matches multiple source modules`)
    }
  }
  return unresolvedSpecifier('workspace-package', `workspace package ${name}${subpath ? `/${subpath}` : ''} has no source target in the corpus`, 'module_not_found', tried)
}

function effectiveTsConfigs(rawConfigs: Map<string, { dir: string; raw: Record<string, unknown> }>): TsConfigRecord[] {
  const resolved = new Map<string, TsConfigRecord>()
  const resolve = (source: string, visiting: Set<string>): TsConfigRecord | undefined => {
    const cached = resolved.get(source)
    if (cached) return cached
    if (visiting.has(source)) return undefined
    const raw = rawConfigs.get(source)
    if (!raw) return undefined
    const next = new Set(visiting); next.add(source)
    const compiler = (raw.raw.compilerOptions && typeof raw.raw.compilerOptions === 'object') ? raw.raw.compilerOptions as Record<string, unknown> : {}
    let inherited: TsConfigRecord | undefined
    const extendsValue = raw.raw.extends
    const extendsList = Array.isArray(extendsValue) ? extendsValue.filter((value): value is string => typeof value === 'string') : (typeof extendsValue === 'string' ? [extendsValue] : [])
    for (const extended of extendsList) {
      if (!extended.startsWith('.')) continue
      for (const candidate of [extended, extended.endsWith('.json') ? extended : `${extended}.json`, `${extended.replace(/\/$/, '')}/tsconfig.json`]) {
        const target = joinSource(raw.dir, candidate)
        if (rawConfigs.has(target)) { inherited = resolve(target, next); if (inherited) break }
      }
      if (inherited) break
    }
    let baseDir = inherited?.baseDir
    if (typeof compiler.baseUrl === 'string') baseDir = joinSource(raw.dir, compiler.baseUrl)
    else if (baseDir === undefined) {
      // Paths without baseUrl resolve relative to the tsconfig that declares paths; callers use config.dir when baseDir is absent.
    }
    const rawPaths = compiler.paths && typeof compiler.paths === 'object' ? compiler.paths as Record<string, unknown> : undefined
    const paths: Record<string, string[]> = {}
    if (rawPaths) {
      for (const [key, value] of Object.entries(rawPaths)) {
        const targets = Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : (typeof value === 'string' ? [value] : [])
        if (targets.length) paths[key] = targets
      }
    } else if (inherited) {
      Object.assign(paths, inherited.paths)
    }
    const record: TsConfigRecord = { source, dir: raw.dir, ...(baseDir !== undefined ? { baseDir } : {}), paths }
    resolved.set(source, record)
    return record
  }
  for (const source of rawConfigs.keys()) resolve(source, new Set())
  return [...resolved.values()].sort((a, b) => a.source.localeCompare(b.source))
}

export async function buildModuleIndex(storage: StorageProvider, entries: ModuleIndexDocument[]): Promise<ModuleIndex> {
  const sources = new Set(entries.map((entry) => normalizeSource(entry.source)))
  const packages: PackageRecord[] = []
  const rawTsConfigs = new Map<string, { dir: string; raw: Record<string, unknown> }>()
  for (const entry of entries) {
    const source = normalizeSource(entry.source)
    const base = posix.basename(source)
    const isPackage = base === 'package.json'
    const isTsConfig = /^(?:ts|js)config(?:\.[^/]+)?\.json$/i.test(base)
    if (!isPackage && !isTsConfig) continue
    const text = await readConfigText(storage, entry.id)
    if (!text) continue
    const parsed = parseJsonc(text)
    if (!parsed) continue
    if (isPackage) {
      if (typeof parsed.name !== 'string' || !parsed.name.trim()) continue
      packages.push({
        name: parsed.name.trim(),
        dir: sourceDir(source),
        projectPrefix: projectPrefix(entry.source),
        exports: parseExportMap(parsed.exports),
        ...(typeof parsed.main === 'string' ? { main: parsed.main } : {}),
        ...(typeof parsed.module === 'string' ? { module: parsed.module } : {}),
      })
    } else {
      rawTsConfigs.set(source, { dir: sourceDir(source), raw: parsed })
    }
  }
  packages.sort((a, b) => a.name.localeCompare(b.name) || a.dir.localeCompare(b.dir))
  const facts: ModuleIndexFacts = { sources, packages, tsconfigs: effectiveTsConfigs(rawTsConfigs) }
  return {
    resolve(entry, specifier) {
      const clean = specifier.trim()
      if (!clean || clean.startsWith('.') || clean.startsWith('/')) return undefined
      return resolveTsSpecifier(entry, clean, facts) ?? resolveWorkspaceSpecifier(entry, clean, facts)
    },
  }
}
