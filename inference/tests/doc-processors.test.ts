import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  markdownProcessor, codeProcessor, jsonlProcessor, docxProcessor,
  processorFor, type DocProcessor,
} from '../src/lib/doc-processors.js'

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




  it('docx extracts text with Mammoth', async () => {
    const out = await docxProcessor.process(readFileSync(new URL('./fixtures/sample.docx', import.meta.url)), { sourceType: 'document', ext: '.docx' })
    expect(out.intermediate).toContain('Heading One')
    expect(out.intermediate).toContain('First paragraph.')
    expect(out.processedBy).toBe('docx-processor')
  })

  it('docx rejects malformed input with a processor error', async () => {
    await expect(docxProcessor.process(toBytes('not a zip'), { sourceType: 'document', ext: '.docx' })).rejects.toThrow(/docx-processor/i)
  })

  it('preserves embedded images in DOCX as assets (#487)', async () => {
    const docx = await docxProcessor.process(readFileSync(new URL('./fixtures/sample-image.docx', import.meta.url)), { sourceType: 'document', ext: '.docx' })
    expect(docx.assets?.length).toBe(1)
    expect(docx.intermediate).toContain('assets/image-1.png')
  })

  it('processorFor selects by extension / source type', () => {
    expect(processorFor({ ext: '.md' })?.name).toBe('markdown-processor')
    expect(processorFor({ ext: '.py' })?.name).toBe('code-processor')
    expect(processorFor({ ext: '.jsonl' })?.name).toBe('jsonl-processor')
    expect(processorFor({ ext: '.pdf' })).toBeUndefined()
    expect(processorFor({ ext: '.docx' })?.name).toBe('docx-processor')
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

  it('prefers the highest-priority accepting processor, with registration order as the tie-breaker', () => {
    const base: DocProcessor = {
      name: 'base-custom',
      accepts: (m) => m.ext === '.custom',
      process: async () => ({ intermediate: 'base', processedBy: 'base-custom' }),
    }
    const high: DocProcessor = { ...base, name: 'high-custom', priority: 50 }
    expect(processorFor({ ext: '.custom' }, [base, high])?.name).toBe('high-custom')
    expect(processorFor({ ext: '.custom' }, [high, base])?.name).toBe('high-custom')
    expect(processorFor({ ext: '.custom' }, [base, { ...base, name: 'other-custom' }])?.name).toBe('base-custom')
  })
})
