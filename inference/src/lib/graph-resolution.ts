/**
 * Language-aware cross-document resolution for graph v3 (#506).
 *
 * A resolver only decides which collection member (or stored asset) a raw link
 * refers to. It never mutates a graph and never drops an unresolved import: every
 * result carries a status, the rule used and (for failures) a named diagnostic.
 */
import { posix } from 'node:path'
import { extensionOfSource, sourceDirectory, sourceRootPrefix } from './graph-identity.js'
import type { ModuleIndex } from './module-index.js'

export interface ResolutionSymbol {
  name: string
  kind?: string
  /** Global graph node id of the symbol, when known. */
  node_id?: string
}

export interface ResolutionBinding {
  local: string
  imported?: string
  module: string
  syntax?: string
}

export interface ResolutionVariable {
  name: string
  type: string
}

export interface ResolutionExport {
  /** Exported name, or '*' for a star re-export. */
  name: string
  /** Direct/local symbol, named re-export, star or namespace re-export. */
  kind: 'symbol' | 'reexport' | 'star' | 'namespace'
  /** Original/local symbol name for symbol/reexport facts. */
  imported?: string
  /** Module specifier for re-export facts. */
  module?: string
  /** Global graph node id of a direct symbol export when known. */
  node_id?: string
}

export interface ResolutionDocument {
  id: string
  source: string
  ext?: string
  assets?: Array<{ key: string; mime?: string; alt?: string }>
  /** Symbol names exported/defined by this document for cross-document call/type resolution. */
  symbols?: ResolutionSymbol[]
  /** Import/module bindings for qualified call/type resolution (#506). */
  bindings?: ResolutionBinding[]
  /** Simple local-variable receiver types (#506). */
  variables?: ResolutionVariable[]
  /** Module export table (#547). Undefined keeps the legacy all-symbols fallback. */
  exports?: ResolutionExport[]
}

export interface ResolutionLink {
  kind: string
  target: string
  label?: string
  id?: string
  names?: string[]
  syntax?: string
  char_range?: [number, number]
}

export type ResolutionStatus = 'resolved' | 'external' | 'unresolved' | 'ambiguous' | 'asset'

export interface ResolutionDiagnostic {
  code: string
  message: string
  severity: 'error' | 'warning' | 'info'
}

export interface ResolutionOutcome {
  status: ResolutionStatus
  rule: string
  document?: ResolutionDocument
  assetKey?: string
  /** Resolved target symbol name for call/type links. */
  symbol?: string
  /** Global graph node id of the resolved target symbol. */
  symbolId?: string
  /** Resolved export targets for import links with names (#547). */
  exports?: ResolvedExport[]
  /** Imported names whose export target was missing or ambiguous (#547). */
  exportFailures?: ExportResolutionFailure[]
  diagnostic?: ResolutionDiagnostic
  candidates?: string[]
}

export interface ResolvedExport {
  name: string
  document: ResolutionDocument
  symbol?: ResolutionSymbol
  symbolId?: string
}

export interface ExportResolutionFailure {
  name: string
  code: string
  message: string
  resolution: 'unresolved' | 'ambiguous'
  candidates?: string[]
}

export interface ResolverLookup {
  bySource: ReadonlyMap<string, ResolutionDocument>
  /** Documents indexed by normalized path basename for O(candidates) suffix resolution. */
  byBasename: ReadonlyMap<string, ResolutionDocument[]>
  /** Symbols indexed by name for O(candidates) global fallback resolution. */
  bySymbolName: ReadonlyMap<string, Array<{ entry: ResolutionDocument; symbol: ResolutionSymbol }>>
  /** Original entry order, used to keep ambiguous candidates deterministic. */
  order: ReadonlyMap<ResolutionDocument, number>
  entries: ResolutionDocument[]
  /** Workspace/package/tsconfig module resolution facts (#547). */
  moduleIndex?: ModuleIndex
}

const TS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']
const TS_MODULE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']
const INDEX_FILES = ['index.ts', 'index.tsx', 'index.mts', 'index.cts', 'index.js', 'index.mjs', 'index.cjs', '__init__.py', 'README.md']
const PY_EXTENSIONS = ['.py', '.pyi']
const ELIXIR_EXTENSIONS = ['.ex', '.exs']
const RUST_EXTENSIONS = ['.rs']
const BASH_EXTENSIONS = ['.sh', '.bash']

