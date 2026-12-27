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
  /** Node type of the owning container when this is a member (#549). */
  parent_kind?: string
  /** Character range in the document, used for enclosing-scope selection (#549). */
  char_range?: [number, number]
  /** Declared return type for functions/methods (#563). */
  return_type?: string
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
  /** Callable whose return type resolves this variable (#569). */
  call_return?: string
  /** Enclosing function/class range for scoped receiver lookup (#549). */
  scope_range?: [number, number]
}

export interface ResolutionMember {
  /** Global node id of the owning class, interface or object value. */
  owner_id: string
  name: string
  kind: 'method' | 'property'
  static?: boolean
  return_type?: string
  value_type?: string
  /** Global node id of the member symbol target when known. */
  node_id?: string
}

export interface ResolutionHeritage {
  owner_id: string
  kind: 'extends' | 'implements'
  target: string
  qualifier?: string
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
  /** Simple local-variable receiver types (#506), scoped where known. */
  variables?: ResolutionVariable[]
  /** Member facts for type-aware receiver resolution (#549). */
  members?: ResolutionMember[]
  /** Heritage facts for member inheritance (#549). */
  heritage?: ResolutionHeritage[]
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
  /** True when the link is a member access without a simple receiver path (#549). */
  member?: boolean
  /** Adapter-supplied candidate targets for ambiguous citations/equations (#555). */
  candidates?: string[]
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
  /** Resolved same-document target node id (for example an equation formula node, #555). */
  nodeId?: string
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
  /** Target modules when the exported name is a namespace (`export * as name from`). */
  namespaceDocuments?: ResolutionDocument[]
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

  const namespaceFacts = facts.filter((fact) => fact.name === exportName && fact.kind === 'namespace' && fact.module)
  const namespaceDocuments: ResolutionDocument[] = []
  const targetFacts = [
    ...facts.filter((fact) => fact.name === exportName && fact.kind === 'reexport'),
    ...facts.filter((fact) => fact.kind === 'star'),
  ]
  const matches: ExportMatch[] = []
  const candidates: string[] = []
  let ambiguous = false
  let firstError: { code: string; message: string } | undefined
  for (const fact of namespaceFacts) {
    if (!fact.module) continue
    const moduleOutcome = resolveGraphLink(document, { kind: 'import', target: fact.module, syntax: 'export' }, lookup)
    if (moduleOutcome.status === 'ambiguous') {
      ambiguous = true
      if (moduleOutcome.candidates) candidates.push(...moduleOutcome.candidates)
      if (!firstError && moduleOutcome.diagnostic) firstError = moduleOutcome.diagnostic
    } else if (moduleOutcome.status === 'resolved' && moduleOutcome.document) {
      if (!namespaceDocuments.includes(moduleOutcome.document)) namespaceDocuments.push(moduleOutcome.document)
    } else if (!firstError && moduleOutcome.diagnostic) {
      firstError = moduleOutcome.diagnostic
    }
  }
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
    for (const nested of child.namespaceDocuments ?? []) {
      if (fact.kind === 'star' || fact.kind === 'reexport') {
        if (!namespaceDocuments.includes(nested)) namespaceDocuments.push(nested)
      }
    }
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
  if (namespaceDocuments.length) {
    return {
      status: 'resolved', matches: [],
      namespaceDocuments: [...new Set(namespaceDocuments)],
      ...(candidates.length ? { candidates: [...new Set(candidates)].sort() } : {}),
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
    const namespaceBinding = (entry.bindings ?? []).some((binding) =>
      binding.local === name && (binding.imported === '*' || binding.syntax === 'require') && binding.module === link.target)
    if (namespaceBinding) {
      exports.push({ name, document: outcome.document })
      continue
    }
    const result = resolveExportMatches(outcome.document, name, lookup)
    if (result.status === 'resolved' && result.namespaceDocuments?.length) {
      for (const document of result.namespaceDocuments) exports.push({ name, document })
      continue
    }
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

  // ---------------------------------------------------------------------------
  // Type-aware receiver/member resolution (#549)
  // ---------------------------------------------------------------------------
  type SymbolMatch = { entry: ResolutionDocument; symbol: ResolutionSymbol }
  type MemberMatch = { document: ResolutionDocument; member: ResolutionMember; symbol?: ResolutionSymbol }
  type ReceiverState =
    | { kind: 'namespace'; document: ResolutionDocument; rule: string }
    | { kind: 'symbol'; document: ResolutionDocument; symbol: ResolutionSymbol; mode: 'class-value' | 'instance' | 'value'; rule: string }

  const contextExt = (entry.ext ?? extensionOfSource(entry.source) ?? '').toLowerCase()
  const typeAwareLanguage = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py', '.ex', '.exs', '.rs'].includes(contextExt)
  const typeKinds = new Set(['class', 'interface', 'type', 'enum', 'struct'])
  const receiverSeparator = contextExt === '.rs' ? '::' : '.'
  const parseSegment = (segment: string): { name: string; call: boolean } => {
    const call = /\([^)]*\)\s*$/.test(segment)
    return { name: segment.replace(/\([^)]*\)\s*$/, '').replace(/^new\s+/, '').trim(), call }
  }
  const namespaceExports = (
    document: ResolutionDocument, exportName: string, seen: Set<string> = new Set(), depth = 0,
  ): { documents: ResolutionDocument[]; candidates?: string[] } => {
    const key = `${document.id}:${exportName}`
    if (depth > 8 || seen.has(key)) return { documents: [] }
    const nextSeen = new Set(seen); nextSeen.add(key)
    const documents: ResolutionDocument[] = []
    const candidates: string[] = []
    const add = (result: { documents: ResolutionDocument[]; candidates?: string[] }) => {
      for (const item of result.documents) if (!documents.includes(item)) documents.push(item)
      if (result.candidates?.length) candidates.push(...result.candidates)
    }
    for (const fact of document.exports ?? []) {
      if (!fact.module) continue
      if (fact.name === exportName && fact.kind === 'namespace') {
        add(moduleDocumentsFor(document, { local: exportName, imported: '*', module: fact.module, syntax: 'export' }))
      } else if (fact.name === exportName && fact.kind === 'reexport') {
        const resolved = moduleDocumentsFor(document, { local: exportName, imported: fact.imported ?? exportName, module: fact.module, syntax: 'export' })
        for (const target of resolved.documents) add(namespaceExports(target, fact.imported ?? exportName, nextSeen, depth + 1))
        if (resolved.candidates?.length) candidates.push(...resolved.candidates)
      } else if (fact.kind === 'star') {
        const resolved = moduleDocumentsFor(document, { local: '*', imported: '*', module: fact.module, syntax: 'export' })
        for (const target of resolved.documents) add(namespaceExports(target, exportName, nextSeen, depth + 1))
        if (resolved.candidates?.length) candidates.push(...resolved.candidates)
      }
    }
    return { documents, ...(candidates.length ? { candidates: [...new Set(candidates)].sort() } : {}) }
  }
  const constructorKinds = new Set(['class', 'interface', 'type', 'enum', 'struct'])
  const callResultStates = (
    document: ResolutionDocument, symbol: ResolutionSymbol,
  ): { states: ReceiverState[]; candidates?: string[]; inferred: boolean } => {
    if (constructorKinds.has(symbol.kind ?? '')) {
      return { states: [{ kind: 'symbol', document, symbol, mode: 'instance', rule: `${kind}-return-type` }], inferred: true }
    }
    if (!symbol.return_type) return { states: [], inferred: false }
    const matches = typeMatches(document, symbol.return_type)
    const states = matches.matches.map((match) => ({
      kind: 'symbol' as const, document: match.entry, symbol: match.symbol, mode: 'instance' as const, rule: `${kind}-return-type`,
    }))
    return { states, ...(matches.candidates?.length ? { candidates: matches.candidates } : {}), inferred: states.length > 0 }
  }

