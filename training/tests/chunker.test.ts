/**
 * Chunker registry tests (#376 Phase 0c).
 *
 * The reassembly invariant is the load-bearing property: concatenating a document's chunks must
 * reproduce its source text byte-for-byte. This was first got wrong when separators were consumed
 * rather than captured, and it passed every test because those compared whitespace-normalized text.
 */
import { describe, it, expect } from 'vitest'
import { doclangChunker, paragraphChunker, chunkText, chunkerFor, type Chunker, type ChunkOptions } from '../src/lib/chunker.js'

const opts = (maxChars: number): ChunkOptions => ({ maxChars, sequenceLen: Math.ceil(maxChars / 2) })

describe('paragraphChunker — reassembly invariant', () => {
  it('nothing is discarded: chunks rejoin to source byte-for-byte', () => {
    const text = '# Rebase\n\nTo rebase a branch onto the latest staging, run `git fetch && git rebase origin/staging`.\n\n## Undoing\n\nUse `git rebase --abort` to cancel.\n'
    const chunks = paragraphChunker.chunk(text, opts(100), {})
    const rejoined = chunks.map((c) => c.content).join('')
    expect(rejoined).toBe(text)
  })

  it('preserves blank lines between paragraphs', () => {
    const text = 'para one\n\npara two\n\npara three'
    const chunks = paragraphChunker.chunk(text, opts(50), {})
    const rejoined = chunks.map((c) => c.content).join('')
    expect(rejoined).toBe(text)
    expect(rejoined).toContain('\n\n')
  })

  it('splits oversized blocks without losing bytes', () => {
    const longLine = 'x'.repeat(500)
    const chunks = paragraphChunker.chunk(longLine, opts(100), {})
    expect(chunks.length).toBe(5)
    const rejoined = chunks.map((c) => c.content).join('')
    expect(rejoined).toBe(longLine)
  })

  it('sets index and total on every chunk', () => {
    const text = 'a\n\nb\n\nc\n\nd\n\ne'
    const chunks = paragraphChunker.chunk(text, opts(5), {})
    for (let i = 0; i < chunks.length; i++) {
      expect(chunks[i].index).toBe(i)
      expect(chunks[i].total).toBe(chunks.length)
    }
  })

  it('reassembly holds across different maxChars values', () => {
    const text = '# Title\n\nSome paragraph text here that is moderately long.\n\n## Section\n\nAnother paragraph with different content.\n\n### Subsection\n\nFinal paragraph.\n'
    for (const maxChars of [20, 50, 100, 500, 2000]) {
      const chunks = paragraphChunker.chunk(text, opts(maxChars), {})
      const rejoined = chunks.map((c) => c.content).join('')
      expect(rejoined, `reassembly failed at maxChars=${maxChars}`).toBe(text)
    }
  })
})

describe('doclangChunker — DocLang XML boundaries (#504)', () => {
  it('splits on top-level DocLang elements and preserves reassembly byte-for-byte', () => {
    const text = '<doclang version="0.11">\n  <heading>Title</heading>\n  <text>First paragraph.</text>\n  <table><row><cell>a</cell></row></table>\n</doclang>\n'
    const chunks = doclangChunker.chunk(text, opts(70), { format: 'doclang' })
    expect(chunks.length).toBeGreaterThanOrEqual(2)
    expect(chunks.map((c) => c.content).join('')).toBe(text)
    expect(chunks.some((c) => c.content.includes('<heading>Title</heading>'))).toBe(true)
  })

  it('is selected for doclang format via the registry', () => {
    expect(chunkerFor({ format: 'doclang' })?.name).toBe('doclang')
    expect(chunkText('<doclang><text>Hello</text></doclang>', opts(1000), { format: 'doclang' }).map((c) => c.content).join(''))
      .toBe('<doclang><text>Hello</text></doclang>')
  })
})

describe('chunkerFor — registry dispatch', () => {
  it('returns paragraphChunker as default fallback', () => {
    const result = chunkerFor({})
    expect(result?.name).toBe('paragraph')
  })

  it('matches by explicit chunkerName', () => {
    const custom: Chunker = {
      name: 'custom-test',
      accepts: () => false, // would not match by accepts
      chunk: (text, o) => [{ content: text, index: 0, total: 1 }],
    }
    const result = chunkerFor({ chunkerName: 'custom-test' }, [custom, paragraphChunker])
    expect(result?.name).toBe('custom-test')
  })

  it('returns undefined for unknown explicit name', () => {
    const result = chunkerFor({ chunkerName: 'nonexistent' }, [paragraphChunker])
    expect(result).toBeUndefined()
  })
})

describe('chunkText — convenience wrapper', () => {
  it('uses paragraphChunker by default', () => {
    const text = 'hello\n\nworld'
    const chunks = chunkText(text, opts(100))
    expect(chunks.length).toBeGreaterThan(0)
    expect(chunks.map((c) => c.content).join('')).toBe(text)
  })

  it('falls back to paragraphChunker when no specific chunker matches', () => {
    const neverMatches: Chunker = {
      name: 'never',
      accepts: () => false,
      chunk: () => [],
    }
    const text = 'test content'
    const chunks = chunkText(text, opts(100), {}, [neverMatches])
    // Falls back to paragraphChunker even though it's not in the registry
    expect(chunks.map((c) => c.content).join('')).toBe(text)
  })
})
