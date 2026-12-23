/** Shared helpers for the core document processor plugins. */

/** Decode UTF-8 bytes to string. */
export const decodeUtf8 = (bytes: Uint8Array): string => new TextDecoder('utf-8', { fatal: false }).decode(bytes)

/** Parse and extract YAML frontmatter from markdown content. Returns parsed metadata and stripped text. (#376 Phase 1c) */
export function parseFrontmatter(s: string): { text: string; frontmatter?: Record<string, unknown> } {
  const match = s.match(/^---\n([\s\S]*?)\n---\n?/)
  if (!match) return { text: s }
  try {
    // Lazy import to avoid loading yaml for non-markdown processors
    const { parse } = require('yaml') as typeof import('yaml')
    const parsed = parse(match[1])
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { text: s.slice(match[0].length), frontmatter: parsed as Record<string, unknown> }
    }
  } catch { /* invalid YAML — strip but don't preserve */ }
  return { text: s.slice(match[0].length) }
}