  const normalizeTypeName = (raw: string): string | undefined => {
    const cleaned = raw.trim().replace(/^type\s+/, '').replace(/^[:=]\s*/, '').replace(/^[&*]+/, '').replace(/<.*$/, '').replace(/\[\]$/, '').replace(/\?$/, '')
    return /^([A-Za-z_$][\w$]*(?:(?:::|\.)[A-Za-z_$][\w$]*)*)/.exec(cleaned)?.[1]
  }
  const moduleDocumentsFor = (context: ResolutionDocument, binding: ResolutionBinding): { documents: ResolutionDocument[]; candidates?: string[] } => {
    const outcome = resolveGraphLink(context, { kind: 'import', target: binding.module, ...(binding.syntax ? { syntax: binding.syntax } : {}) }, lookup)
    if (outcome.status === 'resolved' && outcome.document) return { documents: [outcome.document] }
    if (outcome.status === 'ambiguous') return { documents: [], ...(outcome.candidates ? { candidates: outcome.candidates } : {}) }
    return { documents: [] }
  }
  const qualifierDocuments = (qualifier: string, context: ResolutionDocument): { documents: ResolutionDocument[]; candidates?: string[] } => {
    const namespaceBinding = (context.bindings ?? []).find((binding) => binding.local === qualifier && (binding.imported === '*' || binding.syntax === 'require'))
    if (namespaceBinding) return moduleDocumentsFor(context, namespaceBinding)
    const moduleOutcome = resolveGraphLink(context, { kind: 'import', target: qualifier }, lookup)
    if (moduleOutcome.status === 'resolved' && moduleOutcome.document) return { documents: [moduleOutcome.document] }
    if (moduleOutcome.status === 'ambiguous') return { documents: [], ...(moduleOutcome.candidates ? { candidates: moduleOutcome.candidates } : {}) }
    return { documents: [] }
  }
  const preferOwnedTypes = (raw: SymbolMatch[]): SymbolMatch[] => {
    const groups = new Map<string, SymbolMatch[]>()
    for (const match of raw) {
      const key = `${match.entry.id}|${match.symbol.name}|${match.symbol.kind ?? ''}`
      const list = groups.get(key) ?? []
      list.push(match)
      groups.set(key, list)
    }
    const out: SymbolMatch[] = []
    for (const list of groups.values()) {
      if (list.length === 1) { out.push(list[0]); continue }
      const owned = list.find((match) => match.symbol.node_id && (
        (match.entry.members ?? []).some((member) => member.owner_id === match.symbol.node_id)
        || (match.entry.heritage ?? []).some((fact) => fact.owner_id === match.symbol.node_id)
      ))
      out.push(owned ?? list[0])
    }
    return out
  }
  const typeMatches = (document: ResolutionDocument, rawType: string, explicitQualifier?: string): { matches: SymbolMatch[]; candidates?: string[] } => {
    const normalized = normalizeTypeName(rawType)
    if (!normalized) return { matches: [] }
    const separator = normalized.includes('::') ? '::' : '.'
    const parts = normalized.split(separator).filter(Boolean)
    const typeName = parts.pop() ?? normalized
    const qualifierName = explicitQualifier ?? parts.join(separator)
    const found: SymbolMatch[] = []
    const candidates: string[] = []
    const add = (matches: SymbolMatch[]) => {
      for (const match of matches) if (typeKinds.has(match.symbol.kind ?? '')) found.push(match)
    }
    if (qualifierName) {
      const qualified = qualifierDocuments(qualifierName, document)
      if (qualified.candidates?.length) candidates.push(...qualified.candidates)
      for (const target of qualified.documents) {
        const exported = resolveExportMatches(target, typeName, lookup)
        add(exported.matches)
        if (exported.status === 'ambiguous' && exported.candidates) candidates.push(...exported.candidates)
      }
    } else {
      for (const symbol of (document.symbols ?? [])) {
        if (symbol.name === typeName && typeKinds.has(symbol.kind ?? '')) found.push({ entry: document, symbol })
      }
      for (const binding of (document.bindings ?? []).filter((candidate) => candidate.local === typeName)) {
        const module = moduleDocumentsFor(document, binding)
        if (module.candidates?.length) candidates.push(...module.candidates)
        for (const target of module.documents) {
          const exported = resolveExportMatches(target, (binding.imported && binding.imported !== '*') ? binding.imported : typeName, lookup)
          add(exported.matches)
          if (exported.status === 'ambiguous' && exported.candidates) candidates.push(...exported.candidates)
        }
      }
    }
    return { matches: preferOwnedTypes(found), ...(candidates.length ? { candidates: [...new Set(candidates)].sort() } : {}) }
  }
  const dedupeMemberMatches = (matches: MemberMatch[]): MemberMatch[] => {
    const out: MemberMatch[] = []
    const seen = new Set<string>()
    for (const match of matches) {
      const key = `${match.document.id}|${match.member.node_id ?? `${match.member.name}:${match.member.kind}`}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(match)
    }
    return out
  }
  const lookupMember = (
    document: ResolutionDocument,
    owner: ResolutionSymbol,
    memberName: string,
    staticRequired: boolean,
    visited: Set<string>,
  ): { status: 'resolved' | 'unresolved' | 'ambiguous'; match?: MemberMatch; candidates?: string[]; reason?: string } => {
    if (!owner.node_id) return { status: 'unresolved', reason: `owner ${owner.name} has no symbol node` }
    const key = `${document.id}:${owner.node_id}:${memberName}:${staticRequired ? 's' : 'i'}`
    if (visited.has(key)) return { status: 'unresolved', reason: `cyclic member lookup for ${owner.name}.${memberName}` }
    const nextVisited = new Set(visited); nextVisited.add(key)
    const direct = (document.members ?? []).filter((member) => member.owner_id === owner.node_id && member.name === memberName)
    const eligible = direct.filter((member) => staticRequired ? member.static === true : member.static !== true)
    const directMatches = dedupeMemberMatches(eligible.map((member) => ({
      document, member,
      ...(member.node_id ? { symbol: (document.symbols ?? []).find((symbol) => symbol.node_id === member.node_id) } : {}),
    })))
    if (directMatches.length === 1) return { status: 'resolved', match: directMatches[0] }
    if (directMatches.length > 1) {
      // Interface/class method overload declarations share one member identity.
      // Select the first declaration deterministically instead of treating the
      // overload signatures as competing unrelated members (#569).
      if (directMatches.every((match) => match.member.kind === 'method')) {
        const first = [...directMatches].sort((a, b) => (a.symbol?.char_range?.[0] ?? 0) - (b.symbol?.char_range?.[0] ?? 0))[0]
        return { status: 'resolved', match: first }
      }
      return { status: 'ambiguous', candidates: [...new Set(directMatches.map((match) => match.document.source))].sort(), reason: `${owner.name}.${memberName} has multiple members` }
    }
    const facts = (document.heritage ?? []).filter((fact) => fact.owner_id === owner.node_id)
    const ordered = [...facts.filter((fact) => fact.kind === 'extends'), ...facts.filter((fact) => fact.kind === 'implements')]
    const inherited: MemberMatch[] = []
    const candidates: string[] = []
    let ambiguous = false
    for (const fact of ordered) {
      const baseTypes = typeMatches(document, fact.target, fact.qualifier)
      if (baseTypes.candidates?.length) candidates.push(...baseTypes.candidates)
      for (const base of baseTypes.matches) {
        const child = lookupMember(base.entry, base.symbol, memberName, staticRequired, nextVisited)
        if (child.status === 'resolved' && child.match) inherited.push(child.match)
        else if (child.status === 'ambiguous') {
          ambiguous = true
          if (child.candidates) candidates.push(...child.candidates)
        }
      }
    }
    const unique = dedupeMemberMatches(inherited)
    if (unique.length === 1) return { status: 'resolved', match: unique[0] }
    if (unique.length > 1) return { status: 'ambiguous', candidates: [...new Set([...candidates, ...unique.map((match) => match.document.source)])].sort(), reason: `inherited ${memberName} is ambiguous on ${owner.name}` }
    if (ambiguous || candidates.length) return { status: 'ambiguous', candidates: [...new Set(candidates)].sort(), reason: `inherited ${memberName} is ambiguous on ${owner.name}` }
    return { status: 'unresolved', reason: direct.length ? `${owner.name}.${memberName} has no ${staticRequired ? 'static' : 'instance'} member` : `${owner.name}.${memberName} was not found` }
  }
  const memberTypeMatches = (document: ResolutionDocument, member: ResolutionMember, called = false): { matches: SymbolMatch[]; candidates?: string[] } => {
    const raw = called ? (member.return_type ?? member.value_type) : (member.value_type ?? member.return_type)
    if (raw) return typeMatches(document, raw)
    if (member.node_id) {
      const target = (document.symbols ?? []).find((symbol) => symbol.node_id === member.node_id)
      if (target && typeKinds.has(target.kind ?? '')) return { matches: [{ entry: document, symbol: target }] }
    }
    return { matches: [] }
  }
  const modeForSymbol = (symbol: ResolutionSymbol): 'class-value' | 'instance' | 'value' => {
    const kind = symbol.kind ?? ''
    if (kind === 'class' || kind === 'enum' || kind === 'struct') return 'class-value'
    if (kind === 'interface' || kind === 'type') return 'instance'
    return 'value'
  }
  const enclosingClasses = (document: ResolutionDocument, range?: [number, number]): ResolutionSymbol[] => {
    const classes = (document.symbols ?? []).filter((symbol) => symbol.kind === 'class')
    let selected = classes
    if (range) {
      const start = range[0]
      const inside = classes.filter((symbol) => symbol.char_range && symbol.char_range[0] <= start && start < symbol.char_range[1])
      if (inside.length) selected = inside
      else if (classes.length !== 1) selected = []
    }
    const width = (symbol: ResolutionSymbol) => symbol.char_range ? symbol.char_range[1] - symbol.char_range[0] : Infinity
    const minWidth = Math.min(...selected.map(width))
    const narrow = selected.filter((symbol) => width(symbol) === minWidth)
    return preferOwnedTypes(narrow.map((symbol) => ({ entry: document, symbol }))).map((match) => match.symbol)
  }
  const unresolvedMember = (rule: string, message: string): ResolutionOutcome => ({
    status: 'unresolved', rule, diagnostic: { code: targetCode, severity: 'warning', message },
  })
  const ambiguousMember = (rule: string, candidates: string[], message: string): ResolutionOutcome => ({
    status: 'ambiguous', rule, candidates: [...new Set(candidates)].sort(), diagnostic: { code: ambiguousCode, severity: 'warning', message },
  })
  const importedMemberFallback = (): ResolutionOutcome => {
    const moduleDocuments: ResolutionDocument[] = []
    const candidates: string[] = []
    for (const binding of entry.bindings ?? []) {
      const module = moduleDocumentsFor(entry, binding)
      if (module.candidates?.length) candidates.push(...module.candidates)
      for (const document of module.documents) if (!moduleDocuments.includes(document)) moduleDocuments.push(document)
    }
    const matches = moduleDocuments.flatMap((document) => matchesIn([document], name))
    const unique = preferOwnedTypes(matches)
    if (unique.length === 1) return resolved(unique[0], `${kind}-member-imported`)
    if (unique.length > 1 || candidates.length) {
      return ambiguousMember(`${kind}-member-imported`, [...new Set([...candidates, ...unique.map((match) => match.entry.source)])], `${kind} target ${name} matches multiple imported members`)
    }
    return unresolvedMember(`${kind}-member-imported`, `${kind} target ${name} has no matching member in imported modules`)
  }

  const resolveTypeAwareMemberCall = (): ResolutionOutcome => {
    if (!qualifier && link.member) return unresolvedMember(`${kind}-member`, `${kind} target ${name} is a member access without a resolvable receiver path`)

    const callReturnStates = (calleeName: string): { states: ReceiverState[]; candidates?: string[] } => {
      const states: ReceiverState[] = []
      const candidates: string[] = []
      const addFunction = (document: ResolutionDocument, symbol: ResolutionSymbol): void => {
        if (!symbol.return_type) return
        const result = typeMatches(document, symbol.return_type)
        if (result.candidates?.length) candidates.push(...result.candidates)
        for (const match of result.matches) states.push({ kind: 'symbol', document: match.entry, symbol: match.symbol, mode: 'instance', rule: `${kind}-variable-return-type` })
      }
      for (const symbol of (entry.symbols ?? []).filter((candidate) => candidate.name === calleeName && candidate.kind === 'function')) addFunction(entry, symbol)
      for (const binding of (entry.bindings ?? []).filter((candidate) => candidate.local === calleeName)) {
        const module = moduleDocumentsFor(entry, binding)
        if (module.candidates?.length) candidates.push(...module.candidates)
        for (const target of module.documents) {
          const exported = resolveExportMatches(target, (binding.imported && binding.imported !== '*') ? binding.imported : calleeName, lookup)
          if (exported.status === 'ambiguous' && exported.candidates) candidates.push(...exported.candidates)
          for (const match of exported.matches) addFunction(match.entry, match.symbol)
        }
      }
      return { states, ...(candidates.length ? { candidates: [...new Set(candidates)].sort() } : {}) }
    }
    const variableStates = (variableName: string): { found: boolean; states: ReceiverState[]; candidates?: string[]; rule: string } => {
      const variables = (entry.variables ?? []).filter((variable) => variable.name === variableName)
      if (!variables.length) return { found: false, states: [], rule: `${kind}-variable-type` }
      let selected = variables
      if (link.char_range) {
        const start = link.char_range[0]
        const inside = variables.filter((variable) => variable.scope_range && variable.scope_range[0] <= start && start < variable.scope_range[1])
        if (inside.length) selected = inside
        else {
          const unscoped = variables.filter((variable) => !variable.scope_range)
          if (unscoped.length) selected = unscoped
        }
      }
      const width = (variable: ResolutionVariable) => variable.scope_range ? variable.scope_range[1] - variable.scope_range[0] : Infinity
      const minWidth = Math.min(...selected.map(width))
      const types = [...new Set(selected.filter((variable) => width(variable) === minWidth).map((variable) => variable.type))]
      const states: ReceiverState[] = []
      const candidates: string[] = []
      let variableRule = `${kind}-variable-type`
      for (const variable of selected.filter((candidate) => width(candidate) === minWidth && candidate.call_return)) {
        const result = callReturnStates(variable.call_return!)
        if (result.candidates?.length) candidates.push(...result.candidates)
        if (result.states.length) variableRule = `${kind}-variable-return-type`
        states.push(...result.states)
      }
      for (const type of types.filter((candidate) => !selected.some((variable) => variable.call_return && variable.type === candidate))) {
        const result = typeMatches(entry, type)
        if (result.candidates?.length) candidates.push(...result.candidates)
        for (const match of result.matches) states.push({ kind: 'symbol', document: match.entry, symbol: match.symbol, mode: 'instance', rule: `${kind}-variable-type` })
        // Elixir struct/module aliases (for example `%B{}`) name a module rather than a
        // declared class symbol; member calls then resolve through that module's exports.
        if (!result.matches.length && (contextExt === '.ex' || contextExt === '.exs')) {
          const moduleAlias = parseSegment(type).name.split('.').pop()
          for (const binding of (entry.bindings ?? []).filter((candidate) => candidate.local === moduleAlias)) {
            const module = moduleDocumentsFor(entry, binding)
            if (module.candidates?.length) candidates.push(...module.candidates)
            for (const document of module.documents) states.push({ kind: 'namespace', document, rule: `${kind}-variable-type` })
          }
        }
      }
      return { found: true, states, rule: variableRule, ...(candidates.length ? { candidates: [...new Set(candidates)].sort() } : {}) }
    }

    const resolveBase = (segment: string): { applied: boolean; states: ReceiverState[]; rule: string; candidates?: string[] } => {
      const segmentName = parseSegment(segment).name
      if (segmentName === 'this' || segmentName === 'self' || segmentName === 'super') {
        const classes = enclosingClasses(entry, link.char_range)
        if (segmentName === 'super') {
          const states: ReceiverState[] = []
          const candidates: string[] = []
          for (const owner of classes) {
            for (const fact of (entry.heritage ?? []).filter((item) => item.owner_id === owner.node_id && item.kind === 'extends')) {
              const bases = typeMatches(entry, fact.target, fact.qualifier)
              if (bases.candidates?.length) candidates.push(...bases.candidates)
              for (const match of bases.matches) states.push({ kind: 'symbol', document: match.entry, symbol: match.symbol, mode: 'instance', rule: `${kind}-local-qualified` })
            }
          }
          return { applied: true, states, rule: `${kind}-local-qualified`, ...(candidates.length ? { candidates: [...new Set(candidates)].sort() } : {}) }
        }
        return {
          applied: true,
          states: classes.map((symbol) => ({ kind: 'symbol' as const, document: entry, symbol, mode: 'instance' as const, rule: `${kind}-local-qualified` })),
          rule: `${kind}-local-qualified`,
        }
      }

      const variable = variableStates(segmentName)
      if (variable.found) return { applied: true, states: variable.states, rule: variable.rule, ...(variable.candidates ? { candidates: variable.candidates } : {}) }

      const localSymbols = (entry.symbols ?? []).filter((symbol) => symbol.name === segmentName && ['class', 'interface', 'type', 'enum', 'struct', 'const', 'function', 'module'].includes(symbol.kind ?? ''))
      if (localSymbols.length) {
        const preferred = preferOwnedTypes(localSymbols.map((symbol) => ({ entry, symbol }))).map((match) => match.symbol)
        return {
          applied: true,
          states: preferred.map((symbol) => ({ kind: 'symbol' as const, document: entry, symbol, mode: modeForSymbol(symbol), rule: `${kind}-local-qualified` })),
          rule: `${kind}-local-qualified`,
        }
      }

      const bindings = (entry.bindings ?? []).filter((binding) => binding.local === segmentName)
      if (bindings.length) {
        const states: ReceiverState[] = []
        const candidates: string[] = []
        for (const binding of bindings) {
          const module = moduleDocumentsFor(entry, binding)
          if (module.candidates?.length) candidates.push(...module.candidates)
          if (binding.imported === '*' || binding.syntax === 'require') {
            for (const document of module.documents) states.push({ kind: 'namespace', document, rule: `${kind}-qualified-binding` })
            continue
          }
          for (const document of module.documents) {
            const namespaced = namespaceExports(document, binding.imported ?? segmentName)
            if (namespaced.candidates?.length) candidates.push(...namespaced.candidates)
            for (const target of namespaced.documents) states.push({ kind: 'namespace', document: target, rule: `${kind}-namespace` })
            const exported = resolveExportMatches(document, binding.imported ?? segmentName, lookup)
            if (exported.status === 'ambiguous' && exported.candidates) candidates.push(...exported.candidates)
            for (const match of exported.matches) {
              states.push({ kind: 'symbol', document: match.entry, symbol: match.symbol, mode: modeForSymbol(match.symbol), rule: `${kind}-qualified-binding` })
            }
            if (!namespaced.documents.length && !exported.matches.length && !binding.imported) {
              states.push({ kind: 'namespace', document, rule: `${kind}-qualified-binding` })
            }
          }
        }
        return {
          applied: true, states, rule: `${kind}-qualified-binding`,
          ...(candidates.length ? { candidates: [...new Set(candidates)].sort() } : {}),
        }
      }

      const moduleOutcome = resolveGraphLink(entry, { kind: 'import', target: segmentName }, lookup)
      if (moduleOutcome.status === 'resolved' && moduleOutcome.document) {
        return { applied: true, states: [{ kind: 'namespace', document: moduleOutcome.document, rule: `${kind}-module-qualified` }], rule: `${kind}-module-qualified` }
      }
      if (moduleOutcome.status === 'ambiguous') {
        return { applied: true, states: [], rule: `${kind}-module-qualified`, ...(moduleOutcome.candidates ? { candidates: moduleOutcome.candidates } : {}) }
      }
      return { applied: false, states: [], rule: `${kind}-member` }
    }

    const segments = (qualifier ?? '').split(receiverSeparator).filter(Boolean)
    if (!segments.length) return unresolvedMember(`${kind}-member`, `${kind} target ${name} has no receiver path`)
    const parsedSegments = segments.map(parseSegment)

    // Python/Elixir/Rust module paths resolve as the longest existing module prefix,
    // including member access on classes/functions inside that module. A concrete
    // variable/local receiver always wins over module-path fallback.
    const base = resolveBase(segments[0])
    let moduleQualified: { doc: ResolutionDocument; index: number } | undefined
    const baseCandidates: string[] = []
    const canUseModulePrefix = Boolean(base.states.length && base.states.every((state) => state.kind === 'namespace'))
    if (['.py', '.ex', '.exs', '.rs'].includes(contextExt) && (!base.applied || canUseModulePrefix)) {
      for (let index = parsedSegments.length - 1; index >= 0; index--) {
        const prefix = parsedSegments.slice(0, index + 1).map((segment) => segment.name).join(receiverSeparator)
        if (!prefix) continue
        const outcome = resolveGraphLink(entry, { kind: 'import', target: prefix }, lookup)
        if (outcome.status === 'resolved' && outcome.document) {
          moduleQualified = { doc: outcome.document, index }
          break
        }
        if (outcome.status === 'ambiguous' && outcome.candidates) baseCandidates.push(...outcome.candidates)
      }
    }

    let states: ReceiverState[]
    let baseRule: string
    let remaining: Array<{ name: string; call: boolean }>
    if (moduleQualified) {
      states = [{ kind: 'namespace', document: moduleQualified.doc, rule: `${kind}-module-member` }]
      baseRule = `${kind}-module-member`
      remaining = parsedSegments.slice(moduleQualified.index + 1)
    } else {
      if (!base.applied) {
        if (contextExt === '.py') return importedMemberFallback()
        return unresolvedMember(`${kind}-member`, `${kind} target ${name} has an unresolvable receiver ${qualifier}`)
      }
      states = base.states
      baseRule = base.rule
      if (base.candidates?.length) baseCandidates.push(...base.candidates)
      if (parsedSegments[0].call) {
        const inferredStates: ReceiverState[] = []
        let inferred = false
        for (const state of states) {
          if (state.kind !== 'symbol') continue
          const result = callResultStates(state.document, state.symbol)
          if (result.candidates?.length) baseCandidates.push(...result.candidates)
          if (result.inferred) inferred = true
          inferredStates.push(...result.states)
        }
        states = inferred ? inferredStates : []
        if (inferred) baseRule = `${kind}-return-type`
      }
      remaining = parsedSegments.slice(1)
    }
    if (!states.length) {
      if (baseCandidates.length) return ambiguousMember(baseRule, baseCandidates, `${kind} target ${name} has an ambiguous receiver ${qualifier}`)
      return unresolvedMember(baseRule, `${kind} target ${name} has an unresolved receiver ${qualifier}`)
    }

    const candidates: string[] = [...new Set(baseCandidates)]
    let rule = baseRule
    for (const segment of remaining) {
      const next: ReceiverState[] = []
      for (const state of states) {
        if (state.kind === 'namespace') {
          const namespaced = namespaceExports(state.document, segment.name)
          if (namespaced.candidates?.length) candidates.push(...namespaced.candidates)
          for (const target of namespaced.documents) {
            next.push({ kind: 'namespace', document: target, rule: `${kind}-namespace` })
            rule = `${kind}-namespace`
          }
          const exported = resolveExportMatches(state.document, segment.name, lookup)
          if (exported.status === 'ambiguous' && exported.candidates) candidates.push(...exported.candidates)
          for (const match of exported.matches) {
            if (segment.call) {
              const result = callResultStates(match.entry, match.symbol)
              if (result.candidates?.length) candidates.push(...result.candidates)
              if (result.inferred) rule = `${kind}-return-type`
              for (const inferred of result.states) next.push(inferred)
            } else {
              next.push({ kind: 'symbol', document: match.entry, symbol: match.symbol, mode: modeForSymbol(match.symbol), rule: state.rule })
            }
          }
          continue
        }
        const found = lookupMember(state.document, state.symbol, segment.name, state.mode === 'class-value', new Set())
        if (found.status === 'ambiguous' && found.candidates) candidates.push(...found.candidates)
        if (found.status !== 'resolved' || !found.match) continue
        const memberTypes = memberTypeMatches(found.match.document, found.match.member, segment.call)
        if (memberTypes.candidates?.length) candidates.push(...memberTypes.candidates)
        if (segment.call && memberTypes.matches.length) rule = `${kind}-member-return`
        for (const match of memberTypes.matches) next.push({ kind: 'symbol', document: match.entry, symbol: match.symbol, mode: 'instance', rule: segment.call ? `${kind}-member-return` : state.rule })
      }
      states = next
      if (!states.length) break
    }

    const matches: SymbolMatch[] = []
    let memberWithoutTarget: string | undefined
    for (const state of states) {
      if (state.kind === 'namespace') {
        const exported = resolveExportMatches(state.document, name, lookup)
        if (exported.status === 'ambiguous' && exported.candidates) candidates.push(...exported.candidates)
        for (const match of exported.matches) matches.push({ entry: match.entry, symbol: match.symbol })
        continue
      }
      const found = lookupMember(state.document, state.symbol, name, state.mode === 'class-value', new Set())
      if (found.status === 'ambiguous' && found.candidates) candidates.push(...found.candidates)
      if (found.status !== 'resolved' || !found.match) continue
      const match = found.match
      if (match.symbol) matches.push({ entry: match.document, symbol: match.symbol })
      else memberWithoutTarget = `${match.document.source}#${match.member.name}`
    }
    if (matches.length) return finalize(matches, name, rule)
    if (candidates.length) return ambiguousMember(rule, candidates, `${kind} target ${name} has ambiguous receiver members for ${qualifier}`)
    if (memberWithoutTarget) {
      return unresolvedMember(rule, `${kind} target ${name} resolved to member ${memberWithoutTarget} without a graph symbol`)
    }
    return unresolvedMember(rule, `${kind} target ${name} was not found on receiver ${qualifier}`)
  }

