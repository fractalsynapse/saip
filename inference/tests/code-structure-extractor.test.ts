/**
 * Code structure extractor tests (#376 Phase 4a).
 *
 * Tests AST extraction of symbols and imports from source code (#506). The
 * manifest records parser/grammar identity so stale extraction results are
 * detectable.
 */
import { describe, it, expect } from 'vitest'
import { extractCodeStructure, type CodeSymbol } from '../src/lib/code-structure-extractor.js'

describe('extractCodeStructure — TypeScript', () => {
  it('extracts function declarations', () => {
    const code = `export function fetchData(url: string): Promise<Response> {
  return fetch(url);
}

function helper() {
  return true;
}`
    const result = extractCodeStructure(code, '.ts')
    const functions = result.symbols.filter((s) => s.kind === 'function')
    expect(functions.length).toBe(2)
    expect(functions.map((f) => f.name)).toContain('fetchData')
    expect(functions.map((f) => f.name)).toContain('helper')
  })

  it('extracts class declarations with methods', () => {
    const code = `class UserService {
  constructor(private db: Database) {}

  async getUser(id: string): Promise<User> {
    return this.db.find(id);
  }

  deleteUser(id: string): void {
    this.db.remove(id);
  }
}`
    const result = extractCodeStructure(code, '.ts')
    const classes = result.symbols.filter((s) => s.kind === 'class')
    expect(classes).toHaveLength(1)
    expect(classes[0].name).toBe('UserService')

    const methods = result.symbols.filter((s) => s.kind === 'method')
    expect(methods.length).toBeGreaterThanOrEqual(2)
    expect(methods.map((m) => m.name)).toContain('getUser')
    expect(methods.map((m) => m.name)).toContain('deleteUser')

    // Methods should reference their parent class
    for (const method of methods) {
      expect(method.parent).toBe('UserService')
    }
  })

  it('extracts interface and type declarations', () => {
    const code = `interface User {
  id: string;
  name: string;
}

type Handler = (req: Request) => Response;`
    const result = extractCodeStructure(code, '.ts')
    const interfaces = result.symbols.filter((s) => s.kind === 'interface')
    expect(interfaces).toHaveLength(1)
    expect(interfaces[0].name).toBe('User')

    const types = result.symbols.filter((s) => s.kind === 'type')
    expect(types).toHaveLength(1)
    expect(types[0].name).toBe('Handler')
  })

  it('extracts import statements as edges', () => {
    const code = `import { readFile } from 'node:fs';
import type { User } from './types';
import express from 'express';`
    const result = extractCodeStructure(code, '.ts')
    expect(result.imports.length).toBe(3)
    expect(result.imports.some((i) => i.module === 'node:fs')).toBe(true)
    expect(result.imports.some((i) => i.module === './types')).toBe(true)
    expect(result.imports.some((i) => i.module === 'express')).toBe(true)
  })
})

describe('extractCodeStructure — Python', () => {
  it('extracts function and class definitions', () => {
    const code = `def process_data(items: list) -> dict:
    return {k: v for k, v in items}

class DataPipeline:
    def __init__(self, source: str):
        self.source = source

    def run(self):
        pass`
    const result = extractCodeStructure(code, '.py')
    const functions = result.symbols.filter((s) => s.kind === 'function')
    expect(functions.some((f) => f.name === 'process_data')).toBe(true)

    const classes = result.symbols.filter((s) => s.kind === 'class')
    expect(classes).toHaveLength(1)
    expect(classes[0].name).toBe('DataPipeline')

    const methods = result.symbols.filter((s) => s.kind === 'method')
    expect(methods.some((m) => m.name === '__init__')).toBe(true)
    expect(methods.some((m) => m.name === 'run')).toBe(true)
  })

  it('extracts Python imports', () => {
    const code = `import os
from pathlib import Path
from typing import Optional, List`
    const result = extractCodeStructure(code, '.py')
    expect(result.imports.length).toBe(3)
    expect(result.imports.some((i) => i.module === 'os')).toBe(true)
    expect(result.imports.some((i) => i.module === 'pathlib')).toBe(true)
  })
})

describe('extractCodeStructure — Rust', () => {
  it('extracts fn and struct declarations', () => {
    const code = `pub fn main() {
    println!("Hello");
}

struct Config {
    port: u16,
    host: String,
}

impl Config {
    fn new(port: u16) -> Self {
        Config { port, host: "localhost".into() }
    }
}`
    const result = extractCodeStructure(code, '.rs')
    const functions = result.symbols.filter((s) => s.kind === 'function')
    expect(functions.some((f) => f.name === 'main')).toBe(true)

    const structs = result.symbols.filter((s) => s.kind === 'struct')
    expect(structs).toHaveLength(1)
    expect(structs[0].name).toBe('Config')

    const methods = result.symbols.filter((s) => s.kind === 'method')
    expect(methods.some((m) => m.name === 'new')).toBe(true)
  })
})

