/**
 * Language-aware cross-document resolution for graph v3 (#506).
 *
 * A resolver only decides which collection member (or stored asset) a raw link
 * refers to. It never mutates a graph and never drops an unresolved import: every
 * result carries a status, the rule used and (for failures) a named diagnostic.
 */
import { posix } from 'node:path'
import { extensionOfSource, sourceDirectory, sourceRootPrefix } from './graph-identity.js'

export interface ResolutionSymbol {
  name: string
  kind?: string
  /** Global graph node id of the symbol, when known. */
  node_id?: string
}

export interface ResolutionDocument {
  id: string
  source: string
  ext?: string
  assets?: Array<{ key: string; mime?: string; alt?: string }>
  /** Symbol names exported/defined by this document for cross-document call/type resolution. */
  symbols?: ResolutionSymbol[]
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
  diagnostic?: ResolutionDiagnostic
  candidates?: string[]
}

export interface ResolverLookup {
  bySource: ReadonlyMap<string, ResolutionDocument>
  entries: ResolutionDocument[]
}

const TS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']
const TS_MODULE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']
const INDEX_FILES = ['index.ts', 'index.tsx', 'index.mts', 'index.cts', 'index.js', 'index.mjs', 'index.cjs', '__init__.py', 'README.md']
const PY_EXTENSIONS = ['.py', '.pyi']
const ELIXIR_EXTENSIONS = ['.ex', '.exs']
const RUST_EXTENSIONS = ['.rs']
const BASH_EXTENSIONS = ['.sh', '.bash']

export function createResolver(entries: ResolutionDocument[]): ResolverLookup {
  const bySource = new Map<string, ResolutionDocument>()
  for (const entry of entries) bySource.set(entry.source, entry)
  return { bySource, entries }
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
  const matches: ResolutionDocument[] = []
  for (const entry of lookup.entries) {
    const source = entry.source.replace(/^\/+/, '')
    if (suffixes.some((suffix) => source === suffix || source.endsWith(`/${suffix}`))) matches.push(entry)
  }
  return matches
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
    baseDir = rootRelativePath(entry.source, 'src/')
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


function resolveSymbolReference(link: ResolutionLink, lookup: ResolverLookup): ResolutionOutcome {
  const target = cleanTarget(link.target)
  const rule = `${link.kind}-symbol`
  const matches: Array<{ entry: ResolutionDocument; symbol: ResolutionSymbol }> = []
  const seen = new Set<string>()
  for (const entry of lookup.entries) {
    for (const symbol of entry.symbols ?? []) {
      if (symbol.name !== target) continue
      const key = `${entry.id}|${symbol.node_id ?? `${symbol.kind ?? ''}:${symbol.name}`}`
      if (seen.has(key)) continue
      seen.add(key)
      matches.push({ entry, symbol })
    }
  }
  if (matches.length === 1) {
    const match = matches[0]
    return {
      status: 'resolved', rule, document: match.entry, symbol: match.symbol.name,
      ...(match.symbol.node_id ? { symbolId: match.symbol.node_id } : {}),
    }
  }
  if (matches.length > 1) {
    return {
      status: 'ambiguous', rule,
      candidates: [...new Set(matches.map((match) => match.entry.source))].sort(),
      diagnostic: {
        code: `ambiguous_${link.kind}_target`, severity: 'warning',
        message: `${link.kind} target ${target} has ${matches.length} candidate symbols`,
      },
    }
  }
  return {
    status: 'unresolved', rule,
    diagnostic: {
      code: `${link.kind}_target_not_found`, severity: 'warning',
      message: `${link.kind} target ${target} has no matching symbol in the selected collections`,
    },
  }
}

/** Resolve one raw link from one document. */
export function resolveGraphLink(
  entry: ResolutionDocument,
  link: ResolutionLink,
  lookup: ResolverLookup,
): ResolutionOutcome {
  if (link.kind === 'call' || link.kind === 'type') return resolveSymbolReference(link, lookup)
  const asset = resolveAsset(entry, link.target)
  if (asset) return asset
  const ext = (entry.ext ?? extensionOfSource(entry.source) ?? '').toLowerCase()
  if (link.kind === 'import' || link.syntax) {
    if (['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'].includes(ext)) return resolveTypeScript(entry, link, lookup)
    if (ext === '.py') return resolvePython(entry, link, lookup)
    if (ext === '.ex' || ext === '.exs') return resolveElixir(entry, link, lookup)
    if (ext === '.rs') return resolveRust(entry, link, lookup)
    if (ext === '.sh' || ext === '.bash') return resolveBash(entry, link, lookup)
    return resolveGeneric(entry, link, lookup)
  }
  return resolveMarkdown(entry, link, lookup)
}
