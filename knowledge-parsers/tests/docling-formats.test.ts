import { describe, expect, it } from 'vitest'
import { DOCLING_FORMAT_VALUES, doclingFormatFor } from '../lib/docling-formats.js'

describe('Docling extension → InputFormat mapping (#502)', () => {
  it('maps the pinned Docling runtime document, office, image and media extensions', () => {
    const cases: Array<[string, string, string]> = [
      ['paper.pdf', '.pdf', 'pdf'],
      ['book.docx', '.docx', 'docx'],
      ['legacy.doc', '.doc', 'doc'],
      ['slides.pptx', '.pptx', 'pptx'],
      ['sheet.xlsx', '.xlsx', 'xlsx'],
      ['sheet.xls', '.xls', 'xls'],
      ['page.html', '.html', 'html'],
      ['page.xhtml', '.xhtml', 'html'],
      ['archive.mhtml', '.mhtml', 'mhtml'],
      ['readme.md', '.md', 'md'],
      ['doc.adoc', '.adoc', 'asciidoc'],
      ['data.csv', '.csv', 'csv'],
      ['scan.png', '.png', 'image'],
      ['photo.jpeg', '.jpeg', 'image'],
      ['captions.vtt', '.vtt', 'vtt'],
      ['paper.tex', '.tex', 'latex'],
      ['message.eml', '.eml', 'email'],
      ['book.epub', '.epub', 'epub'],
      ['notes.pages', '.pages', 'iwork_pages'],
      ['slides.key', '.key', 'iwork_keynote'],
      ['book.xlsx', '.xlsx', 'xlsx'],
      ['memo.wav', '.wav', 'audio'],
      ['clip.mp4', '.mp4', 'video'],
      ['event.ics', '.ics', 'calendar'],
    ]
    for (const [source, ext, format] of cases) {
      expect(doclingFormatFor({ source, ext }), `${source} → ${format}`).toBe(format)
    }
  })

  it('uses explicit suffixes for Docling document containers whose generic extension is ambiguous', () => {
    expect(doclingFormatFor({ source: 'doc.dclx', ext: '.dclx' })).toBe('dclx')
    expect(doclingFormatFor({ source: 'paper.jats', ext: '.jats' })).toBe('xml_jats')
    expect(doclingFormatFor({ source: 'paper.uspto.xml', ext: '.xml' })).toBe('xml_uspto')
    expect(doclingFormatFor({ source: 'report.xbrl', ext: '.xbrl' })).toBe('xml_xbrl')
    expect(doclingFormatFor({ source: 'document.dclg', ext: '.dclg' })).toBe('xml_doclang')
    expect(doclingFormatFor({ source: 'document.dclg.xml', ext: '.xml' })).toBe('xml_doclang')
    expect(doclingFormatFor({ source: 'export.docling.json', ext: '.json' })).toBe('json_docling')
    expect(doclingFormatFor({ source: 'archive.mets.tar.gz', ext: '.gz' })).toBe('mets_gbs')
    expect(doclingFormatFor({ source: 'site.wiki', ext: '.wiki' })).toBe('mediawiki')
    expect(doclingFormatFor({ source: 'site.wiki.gz', ext: '.gz' })).toBe('mediawiki')
  })

  it('leaves generic JSON/XML/archive containers and unsupported formats to local parsers', () => {
    for (const meta of [
      { source: 'package.json', ext: '.json' },
      { source: 'config.yaml', ext: '.yaml' },
      { source: 'code.py', ext: '.py' },
      { source: 'notes.txt', ext: '.txt' },
      { source: 'notes.text', ext: '.text' },
      { source: 'server.log', ext: '.log' },
      { source: 'feed.xml', ext: '.xml' },
      { source: 'bundle.tar.gz', ext: '.gz' },
      { source: 'unknown.xyz', ext: '.xyz' },
    ]) {
      expect(doclingFormatFor(meta), meta.source).toBeNull()
    }
  })

  it('has a non-empty advertised format set', () => {
    expect(DOCLING_FORMAT_VALUES.length).toBeGreaterThan(20)
    expect(DOCLING_FORMAT_VALUES).toEqual(expect.arrayContaining(['pdf', 'docx', 'image', 'audio', 'video', 'json_docling']))
  })
})