export function createResolver(entries: ResolutionDocument[], moduleIndex?: ModuleIndex): ResolverLookup {
  const bySource = new Map<string, ResolutionDocument>()
  const byBasename = new Map<string, ResolutionDocument[]>()
  const bySymbolName = new Map<string, Array<{ entry: ResolutionDocument; symbol: ResolutionSymbol }>>()
  const order = new Map<ResolutionDocument, number>()
  entries.forEach((entry, index) => {
    bySource.set(entry.source, entry)
    order.set(entry, index)
    const basename = posix.basename(entry.source.replace(/^\/+/, ''))
    const list = byBasename.get(basename) ?? []
    list.push(entry)
    byBasename.set(basename, list)
    for (const symbol of entry.symbols ?? []) {
      const matches = bySymbolName.get(symbol.name) ?? []
      matches.push({ entry, symbol })
      bySymbolName.set(symbol.name, matches)
    }
  })
  return { bySource, byBasename, bySymbolName, order, entries, ...(moduleIndex ? { moduleIndex } : {}) }
}

function isExternalUrl(target: string): boolean {
  return /^(?:https?:|mailto:|data:|ftp:)/.test(target)
}

function cleanTarget(target: string): string {
  return target.trim().split('#')[0].split('?')[0].trim()
}

function withPathVariants(base: string, extensions: string[], indexFiles: string[] = INDEX_FILES): string[] {
  const out = [base]
  const ext = posix.extname(base)
  if (ext) {
    const stem = base.slice(0, -ext.length)
    for (const candidateExt of extensions) out.push(`${stem}${candidateExt}`)
  } else {
    for (const candidateExt of extensions) out.push(`${base}${candidateExt}`)
    for (const index of indexFiles) out.push(posix.join(base, index))
  }
  return [...new Set(out)]
}

function matchCandidates(
  lookup: ResolverLookup,
  candidates: string[],
  rule: string,
): ResolutionOutcome | undefined {
  const matches: ResolutionDocument[] = []
  for (const candidate of candidates) {
    const found = lookup.bySource.get(candidate)
    if (found && !matches.includes(found)) matches.push(found)
  }
  if (matches.length === 1) return { status: 'resolved', rule, document: matches[0] }
  if (matches.length > 1) {
    return {
      status: 'ambiguous', rule,
      candidates: matches.map((match) => match.source),
      diagnostic: { code: 'ambiguous_target', severity: 'warning', message: `link has ${matches.length} candidate targets` },
    }
  }
  return undefined
}

function rootRelativePath(source: string, target: string): string {
  return posix.normalize(`${sourceRootPrefix(source)}${target.replace(/^\/+/, '')}`)
}

function relativePath(source: string, target: string): string {
  return posix.normalize(posix.join(sourceDirectory(source), target))
}

function suffixMatches(lookup: ResolverLookup, suffixes: string[]): ResolutionDocument[] {
  const matches = new Set<ResolutionDocument>()
  for (const suffix of suffixes) {
    const basename = posix.basename(suffix)
    for (const entry of lookup.byBasename.get(basename) ?? []) {
      const source = entry.source.replace(/^\/+/, '')
      if (suffixes.some((candidate) => source === candidate || source.endsWith(`/${candidate}`))) matches.add(entry)
    }
  }
  return [...matches].sort((a, b) => (lookup.order.get(a) ?? 0) - (lookup.order.get(b) ?? 0))
}

function unresolved(code: string, rule: string, message: string, candidates?: string[]): ResolutionOutcome {
  return {
    status: 'unresolved', rule, ...(candidates?.length ? { candidates } : {}),
    diagnostic: { code, severity: 'warning', message },
  }
}

function external(rule: string): ResolutionOutcome {
  return { status: 'external', rule }
}

function resolveAsset(entry: ResolutionDocument, target: string): ResolutionOutcome | undefined {
  const clean = cleanTarget(target)
  if (!clean.startsWith('assets/')) return undefined
  const key = decodeURIComponent(clean.slice('assets/'.length))
  const asset = (entry.assets ?? []).find((candidate) => candidate.key === key)
  if (asset) return { status: 'asset', rule: 'stored-asset', assetKey: asset.key }
  return {
    ...unresolved('asset_not_found', 'stored-asset', `stored asset ${key} is not recorded on this document`),
    assetKey: key,
  }
}

