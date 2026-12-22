import { decode, extOf, link } from '../../lib/text.js'

const markupProcessor = {
  name: 'markup-processor',
  accepts: (meta) => ['.html', '.htm', '.xml', '.xhtml'].includes(extOf(meta.source)),
  async process(content, meta) {
    const ext = extOf(meta.source)
    const text = decode(content)
    const links = []
    const attrRegex = /<(?:a|img|link|script)\b[^>]*?(?:href|src)\s*=\s*["']([^"']+)["']/gi
    let m
    while ((m = attrRegex.exec(text)) !== null) {
      links.push(link(m[0].trim().startsWith('<img') ? 'image' : 'url', m[1], text, m.index, ext))
    }
    return { intermediate: `<!-- language: ${ext.slice(1)} -->\n${text}`, processedBy: 'markup-processor', links }
  },
}

export default markupProcessor
