import { describe, it, expect } from 'vitest'
import { markdownProcessor, codeProcessor, jsonlProcessor, pdfProcessor, processorFor, type DocProcessor } from '../src/lib/doc-processors.js'

const toBytes = (s: string): Uint8Array => new TextEncoder().encode(s)

describe('document processors — async + binary (#376 Phase 1d)', () => {
  it('process() returns a Promise', async () => {
    const result = markdownProcessor.process(toBytes('# Hello'), { sourceType: 'document', ext: '.md' })
    expect(result).toBeInstanceOf(Promise)
    const out = await result
    expect(out.intermediate).toContain('# Hello')
  })

  it('accepts Uint8Array input and decodes UTF-8', async () => {
    const out = await markdownProcessor.process(toBytes('# Binary Input\n\nWorks.'), { sourceType: 'document', ext: '.md' })
    expect(out.intermediate).toContain('# Binary Input')
  })

  it('markdown strips frontmatter from intermediate text but preserves it as metadata (#376 Phase 1c)', async () => {
    const out = await markdownProcessor.process(toBytes('---\ntitle: My Doc\ntags:\n  - ml\n  - tutorial\nauthor: Alice\n---\n# H1\ntext\n## H2'), { sourceType: 'document', ext: '.md' })
    expect(out.intermediate).not.toContain('title: My Doc')
    expect(out.intermediate).toContain('# H1')
    expect(out.intermediate).toContain('## H2')
    expect(out.processedBy).toBe('markdown-processor')
    expect(out.frontmatter).toBeDefined()
    expect(out.frontmatter!.title).toBe('My Doc')
    expect(out.frontmatter!.author).toBe('Alice')
    expect(out.frontmatter!.tags).toEqual(['ml', 'tutorial'])
  })

  it('markdown without frontmatter has undefined frontmatter field', async () => {
    const out = await markdownProcessor.process(toBytes('# Just a heading\n\nSome text.'), { sourceType: 'document', ext: '.md' })
    expect(out.frontmatter).toBeUndefined()
    expect(out.intermediate).toContain('# Just a heading')
  })

  it('code tags language from extension metadata', async () => {
    const out = await codeProcessor.process(toBytes('def f(): pass'), { sourceType: 'document', ext: '.py' })
    expect(out.intermediate).toContain('python')
    expect(out.intermediate).toContain('def f(): pass')
  })

  it('jsonl validates lines and rejects malformed', async () => {
    const good = await jsonlProcessor.process(toBytes('{"text":"a"}\n{"text":"b"}'), { sourceType: 'dataset', ext: '.jsonl' })
    expect(good.intermediate).toContain('2 records')
    await expect(jsonlProcessor.process(toBytes('{"oops"'), { sourceType: 'dataset', ext: '.jsonl' })).rejects.toThrow(/invalid JSONL/)
  })

  it('pdf requires a Marker backend (typed error otherwise)', async () => {
    await expect(pdfProcessor.process(toBytes('%PDF-1.4 ...'), { sourceType: 'document', ext: '.pdf' })).rejects.toThrow(/Marker|backend/i)
  })

  it('processorFor selects by extension / source type', () => {
    expect(processorFor({ ext: '.md' })?.name).toBe('markdown-processor')
    expect(processorFor({ ext: '.py' })?.name).toBe('code-processor')
    expect(processorFor({ ext: '.jsonl' })?.name).toBe('jsonl-processor')
    expect(processorFor({ ext: '.pdf' })?.name).toBe('pdf-processor')
    expect(processorFor({ ext: '.zip' })).toBeUndefined()
  })

  it('custom processors can be registered and selected', () => {
    const custom: DocProcessor = {
      name: 'custom-test',
      accepts: (m) => m.ext === '.custom',
      process: async (content) => ({ intermediate: 'custom:' + new TextDecoder().decode(content), processedBy: 'custom-test' }),
    }
    const result = processorFor({ ext: '.custom' }, [custom])
    expect(result?.name).toBe('custom-test')
  })
})
