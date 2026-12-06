/**
 * Code structure extractor tests (#376 Phase 4a).
 *
 * Tests regex-based heuristic extraction of symbols (functions, classes, methods)
 * from source code. This is the initial implementation; tree-sitter WASM will
 * replace it when the dependency can be added. The manifest records which parser
 * was used so stale heuristic results are detectable.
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
  it('records parser type as heuristic', () => {
    const result = extractCodeStructure('fn main() {}', '.rs')
    expect(result.parser).toBe('heuristic')
    expect(result.language).toBe('rust')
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
