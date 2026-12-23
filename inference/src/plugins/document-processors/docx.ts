import mammoth from 'mammoth'
import type { DocProcessor, ProcessedAsset, ProcessedLink } from '../../lib/doc-processor-contracts.js'

/** Word `.docx` text extraction via Mammoth. The binary bytes are read directly (never decoded as UTF-8). */
export const docxProcessor: DocProcessor = {
  name: 'docx-processor',
  accepts: (m) => m.ext === '.docx',
  async process(content, meta) {
    const assets: ProcessedAsset[] = []
    const links: ProcessedLink[] = []
    let counter = 0
    const extFor = (mime: string): string => {
      if (mime === 'image/png') return '.png'
      if (mime === 'image/jpeg') return '.jpg'
      if (mime === 'image/gif') return '.gif'
      if (mime === 'image/svg+xml') return '.svg'
      if (mime === 'image/webp') return '.webp'
      if (mime === 'image/bmp') return '.bmp'
      if (mime === 'image/tiff') return '.tiff'
      return '.bin'
    }
    let html: string
    try {
      const result = await mammoth.convertToHtml({ buffer: Buffer.from(content) }, {
        convertImage: mammoth.images.imgElement(async (image) => {
          counter += 1
          const buffer = await image.read()
          const key = `image-${counter}${extFor(image.contentType)}`
          assets.push({
            key, mime: image.contentType || 'application/octet-stream', data: new Uint8Array(buffer),
            alt: `Embedded image ${counter}`, source: meta.source,
          })
          return { src: `assets/${key}` }
        }),
      })
      html = result.value
    } catch (e) {
      throw new Error(`docx-processor: invalid DOCX: ${(e as Error).message}`)
    }
    const decode = (value: string): string => value
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    let text = html
      .replace(/<img\b[^>]*src="([^"]+)"[^>]*>/gi, (_m, src: string) => {
        links.push({ kind: 'image', target: src, label: 'Embedded image' })
        return `\n\n![Embedded image](${decode(src)})\n\n`
      })
      .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level: string, inner: string) => `\n${'#'.repeat(Number(level))} ${decode(inner.replace(/<[^>]+>/g, ''))}\n`)
      .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner: string) => `- ${decode(inner.replace(/<[^>]+>/g, ''))}\n`)
      .replace(/<\/(p|div|tr)>/gi, '\n')
      .replace(/<[^>]+>/g, '')
    text = decode(text).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
    if (!text.trim()) throw new Error('docx-processor: no extractable text')
    return { intermediate: text, processedBy: this.name, assets, links }
  },
}