function resolveTypeScript(entry: ResolutionDocument, link: ResolutionLink, lookup: ResolverLookup): ResolutionOutcome {
  const target = cleanTarget(link.target)
  if (target.startsWith('node:') || target.startsWith('@') || (!target.startsWith('.') && !target.startsWith('/'))) {
    const indexed = lookup.moduleIndex?.resolve(entry, target)
    if (indexed) {
      if (indexed.status === 'resolved') {
        const document = lookup.bySource.get(indexed.source)
        if (document) return { status: 'resolved', rule: indexed.rule, document }
        return unresolved('module_not_found', indexed.rule, `module ${target} resolved to ${indexed.source} but that document is not in the graph`)
      }
      if (indexed.status === 'ambiguous') {
        return {
          status: 'ambiguous', rule: indexed.rule, candidates: indexed.candidates,
          diagnostic: indexed.diagnostic,
        }
      }
      return {
        status: 'unresolved', rule: indexed.rule,
        ...(indexed.candidates ? { candidates: indexed.candidates } : {}),
        diagnostic: indexed.diagnostic,
      }
    }
    return external('external-ts-package')
  }
  const base = target.startsWith('/') ? rootRelativePath(entry.source, target) : relativePath(entry.source, target)
  const candidates = withPathVariants(base, TS_MODULE_EXTENSIONS)
  const found = matchCandidates(lookup, candidates, link.syntax === 'export' ? 'ts-export' : 'ts-relative')
  if (found) return found
  // A relative .js specifier commonly points at a .ts source; withPathVariants covers the stem.
  if (target.startsWith('/')) {
    const rootFound = matchCandidates(lookup, withPathVariants(base, TS_MODULE_EXTENSIONS), 'ts-root-relative')
    if (rootFound) return rootFound
  }
  return unresolved('module_not_found', 'ts-relative', `TypeScript module ${target} has no matching collection member`, candidates)
}

function resolvePython(entry: ResolutionDocument, link: ResolutionLink, lookup: ResolverLookup): ResolutionOutcome {
  const target = cleanTarget(link.target)
  if (!target) return unresolved('missing_import_target', 'python-import', 'import has an empty module target')
  if (target.startsWith('.')) {
    const dots = /^\.+/.exec(target)?.[0].length ?? 0
    const rest = target.slice(dots)
    let dir = sourceDirectory(entry.source)
    for (let i = 1; i < dots; i++) dir = posix.dirname(dir)
    const base = posix.normalize(posix.join(dir, rest.replace(/\./g, '/')))
    const candidates = withPathVariants(base, PY_EXTENSIONS, [])
    if (!rest) {
      candidates.push(posix.join(base, '__init__.py'))
    } else {
      candidates.push(posix.join(base, '__init__.py'))
    }
    const found = matchCandidates(lookup, candidates, 'python-relative')
    if (found) return found
    return unresolved('python_relative_not_found', 'python-relative', `Python relative import ${target} has no matching member`, candidates)
  }
  const modulePath = target.replace(/\./g, '/')
  const rootBase = rootRelativePath(entry.source, modulePath)
  const candidates = [
    `${rootBase}.py`, `${rootBase}.pyi`, posix.join(rootBase, '__init__.py'),
    `${modulePath}.py`, `${modulePath}.pyi`, posix.join(modulePath, '__init__.py'),
  ]
  const found = matchCandidates(lookup, candidates, 'python-package')
  if (found) return found
  const suffixMatchesFound = suffixMatches(lookup, [`${modulePath}.py`, `${modulePath}.pyi`, `${modulePath}/__init__.py`])
  if (suffixMatchesFound.length === 1) return { status: 'resolved', rule: 'python-package-suffix', document: suffixMatchesFound[0] }
  if (suffixMatchesFound.length > 1) return { status: 'ambiguous', rule: 'python-package-suffix', candidates: suffixMatchesFound.map((match) => match.source), diagnostic: { code: 'ambiguous_target', severity: 'warning', message: `Python package ${target} matches multiple members` } }
  return unresolved('python_module_not_found', 'python-package', `Python module ${target} has no matching collection member`, candidates)
}

function resolveElixir(entry: ResolutionDocument, link: ResolutionLink, lookup: ResolverLookup): ResolutionOutcome {
  const target = cleanTarget(link.target)
  if (!target || target.startsWith(':')) return unresolved('elixir_module_not_found', 'elixir-module', `Elixir module ${target || '(empty)'} cannot be resolved`)
  const modulePath = target.replace(/^Elixir\./, '').replace(/\./g, '/').toLowerCase()
  const root = sourceRootPrefix(entry.source)
  const candidates = [
    `${root}${modulePath}.ex`, `${root}${modulePath}.exs`,
    `${root}lib/${modulePath}.ex`, `${root}lib/${modulePath}.exs`,
    `${root}test/${modulePath}.exs`,
    `${modulePath}.ex`, `lib/${modulePath}.ex`, `lib/${modulePath}.exs`,
  ]
  const found = matchCandidates(lookup, [...new Set(candidates)], 'elixir-module')
  if (found) return found
  const suffix = suffixMatches(lookup, [`${modulePath}.ex`, `${modulePath}.exs`, `lib/${modulePath}.ex`, `lib/${modulePath}.exs`, `test/${modulePath}.exs`])
  if (suffix.length === 1) return { status: 'resolved', rule: 'elixir-module-suffix', document: suffix[0] }
  if (suffix.length > 1) return { status: 'ambiguous', rule: 'elixir-module-suffix', candidates: suffix.map((match) => match.source), diagnostic: { code: 'ambiguous_target', severity: 'warning', message: `Elixir module ${target} matches multiple members` } }
  return unresolved('elixir_module_not_found', 'elixir-module', `Elixir module ${target} has no matching collection member`, candidates)
}

