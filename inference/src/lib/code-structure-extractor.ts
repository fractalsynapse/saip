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

/** Result of code structure extraction. */
export interface CodeStructureResult {
  /** Extracted symbols. */
  symbols: CodeSymbol[]
  /** Import edges. */
  imports: ImportEdge[]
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

export function extractCodeStructure(source: string, ext: string): CodeStructureResult {
  const language = languageForExtension(ext)
  if (!language) return { symbols: [], imports: [], parser: 'none', language: 'unknown' }

  const { source: body, offset } = stripLanguageMarker(source)
  const tree = parseCode(language, body)
  const root = tree.rootNode
  let result: ExtractResult
  if (TS_LANGS.has(language)) result = extractTypeScript(root, offset)
  else if (language === 'python') result = extractPython(root, offset)
  else if (language === 'elixir') result = extractElixir(root, offset)
  else if (language === 'rust') result = extractRust(root, offset)
  else result = extractBash(root, offset)

  const errorNodes = countErrorNodes(root)
  const diagnostics = { has_error: root.hasError || errorNodes > 0, error_nodes: errorNodes }
  // Callers may retain the tree briefly; free the WASM allocation after extraction.
  ;(tree as unknown as { delete?: () => void }).delete?.()

  const name = language === 'tsx' ? 'typescript' : language
  return {
    symbols: result.symbols.sort((a, b) => a.char_range[0] - b.char_range[0] || a.name.localeCompare(b.name)),
    imports: result.imports,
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
  const seenSymbols = new Set<string>()
  const seenImports = new Set<string>()

  const symbolParentFor = (node: CodeSyntaxNode): string | undefined =>
    nearestSymbolAncestor(node.parent, ['class_declaration', 'class', 'class_expression', 'function_declaration', 'function_expression', 'arrow_function'])

  const add = (node: CodeSyntaxNode, name: string | undefined, kind: CodeSymbol['kind'], parent?: string, exported = false) => {
    if (!name) return
    pushSymbol(symbols, seenSymbols, { name, kind, char_range: rangeOf(node, offset), ...(parent ? { parent } : {}), ...(exported ? { exported } : {}) })
  }

  const walk = (node: CodeSyntaxNode): void => {
    const parentSymbol = symbolParentFor(node)
    const isExported = node.parent?.type === 'export_statement'

    if (node.type === 'function_declaration' || node.type === 'generator_function_declaration') {
      add(node, named(node, 'name'), 'function', parentSymbol, isExported)
    } else if (node.type === 'arrow_function' || node.type === 'function_expression') {
      const declarator = nearestAncestor(node.parent, ['variable_declarator'])
      const nameNode = declarator ? field(declarator, 'name') : undefined
      if (declarator && nameNode) add(declarator, text(nameNode).trim(), 'function', parentSymbol, declarator.parent?.parent?.type === 'export_statement')
    } else if (node.type === 'class_declaration' || node.type === 'class_expression') {
      const declarator = node.type === 'class_expression' ? nearestAncestor(node.parent, ['variable_declarator']) : undefined
      const name = named(node, 'name') ?? (declarator ? field(declarator, 'name')?.text?.trim() : undefined)
      add(node, name, 'class', parentSymbol, isExported)
    } else if (node.type === 'method_definition') {
      const className = nearestSymbolAncestor(node.parent, ['class_declaration', 'class', 'class_expression'])
      add(node, named(node, 'name'), 'method', className)
    } else if (node.type === 'interface_declaration') {
      add(node, named(node, 'name'), 'interface', undefined, isExported)
    } else if (node.type === 'type_alias_declaration') {
      add(node, named(node, 'name'), 'type', undefined, isExported)
    } else if (node.type === 'enum_declaration') {
      add(node, named(node, 'name'), 'enum', undefined, isExported)
    } else if (node.type === 'import_statement') {
      const source = field(node, 'source')
      const moduleName = source ? text(source).replace(/^['"]|['"]$/g, '') : ''
      if (moduleName) pushImport(imports, seenImports, { module: moduleName, names: tsImportNames(node), char_range: rangeOf(node, offset), kind: 'import' })
    } else if (node.type === 'export_statement') {
      const source = field(node, 'source')
      const moduleName = source ? text(source).replace(/^['"]|['"]$/g, '') : ''
      if (moduleName) pushImport(imports, seenImports, { module: moduleName, names: tsExportNames(node), char_range: rangeOf(node, offset), kind: 'export' })
    } else if (node.type === 'call_expression') {
      const fn = field(node, 'function')
      const args = field(node, 'arguments')
      if (fn && text(fn).trim() === 'require' && args) {
        const stringNode = args.namedChildren.find((child) => child.type === 'string')
        if (stringNode) pushImport(imports, seenImports, { module: text(stringNode).replace(/^['"]|['"]$/g, ''), names: [], char_range: rangeOf(node, offset), kind: 'require' })
      }
    }

    for (const child of node.namedChildren) walk(child)
  }
  walk(root)

  return { symbols, imports }
}

function tsImportNames(node: CodeSyntaxNode): string[] {
  const names = new Set<string>()
  for (const clause of directNamed(node, 'import_clause').flatMap((c) => c.namedChildren)) {
    if (clause.type === 'identifier') names.add(text(clause).trim())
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
  const seenSymbols = new Set<string>()
  const seenImports = new Set<string>()

  const add = (node: CodeSyntaxNode, name: string | undefined, kind: CodeSymbol['kind'], parent?: string) => {
    if (!name) return
    pushSymbol(symbols, seenSymbols, { name, kind, char_range: rangeOf(node, offset), ...(parent ? { parent } : {}) })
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
      add(node, named(node, 'name'), nested ? 'function' : className ? 'method' : 'function', nested ? named(nested, 'name') : className)
    } else if (node.type === 'class_definition') {
      add(node, named(node, 'name'), 'class', nearestSymbolAncestor(node.parent, ['class_definition']))
    } else if (node.type === 'import_statement') {
      for (const part of text(node).replace(/^import\s+/, '').split(',')) {
        const name = part.trim().split(/\s+as\s+/)[0]?.trim()
        if (name) pushImport(imports, seenImports, { module: name, names: [], char_range: rangeOf(node, offset), kind: 'import' })
      }
    } else if (node.type === 'import_from_statement') {
      const moduleNode = field(node, 'module_name')
      const moduleName = moduleNode ? text(moduleNode).trim() : ''
      if (moduleName) pushImport(imports, seenImports, { module: moduleName, names: pythonImportNames(node), char_range: rangeOf(node, offset), kind: 'import' })
    }
    for (const child of node.namedChildren) walk(child)
  }
  walk(root)
  return { symbols, imports }
}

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
  const seenSymbols = new Set<string>()
  const seenImports = new Set<string>()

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
      }
    }
    for (const child of node.namedChildren) walk(child, parentModule)
  }
  walk(root)
  return { symbols, imports }
}

// ─── Rust ────────────────────────────────────────────────────────────────────

function extractRust(root: CodeSyntaxNode, offset: number): ExtractResult {
  const symbols: CodeSymbol[] = []
  const imports: ImportEdge[] = []
  const seenSymbols = new Set<string>()
  const seenImports = new Set<string>()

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

  const walk = (node: CodeSyntaxNode): void => {
    if (node.type === 'function_item') {
      add(node, named(node, 'name'), nearestAncestor(node.parent, ['impl_item', 'trait_item']) ? 'method' : 'function', containerParent(node))
    } else if (node.type === 'struct_item') add(node, named(node, 'name'), 'struct')
    else if (node.type === 'enum_item') add(node, named(node, 'name'), 'enum')
    else if (node.type === 'trait_item') add(node, named(node, 'name'), 'interface')
    else if (node.type === 'type_item') add(node, named(node, 'name'), 'type')
    else if (node.type === 'mod_item') add(node, named(node, 'name'), 'module', nearestSymbolAncestor(node.parent, ['mod_item']))
    else if (node.type === 'const_item' || node.type === 'static_item') add(node, named(node, 'name'), 'const')
    else if (node.type === 'use_declaration') {
      const raw = text(node).replace(/^use\s+/, '').replace(/;\s*$/, '').trim()
      if (raw) {
        const brace = /^(.+?)::\{([^}]+)\}$/.exec(raw)
        const moduleName = brace ? brace[1].trim() : raw
        const names = brace ? brace[2].split(',').map((part) => part.trim().split(/\s+as\s+/)[0].trim()).filter(Boolean) : [raw.split('::').pop() ?? raw]
        pushImport(imports, seenImports, { module: moduleName, names, char_range: rangeOf(node, offset), kind: 'use' })
      }
    }
    for (const child of node.namedChildren) walk(child)
  }
  walk(root)
  return { symbols, imports }
}

// ─── Bash ────────────────────────────────────────────────────────────────────

function extractBash(root: CodeSyntaxNode, offset: number): ExtractResult {
  const symbols: CodeSymbol[] = []
  const imports: ImportEdge[] = []
  const seenSymbols = new Set<string>()
  const seenImports = new Set<string>()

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
        if (target) pushImport(imports, seenImports, { module: target, names: [], char_range: rangeOf(node, offset), kind: 'source' })
      }
    }
    for (const child of node.namedChildren) walk(child)
  }
  walk(root)
  return { symbols, imports }
}
