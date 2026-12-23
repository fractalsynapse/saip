import { baseName, decode, extOf, link, safeName, sha256 } from '../../lib/text.js'
import { imageDimensions, imageMime } from '../../lib/images.js'

const imageProcessor = {
  name: 'image-processor',
  accepts: (meta) => ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.tif', '.tiff', '.avif', '.svg'].includes(extOf(meta.source)),
  async process(content, meta) {
    const ext = extOf(meta.source)
    const key = safeName(baseName(meta.source))
    const dims = imageDimensions(content, ext)
    const mime = imageMime(ext)
    const asset = { key, mime, data: content, alt: baseName(meta.source), source: meta.source }
    if (ext === '.svg') {
      // SVG is text; keeping the markup means the training row retains every vector detail as well
      // as the binary asset entry for reconstruction.
      const text = decode(content)
      const links = []
      const hrefRegex = /(?:href|src)\s*=\s*["']([^"']+)["']/gi
      let m
      while ((m = hrefRegex.exec(text)) !== null) links.push(link('image', m[1], text, m.index, 'SVG reference'))
      return {
        intermediate: `<!-- language: svg; asset: assets/${key} -->\n${text}`,
        processedBy: 'svg-processor', assets: [asset], links,
      }
    }
    const descriptor = [
      `# Image: ${baseName(meta.source)}`, '',
      `- asset: assets/${key}`, `- mime: ${mime}`, `- bytes: ${content.byteLength}`,
      ...(dims ? [`- dimensions: ${dims[0]}x${dims[1]}`] : []),
      `- sha256: ${sha256(content)}`, '',
      `![${baseName(meta.source)}](assets/${key})`, '',
    ].join('\n')
    return { intermediate: descriptor, processedBy: 'image-processor', assets: [asset], links: [{ kind: 'image', target: `assets/${key}`, label: baseName(meta.source) }] }
  },
}

export default imageProcessor