function rustSelfBase(source: string): string {
  const dir = sourceDirectory(source)
  const base = posix.basename(source, posix.extname(source))
  return base === 'mod' || base === 'lib' || base === 'main' ? dir : posix.join(dir, base)
}

function resolveRust(entry: ResolutionDocument, link: ResolutionLink, lookup: ResolverLookup): ResolutionOutcome {
  const target = cleanTarget(link.target).replace(/^::/, '')
  if (!target) return unresolved('rust_module_not_found', 'rust-use', 'Rust use declaration has an empty target')
  if (/^(?:std|core|alloc|proc_macro)::/.test(target) || target === 'std' || target === 'core') return external('external-rust-crate')
  let baseDir = ''
  let rest = target
  if (target.startsWith('crate::')) {
    // `src/a.rs` is already rooted at the crate source directory; a repo-relative source such as
    // `proj/src/a.rs` needs its project prefix plus `src/`.
    baseDir = sourceRootPrefix(entry.source) === 'src/' ? 'src/' : rootRelativePath(entry.source, 'src/')
    rest = target.slice('crate::'.length)
  } else if (target.startsWith('self::')) {
    baseDir = rustSelfBase(entry.source)
    rest = target.slice('self::'.length)
  } else if (target.startsWith('super::')) {
    baseDir = sourceDirectory(rustSelfBase(entry.source))
    rest = target.slice('super::'.length)
  } else if (target.includes('::')) {
    return external('external-rust-crate')
  }
  const segments = rest.split('::').filter(Boolean)
  const candidates: string[] = []
  for (let keep = segments.length; keep >= 1; keep--) {
    const path = segments.slice(0, keep).join('/')
    for (const extension of RUST_EXTENSIONS) {
      candidates.push(baseDir ? posix.join(baseDir, `${path}${extension}`) : `${path}${extension}`)
      candidates.push(baseDir ? posix.join(baseDir, path, `mod${extension}`) : `${path}/mod${extension}`)
    }
  }
  const found = matchCandidates(lookup, [...new Set(candidates)], 'rust-use')
  if (found) return found
  return unresolved('rust_module_not_found', 'rust-use', `Rust module ${target} has no matching collection member`, candidates)
}

function resolveBash(entry: ResolutionDocument, link: ResolutionLink, lookup: ResolverLookup): ResolutionOutcome {
  const target = cleanTarget(link.target)
  if (!target) return unresolved('missing_import_target', 'bash-source', 'source command has an empty target')
  if (isExternalUrl(target)) return external('external-url')
  const base = target.startsWith('/') ? rootRelativePath(entry.source, target) : relativePath(entry.source, target)
  const candidates = withPathVariants(base, BASH_EXTENSIONS, [])
  const found = matchCandidates(lookup, candidates, link.syntax === 'source' ? 'bash-source' : 'bash-source')
  if (found) return found
  return unresolved('bash_source_not_found', 'bash-source', `Bash source target ${target} has no matching collection member`, candidates)
}

function resolveMarkdown(entry: ResolutionDocument, link: ResolutionLink, lookup: ResolverLookup): ResolutionOutcome {
  const target = cleanTarget(link.target)
  if (!target) return unresolved('missing_link_target', 'markdown-link', 'link has an empty target')
  if (isExternalUrl(target)) return external('external-url')
  const absolute = target.startsWith('/')
  const base = absolute ? rootRelativePath(entry.source, target) : relativePath(entry.source, target)
  const candidates = withPathVariants(base, ['.md', '.mdx', '.ts', '.tsx', '.js', '.jsx', '.py', '.rs', '.ex', '.exs', '.sh', '.bash'])
  const found = matchCandidates(lookup, candidates, absolute ? 'markdown-root-relative' : 'markdown-relative')
  if (found) return found
  // Many repository docs write a root-relative path without the leading slash.
  const rootFallback = rootRelativePath(entry.source, target)
  const rootFound = matchCandidates(lookup, withPathVariants(rootFallback, ['.md', '.mdx', '.ts', '.tsx', '.js', '.jsx', '.py', '.rs', '.ex', '.exs', '.sh', '.bash']), 'markdown-root-fallback')
  if (rootFound) return rootFound
  return unresolved('markdown_target_not_found', 'markdown-relative', `Markdown link ${target} has no matching collection member`, candidates)
}

