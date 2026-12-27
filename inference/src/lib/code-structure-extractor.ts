/**
 * Code structure extractor (#376 Phase 4a, #506 AST migration).
 *
 * Extracts normalized symbols and import edges from source code using
 * tree-sitter syntax trees. Language-specific adapters live below the public
 * `extractCodeStructure` contract; the heuristic regex extractor has been
 * replaced for the languages SAIP uses. Unsupported languages are explicitly
 * reported as `parser: 'none'` rather than being silently treated as empty ASTs.
 */
import {
  languageForExtension,
  parseCode,
  parserVersionFor,
  type CodeLanguage,
  type CodeSyntaxNode,
} from './code-parser.js'

/** A symbol extracted from source code. */
export interface CodeSymbol {
  /** Symbol name (function name, class name, etc.). */
  name: string
  /** Symbol kind. */
  kind: 'function' | 'class' | 'method' | 'interface' | 'type' | 'struct' | 'enum' | 'const' | 'macro' | 'module'
  /** Character range [start, end) within the processed text. */
  char_range: [number, number]
  /** Parent symbol name (e.g., class name for methods). Undefined for top-level symbols. */
  parent?: string
  /** Whether the definition is exported (where the language has explicit exports). */
  exported?: boolean
  /** Return type for functions/methods when declared (supports chained call resolution). */
  return_type?: string
}

/** An import/dependency edge. */
export interface ImportEdge {
  /** Module specifier (e.g., 'node:fs', './types', 'express'). */
  module: string
  /** Imported names (e.g., ['readFile'] or ['default']). Empty for side-effect imports. */
  names: string[]
  /** Character range in the processed text, used for graph/reference links. */
  char_range?: [number, number]
  /** Import syntax that produced the edge. */
  kind?: 'import' | 'export' | 'require' | 'source' | 'use' | 'alias'
}

/** A call expression reference extracted from an AST. */
export interface ImportBinding {
  /** Local name bound in this document. '*' is a wildcard/import-all binding. */
  local: string
  /** Imported symbol name; '*' for namespace/module bindings, absent for a module import. */
  imported?: string
  /** Module specifier/path the binding was imported from. */
  module: string
  /** Import syntax that produced the binding. */
  syntax?: string
}

export interface CodeExport {
  /** Exported name, or '*' for a star re-export. */
  name: string
  /** Direct/local symbol, named re-export, star or namespace re-export. */
  kind: 'symbol' | 'reexport' | 'star' | 'namespace'
  /** Original/local symbol name for symbol/reexport facts. */
  imported?: string
  /** Module specifier for re-export facts. */
  module?: string
}

export interface CodeComment {
  /** Normalized comment text (trimmed, including its delimiters). */
  text: string
  /** Line, block or documentation comment. */
  kind: 'line' | 'block' | 'doc'
  /** Character range [start, end) within the processed text. */
  char_range: [number, number]
}

export interface LocalVariableType {
  /** Local variable identifier. */
  name: string
  /** Inferred simple type/qualifier for the variable. */
  type: string
  /** Callable whose return type supplies this variable's type (#569). */
  call_return?: string
  /** Enclosing function/class range for scoped receiver lookup, when known. */
  scope_range?: [number, number]
}

/** A member (method/property) owned by a class, interface or object value. */
export interface CodeMember {
  /** Owner symbol name. */
  owner: string
  /** Owner symbol kind for disambiguation. */
  owner_kind?: CodeSymbol['kind']
  /** Owner declaration range for disambiguation. */
  owner_range?: [number, number]
  /** Member name. */
  name: string
  /** Member kind. */
  kind: 'method' | 'property'
  /** Whether the member is static on a class/enum. */
  static?: boolean
  /** Return type for methods/callable properties. */
  return_type?: string
  /** Value/field type for properties and intermediate chain members. */
  value_type?: string
  /** Symbol name when the member has a graph symbol target. */
  symbol_name?: string
  /** Symbol kind for the target symbol. */
  symbol_kind?: CodeSymbol['kind']
  /** Symbol range for the target symbol. */
  symbol_range?: [number, number]
  /** Character range of the member declaration. */
  char_range: [number, number]
}

/** An inheritance/implementation relationship between declared types. */
export interface CodeHeritage {
  /** Owner class/interface symbol name. */
  owner: string
  /** Owner symbol kind. */
  owner_kind?: CodeSymbol['kind']
  /** Owner declaration range for disambiguation. */
  owner_range?: [number, number]
  /** Relationship kind. */
  kind: 'extends' | 'implements'
  /** Target type name (last segment). */
  target: string
  /** Optional qualifier before the target type name. */
  qualifier?: string
}

export interface CodeCallReference {
  /** Callee name (last symbol segment). */
  name: string
  /** Receiver/qualifier when the grammar carries one (e.g. `Foo` in `Foo.run()`). */
  receiver?: string
  /** True when the callee is a member access even if the receiver expression is not a simple path (#549). */
  member?: boolean
  /** Character range [start, end) within the processed text. */
  char_range: [number, number]
}

/** A type reference extracted from an AST. */
export interface CodeTypeReference {
  /** Referenced type name. */
  name: string
  /** Module/type qualifier preceding the referenced type (e.g. `Foo` in `Foo.Shape`). */
  qualifier?: string
  /** Heritage relationship when the grammar distinguishes it. */
  relation?: 'implements' | 'extends'
  /** Character range [start, end) within the processed text. */
  char_range: [number, number]
}

/** Result of code structure extraction. */
export interface CodeStructureResult {
  /** Extracted symbols. */
  symbols: CodeSymbol[]
  /** Import edges. */
  imports: ImportEdge[]
  /** Call expression references (#506). */
  calls: CodeCallReference[]
  /** Type references from annotations/heritage clauses (#506). */
  types: CodeTypeReference[]
  /** Import bindings local name -> module/imported symbol (#506). */
  bindings: ImportBinding[]
  /** Simple local-variable receiver types (#506). */
  variables: LocalVariableType[]
  /** Normalized comments from the AST (#506). */
  comments: CodeComment[]
  /** Module export facts extracted from the source (#547). */
  exports: CodeExport[]
  /** Member facts for type-aware receiver resolution (#549). */
  members: CodeMember[]
  /** Heritage facts for type-aware member inheritance (#549). */
  heritage: CodeHeritage[]
  /** Parser type used: 'tree-sitter' for AST, 'none' for unsupported. */
  parser: 'heuristic' | 'tree-sitter' | 'none'
  /** Detected language. */
  language: string
  /** Parser/grammar identity recorded in structure.json. */
  parser_version?: string
  /** Syntax error diagnostics from the AST. */
  diagnostics?: { has_error: boolean; error_nodes: number }
}

interface ExtractResult {
  symbols: CodeSymbol[]
  imports: ImportEdge[]
  calls?: CodeCallReference[]
  types?: CodeTypeReference[]
  bindings?: ImportBinding[]
  variables?: LocalVariableType[]
  exports?: CodeExport[]
  members?: CodeMember[]
  heritage?: CodeHeritage[]
}

const TS_LANGS = new Set<CodeLanguage>(['typescript', 'javascript', 'tsx'])

function text(node: CodeSyntaxNode): string {
  return node.text ?? ''
}

function field(node: CodeSyntaxNode, name: string): CodeSyntaxNode | null {
  return node.childForFieldName(name)
}

function named(node: CodeSyntaxNode, fieldName: string): string | undefined {
  const child = field(node, fieldName)
  return child ? text(child).trim() : undefined
}

function directNamed(node: CodeSyntaxNode, type: string): CodeSyntaxNode[] {
  return node.namedChildren.filter((child) => child.type === type)
}

function descendants(node: CodeSyntaxNode, types: string[]): CodeSyntaxNode[] {
  return node.descendantsOfType(types)
}

function rangeOf(node: CodeSyntaxNode, offset: number): [number, number] {
  return [Math.max(0, node.startIndex + offset), Math.max(0, node.endIndex + offset)]
}

function nearestAncestor(node: CodeSyntaxNode | null, types: string[]): CodeSyntaxNode | undefined {
  let current = node
  while (current) {
    if (types.includes(current.type)) return current
    current = current.parent
  }
  return undefined
}

function nearestSymbolAncestor(node: CodeSyntaxNode | null, types: string[]): string | undefined {
  const ancestor = nearestAncestor(node, types)
  if (!ancestor) return undefined
  return named(ancestor, 'name') ?? defaultSymbolName(ancestor)
}

function defaultSymbolName(node: CodeSyntaxNode): string | undefined {
  if (node.type === 'impl_item') return field(node, 'type')?.text?.trim()
  if (node.type === 'trait_item') return field(node, 'name')?.text?.trim()
  if (node.type === 'mod_item') return field(node, 'name')?.text?.trim()
  return undefined
}

function pushSymbol(symbols: CodeSymbol[], seen: Set<string>, symbol: CodeSymbol): void {
  if (!symbol.name) return
  const key = `${symbol.kind}:${symbol.parent ?? ''}:${symbol.name}:${symbol.char_range[0]}`
  if (seen.has(key)) return
  seen.add(key)
  symbols.push(symbol)
}

function pushImport(imports: ImportEdge[], seen: Set<string>, edge: ImportEdge): void {
  if (!edge.module || edge.module === '.' || edge.module === '..') return
  const key = `${edge.kind ?? 'import'}:${edge.module}:${edge.char_range?.[0] ?? ''}`
  if (seen.has(key)) return
  seen.add(key)
  imports.push(edge)
}

function pushCall(calls: CodeCallReference[], seen: Set<string>, call: CodeCallReference): void {
  if (!call.name) return
  const key = `${call.receiver ?? ''}.${call.name}:${call.char_range[0]}`
  if (seen.has(key)) return
  seen.add(key)
  calls.push(call)
}

function pushType(types: CodeTypeReference[], seen: Set<string>, type: CodeTypeReference): void {
  if (!type.name) return
  const key = `${type.relation ?? 'reference'}:${type.name}:${type.char_range[0]}`
  if (seen.has(key)) return
  seen.add(key)
  types.push(type)
}

