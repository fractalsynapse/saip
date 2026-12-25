/** Deterministic node identity helpers for graph v3 (#506). */
import { createHash } from 'node:crypto'
import { posix } from 'node:path'

/**
 * Build a stable node id from semantic identity, not source position. The first
 * occurrence uses the plain hash; duplicate semantic identities get a deterministic
 * ordinal suffix (`-2`, `-3`, ...) so re-parsing unchanged content is reproducible.
 */
export function stableNodeId(prefix: string, key: string, used?: Set<string>): string {
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 16)
  let id = `${prefix}-${hash}`
  if (used) {
    let ordinal = 2
    while (used.has(id)) id = `${prefix}-${hash}-${ordinal++}`
    used.add(id)
  }
  return id
}

/** Extension derived from a source path, with a few common dotfile exceptions. */
export function extensionOfSource(source: string): string | undefined {
  const base = posix.basename(source).toLowerCase()
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return undefined
  return base.slice(dot)
}

export function sourceRootPrefix(source: string): string {
  return source.includes('/') ? `${source.split('/')[0]}/` : ''
}

export function sourceDirectory(source: string): string {
  return posix.dirname(source)
}

/** Deterministic edge id from endpoints, type and target/symbol detail. */
export function stableEdgeId(from: string, to: string, type: string, target?: string, symbol?: string): string {
  return stableNodeId('edge', `${from}|${type}|${to}|${target ?? ''}|${symbol ?? ''}`)
}