function resolveGeneric(entry: ResolutionDocument, link: ResolutionLink, lookup: ResolverLookup): ResolutionOutcome {
  const target = cleanTarget(link.target)
  if (!target) return unresolved('missing_link_target', 'generic-link', 'link has an empty target')
  if (isExternalUrl(target)) return external('external-url')
  const base = target.startsWith('/') ? rootRelativePath(entry.source, target) : relativePath(entry.source, target)
  const candidates = withPathVariants(base, TS_EXTENSIONS)
  const found = matchCandidates(lookup, candidates, 'generic-relative')
  if (found) return found
  return unresolved('link_target_not_found', 'generic-relative', `link target ${target} has no matching collection member`, candidates)
}


interface ExportMatch {
  entry: ResolutionDocument
  symbol: ResolutionSymbol
}

interface ExportMatchResult {
  status: 'resolved' | 'unresolved' | 'ambiguous'
  matches: ExportMatch[]
  candidates?: string[]
  code?: string
  message?: string
}

function dedupeExportMatches(matches: ExportMatch[]): ExportMatch[] {
  const out: ExportMatch[] = []
  const seen = new Set<string>()
  for (const match of matches) {
    const key = `${match.entry.id}|${match.symbol.node_id ?? `${match.symbol.kind ?? ''}:${match.symbol.name}`}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(match)
  }
  return out
}

function exportSymbolMatches(document: ResolutionDocument, exportName: string, facts: ResolutionExport[]): ExportMatch[] {
  const matches: ExportMatch[] = []
  for (const fact of facts) {
    const symbols = document.symbols ?? []
    if (fact.node_id) {
      const byId = symbols.filter((symbol) => symbol.node_id === fact.node_id)
      if (byId.length) { for (const symbol of byId) matches.push({ entry: document, symbol }); continue }
    }
    const name = fact.imported ?? exportName
    for (const symbol of symbols) {
      if (symbol.name === name) matches.push({ entry: document, symbol })
    }
  }
  return dedupeExportMatches(matches)
}

/**
 * Resolve an imported/exported name through a module export table, including
 * named re-exports, barrels (`export * from`) and local export lists. Direct
 * exports shadow star exports, matching TypeScript/ES module semantics.
 */
function resolveExportMatches(
  document: ResolutionDocument,
  exportName: string,
  lookup: ResolverLookup,
  seen: Set<string> = new Set(),
): ExportMatchResult {
  const key = `${document.id}:${exportName}`
  if (seen.has(key)) {
    return { status: 'unresolved', matches: [], code: 'cyclic_reexport', message: `cyclic re-export while resolving ${exportName} from ${document.source}` }
  }
  const facts = document.exports
  if (facts === undefined) {
    const matches = dedupeExportMatches((document.symbols ?? []).filter((symbol) => symbol.name === exportName).map((symbol) => ({ entry: document, symbol })))
    if (matches.length === 1) return { status: 'resolved', matches }
    if (matches.length > 1) return { status: 'ambiguous', matches, candidates: [document.source], code: 'ambiguous_export_target', message: `exported symbol ${exportName} has multiple definitions in ${document.source}` }
    return { status: 'unresolved', matches, code: 'imported_symbol_not_found', message: `exported symbol ${exportName} was not found in ${document.source}` }
  }
  const nextSeen = new Set(seen); nextSeen.add(key)

  const directFacts = facts.filter((fact) => fact.name === exportName && fact.kind === 'symbol')
  if (directFacts.length) {
    const matches = exportSymbolMatches(document, exportName, directFacts)
    if (matches.length === 1) return { status: 'resolved', matches }
    if (matches.length > 1) return { status: 'ambiguous', matches, candidates: [document.source], code: 'ambiguous_export_target', message: `exported symbol ${exportName} has multiple definitions in ${document.source}` }
    return { status: 'unresolved', matches, code: 'imported_symbol_not_found', message: `exported symbol ${exportName} was not found in ${document.source}` }
  }

  const targetFacts = [
    ...facts.filter((fact) => fact.name === exportName && fact.kind === 'reexport'),
    ...facts.filter((fact) => fact.kind === 'star'),
  ]
  const matches: ExportMatch[] = []
  const candidates: string[] = []
  let ambiguous = false
  let firstError: { code: string; message: string } | undefined
  for (const fact of targetFacts) {
    if (!fact.module) continue
    const moduleOutcome = resolveGraphLink(document, { kind: 'import', target: fact.module, syntax: 'export' }, lookup)
    if (moduleOutcome.status === 'ambiguous') {
      ambiguous = true
      if (moduleOutcome.candidates) candidates.push(...moduleOutcome.candidates)
      if (!firstError && moduleOutcome.diagnostic) firstError = moduleOutcome.diagnostic
      continue
    }
    if (moduleOutcome.status !== 'resolved' || !moduleOutcome.document) {
      if (!firstError && moduleOutcome.diagnostic) firstError = moduleOutcome.diagnostic
      continue
    }
    const wanted = fact.kind === 'reexport' ? (fact.imported ?? exportName) : exportName
    const child = resolveExportMatches(moduleOutcome.document, wanted, lookup, nextSeen)
    if (child.matches.length) matches.push(...child.matches)
    if (child.status === 'ambiguous') {
      ambiguous = true
      if (child.candidates) candidates.push(...child.candidates)
    }
    if (child.status === 'unresolved' && child.code && child.code !== 'imported_symbol_not_found' && !firstError) {
      firstError = { code: child.code, message: child.message ?? `exported symbol ${exportName} could not be resolved` }
    }
  }
  const unique = dedupeExportMatches(matches)
  if (unique.length === 1) return { status: 'resolved', matches: unique }
  if (unique.length > 1) {
    return {
      status: 'ambiguous', matches: unique,
      candidates: [...new Set([...candidates, ...unique.map((match) => match.entry.source)])].sort(),
      code: 'ambiguous_export_target', message: `exported target ${exportName} is ambiguous`,
    }
  }
  if (ambiguous || candidates.length) {
    return {
      status: 'ambiguous', matches: [],
      candidates: [...new Set(candidates)].sort(),
      code: 'ambiguous_export_target', message: `exported target ${exportName} is ambiguous`,
    }
  }
  return {
    status: 'unresolved', matches: [],
    code: firstError?.code ?? 'imported_symbol_not_found',
    message: firstError?.message ?? `exported symbol ${exportName} was not found in ${document.source}`,
  }
}

function withImportExports(
  entry: ResolutionDocument,
  link: ResolutionLink,
  outcome: ResolutionOutcome,
  lookup: ResolverLookup,
): ResolutionOutcome {
  if (outcome.status !== 'resolved' || !outcome.document || !link.names?.length) return outcome
  const exports: ResolvedExport[] = []
  const exportFailures: ExportResolutionFailure[] = []
  for (const name of [...new Set(link.names)]) {
    const result = resolveExportMatches(outcome.document, name, lookup)
    if (result.status === 'ambiguous') {
      exportFailures.push({
        name, code: result.code ?? 'ambiguous_export_target',
        message: result.message ?? `exported target ${name} is ambiguous`,
        resolution: 'ambiguous', ...(result.candidates?.length ? { candidates: result.candidates } : {}),
      })
      continue
    }
    if (result.matches.length) {
      for (const match of result.matches) {
        exports.push({
          name, document: match.entry, symbol: match.symbol,
          ...(match.symbol.node_id ? { symbolId: match.symbol.node_id } : {}),
        })
      }
    } else {
      exportFailures.push({
        name, code: result.code ?? 'imported_symbol_not_found',
        message: result.message ?? `exported symbol ${name} was not found in ${outcome.document.source}`,
        resolution: 'unresolved', ...(result.candidates?.length ? { candidates: result.candidates } : {}),
      })
    }
  }
  return {
    ...outcome,
    exports,
    ...(exportFailures.length ? { exportFailures } : {}),
  }
}

function resolveSymbolReference(entry: ResolutionDocument, link: ResolutionLink, lookup: ResolverLookup): ResolutionOutcome {
  const kind = link.kind
  const name = cleanTarget(link.target)
  const qualifier = typeof link.label === 'string' ? link.label.trim() : undefined
  const targetCode = `${kind}_target_not_found`
  const ambiguousCode = `ambiguous_${kind}_target`
  const matchesIn = (documents: ResolutionDocument[], symbolName: string) => {
    const matches: Array<{ entry: ResolutionDocument; symbol: ResolutionSymbol }> = []
    const seen = new Set<string>()
    for (const document of documents) {
      for (const symbol of document.symbols ?? []) {
        if (symbol.name !== symbolName) continue
        const key = `${document.id}|${symbol.node_id ?? `${symbol.kind ?? ''}:${symbol.name}`}`
        if (seen.has(key)) continue
        seen.add(key)
        matches.push({ entry: document, symbol })
      }
    }
    return matches
  }
  const matchesInIndexed = (symbolName: string) => {
    const matches: Array<{ entry: ResolutionDocument; symbol: ResolutionSymbol }> = []
    const seen = new Set<string>()
    for (const { entry: document, symbol } of lookup.bySymbolName.get(symbolName) ?? []) {
      const key = `${document.id}|${symbol.node_id ?? `${symbol.kind ?? ''}:${symbol.name}`}`
      if (seen.has(key)) continue
      seen.add(key)
      matches.push({ entry: document, symbol })
    }
    return matches
  }
  const resolved = (match: { entry: ResolutionDocument; symbol: ResolutionSymbol }, rule: string): ResolutionOutcome => ({
    status: 'resolved', rule, document: match.entry, symbol: match.symbol.name,
    ...(match.symbol.node_id ? { symbolId: match.symbol.node_id } : {}),
  })
  const finalize = (rawMatches: Array<{ entry: ResolutionDocument; symbol: ResolutionSymbol }>, symbolName: string, rule: string): ResolutionOutcome => {
    const matches = [...new Map(rawMatches.map((match) => [`${match.entry.id}|${match.symbol.node_id ?? `${match.symbol.kind ?? ''}:${match.symbol.name}`}`, match])).values()]
    if (matches.length === 1) return resolved(matches[0], rule)
    if (matches.length > 1) {
      return {
        status: 'ambiguous', rule, candidates: [...new Set(matches.map((match) => match.entry.source))].sort(),
        diagnostic: { code: ambiguousCode, severity: 'warning', message: `${kind} target ${symbolName} has ${matches.length} candidate symbols` },
      }
    }
    return { status: 'unresolved', rule, diagnostic: { code: targetCode, severity: 'warning', message: `${kind} target ${symbolName} has no matching symbol in the selected collections` } }
  }
  const moduleDocuments = (binding: ResolutionBinding): { documents: ResolutionDocument[]; candidates?: string[] } => {
    const outcome = resolveGraphLink(entry, { kind: 'import', target: binding.module, ...(binding.syntax ? { syntax: binding.syntax } : {}) }, lookup)
    if (outcome.status === 'resolved' && outcome.document) return { documents: [outcome.document] }
    if (outcome.status === 'ambiguous') return { documents: [], ...(outcome.candidates ? { candidates: outcome.candidates } : {}) }
    return { documents: [] }
  }
  const bindingScope = (bindings: ResolutionBinding[], symbolNameFor: (binding: ResolutionBinding) => string, rule: string): ResolutionOutcome => {
    const matches: Array<{ entry: ResolutionDocument; symbol: ResolutionSymbol }> = []
    const moduleCandidates: string[] = []
    let resolvedDocuments = 0
    for (const binding of bindings) {
      const module = moduleDocuments(binding)
      resolvedDocuments += module.documents.length
      if (module.candidates) moduleCandidates.push(...module.candidates)
      for (const document of module.documents) {
        const exported = resolveExportMatches(document, symbolNameFor(binding), lookup)
        if (exported.matches.length) matches.push(...exported.matches)
        if (exported.status === 'ambiguous' && exported.candidates) moduleCandidates.push(...exported.candidates)
      }
    }
    if (matches.length) return finalize(matches, name, rule)
    if (moduleCandidates.length) {
      return {
        status: 'ambiguous', rule, candidates: [...new Set(moduleCandidates)].sort(),
        diagnostic: { code: ambiguousCode, severity: 'warning', message: `${kind} target ${name} matches multiple imported module candidates` },
      }
    }
    if (!resolvedDocuments) {
      return {
        status: 'unresolved', rule,
        diagnostic: { code: targetCode, severity: 'warning', message: `${kind} target ${name} has no resolvable imported module binding` },
      }
    }
    return finalize([], name, rule)
  }

  const resolveVariableType = (typeText: string): ResolutionOutcome => {
    const rule = `${kind}-variable-type`
    const clean = typeText.trim().replace(/^[&*]+/, '').replace(/<.*$/, '').replace(/\[\]$/, '').replace(/\?$/, '')
    const separator = clean.includes('::') ? '::' : '.'
    const parts = clean.split(separator).filter(Boolean)
    const typeName = parts.pop() ?? clean
    const typeQualifier = parts.join(separator)
    const docsForQualifier = (qualifierName: string): { documents: ResolutionDocument[]; candidates?: string[]; applied: boolean } => {
      if (['this', 'self', 'super'].includes(qualifierName) || (entry.symbols ?? []).some((symbol) => symbol.name === qualifierName)) {
        return { documents: [entry], applied: true }
      }
      const binding = (entry.bindings ?? []).find((candidate) => candidate.local === qualifierName)
      if (binding) return { ...moduleDocuments(binding), applied: true }
      const moduleOutcome = resolveGraphLink(entry, { kind: 'import', target: qualifierName }, lookup)
      if (moduleOutcome.status === 'resolved' && moduleOutcome.document) return { documents: [moduleOutcome.document], applied: true }
      if (moduleOutcome.status === 'ambiguous') return { documents: [], ...(moduleOutcome.candidates ? { candidates: moduleOutcome.candidates } : {}), applied: true }
      return { documents: [], applied: false }
    }
    let documents: ResolutionDocument[] = []
    let candidates: string[] = []
    if (typeQualifier) {
      const qualified = docsForQualifier(typeQualifier)
      if (!qualified.applied) {
        return { status: 'unresolved', rule, diagnostic: { code: targetCode, severity: 'warning', message: `${kind} target ${name} has unresolved type ${typeText} for receiver variable` } }
      }
      documents = qualified.documents
      candidates = qualified.candidates ?? []
    } else if ((entry.symbols ?? []).some((symbol) => symbol.name === typeName)) {
      documents = [entry]
    } else {
      const binding = (entry.bindings ?? []).find((candidate) => candidate.local === typeName)
      if (binding) {
        const module = moduleDocuments(binding)
        documents = module.documents
        candidates = module.candidates ?? []
      }
    }
    if (documents.length) return finalize(documents.flatMap((document) => matchesIn([document], name)), name, rule)
    if (candidates.length) {
      return { status: 'ambiguous', rule, candidates: [...new Set(candidates)].sort(), diagnostic: { code: ambiguousCode, severity: 'warning', message: `${kind} target ${name} has ambiguous type ${typeText} for receiver variable` } }
    }
    return { status: 'unresolved', rule, diagnostic: { code: targetCode, severity: 'warning', message: `${kind} target ${name} has unresolved type ${typeText} for receiver variable` } }
  }

  // Local variable types narrow before local symbols/module bindings can be shadowed by variables.
  if (qualifier) {
    const variable = (entry.variables ?? []).find((candidate) => candidate.name === qualifier)
    if (variable) return resolveVariableType(variable.type)
    const localQualifier = ['this', 'self', 'super'].includes(qualifier)
      || (entry.symbols ?? []).some((symbol) => symbol.name === qualifier)
    if (localQualifier) {
      const matches = matchesIn([entry], name)
      return finalize(matches.length ? matches : [], name, `${kind}-local-qualified`)
    }
    const binding = (entry.bindings ?? []).find((candidate) => candidate.local === qualifier)
    if (binding) return bindingScope([binding], () => name, `${kind}-qualified-binding`)
    // A fully qualified module path (e.g. Rust crate::b or Elixir Foo.Bar) can narrow even without
    // a local alias. Unknown receiver objects fall through to global name matching below.
    const moduleOutcome = resolveGraphLink(entry, { kind: 'import', target: qualifier }, lookup)
    if (moduleOutcome.status === 'resolved' || moduleOutcome.status === 'ambiguous') {
      return bindingScope([{ local: qualifier, module: qualifier }], () => name, `${kind}-module-qualified`)
    }
    return finalize(matchesInIndexed(name), name, `${kind}-symbol`)
  }

  const localMatches = matchesIn([entry], name)
  if (localMatches.length) return finalize(localMatches, name, `${kind}-local`)

  const bindings = entry.bindings ?? []
  const explicit = bindings.filter((binding) => binding.local === name)
  const selected = explicit.length ? explicit : bindings.filter((binding) => binding.local === '*')
  if (selected.length) {
    return bindingScope(selected, (binding) => (binding.imported && binding.imported !== '*') ? binding.imported : name, `${kind}-import-binding`)
  }

  return finalize(matchesInIndexed(name), name, `${kind}-symbol`)
}

/** Resolve one raw link from one document. */
export function resolveGraphLink(
  entry: ResolutionDocument,
  link: ResolutionLink,
  lookup: ResolverLookup,
): ResolutionOutcome {
  if (link.kind === 'call' || link.kind === 'type') return resolveSymbolReference(entry, link, lookup)
  const asset = resolveAsset(entry, link.target)
  if (asset) return asset
  const ext = (entry.ext ?? extensionOfSource(entry.source) ?? '').toLowerCase()
  let outcome: ResolutionOutcome
  if (link.kind === 'import' || link.syntax) {
    if (['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'].includes(ext)) outcome = resolveTypeScript(entry, link, lookup)
    else if (ext === '.py') outcome = resolvePython(entry, link, lookup)
    else if (ext === '.ex' || ext === '.exs') outcome = resolveElixir(entry, link, lookup)
    else if (ext === '.rs') outcome = resolveRust(entry, link, lookup)
    else if (ext === '.sh' || ext === '.bash') outcome = resolveBash(entry, link, lookup)
    else outcome = resolveGeneric(entry, link, lookup)
  } else {
    outcome = resolveMarkdown(entry, link, lookup)
  }
  if ((link.kind === 'import' || link.syntax)
    && ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'].includes(ext)
    && link.names?.length) {
    return withImportExports(entry, link, outcome, lookup)
  }
  return outcome
}
