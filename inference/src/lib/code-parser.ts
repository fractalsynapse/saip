/**
 * Tree-sitter code parser substrate (#506).
 *
 * One place owns WASM initialization, grammar loading and the language/extension
 * mapping. Extraction code consumes a syntax tree only; it never talks to
 * web-tree-sitter or the grammar package directly.
 *
 * The grammar package is pinned so stored parser identities remain meaningful.
 * Loaded once at module startup so the synchronous structure-extractor contract
 * used by the document pipeline does not need to become async.
 */
import Parser from 'web-tree-sitter'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { loadBashGrammarWasm } from './bash-grammar-wasm.js'

export type CodeLanguage = 'typescript' | 'javascript' | 'tsx' | 'python' | 'elixir' | 'rust' | 'bash'
export type CodeSyntaxNode = Parser.SyntaxNode
export type CodeSyntaxTree = Parser.Tree

const GRAMMAR_BY_LANGUAGE: Record<CodeLanguage, string> = {
  typescript: 'tree-sitter-typescript.wasm',
  javascript: 'tree-sitter-javascript.wasm',
  tsx: 'tree-sitter-tsx.wasm',
  python: 'tree-sitter-python.wasm',
  elixir: 'tree-sitter-elixir.wasm',
  rust: 'tree-sitter-rust.wasm',
  bash: 'tree-sitter-bash.wasm',
}

const LANGUAGE_BY_EXT: Record<string, CodeLanguage> = {
  '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript',
  '.tsx': 'tsx', '.jsx': 'tsx',
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
  '.py': 'python', '.ex': 'elixir', '.exs': 'elixir',
  '.rs': 'rust', '.sh': 'bash', '.bash': 'bash',
}

/** Grammar/source extraction versions recorded in structure.json. */
export const CODE_PARSER_VERSION = 'tree-sitter-wasms@0.1.13/web-tree-sitter@0.22.6+code-ast@2.0.0'

const parsers = new Map<CodeLanguage, Parser>()
let ready: Promise<void> | undefined

async function loadParser(language: CodeLanguage): Promise<Parser> {
  const existing = parsers.get(language)
  if (existing) return existing
  const require = createRequire(import.meta.url)
  const wasmDir = join(dirname(require.resolve('tree-sitter-wasms/package.json')), 'out')
  const Language = (Parser as any).Language
  const wasmPath = join(wasmDir, GRAMMAR_BY_LANGUAGE[language])
  // The pinned bash grammar imports `isalpha`; web-tree-sitter@0.22.6 exports only `iswalpha`.
  // See bash-grammar-wasm.ts for the import-name shim.
  const grammar = await Language.load(language === 'bash' ? loadBashGrammarWasm(wasmPath) : wasmPath)
  const parser = new Parser()
  parser.setLanguage(grammar)
  parsers.set(language, parser)
  return parser
}

/** Initialise the runtime once and preload every required grammar. */
async function init(): Promise<void> {
  await Parser.init()
  await Promise.all((Object.keys(GRAMMAR_BY_LANGUAGE) as CodeLanguage[]).map((language) => loadParser(language)))
}

// Top-level await keeps parseCode() synchronous for the existing document pipeline.
await (ready ??= init())

export function languageForExtension(ext: string | undefined): CodeLanguage | undefined {
  return ext ? LANGUAGE_BY_EXT[ext.toLowerCase()] : undefined
}

export function parserVersionFor(language: CodeLanguage): string {
  return `${CODE_PARSER_VERSION}${language === 'bash' ? '+bash-iswalpha' : ''} (${language})`
}

/** Parse UTF-8 source into a syntax tree. The caller owns the tree and may free it with delete(). */
export function parseCode(language: CodeLanguage, source: string): CodeSyntaxTree {
  const parser = parsers.get(language)
  if (!parser) throw new Error(`code parser for ${language} was not initialised`)
  const tree = parser.parse(source)
  if (!tree) throw new Error(`code parser for ${language} returned no tree`)
  return tree
}
