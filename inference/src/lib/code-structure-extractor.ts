/**
 * Code structure extractor (#376 Phase 4a).
 *
 * Extracts symbols (functions, classes, methods, interfaces, types, structs)
 * and import edges from source code. Currently uses regex-based heuristics;
 * tree-sitter WASM will replace this when the dependency can be added.
 *
 * The manifest records `parser: 'heuristic'` so stale results are detectable.
 * When tree-sitter is available, this module will switch to `parser: 'tree-sitter'`
 * without changing the output interface.
 */

/** A symbol extracted from source code. */
export interface CodeSymbol {
  /** Symbol name (function name, class name, etc.). */
  name: string
  /** Symbol kind. */
  kind: 'function' | 'class' | 'method' | 'interface' | 'type' | 'struct' | 'enum' | 'const'
  /** Character range [start, end) within the source. */
  char_range: [number, number]
  /** Parent symbol name (e.g., class name for methods). Undefined for top-level symbols. */
  parent?: string
}

/** An import/dependency edge. */
export interface ImportEdge {
  /** Module specifier (e.g., 'node:fs', './types', 'express'). */
  module: string
  /** Imported names (e.g., ['readFile'] or ['default']). Empty for side-effect imports. */
  names: string[]
  /** Character range in the processed text, used for graph/reference links. */
  char_range?: [number, number]
}

/** Result of code structure extraction. */
export interface CodeStructureResult {
  /** Extracted symbols. */
  symbols: CodeSymbol[]
  /** Import edges. */
  imports: ImportEdge[]
  /** Parser type used: 'heuristic' for regex, 'tree-sitter' for AST, 'none' for unsupported. */
  parser: 'heuristic' | 'tree-sitter' | 'none'
  /** Detected language. */
  language: string
}

const LANG_MAP: Record<string, string> = {
  '.ts': 'typescript', '.tsx': 'typescript', '.mts': 'typescript', '.cts': 'typescript',
  '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
  '.astro': 'javascript', '.py': 'python', '.rs': 'rust', '.go': 'go', '.java': 'java', '.rb': 'ruby',
  '.c': 'c', '.cpp': 'cpp', '.h': 'c',
}

/**
 * Extract code structure using regex heuristics.
 * This is the initial implementation; tree-sitter will replace it.
 */
export function extractCodeStructure(code: string, ext: string): CodeStructureResult {
  const language = LANG_MAP[ext.toLowerCase()]
  if (!language) {
    return { symbols: [], imports: [], parser: 'none', language: 'unknown' }
  }

  const symbols: CodeSymbol[] = []
  const imports: ImportEdge[] = []

  if (language === 'typescript' || language === 'javascript') {
    extractTypeScriptSymbols(code, symbols)
    extractTypeScriptImports(code, imports)
  } else if (language === 'python') {
    extractPythonSymbols(code, symbols)
    extractPythonImports(code, imports)
  } else if (language === 'rust') {
    extractRustSymbols(code, symbols)
    extractRustImports(code, imports)
  }

  return { symbols, imports, parser: 'heuristic', language }
}

// ─── TypeScript / JavaScript ──────────────────────────────────────────────────