function lastSegment(value: string): string {
  return value.split('.').pop()?.trim() ?? ''
}

function collectComments(root: CodeSyntaxNode, types: string[], offset: number): CodeComment[] {
  const comments: CodeComment[] = []
  const seen = new Set<string>()
  for (const node of root.descendantsOfType(types)) {
    const raw = text(node).trim()
    if (!raw) continue
    const range = rangeOf(node, offset)
    const key = `${range[0]}:${range[1]}:${raw}`
    if (seen.has(key)) continue
    seen.add(key)
    const kind: CodeComment['kind'] = raw.startsWith('/**') || raw.startsWith('///') || raw.startsWith('//!') ? 'doc' : raw.startsWith('/*') ? 'block' : 'line'
    comments.push({ text: raw, kind, char_range: range })
  }
  return comments.sort((a, b) => a.char_range[0] - b.char_range[0] || a.text.localeCompare(b.text))
}

function pushVariable(variables: LocalVariableType[], seen: Set<string>, variable: LocalVariableType): void {
  if (!variable.name || !variable.type) return
  const key = `${variable.name}:${variable.type}:${variable.scope_range?.join('-') ?? ''}`
  if (seen.has(key)) return
  seen.add(key)
  variables.push(variable)
}

function pushMember(members: CodeMember[], seen: Set<string>, member: CodeMember): void {
  if (!member.owner || !member.name) return
  const key = `${member.owner}:${member.owner_kind ?? ''}:${member.name}:${member.kind}:${member.static ? 's' : 'i'}:${member.symbol_name ?? ''}:${member.symbol_range?.join('-') ?? ''}`
  if (seen.has(key)) return
  seen.add(key)
  members.push(member)
}

function pushHeritage(heritage: CodeHeritage[], seen: Set<string>, fact: CodeHeritage): void {
  if (!fact.owner || !fact.target) return
  const key = `${fact.owner}:${fact.owner_kind ?? ''}:${fact.kind}:${fact.qualifier ?? ''}.${fact.target}`
  if (seen.has(key)) return
  seen.add(key)
  heritage.push(fact)
}

function splitTypeName(raw: string | undefined): { target: string; qualifier?: string } | undefined {
  const clean = simpleTypeName(raw)
  if (!clean) return undefined
  const separator = clean.includes('::') ? '::' : '.'
  const parts = clean.split(separator).filter(Boolean)
  const target = parts.pop()
  if (!target) return undefined
  const qualifier = parts.length ? parts.join(separator) : undefined
  return { target, ...(qualifier ? { qualifier } : {}) }
}

function scopeRangeFor(node: CodeSyntaxNode, offset: number): [number, number] | undefined {
  const owner = nearestAncestor(node.parent, ['function_declaration', 'function_expression', 'arrow_function', 'method_definition', 'function_definition', 'class_declaration', 'class', 'class_expression', 'class_definition'])
  return owner ? rangeOf(owner, offset) : undefined
}

function simpleTypeName(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const cleaned = raw.trim().replace(/^type\s+/, '').replace(/^[:=]\s*/, '').replace(/^[&*]+/, '').trim()
  const match = /^([A-Za-z_][A-Za-z0-9_]*(?:(?:::|\.)[A-Za-z_][A-Za-z0-9_]*)*)/.exec(cleaned)
  return match?.[1]
}

function pushBinding(bindings: ImportBinding[], seen: Set<string>, binding: ImportBinding): void {
  if (!binding.local || !binding.module) return
  const key = `${binding.local}:${binding.imported ?? ''}:${binding.module}`
  if (seen.has(key)) return
  seen.add(key)
  bindings.push(binding)
}

function pushExport(exports: CodeExport[], seen: Set<string>, fact: CodeExport): void {
  const key = `${fact.name}:${fact.kind}:${fact.imported ?? ''}:${fact.module ?? ''}`
  if (!fact.name || seen.has(key)) return
  seen.add(key)
  exports.push(fact)
}

function countErrorNodes(node: CodeSyntaxNode): number {
  let count = 0
  for (const child of node.children) {
    if (child.type === 'ERROR' || (child as any).isMissing) count += 1
    count += countErrorNodes(child)
  }
  return count
}

