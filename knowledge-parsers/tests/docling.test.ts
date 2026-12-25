import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import register from '../inference.js'
import { convertPdfWithDocling, DOCLING_PAGE_BREAK, doclingConfig } from '../lib/docling-client.js'
import { formatDoclingResponse } from '../plugins/formatters/docling-markdown.js'

const ENV_KEYS = [
  'SAIP_DOCLING_BASE_URL', 'SAIP_DOCLING_VLM_PRESET',
  'SAIP_DOCLING_TIMEOUT_MS', 'SAIP_DOCLING_POLL_MS', 'SAIP_DOCLING_API_KEY',
]
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
const originalFetch = globalThis.fetch

function collect() {
  const out: Array<{ kind: string; name: string; value: any }> = []
  register({ add: (kind: string, name: string, value: any) => out.push({ kind, name, value }) })
  return out.filter((item) => item.kind === 'document-processor').map((item) => item.value)
}

const bytes = (text: string) => new TextEncoder().encode(text)
const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
})

describe('Docling V2 PDF parser and formatter plugins (#489)', () => {
  beforeEach(() => {
    process.env.SAIP_DOCLING_BASE_URL = 'http://docling.test:5001'
    process.env.SAIP_DOCLING_VLM_PRESET = 'granite_docling_v2_500m'
    process.env.SAIP_DOCLING_TIMEOUT_MS = '2000'
    process.env.SAIP_DOCLING_POLL_MS = '1'
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    for (const key of ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key]
      else process.env[key] = originalEnv[key]
    }
  })

  it('defaults the Docling timeout to 30 minutes for 200+ page papers', () => {
    delete process.env.SAIP_DOCLING_TIMEOUT_MS
    expect(doclingConfig().timeoutMs).toBe(1_800_000)
    process.env.SAIP_DOCLING_TIMEOUT_MS = '420000'
    expect(doclingConfig().timeoutMs).toBe(420000)
  })

  it('submits asynchronously, polls, and formats DocLang-derived Markdown without page headings', async () => {
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64')
    const markdown = [
      'Preprint header',
      '# Automated rock joint trace mapping',
      '## Abstract',
      'A readable paragraph.',
      '![Figure 1 caption](data:image/png;base64,' + png + ')',
      'Page 1',
      DOCLING_PAGE_BREAK,
      'Header page 2',
      '## Methods',
      '| a | b |',
      '| --- | --- |',
      '| 1 | 2 |',
      '$$',
      'E = mc^2',
      '$$',
    ].join('\n')
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ task_id: 'task-1', task_status: 'pending' }))
      .mockResolvedValueOnce(jsonResponse({ task_id: 'task-1', task_status: 'started' }))
      .mockResolvedValueOnce(jsonResponse({ task_id: 'task-1', task_status: 'success' }))
      .mockResolvedValueOnce(jsonResponse({
        document: {
          md_content: markdown,
          json_content: {
            texts: [
              { label: 'page_header', text: 'Preprint header' },
              { label: 'page_footer', text: 'Page 1' },
              { label: 'page_header', text: 'Header page 2' },
            ],
          },
          doclang_content: '<doclang />',
        },
        status: 'success',
      }))
    globalThis.fetch = fetchMock as any

    const processor = collect().find((item) => item.name === 'pdf-docling-processor')
    expect(processor.priority).toBe(50)
    expect(processor.accepts({ sourceType: 'repository', source: 'paper.pdf', ext: '.pdf' })).toBe(true)
    const out = await processor.process(bytes('%PDF-1.7 fake'), {
      sourceType: 'repository', source: 'arxiv-ml-methods-0/2602.07590v1.pdf', ext: '.pdf',
    })

    expect(out.processedBy).toBe('pdf-docling-processor+docling-markdown-formatter')
    expect(out.doclang).toContain('<doclang')
    expect(out.intermediate).toContain('# Automated rock joint trace mapping')
    expect(out.intermediate).toContain('## Abstract')
    expect(out.intermediate).toContain('## Methods')
    expect(out.intermediate).toContain('| a | b |')
    expect(out.intermediate).toContain('E = mc^2')
    expect(out.intermediate).toContain('<!-- page: 2 -->')
    expect(out.intermediate).not.toContain('# Page')
    expect(out.intermediate).not.toContain('Preprint header')
    expect(out.intermediate).not.toContain('Header page 2')
    expect(out.intermediate).not.toContain('Page 1')
    expect(out.intermediate).toContain('![Figure 1 caption](assets/figure-1.png)')
    expect(out.intermediate).not.toContain('data:image/png;base64')
    expect(out.assets).toEqual([expect.objectContaining({ key: 'figure-1.png', mime: 'image/png' })])
    expect(out.links).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'image', target: 'assets/figure-1.png' }),
    ]))

    const first = fetchMock.mock.calls[0]
    expect(String(first[0])).toBe('http://docling.test:5001/v1/convert/file/async')
    expect(first[1].method).toBe('POST')
    const form = first[1].body as FormData
    expect(form.get('from_formats')).toBe('pdf')
    expect(form.getAll('to_formats')).toEqual(['doclang', 'md', 'json'])
    expect(form.get('pipeline')).toBe('vlm')
    expect(form.get('vlm_pipeline_preset')).toBe('granite_docling_v2_500m')
    expect(form.get('image_export_mode')).toBe('embedded')
    expect(form.get('include_images')).toBe('true')
    expect(form.get('md_page_break_placeholder')).toBe(DOCLING_PAGE_BREAK)
    expect(form.get('files')).toBeInstanceOf(File)
    expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
      'http://docling.test:5001/v1/convert/file/async',
      'http://docling.test:5001/v1/status/poll/task-1',
      'http://docling.test:5001/v1/status/poll/task-1',
      'http://docling.test:5001/v1/result/task-1',
    ])
  })

  it('accepts every mapped Docling format when configured and keeps PDF fail-visible when unconfigured', async () => {
    const processor = collect().find((item) => item.name === 'pdf-docling-processor')
    const configured = { sourceType: 'document', source: 'report.docx', ext: '.docx', env: { SAIP_DOCLING_BASE_URL: 'http://docling.test:5001' } }
    for (const meta of [
      configured,
      { ...configured, source: 'slides.pptx', ext: '.pptx' },
      { ...configured, source: 'sheet.xlsx', ext: '.xlsx' },
      { ...configured, source: 'page.html', ext: '.html' },
      { ...configured, source: 'scan.png', ext: '.png' },
      { ...configured, source: 'captions.vtt', ext: '.vtt' },
      { ...configured, source: 'call.wav', ext: '.wav' },
      { ...configured, source: 'paper.pdf', ext: '.pdf' },
    ]) {
      expect(processor.accepts(meta), meta.source).toBe(true)
    }
    for (const meta of [
      { source: 'package.json', ext: '.json' },
      { source: 'feed.xml', ext: '.xml' },
      { source: 'code.py', ext: '.py' },
      { source: 'notes.txt', ext: '.txt' },
      { source: 'notes.text', ext: '.text' },
      { source: 'server.log', ext: '.log' },
    ]) {
      expect(processor.accepts({ ...configured, ...meta }), meta.source).toBe(false)
    }
    expect(processor.accepts({ sourceType: 'document', source: 'report.docx', ext: '.docx', env: {} })).toBe(false)
    expect(processor.accepts({ sourceType: 'document', source: 'paper.pdf', ext: '.pdf', env: {} })).toBe(true)
  })

  it('sends the mapped Docling input format for non-PDF files', async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ task_id: 'task-docx', task_status: 'pending' }))
      .mockResolvedValueOnce(jsonResponse({ task_id: 'task-docx', task_status: 'success' }))
      .mockResolvedValueOnce(jsonResponse({ document: { md_content: '# Report\n\nConverted DOCX body.', json_content: { texts: [] } }, status: 'success' })) as any
    const out = await convertPdfWithDocling(bytes('PK fake docx'), {
      sourceType: 'document', source: 'report.docx', ext: '.docx',
    }, { SAIP_DOCLING_BASE_URL: 'http://docling.test:5001', SAIP_DOCLING_POLL_MS: '1', SAIP_DOCLING_TIMEOUT_MS: '2000' })
    expect(out.document.md_content).toContain('Converted DOCX body')
    const form = (globalThis.fetch as any).mock.calls[0][1].body as FormData
    expect(form.get('from_formats')).toBe('docx')
    expect((form.get('files') as File).name).toBe('report.docx')
  })

  it('fails visibly when the configured service cannot serve the conversion', async () => {
    globalThis.fetch = vi.fn().mockResolvedValueOnce(new Response('down', { status: 503 })) as any
    const processor = collect().find((item) => item.name === 'pdf-docling-processor')
    await expect(processor.process(bytes('%PDF'), {
      sourceType: 'document', source: 'paper.pdf', ext: '.pdf',
    })).rejects.toThrow(/docling service returned 503/)

    delete process.env.SAIP_DOCLING_BASE_URL
    await expect(processor.process(bytes('%PDF'), {
      sourceType: 'document', source: 'paper.pdf', ext: '.pdf',
    })).rejects.toThrow(/SAIP_DOCLING_BASE_URL is not configured/)
  })

  it('rejects an empty or malformed Docling response in the formatter', () => {
    expect(() => formatDoclingResponse({ document: { md_content: '  ' } }, { source: 'paper.pdf' }))
      .toThrow(/no markdown content/)
    expect(() => formatDoclingResponse(null, { source: 'paper.pdf' }))
      .toThrow(/no document/)
  })

  it('speaks the real multipart async protocol to a local HTTP Docling stand-in', async () => {
    const seen = []
    const server = createServer((req, res) => {
      seen.push({ url: req.url, method: req.method, contentType: req.headers['content-type'] })
      if (req.method === 'POST') {
        req.on('data', () => {})
        req.on('end', () => {
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ task_id: 'http-task', task_status: 'pending' }))
        })
        return
      }
      res.setHeader('content-type', 'application/json')
      if (req.url === '/v1/status/poll/http-task') {
        res.end(JSON.stringify({ task_id: 'http-task', task_status: 'success' }))
        return
      }
      if (req.url === '/v1/result/http-task') {
        res.end(JSON.stringify({ document: { md_content: '# HTTP title\n\nBody.' } }))
        return
      }
      res.statusCode = 404
      res.end('{}')
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    try {
      const result = await convertPdfWithDocling(bytes('%PDF'), { source: 'paper.pdf' }, {
        SAIP_DOCLING_BASE_URL: `http://127.0.0.1:${port}`,
        SAIP_DOCLING_TIMEOUT_MS: '2000',
        SAIP_DOCLING_POLL_MS: '1',
      })
      expect(result.document.md_content).toContain('# HTTP title')
      expect(seen[0]).toMatchObject({ url: '/v1/convert/file/async', method: 'POST' })
      expect(seen[0].contentType).toMatch(/^multipart\/form-data; boundary=/)
      expect(seen.map((entry) => entry.url)).toEqual([
        '/v1/convert/file/async', '/v1/status/poll/http-task', '/v1/result/http-task',
      ])
    } finally {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(() => resolve(undefined)))
    }
  })

  it('rehydrates stored assets when rendering DocLang to Markdown and HTML (#504)', async () => {
    const processor = collect().find((item) => item.name === 'pdf-docling-processor')
    const doclang = '<doclang version="0.11"><text>Figure caption</text><picture/></doclang>'
    const assets = [{ key: 'figure-1.png', alt: 'Figure 1', caption: 'Figure 1 caption' }]
    const mock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ task_id: 'render-asset', task_status: 'pending' }))
      .mockResolvedValueOnce(jsonResponse({ task_id: 'render-asset', task_status: 'success' }))
      .mockResolvedValueOnce(jsonResponse({ document: { md_content: 'Body\n\n<!-- 🖼️❌ Image not available. -->' }, status: 'success' }))
      .mockResolvedValueOnce(jsonResponse({ task_id: 'render-html', task_status: 'pending' }))
      .mockResolvedValueOnce(jsonResponse({ task_id: 'render-html', task_status: 'success' }))
      .mockResolvedValueOnce(jsonResponse({ document: { html_content: '<html><body><p>Body</p></body></html>' }, status: 'success' }))
    globalThis.fetch = mock as any
    const md = await processor.renderDocLang(doclang, 'md', {}, assets)
    expect(md.content).toContain('![Figure 1 caption](assets/figure-1.png)')
    expect(md.content).not.toContain('Image not available')
    expect(md.assets).toEqual(assets)
    const html = await processor.renderDocLang(doclang, 'html', {}, assets)
    expect(html.content).toContain('<img src="assets/figure-1.png"')
    expect(html.content).toContain('data-saip-asset="figure-1.png"')
  })
})
