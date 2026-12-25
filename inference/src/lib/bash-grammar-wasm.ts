/**
 * Compatibility shim for the pinned tree-sitter-bash grammar (#525).
 *
 * `tree-sitter-wasms@0.1.13`'s bash grammar imports `isalpha` from the Emscripten
 * runtime, but `web-tree-sitter@0.22.6` does not export it. The grammar only
 * reaches that import through the external scanner's `case` handling, where it
 * otherwise throws `TypeError: _ is not a function`. The runtime does export
 * `iswalpha`; for the ASCII identifier bytes the scanner inspects the two have
 * the same truth value, so we rewrite the single import name in memory instead
 * of upgrading the parser/grammar ABI and invalidating every stored language.
 */
import { readFileSync } from 'node:fs'

function readUleb(bytes: Uint8Array, pos: number): { value: number; pos: number } {
  let value = 0
  let shift = 0
  let current = pos
  while (true) {
    const byte = bytes[current++]
    value |= (byte & 0x7f) << shift
    if (!(byte & 0x80)) break
    shift += 7
  }
  return { value: value >>> 0, pos: current }
}

function writeUleb(value: number): Uint8Array {
  const out: number[] = []
  let current = value >>> 0
  do {
    let byte = current & 0x7f
    current = Math.floor(current / 128)
    if (current) byte |= 0x80
    out.push(byte)
  } while (current)
  return Uint8Array.from(out)
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) { out.set(part, offset); offset += part.length }
  return out
}

/** Rewrite `env.isalpha` imports in a WASM module to the runtime's `env.iswalpha`. */
export function patchBashGrammarWasm(bytes: Uint8Array): Uint8Array {
  const header = bytes.subarray(0, 8)
  if (header.length < 8 || header[0] !== 0x00 || header[1] !== 0x61 || header[2] !== 0x73 || header[3] !== 0x6d) {
    throw new Error('invalid tree-sitter-bash WASM module')
  }
  const out: Uint8Array[] = [header]
  let pos = 8
  while (pos < bytes.length) {
    const id = bytes[pos++]
    const size = readUleb(bytes, pos)
    pos = size.pos
    const end = pos + size.value
    const payload = bytes.subarray(pos, end)
    pos = end
    if (id !== 2) {
      out.push(Uint8Array.of(id), writeUleb(payload.length), payload)
      continue
    }
    let p = 0
    const countInfo = readUleb(payload, p)
    p = countInfo.pos
    const parts: Uint8Array[] = [writeUleb(countInfo.value)]
    for (let index = 0; index < countInfo.value; index++) {
      const moduleLength = readUleb(payload, p)
      p = moduleLength.pos
      const moduleName = payload.subarray(p, p + moduleLength.value)
      p += moduleLength.value
      const fieldLength = readUleb(payload, p)
      p = fieldLength.pos
      const field = payload.subarray(p, p + fieldLength.value)
      p += fieldLength.value
      const kind = payload[p++]
      const descStart = p
      if (kind === 0) {
        p = readUleb(payload, p).pos
      } else if (kind === 1) {
        p += 1
        const flags = readUleb(payload, p)
        p = readUleb(payload, flags.pos).pos
        if (flags.value & 1) p = readUleb(payload, p).pos
      } else if (kind === 2) {
        const flags = readUleb(payload, p)
        p = readUleb(payload, flags.pos).pos
        if (flags.value & 1) p = readUleb(payload, p).pos
      } else if (kind === 3) {
        p += 2
      } else if (kind === 4) {
        p += 1
        p = readUleb(payload, p).pos
      } else {
        throw new Error(`unsupported WASM import kind ${kind}`)
      }
      const fieldName = new TextDecoder().decode(moduleName) === 'env' && new TextDecoder().decode(field) === 'isalpha'
        ? new TextEncoder().encode('iswalpha')
        : field
      parts.push(writeUleb(moduleName.length), moduleName, writeUleb(fieldName.length), fieldName, Uint8Array.of(kind), payload.subarray(descStart, p))
    }
    const nextPayload = concat(parts)
    out.push(Uint8Array.of(id), writeUleb(nextPayload.length), nextPayload)
  }
  return concat(out)
}

export function loadBashGrammarWasm(path: string): Uint8Array {
  return patchBashGrammarWasm(readFileSync(path))
}