function stripLanguageMarker(source: string): { source: string; offset: number } {
  // `code-processor` and `extra-code-processor` prefix code with `// language: ...`.
  // Python/Elixir/Bash treat `//` as a syntax error, so parse the body and restore
  // offsets to the stored processed text.
  const match = /^(?:\/\/|#)\s*language:\s*[^\n]+\n/.exec(source)
  return match ? { source: source.slice(match[0].length), offset: match[0].length } : { source, offset: 0 }
}

/**
 * The pinned TypeScript grammar does not accept `import('./mod').Type` in type
 * positions. Mask the expression to an identifier of the same length so parse
 * offsets stay aligned with the original source and the referenced type name is
 * still visible to the extractor. Comment/string regions are left untouched.
 */
function maskTypeImportSyntax(source: string): { source: string; imports: Array<{ local: string; module: string }> } {
  const n = source.length
  const code = new Uint8Array(n).fill(1)
  for (let i = 0; i < n; i++) {
    if (!code[i]) continue
    const c = source[i], d = source[i + 1]
    if (c === '/' && d === '/') {
      let j = i
      while (j < n && source[j] !== '\n') code[j++] = 0
      i = j - 1
      continue
    }
    if (c === '/' && d === '*') {
      let j = i
      while (j < n) {
        code[j] = 0
        if (source[j] === '*' && source[j + 1] === '/') { code[j + 1] = 0; j++; break }
        j++
      }
      i = j - 1
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1
      code[i] = 0
      while (j < n) {
        code[j] = 0
        if (source[j] === '\\') { if (j + 1 < n) code[j + 1] = 0; j += 2; continue }
        if (source[j] === c) { j++; break }
        j++
      }
      i = j - 1
    }
  }
  const pattern = /\bimport\(\s*(['"])([^'"]+)\1\s*\)\s*\.\s*([A-Za-z_$][\w$]*)/g
  let out = source
  const imports: Array<{ local: string; module: string }> = []
  let match: RegExpExecArray | null
  while ((match = pattern.exec(source))) {
    const start = match.index
    if (!code[start]) continue
    const name = match[3]
    imports.push({ local: name, module: match[2] })
    out = out.slice(0, start) + ' '.repeat(match[0].length - name.length) + name + out.slice(start + match[0].length)
  }
  // The pinned TypeScript grammar treats a property named `abstract` as the
  // abstract-member modifier and reports an ERROR node. Mask the property key
  // only (same length, code regions only) so the surrounding interface/object
  // declarations remain parseable; the extracted name is restored below.
  const abstractPattern = /\babstract(?=\s*\??\s*:)/g
  while ((match = abstractPattern.exec(source))) {
    const start = match.index
    if (!code[start]) continue
    out = out.slice(0, start) + '_bstract' + out.slice(start + 'abstract'.length)
  }
  return { source: out, imports }
}

/**
 * Mask redirections inside `[ ... ]` tests. Redirections are valid shell
 * syntax on the test command, but the pinned bash grammar reports an ERROR
 * for them; masking preserves offsets and lets functions around the test parse.
 */
function maskBashTestRedirections(source: string): string {
  return source.replace(/\[[^\]\n]*\b(?:\d+|&)?>\s*\/dev\/null[^\]\n]*\]/g, (test) =>
    test.replace(/\b(?:\d+|&)?>\s*\/dev\/null/g, (redirect) => ' '.repeat(redirect.length)))
}

/**
 * Mask shell-style `#` header comment lines in JavaScript files. A shebang on
 * line 1 and private-field lines (`#name`, no whitespace after `#`) stay intact.
 */
function maskShellStyleComments(source: string): string {
  return source.split('\n').map((line, index) => index > 0 && /^\s*#(?:\s|$)/.test(line)
    ? line.replace(/[^\r]/g, ' ')
    : line).join('\n')
}

export function extractCodeStructure(source: string, ext: string): CodeStructureResult {
  const language = languageForExtension(ext)
  if (!language) return { symbols: [], imports: [], calls: [], types: [], bindings: [], variables: [], comments: [], exports: [], members: [], heritage: [], parser: 'none', language: 'unknown' }

  const { source: body, offset } = stripLanguageMarker(source)
  const masked = language === 'typescript' || language === 'tsx' ? maskTypeImportSyntax(body) : { source: body, imports: [] }
  const parseSource = masked.source
  const parseable = language === 'bash'
    ? maskBashTestRedirections(parseSource)
    : language === 'javascript'
      ? maskShellStyleComments(parseSource)
      : parseSource
  const tree = parseCode(language, parseable)
  const root = tree.rootNode
  let result: ExtractResult
  if (TS_LANGS.has(language)) result = extractTypeScript(root, offset)
  else if (language === 'python') result = extractPython(root, offset)
  else if (language === 'elixir') result = extractElixir(root, offset)
  else if (language === 'rust') result = extractRust(root, offset)
  else result = extractBash(root, offset)

  if (language === 'typescript' || language === 'tsx') {
    const restoreAbstractName = (value: string | undefined): string | undefined => value === '_bstract' ? 'abstract' : value
    for (const symbol of result.symbols) { const restored = restoreAbstractName(symbol.name); if (restored) symbol.name = restored }
    for (const member of result.members ?? []) { const restored = restoreAbstractName(member.name); if (restored) member.name = restored }
    for (const variable of result.variables ?? []) { const restored = restoreAbstractName(variable.name); if (restored) variable.name = restored }
    for (const call of result.calls ?? []) {
      const restoredName = restoreAbstractName(call.name)
      if (restoredName) call.name = restoredName
      const restoredReceiver = restoreAbstractName(call.receiver)
      if (restoredReceiver) call.receiver = restoredReceiver
    }
  }
  if (masked.imports.length) {
    const bindings = result.bindings ?? []
    const seen = new Set(bindings.map((binding) => `${binding.local}|${binding.imported ?? ''}|${binding.module}|${binding.syntax ?? ''}`))
    for (const importedType of masked.imports) {
      const key = `${importedType.local}|${importedType.local}|${importedType.module}|import-type`
      if (seen.has(key)) continue
      seen.add(key)
      bindings.push({ local: importedType.local, imported: importedType.local, module: importedType.module, syntax: 'import-type' })
    }
    result.bindings = bindings
  }
  const comments = collectComments(root, language === 'rust' ? ['line_comment', 'block_comment'] : ['comment'], offset)
  const errorNodes = countErrorNodes(root)
  const diagnostics = { has_error: root.hasError || errorNodes > 0, error_nodes: errorNodes }
  // Callers may retain the tree briefly; free the WASM allocation after extraction.
  ;(tree as unknown as { delete?: () => void }).delete?.()

  const name = language === 'tsx' ? 'typescript' : language
  return {
    symbols: result.symbols.sort((a, b) => a.char_range[0] - b.char_range[0] || a.name.localeCompare(b.name)),
    imports: result.imports,
    calls: (result.calls ?? []).sort((a, b) => a.char_range[0] - b.char_range[0] || a.name.localeCompare(b.name)),
    types: (result.types ?? []).sort((a, b) => a.char_range[0] - b.char_range[0] || a.name.localeCompare(b.name)),
    bindings: result.bindings ?? [],
    variables: result.variables ?? [],
    members: result.members ?? [],
    heritage: result.heritage ?? [],
    comments,
    exports: result.exports ?? [],
    parser: 'tree-sitter',
    language: name,
    parser_version: parserVersionFor(language),
    diagnostics,
  }
}

// ─── TypeScript / JavaScript / TSX ───────────────────────────────────────────

function extractTypeScript(root: CodeSyntaxNode, offset: number): ExtractResult {
  const symbols: CodeSymbol[] = []
  const imports: ImportEdge[] = []
  const calls: CodeCallReference[] = []
  const types: CodeTypeReference[] = []
  const bindings: ImportBinding[] = []
  const variables: LocalVariableType[] = []
  const exports: CodeExport[] = []
  const members: CodeMember[] = []
  const heritage: CodeHeritage[] = []
  const seenSymbols = new Set<string>()
  const seenImports = new Set<string>()
  const seenCalls = new Set<string>()
  const seenTypes = new Set<string>()
  const seenBindings = new Set<string>()
  const seenVariables = new Set<string>()
  const seenExports = new Set<string>()
  const seenMembers = new Set<string>()
  const seenHeritage = new Set<string>()
  const returnObjectFunctions: Array<{ name: string; node: CodeSyntaxNode }> = []
  const pendingDestructuring: Array<{ pattern: CodeSyntaxNode; value: CodeSyntaxNode; declarator: CodeSyntaxNode }> = []

  const classOwner = (node: CodeSyntaxNode): { name: string; kind: CodeSymbol['kind']; range: [number, number] } | undefined => {
    const declaration = nearestAncestor(node.parent, ['class_declaration', 'class', 'class_expression'])
    if (!declaration) return undefined
    const declarator = declaration.type === 'class_expression' ? nearestAncestor(declaration.parent, ['variable_declarator']) : undefined
    const name = named(declaration, 'name') ?? (declarator ? field(declarator, 'name')?.text?.trim() : undefined)
    return name ? { name, kind: 'class', range: rangeOf(declaration, offset) } : undefined
  }
  const interfaceOwner = (node: CodeSyntaxNode): { name: string; kind: CodeSymbol['kind']; range: [number, number] } | undefined => {
    const declaration = nearestAncestor(node.parent, ['interface_declaration'])
    const name = declaration ? named(declaration, 'name') : undefined
    return declaration && name ? { name, kind: 'interface', range: rangeOf(declaration, offset) } : undefined
  }
  const objectOwner = (node: CodeSyntaxNode): { name: string; kind: CodeSymbol['kind']; range: [number, number] } | undefined => {
    const declarator = nearestAncestor(node.parent, ['variable_declarator'])
    const nameNode = declarator ? field(declarator, 'name') : undefined
    if (!declarator || !nameNode) return undefined
    return { name: text(nameNode).trim(), kind: 'const', range: rangeOf(declarator, offset) }
  }
  const returnTypeOf = (node: CodeSyntaxNode): string | undefined => simpleTypeName(field(node, 'return_type')?.text)
  const valueTypeOf = (node: CodeSyntaxNode | null | undefined): string | undefined => {
    if (!node) return undefined
    if (node.type === 'new_expression') {
      const constructor = field(node, 'constructor') ?? node.namedChildren.find((child) => child.type === 'identifier' || child.type === 'member_expression')
      return constructor ? simpleTypeName(text(constructor)) : undefined
    }
    if (node.type === 'object') return 'object'
    if (node.type === 'string' || node.type === 'template_string') return 'string'
    if (node.type === 'number' || node.type === 'true' || node.type === 'false') return 'boolean'
    return undefined
  }
  type ReturnPropertyDescriptor = { call?: string; type?: string }
  const propertyTypeNode = (node: CodeSyntaxNode): CodeSyntaxNode | null => {
    const annotation = field(node, 'type')
    if (!annotation) return null
    if (annotation.type !== 'type_annotation') return annotation
    return field(annotation, 'type') ?? annotation.namedChildren.find((child) => child.type !== ':' && child.type !== '?') ?? null
  }
  const propertyDescriptor = (value: CodeSyntaxNode | null | undefined): ReturnPropertyDescriptor | undefined => {
    if (!value) return undefined
    if (value.type === 'call_expression') {
      const callee = field(value, 'function') ?? value.namedChildren.find((child) => child.type === 'identifier' || child.type === 'member_expression')
      if (callee) {
        const name = callee.type === 'identifier' ? text(callee).trim() : lastSegment(text(callee))
        if (name) return { call: name }
      }
    }
    if (value.type === 'new_expression') {
      const constructor = field(value, 'constructor') ?? value.namedChildren.find((child) => child.type === 'identifier' || child.type === 'member_expression')
      const type = constructor ? simpleTypeName(text(constructor)) : undefined
      if (type) return { type }
    }
    const type = valueTypeOf(value)
    return type ? { type } : undefined
  }
  const returnObjectProperties = (fn: CodeSyntaxNode): Map<string, ReturnPropertyDescriptor> => {
    const properties = new Map<string, ReturnPropertyDescriptor>()
    const body = field(fn, 'body') ?? fn.namedChildren.find((child) => child.type === 'statement_block')
    if (!body) return properties
    const visit = (node: CodeSyntaxNode): void => {
      if (node !== body && ['function_declaration', 'function_expression', 'arrow_function', 'generator_function_declaration', 'method_definition'].includes(node.type)) return
      if (node.type === 'return_statement') {
        const argument = field(node, 'argument') ?? node.namedChildren.find((child) => child.type === 'object')
        if (argument?.type === 'object') {
          for (const pair of argument.namedChildren) {
            if (pair.type !== 'pair') continue
            const keyNode = field(pair, 'key') ?? pair.namedChildren.find((child) => ['property_identifier', 'string', 'number', 'identifier'].includes(child.type))
            const value = field(pair, 'value') ?? pair.namedChildren.find((child) => child !== keyNode)
            const key = keyNode ? text(keyNode).trim().replace(/^['"]|['"]$/g, '') : undefined
            const descriptor = propertyDescriptor(value)
            if (key && descriptor) properties.set(key, descriptor)
          }
        }
      }
      for (const child of node.namedChildren) visit(child)
    }
    visit(body)
    return properties
  }
  const destructuredVariables = (): void => {
    const byFunction = new Map<string, Map<string, ReturnPropertyDescriptor>>()
    for (const item of returnObjectFunctions) byFunction.set(item.name, returnObjectProperties(item.node))
    for (const item of pendingDestructuring) {
      const call = item.value.type === 'call_expression' ? field(item.value, 'function') ?? item.value.namedChildren.find((child) => child.type === 'identifier' || child.type === 'member_expression') : undefined
      const callee = call ? (call.type === 'identifier' ? text(call).trim() : lastSegment(text(call))) : undefined
      const properties = callee ? byFunction.get(callee) : undefined
      if (!properties) continue
      const scope = scopeRangeFor(item.declarator, offset)
      for (const child of item.pattern.namedChildren) {
        let propertyName: string | undefined
        let localName: string | undefined
        if (child.type === 'shorthand_property_identifier_pattern') {
          propertyName = text(child).trim(); localName = propertyName
        } else if (child.type === 'pair_pattern') {
          const key = field(child, 'key') ?? child.namedChildren.find((candidate) => candidate.type === 'property_identifier')
          const value = field(child, 'value') ?? child.namedChildren.find((candidate) => candidate !== key)
          propertyName = key ? text(key).trim().replace(/^['"]|['"]$/g, '') : undefined
          localName = value?.type === 'identifier' ? text(value).trim() : undefined
        } else if (child.type === 'object_assignment_pattern') {
          const left = field(child, 'left') ?? child.namedChildren.find((candidate) => candidate.type === 'shorthand_property_identifier_pattern')
          propertyName = left ? text(left).trim() : undefined; localName = propertyName
        }
        if (!propertyName || !localName) continue
        const descriptor = properties.get(propertyName)
        if (!descriptor) continue
        if (descriptor.call) pushVariable(variables, seenVariables, { name: localName, type: descriptor.call, call_return: descriptor.call, ...(scope ? { scope_range: scope } : {}) })
        else if (descriptor.type) pushVariable(variables, seenVariables, { name: localName, type: descriptor.type, ...(scope ? { scope_range: scope } : {}) })
      }
    }
  }
  const addParameterVariables = (ownerNode: CodeSyntaxNode): void => {
    const parameters = field(ownerNode, 'parameters')
    if (!parameters) return
    const scope = rangeOf(ownerNode, offset)
    for (const parameter of parameters.namedChildren) {
      if (parameter.type !== 'required_parameter' && parameter.type !== 'optional_parameter') continue
      const nameNode = field(parameter, 'pattern') ?? field(parameter, 'name')
      const type = simpleTypeName(field(parameter, 'type')?.text)
      if (nameNode?.type === 'identifier' && type) {
        pushVariable(variables, seenVariables, { name: text(nameNode).trim(), type, scope_range: scope })
      }
    }
  }
  const addHeritage = (owner: { name: string; kind: CodeSymbol['kind']; range: [number, number] }, kind: CodeHeritage['kind'], raw: string | undefined): void => {
    if (!raw) return
    const cleaned = raw.replace(/^\s*(?:extends|implements)\s+/, '')
    for (const part of cleaned.split(',')) {
      const parsed = splitTypeName(part)
      if (!parsed) continue
      pushHeritage(heritage, seenHeritage, {
        owner: owner.name, owner_kind: owner.kind, owner_range: owner.range, kind,
        target: parsed.target, ...(parsed.qualifier ? { qualifier: parsed.qualifier } : {}),
      })
    }
  }
  const addClassHeritage = (node: CodeSyntaxNode, owner: { name: string; kind: CodeSymbol['kind']; range: [number, number] }): void => {
    const classHeritage = node.namedChildren.find((child) => child.type === 'class_heritage')
    if (!classHeritage) return
    for (const clause of classHeritage.namedChildren) {
      if (clause.type === 'extends_clause') addHeritage(owner, 'extends', text(clause))
      else if (clause.type === 'implements_clause') addHeritage(owner, 'implements', text(clause))
    }
  }

  const symbolParentFor = (node: CodeSyntaxNode): string | undefined =>
    nearestSymbolAncestor(node.parent, ['class_declaration', 'class', 'class_expression', 'function_declaration', 'function_expression', 'arrow_function'])

  const add = (node: CodeSyntaxNode, name: string | undefined, kind: CodeSymbol['kind'], parent?: string, exported = false, returnType?: string) => {
    if (!name) return
    pushSymbol(symbols, seenSymbols, {
      name, kind, char_range: rangeOf(node, offset),
      ...(parent ? { parent } : {}), ...(exported ? { exported } : {}),
      ...(returnType ? { return_type: returnType } : {}),
    })
  }

  const walk = (node: CodeSyntaxNode): void => {
    const parentSymbol = symbolParentFor(node)
    const isExported = node.parent?.type === 'export_statement' && !/^export\s+default\b/.test(text(node.parent))

    if (node.type === 'function_declaration' || node.type === 'generator_function_declaration') {
      const functionName = named(node, 'name')
      add(node, functionName, 'function', parentSymbol, isExported, returnTypeOf(node))
      if (functionName && node.type === 'function_declaration' && !field(node, 'return_type')) returnObjectFunctions.push({ name: functionName, node })
      addParameterVariables(node)
    } else if (node.type === 'arrow_function' || node.type === 'function_expression') {
      const declarator = nearestAncestor(node.parent, ['variable_declarator'])
      const nameNode = declarator ? field(declarator, 'name') : undefined
      const value = declarator ? field(declarator, 'value') : undefined
      const isDirectVariableValue = Boolean(value && value.startIndex === node.startIndex && value.endIndex === node.endIndex)
      if (isDirectVariableValue && declarator && nameNode) {
        const variableFunctionName = text(nameNode).trim()
        add(declarator, variableFunctionName, 'function', parentSymbol, declarator.parent?.parent?.type === 'export_statement', returnTypeOf(node))
        if (nameNode.type === 'identifier' && !field(node, 'return_type')) returnObjectFunctions.push({ name: variableFunctionName, node })
      }
      addParameterVariables(node)
    } else if (node.type === 'class_declaration' || node.type === 'class_expression') {
      const declarator = node.type === 'class_expression' ? nearestAncestor(node.parent, ['variable_declarator']) : undefined
      const name = named(node, 'name') ?? (declarator ? field(declarator, 'name')?.text?.trim() : undefined)
      add(node, name, 'class', parentSymbol, isExported)
      if (name) addClassHeritage(node, { name, kind: 'class', range: rangeOf(node, offset) })
    } else if (node.type === 'method_definition') {
      const className = nearestSymbolAncestor(node.parent, ['class_declaration', 'class', 'class_expression'])
      const owner = classOwner(node) ?? objectOwner(node)
      const name = named(node, 'name')
      const methodReturnType = returnTypeOf(node)
      add(node, name, 'method', owner?.name ?? className, false, methodReturnType)
      if (owner && name) {
        const returnType = returnTypeOf(node)
        pushMember(members, seenMembers, {
          owner: owner.name, owner_kind: owner.kind, owner_range: owner.range, name, kind: 'method',
          ...(/^\s*static\b/.test(text(node)) ? { static: true } : {}),
          ...(returnType ? { return_type: returnType, value_type: returnType } : {}),
          symbol_name: name, symbol_kind: 'method', symbol_range: rangeOf(node, offset), char_range: rangeOf(node, offset),
        })
      }
      addParameterVariables(node)
    } else if (node.type === 'method_signature') {
      const owner = interfaceOwner(node)
      const name = named(node, 'name')
      const signatureReturnType = returnTypeOf(node)
      add(node, name, 'method', owner?.name, false, signatureReturnType)
      if (owner && name) {
        const returnType = returnTypeOf(node)
        pushMember(members, seenMembers, {
          owner: owner.name, owner_kind: owner.kind, owner_range: owner.range, name, kind: 'method',
          ...(returnType ? { return_type: returnType, value_type: returnType } : {}),
          symbol_name: name, symbol_kind: 'method', symbol_range: rangeOf(node, offset), char_range: rangeOf(node, offset),
        })
      }
    } else if (node.type === 'property_signature') {
      const owner = interfaceOwner(node)
      const name = named(node, 'name')
      if (owner && name) {
        const typeNode = propertyTypeNode(node)
        const isCallable = typeNode?.type === 'function_type' || typeNode?.type === 'constructor_type'
        const type = isCallable ? simpleTypeName(field(typeNode, 'return_type')?.text) : simpleTypeName(typeNode?.text)
        if (isCallable) {
          add(node, name, 'method', owner.name, false, type)
          pushMember(members, seenMembers, {
            owner: owner.name, owner_kind: owner.kind, owner_range: owner.range, name, kind: 'method',
            ...(type ? { return_type: type, value_type: type } : {}),
            symbol_name: name, symbol_kind: 'method', symbol_range: rangeOf(node, offset), char_range: rangeOf(node, offset),
          })
        } else {
          pushMember(members, seenMembers, {
            owner: owner.name, owner_kind: owner.kind, owner_range: owner.range, name, kind: 'property',
            ...(type ? { value_type: type } : {}), char_range: rangeOf(node, offset),
          })
        }
      }
    } else if (node.type === 'public_field_definition') {
      const owner = classOwner(node)
      const nameNode = field(node, 'name') ?? node.namedChildren.find((child) => child.type === 'property_identifier')
      const name = nameNode ? text(nameNode).trim() : undefined
      if (owner && name) {
        const typeNode = propertyTypeNode(node)
        const isCallable = typeNode?.type === 'function_type' || typeNode?.type === 'constructor_type'
        if (isCallable) {
          const returnType = simpleTypeName(field(typeNode, 'return_type')?.text)
          add(node, name, 'method', owner.name, false, returnType)
          pushMember(members, seenMembers, {
            owner: owner.name, owner_kind: owner.kind, owner_range: owner.range, name, kind: 'method',
            ...(/^\s*static\b/.test(text(node)) ? { static: true } : {}),
            ...(returnType ? { return_type: returnType, value_type: returnType } : {}),
            symbol_name: name, symbol_kind: 'method', symbol_range: rangeOf(node, offset), char_range: rangeOf(node, offset),
          })
        } else {
          const type = simpleTypeName(typeNode?.text) ?? valueTypeOf(field(node, 'value'))
          pushMember(members, seenMembers, {
            owner: owner.name, owner_kind: owner.kind, owner_range: owner.range, name, kind: 'property',
            ...(/^\s*static\b/.test(text(node)) ? { static: true } : {}),
            ...(type ? { value_type: type } : {}), char_range: rangeOf(node, offset),
          })
        }
      }
    } else if (node.type === 'interface_declaration') {
      const name = named(node, 'name')
      add(node, name, 'interface', undefined, isExported)
      if (name) {
        const owner = { name, kind: 'interface' as const, range: rangeOf(node, offset) }
        const extendsClause = node.namedChildren.find((child) => child.type === 'extends_type_clause')
        if (extendsClause) addHeritage(owner, 'extends', text(extendsClause))
      }
    } else if (node.type === 'type_alias_declaration') {
      add(node, named(node, 'name'), 'type', undefined, isExported)
    } else if (node.type === 'enum_declaration') {
      add(node, named(node, 'name'), 'enum', undefined, isExported)
    } else if (node.type === 'import_statement') {
      const source = field(node, 'source')
      const moduleName = source ? text(source).replace(/^['"]|['"]$/g, '') : ''
      if (moduleName) {
        pushImport(imports, seenImports, { module: moduleName, names: tsImportNames(node), char_range: rangeOf(node, offset), kind: 'import' })
        for (const binding of tsImportBindings(node, moduleName)) pushBinding(bindings, seenBindings, { ...binding, syntax: 'import' })
      }
    } else if (node.type === 'export_statement') {
      const source = field(node, 'source')
      const moduleName = source ? text(source).replace(/^['"]|['"]$/g, '') : ''
      const statementText = text(node).trim()
      if (moduleName) {
        pushImport(imports, seenImports, { module: moduleName, names: tsExportNames(node), char_range: rangeOf(node, offset), kind: 'export' })
        const starAs = /^export\s*\*\s*as\s+([A-Za-z_$][\w$]*)\b/.exec(statementText)
        if (starAs) {
          pushExport(exports, seenExports, { name: starAs[1], kind: 'namespace', module: moduleName })
        } else if (/^export\s*\*/.test(statementText)) {
          pushExport(exports, seenExports, { name: '*', kind: 'star', module: moduleName })
        } else {
          for (const spec of descendants(node, ['export_specifier'])) {
            const imported = field(spec, 'name') ?? spec.namedChildren[0]
            const alias = field(spec, 'alias')
            if (!imported) continue
            const importedName = text(imported).trim()
            const exportedName = alias ? text(alias).trim() : importedName
            pushExport(exports, seenExports, { name: exportedName, kind: 'reexport', imported: importedName, module: moduleName })
          }
        }
      } else if (/^export\s+default\b/.test(statementText)) {
        const child = node.namedChildren.find((candidate) => candidate.type !== 'comment')
        const declarationName = child && ['function_declaration', 'generator_function_declaration', 'class_declaration'].includes(child.type)
          ? named(child, 'name') : undefined
        if (declarationName) {
          pushExport(exports, seenExports, { name: 'default', kind: 'symbol', imported: declarationName })
        } else if (child?.type === 'identifier') {
          pushExport(exports, seenExports, { name: 'default', kind: 'symbol', imported: text(child).trim() })
        } else {
          const kind: CodeSymbol['kind'] = child && ['arrow_function', 'function_expression', 'function_declaration'].includes(child.type)
            ? 'function' : child && ['class_declaration', 'class_expression'].includes(child.type) ? 'class' : 'const'
          add(child ?? node, 'default', kind, undefined, false)
          pushExport(exports, seenExports, { name: 'default', kind: 'symbol', imported: 'default' })
        }
      } else {
        for (const spec of descendants(node, ['export_specifier'])) {
          const local = field(spec, 'name') ?? spec.namedChildren[0]
          const alias = field(spec, 'alias')
          if (!local) continue
          const localName = text(local).trim()
          const exportedName = alias ? text(alias).trim() : localName
          pushExport(exports, seenExports, { name: exportedName, kind: 'symbol', imported: localName })
        }
      }
    } else if (node.type === 'call_expression') {
      const fn = field(node, 'function')
      const args = field(node, 'arguments')
      if (fn && text(fn).trim() === 'require' && args) {
        const stringNode = args.namedChildren.find((child) => child.type === 'string')
        if (stringNode) {
          const moduleName = text(stringNode).replace(/^['"]|['"]$/g, '')
          pushImport(imports, seenImports, { module: moduleName, names: [], char_range: rangeOf(node, offset), kind: 'require' })
          const declarator = nearestAncestor(node.parent, ['variable_declarator'])
          const local = declarator ? field(declarator, 'name') : undefined
          if (local?.type === 'identifier') pushBinding(bindings, seenBindings, { local: text(local).trim(), imported: '*', module: moduleName, syntax: 'require' })
        }
      } else if (fn) {
        let name: string | undefined
        let receiver: string | undefined
        let isMember = false
        if (fn.type === 'member_expression') {
          isMember = true
          const property = field(fn, 'property') ?? fn.namedChildren.find((child) => child.type === 'property_identifier')
          name = property ? text(property).trim() : lastSegment(text(fn))
          const object = field(fn, 'object')
          const objectText = object ? text(object).trim() : ''
          if (/^(?:new\s+)?[A-Za-z_$][\w$]*(?:\(\))?(?:\.[A-Za-z_$][\w$]*(?:\(\))?)*$/.test(objectText)) {
            receiver = objectText.replace(/^new\s+/, '')
          }
        } else if (fn.type === 'identifier') name = text(fn).trim()
        else name = lastSegment(text(fn).replace(/\([\s\S]*$/, ''))
        if (name) pushCall(calls, seenCalls, { name, ...(receiver ? { receiver } : {}), ...(isMember ? { member: true } : {}), char_range: rangeOf(node, offset) })
      }
    } else if (node.type === 'type_identifier') {
      const parent = node.parent
      const declarationName = parent && ['interface_declaration', 'type_alias_declaration', 'enum_declaration', 'class_declaration', 'class', 'type_parameter'].includes(parent.type) ? field(parent, 'name') : null
      const isDeclarationName = Boolean(declarationName && declarationName.startIndex === node.startIndex && declarationName.endIndex === node.endIndex)
      if (!isDeclarationName) {
        const clause = nearestAncestor(node.parent, ['implements_clause', 'extends_type_clause', 'extends_clause', 'class_heritage'])
        const relation = clause?.type === 'implements_clause' ? 'implements' : clause ? 'extends' : undefined
        const qualifiedParent = nearestAncestor(node.parent, ['nested_type_identifier', 'qualified_name'])
        const qualifiedText = qualifiedParent ? text(qualifiedParent).trim() : ''
        const qualifier = qualifiedText.endsWith(`.${text(node).trim()}`) ? qualifiedText.slice(0, -text(node).trim().length - 1) : undefined
        pushType(types, seenTypes, { name: text(node).trim(), ...(qualifier ? { qualifier } : {}), ...(relation ? { relation } : {}), char_range: rangeOf(node, offset) })
      }
    } else if (node.type === 'pair') {
      const owner = objectOwner(node)
      const keyNode = field(node, 'key') ?? node.namedChildren.find((child) => ['property_identifier', 'string', 'number', 'identifier'].includes(child.type))
      const value = field(node, 'value') ?? node.namedChildren.find((child) => child !== keyNode)
      const name = keyNode ? text(keyNode).trim().replace(/^['"]|['"]$/g, '') : undefined
      if (owner && name && value) {
        if (value.type === 'arrow_function' || value.type === 'function_expression') {
          add(node, name, 'method', owner.name, false)
          const returnType = returnTypeOf(value)
          pushMember(members, seenMembers, {
            owner: owner.name, owner_kind: owner.kind, owner_range: owner.range, name, kind: 'method',
            ...(returnType ? { return_type: returnType, value_type: returnType } : {}),
            symbol_name: name, symbol_kind: 'method', symbol_range: rangeOf(node, offset), char_range: rangeOf(node, offset),
          })
          addParameterVariables(value)
        } else {
          const type = valueTypeOf(value)
          if (type) {
            pushMember(members, seenMembers, {
              owner: owner.name, owner_kind: owner.kind, owner_range: owner.range, name, kind: 'property',
              value_type: type, char_range: rangeOf(node, offset),
            })
          }
        }
      }
    } else if (node.type === 'variable_declarator') {
      const nameNode = field(node, 'name')
      if (nameNode?.type === 'identifier') {
        const variableName = text(nameNode).trim()
        const value = field(node, 'value')
        const declared = simpleTypeName(field(node, 'type')?.text)
        const exportedVariable = node.parent?.parent?.type === 'export_statement'
        let type = declared
        if (!type && value?.type === 'new_expression') {
          const constructor = field(value, 'constructor') ?? value.namedChildren.find((child) => child.type === 'identifier' || child.type === 'member_expression')
          type = simpleTypeName(constructor ? text(constructor) : undefined)
        }
        const addsOwnSymbol = value?.type === 'arrow_function' || value?.type === 'function_expression' || value?.type === 'class_expression'
        if (!addsOwnSymbol && (value?.type === 'object' || exportedVariable)) {
          add(node, variableName, 'const', parentSymbol, exportedVariable)
        }
        const scope = scopeRangeFor(node, offset)
        if (type) pushVariable(variables, seenVariables, { name: variableName, type, ...(scope ? { scope_range: scope } : {}) })
      } else if (nameNode?.type === 'object_pattern') {
        const value = field(node, 'value')
        if (value) pendingDestructuring.push({ pattern: nameNode, value, declarator: node })
      }
    }

    for (const child of node.namedChildren) walk(child)
  }
  walk(root)
  destructuredVariables()

  for (const symbol of symbols) {
    if (!symbol.exported || symbol.parent) continue
    pushExport(exports, seenExports, { name: symbol.name, kind: 'symbol', imported: symbol.name })
  }
  // `import { X } from './a'; export { X }` is a re-export of the imported
  // binding, not a direct symbol definition in this module.
  for (const fact of exports) {
    if (fact.kind !== 'symbol' || !fact.imported) continue
    if (symbols.some((symbol) => symbol.name === fact.imported)) continue
    const binding = bindings.find((candidate) => candidate.local === fact.imported)
    if (!binding) continue
    fact.kind = 'reexport'
    fact.imported = binding.imported && binding.imported !== '*' ? binding.imported : fact.imported
    fact.module = binding.module
  }
  return { symbols, imports, calls, types, bindings, variables, exports, members, heritage }
}

function tsImportBindings(node: CodeSyntaxNode, moduleName: string): ImportBinding[] {
  const bindings: ImportBinding[] = []
  const add = (local: string, imported?: string) => { if (local) bindings.push({ local, ...(imported ? { imported } : {}), module: moduleName }) }
  for (const clause of directNamed(node, 'import_clause').flatMap((c) => c.namedChildren)) {
    if (clause.type === 'identifier') add(text(clause).trim(), 'default')
    if (clause.type === 'namespace_import') {
      const name = clause.namedChildren.find((child) => child.type === 'identifier')
      if (name) add(text(name).trim(), '*')
    }
    if (clause.type === 'named_imports') {
      for (const spec of clause.namedChildren) {
        if (spec.type !== 'import_specifier') continue
        const imported = field(spec, 'name') ?? spec.namedChildren[0]
        const alias = field(spec, 'alias')
        if (imported) add(alias ? text(alias).trim() : text(imported).trim(), text(imported).trim())
      }
    }
  }
  return bindings
}

function tsImportNames(node: CodeSyntaxNode): string[] {
  const names = new Set<string>()
  for (const clause of directNamed(node, 'import_clause').flatMap((c) => c.namedChildren)) {
    if (clause.type === 'identifier') names.add('default')
    if (clause.type === 'named_imports') {
      for (const spec of clause.namedChildren) {
        if (spec.type === 'import_specifier') {
          const name = field(spec, 'name') ?? spec.namedChildren[0]
          if (name) names.add(text(name).trim())
        }
      }
    }
    if (clause.type === 'namespace_import') {
      const name = clause.namedChildren.find((child) => child.type === 'identifier')
      if (name) names.add(text(name).trim())
    }
  }
  return [...names]
}

function tsExportNames(node: CodeSyntaxNode): string[] {
  const names = new Set<string>()
  for (const spec of descendants(node, ['export_specifier'])) {
    const name = field(spec, 'name') ?? spec.namedChildren[0]
    if (name) names.add(text(name).trim())
  }
  return [...names]
}

// ─── Python ──────────────────────────────────────────────────────────────────

function extractPython(root: CodeSyntaxNode, offset: number): ExtractResult {
  const symbols: CodeSymbol[] = []
  const imports: ImportEdge[] = []
  const calls: CodeCallReference[] = []
  const types: CodeTypeReference[] = []
  const bindings: ImportBinding[] = []
  const variables: LocalVariableType[] = []
  const members: CodeMember[] = []
  const heritage: CodeHeritage[] = []
  const seenSymbols = new Set<string>()
  const seenImports = new Set<string>()
  const seenCalls = new Set<string>()
  const seenTypes = new Set<string>()
  const seenBindings = new Set<string>()
  const seenVariables = new Set<string>()
  const seenMembers = new Set<string>()
  const seenHeritage = new Set<string>()

  const addTypeNames = (node: CodeSyntaxNode | null, relation?: 'extends') => {
    if (!node) return
    const found: Array<{ name: string; qualifier?: string }> = []
    const seen = new Set<string>()
    const remember = (name: string, qualifier?: string) => {
      const clean = name.trim()
      if (!clean || seen.has(`${qualifier ?? ''}.${clean}`)) return
      seen.add(`${qualifier ?? ''}.${clean}`)
      found.push({ name: clean, ...(qualifier ? { qualifier } : {}) })
    }
    const visit = (current: CodeSyntaxNode): void => {
      if (current.type === 'dotted_name') {
        const ids = descendants(current, ['identifier'])
        if (ids.length) remember(text(ids[ids.length - 1]), ids.slice(0, -1).map((id) => text(id).trim()).join('.'))
        return
      }
      if (current.type === 'attribute') {
        const attr = field(current, 'attribute') ?? current.namedChildren.find((child) => child.type === 'identifier')
        const object = field(current, 'object')
        if (attr) remember(text(attr), object ? text(object).trim() : undefined)
        return
      }
      if (current.type === 'identifier') { remember(text(current)); return }
      for (const child of current.namedChildren) visit(child)
    }
    visit(node)
    for (const item of found) {
      if (PYTHON_BUILTIN_TYPES.has(item.name)) continue
      pushType(types, seenTypes, { name: item.name, ...(item.qualifier ? { qualifier: item.qualifier } : {}), ...(relation ? { relation } : {}), char_range: rangeOf(node, offset) })
    }
  }

  const add = (node: CodeSyntaxNode, name: string | undefined, kind: CodeSymbol['kind'], parent?: string) => {
    if (!name) return
    pushSymbol(symbols, seenSymbols, { name, kind, char_range: rangeOf(node, offset), ...(parent ? { parent } : {}) })
  }

  const addPythonHeritage = (node: CodeSyntaxNode, ownerName: string, ownerRange: [number, number]): void => {
    const superclasses = field(node, 'superclasses') ?? node.namedChildren.find((child) => child.type === 'argument_list')
    if (!superclasses) return
    for (const part of text(superclasses).replace(/^\(|\)$/g, '').split(',')) {
      const cleaned = part.split('=')[0]?.trim()
      const parsed = splitTypeName(cleaned)
      if (!parsed || PYTHON_BUILTIN_TYPES.has(parsed.target)) continue
      pushHeritage(heritage, seenHeritage, {
        owner: ownerName, owner_kind: 'class', owner_range: ownerRange, kind: 'extends',
        target: parsed.target, ...(parsed.qualifier ? { qualifier: parsed.qualifier } : {}),
      })
    }
  }

  const addPythonParameterVariables = (ownerNode: CodeSyntaxNode): void => {
    const parameters = field(ownerNode, 'parameters')
    if (!parameters) return
    const scope = rangeOf(ownerNode, offset)
    for (const parameter of parameters.namedChildren) {
      if (parameter.type !== 'typed_parameter' && parameter.type !== 'typed_default_parameter') continue
      const nameNode = field(parameter, 'name') ?? field(parameter, 'pattern') ?? parameter.namedChildren.find((child) => child.type === 'identifier')
      const type = simpleTypeName(field(parameter, 'type')?.text)
      if (nameNode && type) {
        pushVariable(variables, seenVariables, { name: text(nameNode).trim(), type, scope_range: scope })
      }
    }
  }

  const walk = (node: CodeSyntaxNode): void => {
    if (node.type === 'decorated_definition') {
      // Include decorators in the symbol range, but let the inner definition determine the name.
      const inner = node.namedChildren.find((child) => child.type === 'function_definition' || child.type === 'class_definition')
      if (inner) {
        const className = nearestSymbolAncestor(node.parent, ['class_definition'])
        const nested = nearestAncestor(node.parent, ['function_definition'])
        const name = named(inner, 'name')
        if (inner.type === 'class_definition') add(node, name, 'class', className)
        else add(node, name, nested ? 'function' : className ? 'method' : 'function', nested ? named(nested, 'name') : className)
        for (const child of inner.namedChildren) walk(child)
        return
      }
    }
    if (node.type === 'function_definition') {
      const className = nearestSymbolAncestor(node.parent, ['class_definition'])
      const nested = nearestAncestor(node.parent, ['function_definition'])
      const name = named(node, 'name')
      const returnType = simpleTypeName(field(node, 'return_type')?.text)
      const symbolKind: CodeSymbol['kind'] = nested ? 'function' : className ? 'method' : 'function'
      pushSymbol(symbols, seenSymbols, {
        name: name ?? '', kind: symbolKind, char_range: rangeOf(node, offset),
        ...(nested ? { parent: named(nested, 'name') } : className ? { parent: className } : {}),
        ...(returnType ? { return_type: returnType } : {}),
      })
      addPythonParameterVariables(node)
      if (className && name && !nested) {
        const classNode = nearestAncestor(node.parent, ['class_definition'])
        pushMember(members, seenMembers, {
          owner: className, owner_kind: 'class',
          ...(classNode ? { owner_range: rangeOf(classNode, offset) } : {}),
          name, kind: 'method', symbol_name: name, symbol_kind: 'method', symbol_range: rangeOf(node, offset), char_range: rangeOf(node, offset),
          ...(returnType ? { return_type: returnType } : {}),
        })
      }
    } else if (node.type === 'class_definition') {
      const name = named(node, 'name')
      add(node, name, 'class', nearestSymbolAncestor(node.parent, ['class_definition']))
      const superclasses = field(node, 'superclasses') ?? node.namedChildren.find((child) => child.type === 'argument_list')
      addTypeNames(superclasses ?? null, 'extends')
      if (name) addPythonHeritage(node, name, rangeOf(node, offset))
    } else if (node.type === 'call') {
      const fn = field(node, 'function')
      if (fn) {
        let name: string
        let receiver: string | undefined
        let isMember = false
        if (fn.type === 'attribute') {
          isMember = true
          const attr = field(fn, 'attribute') ?? fn.namedChildren.find((child) => child.type === 'identifier')
          name = attr ? text(attr).trim() : lastSegment(text(fn))
          const object = field(fn, 'object')
          const objectText = object ? text(object).trim() : ''
          if (/^[A-Za-z_][\w]*(?:\(\))?(?:\.[A-Za-z_][\w]*(?:\(\))?)*$/.test(objectText)) receiver = objectText
        } else if (fn.type === 'identifier') name = text(fn).trim()
        else name = lastSegment(text(fn).replace(/\([\s\S]*$/, ''))
        if (name) pushCall(calls, seenCalls, { name, ...(receiver ? { receiver } : {}), ...(isMember ? { member: true } : {}), char_range: rangeOf(node, offset) })
      }
    } else if (node.type === 'type') {
      addTypeNames(node)
    } else if (node.type === 'assignment') {
      const left = field(node, 'left')
      if (left?.type === 'identifier') {
        let type = simpleTypeName(field(node, 'type')?.text)
        if (!type) {
          const right = field(node, 'right')
          const fn = right?.type === 'call' ? field(right, 'function') : null
          const full = fn && (fn.type === 'identifier' || fn.type === 'attribute') ? text(fn).trim() : ''
          if (full && /^[A-Z]/.test(lastSegment(full))) type = simpleTypeName(full)
        }
        if (type) {
          const scope = scopeRangeFor(node, offset)
          pushVariable(variables, seenVariables, { name: text(left).trim(), type, ...(scope ? { scope_range: scope } : {}) })
        }
      }
    } else if (node.type === 'import_statement') {
      for (const part of text(node).replace(/^import\s+/, '').split(',')) {
        const raw = part.trim()
        const [modulePart, alias] = raw.split(/\s+as\s+/)
        const moduleName = modulePart?.trim()
        if (moduleName) {
          pushImport(imports, seenImports, { module: moduleName, names: [], char_range: rangeOf(node, offset), kind: 'import' })
          pushBinding(bindings, seenBindings, { local: alias?.trim() || moduleName.split('.')[0], imported: '*', module: moduleName, syntax: 'import' })
        }
      }
    } else if (node.type === 'import_from_statement') {
      const moduleNode = field(node, 'module_name')
      const moduleName = moduleNode ? text(moduleNode).trim() : ''
      if (moduleName) {
        pushImport(imports, seenImports, { module: moduleName, names: pythonImportNames(node), char_range: rangeOf(node, offset), kind: 'import' })
        for (const binding of pythonImportBindings(node, moduleName)) pushBinding(bindings, seenBindings, binding)
      }
    }
    for (const child of node.namedChildren) walk(child)
  }
  walk(root)
  return { symbols, imports, calls, types, bindings, variables, members, heritage }
}

function pythonImportBindings(node: CodeSyntaxNode, moduleName: string): ImportBinding[] {
  const match = /\bimport\s+([\s\S]+)$/.exec(text(node))
  if (!match) return []
  const bindings: ImportBinding[] = []
  for (const part of match[1].replace(/[()]/g, '').split(',')) {
    const raw = part.trim()
    if (!raw) continue
    const [importedPart, alias] = raw.split(/\s+as\s+/)
    const imported = importedPart?.trim()
    if (!imported) continue
    bindings.push({ local: alias?.trim() || (imported === '*' ? '*' : imported), imported: imported === '*' ? '*' : imported, module: moduleName, syntax: 'import' })
  }
  return bindings
}

const PYTHON_BUILTIN_TYPES = new Set(['str', 'int', 'float', 'bool', 'bytes', 'bytearray', 'complex', 'list', 'dict', 'set', 'tuple', 'frozenset', 'object', 'type', 'None', 'Any', 'Optional', 'List', 'Dict', 'Set', 'Tuple', 'Union', 'Sequence', 'Mapping', 'Iterable', 'Callable'])

function pythonImportNames(node: CodeSyntaxNode): string[] {
  const raw = text(node)
  const match = /\bimport\s+([\s\S]+)$/.exec(raw)
  if (!match) return []
  return match[1].split(',')
    .map((part) => part.trim().split(/\s+as\s+/)[0]?.replace(/[()]/g, '').trim())
    .filter((name): name is string => Boolean(name))
}

// ─── Elixir ──────────────────────────────────────────────────────────────────

const ELIXIR_DEFS: Record<string, CodeSymbol['kind']> = {
  def: 'function', defp: 'function', defmacro: 'macro', defmacrop: 'macro',
}

function extractElixir(root: CodeSyntaxNode, offset: number): ExtractResult {
  const symbols: CodeSymbol[] = []
  const imports: ImportEdge[] = []
  const calls: CodeCallReference[] = []
  const types: CodeTypeReference[] = []
  const bindings: ImportBinding[] = []
  const variables: LocalVariableType[] = []
  const seenSymbols = new Set<string>()
  const seenImports = new Set<string>()
  const seenCalls = new Set<string>()
  const seenTypes = new Set<string>()
  const seenBindings = new Set<string>()
  const seenVariables = new Set<string>()
  const skipCalls = new Set(['def', 'defp', 'defmacro', 'defmacrop', 'defmodule', 'alias', 'import', 'use', 'require', 'type', 'typep', 'opaque', 'spec', 'callback', 'doc', 'moduledoc'])
  const inTypeContext = (node: CodeSyntaxNode): boolean => {
    let current = node.parent
    while (current) {
      if (current.type === 'call') {
        const targetNode = field(current, 'target')
        const name = targetNode ? text(targetNode).trim() : ''
        if (['type', 'typep', 'opaque', 'spec', 'callback'].includes(name)) return true
        if (['def', 'defp', 'defmacro', 'defmacrop', 'defmodule'].includes(name)) return false
      }
      current = current.parent
    }
    return false
  }
  const isDefinitionHead = (node: CodeSyntaxNode): boolean => {
    const parent = node.parent
    if (parent?.type !== 'arguments') return false
    const call = parent.parent
    if (call?.type !== 'call') return false
    const targetNode = field(call, 'target')
    const name = targetNode ? text(targetNode).trim() : ''
    const first = parent.namedChildren[0]
    return ['def', 'defp', 'defmacro', 'defmacrop'].includes(name) && Boolean(first && first.startIndex === node.startIndex && first.endIndex === node.endIndex)
  }

  const isAttributeHead = (node: CodeSyntaxNode): boolean => {
    const parent = node.parent
    if (parent?.type !== 'arguments') return false
    const call = parent.parent
    if (call?.type !== 'call') return false
    const targetNode = field(call, 'target')
    const name = targetNode ? text(targetNode).trim() : ''
    const first = parent.namedChildren[0]
    return ['spec', 'callback'].includes(name) && Boolean(first && first.startIndex === node.startIndex && first.endIndex === node.endIndex)
  }

  const walk = (node: CodeSyntaxNode, parentModule?: string): void => {
    if (node.type === 'call') {
      const target = field(node, 'target')
      const name = target ? text(target).trim() : ''
      const args = field(node, 'arguments') ?? node.namedChildren.find((child) => child.type === 'arguments')
      const firstArg = args?.namedChildren[0]
      const firstArgText = firstArg
        ? (firstArg.type === 'call' ? text(field(firstArg, 'target') ?? firstArg).trim() : text(firstArg).trim())
        : ''
      if (name === 'defmodule' && firstArgText) {
        pushSymbol(symbols, seenSymbols, { name: firstArgText, kind: 'module', char_range: rangeOf(node, offset), ...(parentModule ? { parent: parentModule } : {}) })
        for (const child of node.namedChildren) walk(child, firstArgText)
        return
      }
      if (ELIXIR_DEFS[name] && firstArgText) {
        pushSymbol(symbols, seenSymbols, { name: firstArgText, kind: ELIXIR_DEFS[name], char_range: rangeOf(node, offset), ...(parentModule ? { parent: parentModule } : {}) })
      }
      if (['alias', 'import', 'use', 'require'].includes(name) && firstArgText) {
        pushImport(imports, seenImports, { module: firstArgText, names: [], char_range: rangeOf(node, offset), kind: name === 'alias' ? 'alias' : 'import' })
        const raw = text(node)
        const moduleMatch = /^(?:alias|import|use|require)\s+([A-Za-z0-9_.]+)/.exec(raw)
        const moduleName = moduleMatch?.[1] ?? firstArgText
        const aliasMatch = /\bas:\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(raw)
        if (name === 'alias') {
          pushBinding(bindings, seenBindings, { local: aliasMatch?.[1] ?? moduleName.split('.').pop() ?? moduleName, imported: '*', module: moduleName, syntax: 'alias' })
        } else if (name === 'import' || name === 'use') {
          pushBinding(bindings, seenBindings, { local: '*', imported: '*', module: moduleName, syntax: name })
        }
      }
      if (['type', 'typep', 'opaque'].includes(name) && args) {
        const typeName = args.descendantsOfType(['identifier'])[0]
        if (typeName) pushSymbol(symbols, seenSymbols, { name: text(typeName).trim(), kind: 'type', char_range: rangeOf(node, offset), ...(parentModule ? { parent: parentModule } : {}) })
      }
      const targetText = target ? text(target).trim() : ''
      const segment = targetText.split('.').pop()?.replace(/\([\s\S]*$/, '').trim() ?? ''
      if (segment && !skipCalls.has(segment) && !isDefinitionHead(node) && !isAttributeHead(node)) {
        const receiverText = targetText.includes('.') ? targetText.slice(0, targetText.lastIndexOf('.')).trim() : undefined
        if (inTypeContext(node)) {
          pushType(types, seenTypes, { name: segment, ...(receiverText ? { qualifier: receiverText } : {}), char_range: rangeOf(node, offset) })
        } else {
          pushCall(calls, seenCalls, { name: segment, ...(receiverText ? { receiver: receiverText } : {}), char_range: rangeOf(node, offset) })
        }
      }
    } else if (node.type === 'binary_operator') {
      const left = field(node, 'left')
      const right = field(node, 'right')
      if (left?.type === 'identifier' && right) {
        const raw = text(right).trim()
        let type: string | undefined
        if (raw.startsWith('%')) type = /^%([A-Za-z0-9_.]+)/.exec(raw)?.[1]
        else if (right.type === 'call') {
          const target = field(right, 'target')
          const targetText = target ? text(target).trim() : ''
          const parts = targetText.split('.')
          if (parts.length > 1 && ['new', 'build', 'start_link', 'create'].includes(parts[parts.length - 1])) type = parts.slice(0, -1).join('.')
        }
        if (type) pushVariable(variables, seenVariables, { name: text(left).trim(), type: type.replace(/()$/, '') })
      }
    }
    for (const child of node.namedChildren) walk(child, parentModule)
  }
  walk(root)
  return { symbols, imports, calls, types, bindings, variables }
}

// ─── Rust ────────────────────────────────────────────────────────────────────

function extractRust(root: CodeSyntaxNode, offset: number): ExtractResult {
  const symbols: CodeSymbol[] = []
  const imports: ImportEdge[] = []
  const calls: CodeCallReference[] = []
  const types: CodeTypeReference[] = []
  const bindings: ImportBinding[] = []
  const variables: LocalVariableType[] = []
  const members: CodeMember[] = []
  const seenSymbols = new Set<string>()
  const seenImports = new Set<string>()
  const seenCalls = new Set<string>()
  const seenTypes = new Set<string>()
  const seenBindings = new Set<string>()
  const seenVariables = new Set<string>()

  const containerParent = (node: CodeSyntaxNode): string | undefined => {
    const impl = nearestAncestor(node.parent, ['impl_item'])
    if (impl) return field(impl, 'type')?.text?.trim() ?? named(impl, 'type')
    const trait = nearestAncestor(node.parent, ['trait_item'])
    if (trait) return named(trait, 'name')
    const mod = nearestAncestor(node.parent, ['mod_item'])
    return mod ? named(mod, 'name') : undefined
  }

  const add = (node: CodeSyntaxNode, name: string | undefined, kind: CodeSymbol['kind'], parent?: string) => {
    if (!name) return
    pushSymbol(symbols, seenSymbols, { name, kind, char_range: rangeOf(node, offset), ...(parent ? { parent } : {}) })
  }

  const seenMembers = new Set<string>()
  const returnTypeOf = (node: CodeSyntaxNode): string | undefined => simpleTypeName(field(node, 'return_type')?.text)
  const walk = (node: CodeSyntaxNode): void => {
    if (node.type === 'function_item') {
      const owner = containerParent(node)
      const method = Boolean(nearestAncestor(node.parent, ['impl_item', 'trait_item']))
      const name = named(node, 'name')
      let returnType = returnTypeOf(node)
      if ((returnType === 'Self' || returnType === 'self') && owner) returnType = owner
      pushSymbol(symbols, seenSymbols, {
        name: name ?? '', kind: method ? 'method' : 'function', char_range: rangeOf(node, offset),
        ...(owner ? { parent: owner } : {}),
        ...(returnType ? { return_type: returnType } : {}),
      })
      if (method && owner && name) {
        const implNode = nearestAncestor(node.parent, ['impl_item', 'trait_item'])
        const parameters = field(node, 'parameters')
        const hasSelf = Boolean(parameters && /\bself\b|&\s*self|&\s*mut\s+self/.test(text(parameters)))
        pushMember(members, seenMembers, {
          owner,
          ...(implNode ? { owner_range: rangeOf(implNode, offset) } : {}),
          name, kind: 'method', ...(hasSelf ? {} : { static: true }),
          ...(returnType ? { return_type: returnType, value_type: returnType } : {}),
          symbol_name: name, symbol_kind: 'method', symbol_range: rangeOf(node, offset), char_range: rangeOf(node, offset),
        })
      }
    } else if (node.type === 'struct_item') {
      const structName = named(node, 'name')
      add(node, structName, 'struct')
      if (structName) {
        for (const fieldNode of descendants(node, ['field_declaration'])) {
          const fieldName = field(fieldNode, 'name') ?? fieldNode.namedChildren.find((child) => child.type === 'field_identifier')
          const type = simpleTypeName(field(fieldNode, 'type')?.text)
          pushMember(members, seenMembers, {
            owner: structName, owner_kind: 'struct', owner_range: rangeOf(node, offset),
            name: fieldName ? text(fieldName).trim() : '', kind: 'property',
            ...(type ? { value_type: type } : {}), char_range: rangeOf(fieldNode, offset),
          })
        }
      }
    }
    else if (node.type === 'enum_item') add(node, named(node, 'name'), 'enum')
    else if (node.type === 'trait_item') add(node, named(node, 'name'), 'interface')
    else if (node.type === 'type_item') add(node, named(node, 'name'), 'type')
    else if (node.type === 'mod_item') add(node, named(node, 'name'), 'module', nearestSymbolAncestor(node.parent, ['mod_item']))
    else if (node.type === 'const_item' || node.type === 'static_item') add(node, named(node, 'name'), 'const')
    else if (node.type === 'call_expression') {
      const fn = field(node, 'function')
      if (fn) {
        let name: string
        let receiver: string | undefined
        if (fn.type === 'field_expression') {
          const fieldNode = field(fn, 'field') ?? fn.namedChildren.find((child) => child.type === 'field_identifier')
          name = fieldNode ? text(fieldNode).trim() : lastSegment(text(fn))
          const value = field(fn, 'value')
          const valueText = value ? text(value).trim() : ''
          if (/^[A-Za-z_][\w]*(?:::[A-Za-z_][\w]*(?:\(\))?)*(?:\(\))?$/.test(valueText)) receiver = valueText
        } else if (fn.type === 'scoped_identifier') {
          name = named(fn, 'name') ?? lastSegment(text(fn))
          const path = field(fn, 'path')
          if (path) receiver = text(path).trim()
        } else name = text(fn).trim().split('::').pop()?.trim() ?? ''
        if (name) pushCall(calls, seenCalls, { name, ...(receiver ? { receiver } : {}), char_range: rangeOf(node, offset) })
      }
    }
    else if (node.type === 'type_identifier') {
      const parent = node.parent
      const declaration = parent && ['struct_item', 'enum_item', 'trait_item', 'type_item', 'union_item'].includes(parent.type) ? field(parent, 'name') : null
      const isDeclarationName = Boolean(declaration && declaration.startIndex === node.startIndex && declaration.endIndex === node.endIndex)
      if (!isDeclarationName) {
        let relation: 'implements' | undefined
        const traitNode = parent?.type === 'impl_item' ? field(parent, 'trait') : null
        if (traitNode && traitNode.startIndex === node.startIndex && traitNode.endIndex === node.endIndex) relation = 'implements'
        const scopedParent = nearestAncestor(node.parent, ['scoped_type_identifier'])
        const scopedText = scopedParent ? text(scopedParent).trim() : ''
        const qualifier = scopedText.endsWith(`::${text(node).trim()}`) ? scopedText.slice(0, -text(node).trim().length - 2) : undefined
        pushType(types, seenTypes, { name: text(node).trim(), ...(qualifier ? { qualifier } : {}), ...(relation ? { relation } : {}), char_range: rangeOf(node, offset) })
      }
    }
    else if (node.type === 'let_declaration') {
      const pattern = field(node, 'pattern')
      if (pattern?.type === 'identifier') {
        let type = simpleTypeName(field(node, 'type')?.text)
        if (!type) {
          const value = field(node, 'value')
          const fn = value?.type === 'call_expression' ? field(value, 'function') : null
          const full = fn && (fn.type === 'scoped_identifier' || fn.type === 'identifier') ? text(fn).trim() : ''
          const parts = full.split('::').filter(Boolean)
          if (parts.length > 1 && parts[parts.length - 1] === 'new') type = simpleTypeName(parts.slice(0, -1).join('::'))
        }
        if (type) pushVariable(variables, seenVariables, { name: text(pattern).trim(), type })
      }
    }
    else if (node.type === 'use_declaration') {
      const raw = text(node).replace(/^use\s+/, '').replace(/;\s*$/, '').trim()
      if (raw) {
        const brace = /^(.+?)::\{([^}]+)\}$/.exec(raw)
        const moduleName = brace ? brace[1].trim() : raw
        const names = brace ? brace[2].split(',').map((part) => part.trim().split(/\s+as\s+/)[0].trim()).filter(Boolean) : [raw.split('::').pop() ?? raw]
        pushImport(imports, seenImports, { module: moduleName, names, char_range: rangeOf(node, offset), kind: 'use' })
        if (brace) {
          for (const part of brace[2].split(',')) {
            const [importedPart, alias] = part.trim().split(/\s+as\s+/)
            const imported = importedPart?.trim()
            if (!imported) continue
            pushBinding(bindings, seenBindings, { local: alias?.trim() || (imported === '*' ? '*' : imported), ...(imported !== '*' ? { imported } : {}), module: moduleName, syntax: 'use' })
          }
        } else {
          const [pathPart, alias] = raw.split(/\s+as\s+/)
          const segments = (pathPart ?? raw).split('::').filter(Boolean)
          const last = segments[segments.length - 1] ?? ''
          if (last) pushBinding(bindings, seenBindings, { local: alias?.trim() || (last === '*' ? '*' : last), ...(alias ? { imported: last } : {}), module: pathPart ?? raw, syntax: 'use' })
        }
      }
    }
    for (const child of node.namedChildren) walk(child)
  }
  walk(root)
  return { symbols, imports, calls, types, bindings, variables, members }
}

// ─── Bash ────────────────────────────────────────────────────────────────────

function extractBash(root: CodeSyntaxNode, offset: number): ExtractResult {
  const symbols: CodeSymbol[] = []
  const imports: ImportEdge[] = []
  const calls: CodeCallReference[] = []
  const types: CodeTypeReference[] = []
  const bindings: ImportBinding[] = []
  const seenSymbols = new Set<string>()
  const seenImports = new Set<string>()
  const seenCalls = new Set<string>()
  const seenTypes = new Set<string>()
  const seenBindings = new Set<string>()

  const parentFunction = (node: CodeSyntaxNode): string | undefined => nearestSymbolAncestor(node.parent, ['function_definition'])

  const walk = (node: CodeSyntaxNode): void => {
    if (node.type === 'function_definition') {
      const name = named(node, 'name')
      if (name) pushSymbol(symbols, seenSymbols, { name, kind: 'function', char_range: rangeOf(node, offset), ...(parentFunction(node) ? { parent: parentFunction(node) } : {}) })
    } else if (node.type === 'variable_assignment') {
      const name = named(node, 'name')
      if (name) pushSymbol(symbols, seenSymbols, { name, kind: 'const', char_range: rangeOf(node, offset), ...(parentFunction(node) ? { parent: parentFunction(node) } : {}) })
    } else if (node.type === 'command') {
      const commandName = named(node, 'name')
      if (commandName === 'source' || commandName === '.') {
        const argument = node.childForFieldName('argument') ?? node.namedChildren.find((child) => child.type === 'word' || child.type === 'string' || child.type === 'concatenation')
        const target = argument ? text(argument).replace(/^['"]|['"]$/g, '').trim() : ''
        if (target) {
          pushImport(imports, seenImports, { module: target, names: [], char_range: rangeOf(node, offset), kind: 'source' })
          pushBinding(bindings, seenBindings, { local: '*', imported: '*', module: target, syntax: 'source' })
        }
      } else if (commandName && !BASH_BUILTINS.has(commandName)) {
        pushCall(calls, seenCalls, { name: commandName, char_range: rangeOf(node, offset) })
      }
    }
    for (const child of node.namedChildren) walk(child)
  }
  walk(root)
  return { symbols, imports, calls, types, bindings, variables: [] }
}

const BASH_BUILTINS = new Set(['source', '.', 'echo', 'printf', 'cd', 'export', 'local', 'readonly', 'declare', 'typeset', 'unset', 'set', 'shift', 'test', '[', '[[', 'true', 'false', 'exit', 'return', 'read', 'eval', 'exec', 'command', 'builtin', 'trap', 'alias', 'unalias', 'umask', 'wait', 'kill', 'jobs', 'bg', 'fg', 'pwd', 'for', 'while', 'if', 'then', 'else', 'elif', 'fi', 'case', 'esac', 'do', 'done', 'function'])
