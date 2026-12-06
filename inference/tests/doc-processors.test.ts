import { describe, it, expect } from 'vitest'
import { markdownProcessor, codeProcessor, jsonlProcessor, pdfProcessor, processorFor } from '../src/lib/doc-processors.js'

describe('document processors', () => {
  it('markdown strips frontmatter from intermediate text but preserves it as metadata (#376 Phase 1c)', () => {
    const out = markdownProcessor.process('---\ntitle: My Doc\ntags:\n  - ml\n  - tutorial\nauthor: Alice\n---\n# H1\ntext\n## H2', { sourceType: 'document' })
    // Frontmatter stripped from intermediate text (structure extractor works on clean markdown)
    expect(out.intermediate).not.toContain('title: My Doc')
    expect(out.intermediate).toContain('# H1')
    expect(out.intermediate).toContain('## H2')
    expect(out.processedBy).toBe('markdown-processor')
    // But frontmatter is preserved as structured metadata
    expect(out.frontmatter).toBeDefined()
    expect(out.frontmatter!.title).toBe('My Doc')
    expect(out.frontmatter!.author).toBe('Alice')
    expect(out.frontmatter!.tags).toEqual(['ml', 'tutorial'])
  })

  it('markdown without frontmatter has undefined frontmatter field', () => {
    const out = markdownProcessor.process('# Just a heading\n\nSome text.', { sourceType: 'document' })
    expect(out.frontmatter).toBeUndefined()
    expect(out.intermediate).toContain('# Just a heading')
  })

  it('code tags language from extension metadata', () => {
    const out = codeProcessor.process('def f(): pass', { sourceType: 'document', ext: '.py' })
    expect(out.intermediate).toContain('python')
    expect(out.intermediate).toContain('def f(): pass')
  })

  it('jsonl validates lines and rejects malformed', () => {
    const good = jsonlProcessor.process('{"text":"a"}\n{"text":"b"}', { sourceType: 'dataset' })
    expect(good.intermediate).toContain('2 records')
    expect(() => jsonlProcessor.process('{"oops"', { sourceType: 'dataset' })).toThrow(/invalid JSONL/)
  })

  it('pdf requires a Marker backend (typed error otherwise)', () => {
    expect(() => pdfProcessor.process('%PDF-1.4 ...', { sourceType: 'document' })).toThrow(/Marker|backend/i)
  })

  it('processorFor selects by extension / source type', () => {
    expect(processorFor({ ext: '.md' })?.name).toBe('markdown-processor')
    expect(processorFor({ ext: '.py' })?.name).toBe('code-processor')
    expect(processorFor({ ext: '.jsonl' })?.name).toBe('jsonl-processor')
    expect(processorFor({ ext: '.pdf' })?.name).toBe('pdf-processor')
    expect(processorFor({ ext: '.zip' })).toBeUndefined()
  })
})