describe('extractCodeStructure — metadata', () => {
  it('records tree-sitter parser identity', () => {
    const result = extractCodeStructure('fn main() {}', '.rs')
    expect(result.parser).toBe('tree-sitter')
    expect(result.language).toBe('rust')
    expect(result.parser_version).toContain('tree-sitter')
  })

  it('returns empty symbols for unsupported extensions', () => {
    const result = extractCodeStructure('some content', '.xyz')
    expect(result.symbols).toHaveLength(0)
    expect(result.parser).toBe('none')
  })

  it('char_range is valid for all symbols', () => {
    const code = `function a() {}\nfunction b() {}`
    const result = extractCodeStructure(code, '.ts')
    for (const sym of result.symbols) {
      expect(sym.char_range[0]).toBeGreaterThanOrEqual(0)
      expect(sym.char_range[1]).toBeGreaterThan(sym.char_range[0])
      expect(sym.char_range[1]).toBeLessThanOrEqual(code.length)
    }
  })
})

describe('extractCodeStructure — tree-sitter coverage (#506)', () => {
  it('extracts multiline TypeScript imports and re-exports', () => {
    const code = `import {
  readFile,
  readFile as read,
} from './files.js'
export { helper } from '../helper'
export * from './barrel'`
    const result = extractCodeStructure(code, '.ts')
    expect(result.imports.some((i) => i.module === './files.js')).toBe(true)
    expect(result.imports.find((i) => i.module === './files.js')?.names).toEqual(expect.arrayContaining(['readFile']))
    expect(result.imports.some((i) => i.module === '../helper' && i.kind === 'export')).toBe(true)
    expect(result.imports.some((i) => i.module === './barrel' && i.kind === 'export')).toBe(true)
  })

  it('extracts Python relative imports with their names', () => {
    const code = `from .module import thing, other as alias
from ..package.sub import x
import os, sys`
    const result = extractCodeStructure(code, '.py')
    expect(result.imports.find((i) => i.module === '.module')?.names).toEqual(['thing', 'other'])
    expect(result.imports.some((i) => i.module === '..package.sub')).toBe(true)
    expect(result.imports.filter((i) => i.kind === 'import').some((i) => i.module === 'os')).toBe(true)
    expect(result.imports.some((i) => i.module === 'sys')).toBe(true)
  })

  it('extracts Elixir modules, functions, macros and directives', () => {
    const code = `defmodule Foo.Bar do
  alias Foo.Baz
  import Enum, only: [map: 2]
  require Logger
  use GenServer
  def hello(x) do
    x
  end
  defp private(x), do: x
  defmacro bang(x), do: x
end`
    const result = extractCodeStructure(code, '.ex')
    expect(result.language).toBe('elixir')
    expect(result.symbols.find((s) => s.name === 'Foo.Bar')?.kind).toBe('module')
    expect(result.symbols.find((s) => s.name === 'hello')).toMatchObject({ kind: 'function', parent: 'Foo.Bar' })
    expect(result.symbols.some((s) => s.name === 'private' && s.parent === 'Foo.Bar')).toBe(true)
    expect(result.symbols.some((s) => s.name === 'bang' && s.kind === 'macro')).toBe(true)
    const modules = result.imports.map((i) => i.module)
    expect(modules).toEqual(expect.arrayContaining(['Foo.Baz', 'Enum', 'Logger', 'GenServer']))
  })

  it('extracts Bash functions, variables and source imports', () => {
    const code = `#!/usr/bin/env bash
source ./lib.sh
. ./other.sh
foo=bar
hello() {
  echo "$1"
}
hello world`
    const result = extractCodeStructure(code, '.sh')
    expect(result.symbols.some((s) => s.name === 'hello' && s.kind === 'function')).toBe(true)
    expect(result.symbols.some((s) => s.name === 'foo' && s.kind === 'const')).toBe(true)
    expect(result.imports.map((i) => i.module)).toEqual(expect.arrayContaining(['./lib.sh', './other.sh']))
  })

  it('parses code with the processor language marker without shifting ranges', () => {
    const marker = '// language: python\n'
    const code = `${marker}def run(x):\n    return x\n`
    const result = extractCodeStructure(code, '.py')
    expect(result.diagnostics?.has_error).toBe(false)
    const fn = result.symbols.find((s) => s.name === 'run')
    expect(fn?.char_range[0]).toBeGreaterThanOrEqual(marker.length)
    expect(code.slice(fn!.char_range[0], fn!.char_range[1])).toContain('def run')
  })

  it('reports syntax errors instead of silently treating malformed code as clean', () => {
    const result = extractCodeStructure('function broken( {', '.ts')
    expect(result.parser).toBe('tree-sitter')
    expect(result.diagnostics?.has_error).toBe(true)
    expect(result.diagnostics?.error_nodes).toBeGreaterThan(0)
  })
  it('parses bash case statements with the runtime isalpha import shim (#525)', () => {
    const source = '#!/usr/bin/env bash\ncase "$ROLE" in\n  web)\n    echo "starting web"\n    ;;\n  *)\n    exit 1\n    ;;\nesac\n'
    const result = extractCodeStructure(source, '.sh')
    expect(result.parser).toBe('tree-sitter')
    expect(result.parser_version).toContain('bash-iswalpha')
    expect(result.diagnostics?.hasError ?? false).toBe(false)
  })

})