function extractTypeScriptSymbols(code: string, symbols: CodeSymbol[]): void {
  // Functions: export function name(...) or function name(...) or async function name(...)
  const fnRegex = /(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*\(/g
  let m: RegExpExecArray | null
  while ((m = fnRegex.exec(code)) !== null) {
    symbols.push({ name: m[1], kind: 'function', char_range: [m.index, findBlockEnd(code, m.index)] })
  }

  // Arrow functions assigned to const/let/var: const name = (...) =>
  const arrowRegex = /(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[^=])\s*=>/g
  while ((m = arrowRegex.exec(code)) !== null) {
    symbols.push({ name: m[1], kind: 'function', char_range: [m.index, findBlockEnd(code, m.index)] })
  }

  // Classes
  const classRegex = /(?:export\s+)?(?:abstract\s+)?class\s+(\w+)/g
  while ((m = classRegex.exec(code)) !== null) {
    const className = m[1]
    const classEnd = findBlockEnd(code, m.index)
    symbols.push({ name: className, kind: 'class', char_range: [m.index, classEnd] })

    // Methods inside the class body
    const classBody = code.slice(m.index, classEnd)
    const methodRegex = /(?:async\s+)?(\w+)\s*\([^)]*\)\s*(?::\s*\w+(?:<[^>]+>)?)?\s*\{/g
    let mm: RegExpExecArray | null
    while ((mm = methodRegex.exec(classBody)) !== null) {
      const methodName = mm[1]
      if (methodName !== 'if' && methodName !== 'for' && methodName !== 'while' && methodName !== 'switch') {
        symbols.push({
          name: methodName, kind: 'method',
          char_range: [m.index + mm.index, m.index + findBlockEnd(classBody, mm.index)],
          parent: className,
        })
      }
    }
  }

  // Interfaces
  const ifaceRegex = /(?:export\s+)?interface\s+(\w+)/g
  while ((m = ifaceRegex.exec(code)) !== null) {
    symbols.push({ name: m[1], kind: 'interface', char_range: [m.index, findBlockEnd(code, m.index)] })
  }

  // Type aliases
  const typeRegex = /(?:export\s+)?type\s+(\w+)\s*=/g
  while ((m = typeRegex.exec(code)) !== null) {
    symbols.push({ name: m[1], kind: 'type', char_range: [m.index, findLineEnd(code, m.index)] })
  }
}

function extractTypeScriptImports(code: string, imports: ImportEdge[]): void {
  // import { a, b } from 'module'
  const namedRegex = /import\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]/g
  let m: RegExpExecArray | null
  while ((m = namedRegex.exec(code)) !== null) {
    const names = m[1].split(',').map((n) => n.trim().split(/\s+as\s+/)[0].trim()).filter(Boolean)
    imports.push({ module: m[2], names, char_range: [m.index, m.index + m[0].length] })
  }

  // import name from 'module'
  const defaultRegex = /import\s+(\w+)\s+from\s+['"]([^'"]+)['"]/g
  while ((m = defaultRegex.exec(code)) !== null) {
    imports.push({ module: m[2], names: [m[1]], char_range: [m.index, m.index + m[0].length] })
  }

  // import type { X } from 'module'
  const typeRegex = /import\s+type\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]/g
  while ((m = typeRegex.exec(code)) !== null) {
    const names = m[1].split(',').map((n) => n.trim()).filter(Boolean)
    imports.push({ module: m[2], names, char_range: [m.index, m.index + m[0].length] })
  }
}

// ─── Python ───────────────────────────────────────────────────────────────────

