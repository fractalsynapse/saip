import { describe, it, expect } from 'vitest'
import register from '../inference.js'

function collect() {
  const out: Array<{ kind: string; name: string; value: any }> = []
  register({ add: (kind: string, name: string, value: any) => out.push({ kind, name, value }) })
  return out.filter((item) => item.kind === 'document-processor').map((item) => item.value)
}
const processors = collect()
const byName = (name: string) => processors.find((p) => p.name === name)
const bytes = (text: string) => new TextEncoder().encode(text)

describe('@saip/knowledge-parsers processors (#487)', () => {
  it('registers specialized processors before the repository fallback', () => {
    expect(processors.map((p) => p.name)).toEqual([
      'pdf-docling-processor', 'json-processor', 'yaml-toml-processor', 'markup-processor', 'extra-code-processor',
      'plain-text-processor', 'image-processor', 'binary-text-fallback-processor',
    ])
    expect(byName('binary-text-fallback-processor').accepts({ sourceType: 'repository', source: 'x.unknown' })).toBe(true)
    expect(byName('binary-text-fallback-processor').accepts({ sourceType: 'document', source: 'x.zip' })).toBe(false)
  })

  it('parses JSON, YAML/TOML and markup according to type', async () => {
    const json = await byName('json-processor').process(bytes('{"a":1,"b":[2]}'), { sourceType: 'repository', source: 'package.json', ext: '.json' })
    expect(json.processedBy).toBe('json-processor')
    expect(json.intermediate).toContain('// language: json')
    expect(json.intermediate).toContain('"a": 1')

    const yaml = await byName('yaml-toml-processor').process(bytes('name: demo\nitems:\n  - one\n'), { sourceType: 'repository', source: 'config.yml', ext: '.yml' })
    expect(yaml.intermediate).toContain('top-level keys: name, items')
    expect(yaml.intermediate).toContain('name: demo')

    const html = await byName('markup-processor').process(bytes('<a href="./docs/a.md">A</a><img src="image.png">'), { sourceType: 'repository', source: 'index.html', ext: '.html' })
    expect(html.intermediate).toContain('<!-- language: html -->')
    expect(html.links).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'url', target: './docs/a.md' }),
      expect.objectContaining({ kind: 'image', target: 'image.png' }),
    ]))
  })

  it('parses extra code languages and preserves every byte', async () => {
    const source = 'export const x = 1\nimport { y } from "./y.mjs"\n'
    const out = await byName('extra-code-processor').process(bytes(source), { sourceType: 'repository', source: 'src/x.mjs', ext: '.mjs' })
    expect(out.intermediate).toContain('// language: javascript')
    expect(out.intermediate).toContain(source)
    expect(out.links?.[0]).toMatchObject({ kind: 'import', target: './y.mjs' })
    expect(byName('extra-code-processor').accepts({ sourceType: 'repository', source: 'Dockerfile' })).toBe(true)
  })

  it('routes plain text and logs to the local plain-text processor', async () => {
    for (const [source, ext, language] of [
      ['notes.txt', '.txt', 'txt'],
      ['notes.text', '.text', 'text'],
      ['server.log', '.log', 'log'],
    ] as const) {
      expect(byName('plain-text-processor').accepts({ sourceType: 'document', source, ext })).toBe(true)
      expect(byName('extra-code-processor').accepts({ sourceType: 'document', source, ext })).toBe(false)
      const out = await byName('plain-text-processor').process(bytes('line one\nline two\n'), { sourceType: 'document', source, ext })
      expect(out.processedBy).toBe('plain-text-processor')
      expect(out.intermediate).toContain(`# language: ${language}`)
      expect(out.intermediate).toContain('line one')
    }
  })

  it('preserves image bytes and SVG markup as assets', async () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex')
    const image = await byName('image-processor').process(png, { sourceType: 'repository', source: 'docs/logo.png', ext: '.png' })
    expect(image.assets?.[0]).toMatchObject({ key: 'logo.png', mime: 'image/png' })
    expect(image.assets?.[0].data).toEqual(png)
    expect(image.intermediate).toContain('assets/logo.png')

    const svg = await byName('image-processor').process(bytes('<svg viewBox="0 0 10 20"><path d="M0 0"/></svg>'), { sourceType: 'repository', source: 'site/favicon.svg', ext: '.svg' })
    expect(svg.processedBy).toBe('svg-processor')
    expect(svg.intermediate).toContain('<svg viewBox="0 0 10 20">')
    expect(svg.assets?.[0]).toMatchObject({ key: 'favicon.svg', mime: 'image/svg+xml' })
  })

  it('keeps readable unknown repository files as text and binary ones as assets', async () => {
    const text = await byName('binary-text-fallback-processor').process(bytes('license text\n'), { sourceType: 'repository', source: 'LICENSE', ext: undefined })
    expect(text.processedBy).toBe('plain-text-processor')
    expect(text.intermediate).toContain('license text')
    const binary = await byName('binary-text-fallback-processor').process(new Uint8Array([0, 1, 2, 255, 0, 4]), { sourceType: 'repository', source: 'data.bin', ext: '.bin' })
    expect(binary.processedBy).toBe('binary-preserve-processor')
    expect(binary.assets?.[0].data).toEqual(new Uint8Array([0, 1, 2, 255, 0, 4]))
  })
})