  // Type-aware receiver/member resolution for call links (#549).
  if (kind === 'call' && typeAwareLanguage && (qualifier || link.member)) {
    return resolveTypeAwareMemberCall()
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
  const receiverlessMemberFilter = kind === 'call' && typeAwareLanguage
  const memberParentKinds = new Set(['class', 'interface', 'const', 'enum', 'struct', 'type'])
  const isMemberSymbol = (symbol: ResolutionSymbol) => memberParentKinds.has(symbol.parent_kind ?? '')
  const effectiveLocalMatches = receiverlessMemberFilter ? localMatches.filter((match) => !isMemberSymbol(match.symbol)) : localMatches
  if (effectiveLocalMatches.length) return finalize(effectiveLocalMatches, name, `${kind}-local`)

  const bindings = entry.bindings ?? []
  const explicit = bindings.filter((binding) => binding.local === name)
  const selected = explicit.length ? explicit : bindings.filter((binding) => binding.local === '*')
  if (selected.length) {
    return bindingScope(selected, (binding) => (binding.imported && binding.imported !== '*') ? binding.imported : name, `${kind}-import-binding`)
  }

  const globalMatches = matchesInIndexed(name)
  const effectiveGlobalMatches = receiverlessMemberFilter ? globalMatches.filter((match) => !isMemberSymbol(match.symbol)) : globalMatches
  return finalize(effectiveGlobalMatches, name, `${kind}-symbol`)
}

/** Resolve one raw link from one document. */
function resolveCitation(link: ResolutionLink): ResolutionOutcome {
  const target = String(link.target ?? '').trim()
  if (/^arxiv:/i.test(target)) return external('citation-arxiv')
  if (/^doi:/i.test(target)) return external('citation-doi')
  if (isExternalUrl(target)) return external('citation-url')
  const rule = String(link.syntax ?? '').startsWith('reference-entry') ? 'citation-reference-entry' : 'citation-intext'
  const label = link.label ?? target
  if (String(link.syntax ?? '').includes('ambiguous')) {
    return {
      status: 'ambiguous', rule, ...(link.candidates?.length ? { candidates: link.candidates } : {}),
      diagnostic: { code: 'ambiguous_citation', severity: 'warning', message: `citation ${label} has multiple matching reference targets` },
    }
  }
  if (String(link.syntax ?? '').includes('missing-identifier')) {
    return unresolved('citation_identifier_missing', rule, `citation ${label} matches a reference entry without a unique canonical identifier`, link.candidates)
  }
  return unresolved('citation_unmatched', rule, `citation ${label} has no matching reference entry`, link.candidates)
}

function resolveEquationReference(link: ResolutionLink): ResolutionOutcome {
  const target = String(link.target ?? '').trim()
  if (link.syntax === 'resolved' && target) return { status: 'resolved', rule: 'equation-label', nodeId: target }
  const label = link.label ?? target
  if (link.syntax === 'ambiguous') {
    return {
      status: 'ambiguous', rule: 'equation-label', ...(link.candidates?.length ? { candidates: link.candidates } : {}),
      diagnostic: { code: 'ambiguous_equation_reference', severity: 'warning', message: `equation reference ${label} matches multiple labelled display formulas` },
    }
  }
  return unresolved('equation_label_not_found', 'equation-label', `equation reference ${label} has no matching labelled display formula`, link.candidates)
}

export function resolveGraphLink(
  entry: ResolutionDocument,
  link: ResolutionLink,
  lookup: ResolverLookup,
): ResolutionOutcome {
  if (link.kind === 'call' || link.kind === 'type') return resolveSymbolReference(entry, link, lookup)
  if (link.kind === 'citation') return resolveCitation(link)
  if (link.kind === 'equation') return resolveEquationReference(link)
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