function extractPythonSymbols(code: string, symbols: CodeSymbol[]): void {
  // Top-level functions
  const fnRegex = /^def\s+(\w+)\s*\(/gm
  let m: RegExpExecArray | null
  while ((m = fnRegex.exec(code)) !== null) {
    symbols.push({ name: m[1], kind: 'function', char_range: [m.index, findPythonBlockEnd(code, m.index)] })
  }

  // Classes
  const classRegex = /^class\s+(\w+)/gm
  while ((m = classRegex.exec(code)) !== null) {
    const className = m[1]
    const classEnd = findPythonBlockEnd(code, m.index)
    symbols.push({ name: className, kind: 'class', char_range: [m.index, classEnd] })

    // Methods (indented def inside class)
    const classBody = code.slice(m.index, classEnd)
    const methodRegex = /^\s+def\s+(\w+)\s*\(/gm
    let mm: RegExpExecArray | null
    while ((mm = methodRegex.exec(classBody)) !== null) {
      symbols.push({
        name: mm[1], kind: 'method',
        char_range: [m.index + mm.index, m.index + findPythonBlockEnd(classBody, mm.index)],
        parent: className,
      })
    }
  }
}

function extractPythonImports(code: string, imports: ImportEdge[]): void {
  // import module
  const importRegex = /^import\s+(\w+)/gm
  let m: RegExpExecArray | null
  while ((m = importRegex.exec(code)) !== null) {
    imports.push({ module: m[1], names: [], char_range: [m.index, m.index + m[0].length] })
  }

  // from module import names
  const fromRegex = /^from\s+(\S+)\s+import\s+(.+)/gm
  while ((m = fromRegex.exec(code)) !== null) {
    const names = m[2].split(',').map((n) => n.trim().split(/\s+as\s+/)[0].trim()).filter(Boolean)
    imports.push({ module: m[1], names, char_range: [m.index, m.index + m[0].length] })
  }
}

// ─── Rust ─────────────────────────────────────────────────────────────────────

function extractRustSymbols(code: string, symbols: CodeSymbol[]): void {
  // Functions
  const fnRegex = /(?:pub\s+)?fn\s+(\w+)\s*\(/g
  let m: RegExpExecArray | null
  while ((m = fnRegex.exec(code)) !== null) {
    symbols.push({ name: m[1], kind: 'function', char_range: [m.index, findBlockEnd(code, m.index)] })
  }

  // Structs
  const structRegex = /(?:pub\s+)?struct\s+(\w+)/g
  while ((m = structRegex.exec(code)) !== null) {
    symbols.push({ name: m[1], kind: 'struct', char_range: [m.index, findBlockEnd(code, m.index)] })
  }

  // Enums
  const enumRegex = /(?:pub\s+)?enum\s+(\w+)/g
  while ((m = enumRegex.exec(code)) !== null) {
    symbols.push({ name: m[1], kind: 'enum', char_range: [m.index, findBlockEnd(code, m.index)] })
  }

  // impl blocks — extract methods
  const implRegex = /impl\s+(?:\w+\s+for\s+)?(\w+)\s*\{/g
  while ((m = implRegex.exec(code)) !== null) {
    const typeName = m[1]
    const implEnd = findBlockEnd(code, m.index)
    const implBody = code.slice(m.index, implEnd)
    const methodRegex = /(?:pub\s+)?fn\s+(\w+)\s*\(/g
    let mm: RegExpExecArray | null
    while ((mm = methodRegex.exec(implBody)) !== null) {
      symbols.push({
        name: mm[1], kind: 'method',
        char_range: [m.index + mm.index, m.index + findBlockEnd(implBody, mm.index)],
        parent: typeName,
      })
    }
  }
}

function extractRustImports(code: string, imports: ImportEdge[]): void {
  const useRegex = /use\s+([\w:]+)(?:::\{([^}]+)\})?;/g
  let m: RegExpExecArray | null
  while ((m = useRegex.exec(code)) !== null) {
    const basePath = m[1]
    if (m[2]) {
      const names = m[2].split(',').map((n) => n.trim()).filter(Boolean)
      imports.push({ module: basePath, names, char_range: [m.index, m.index + m[0].length] })
    } else {
      const parts = basePath.split('::')
      imports.push({ module: parts.slice(0, -1).join('::'), names: [parts[parts.length - 1]], char_range: [m.index, m.index + m[0].length] })
    }
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Find the end of a brace-delimited block starting at position pos. */
function findBlockEnd(code: string, pos: number): number {
  const braceStart = code.indexOf('{', pos)
  if (braceStart === -1) return findLineEnd(code, pos)
  let depth = 0
  for (let i = braceStart; i < code.length; i++) {
    if (code[i] === '{') depth++
    else if (code[i] === '}') { depth--; if (depth === 0) return i + 1 }
  }
  return code.length
}

/** Find end of current line. */
function findLineEnd(code: string, pos: number): number {
  const nl = code.indexOf('\n', pos)
  return nl === -1 ? code.length : nl
}

/** Find end of Python indentation block. */
function findPythonBlockEnd(code: string, pos: number): number {
  const lineEnd = code.indexOf('\n', pos)
  if (lineEnd === -1) return code.length
  // Find the indentation of the first line
  const firstLine = code.slice(pos, lineEnd)
  const indent = firstLine.match(/^(\s*)/)?.[1].length ?? 0
  // Scan forward for a line with same or less indentation (non-empty)
  let i = lineEnd + 1
  while (i < code.length) {
    const nextNl = code.indexOf('\n', i)
    const line = code.slice(i, nextNl === -1 ? code.length : nextNl)
    if (line.trim() && !line.startsWith(' ') && !line.startsWith('\t')) return i
    const lineIndent = line.match(/^(\s*)/)?.[1].length ?? 0
    if (line.trim() && lineIndent <= indent) return i
    i = nextNl === -1 ? code.length : nextNl + 1
  }
  return code.length
}
