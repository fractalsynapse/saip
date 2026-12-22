import { createHash } from 'node:crypto'
import { DOCLING_PAGE_BREAK } from '../../lib/docling-client.js'

const normalize = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()

function collectFurniture(value, out) {
  if (!value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) collectFurniture(item, out)
    return
  }
  const label = typeof value.label === 'string' ? value.label : ''
  if ((label === 'page_header' || label === 'page_footer') && typeof value.text === 'string') {
    const normalized = normalize(value.text)
    if (normalized) out.add(normalized)
  }
  for (const child of Object.values(value)) collectFurniture(child, out)
}

const EXT_BY_MIME = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
}

/**
 * Convert a docling-serve result into SAIP's canonical Markdown.
 *
 * Docling already converts its DocLang page representation through DoclingDocument into Markdown;
 * this formatter owns the SAIP-specific normalization: page-provenance comments, removal of
 * furniture identified in the structured response, and extraction of embedded picture bytes into
 * stable asset files. It never creates `# Page N` synthetic headings.
 */
export function formatDoclingResponse(response, meta) {
  const document = response?.document ?? response?.content ?? response
  if (!document || typeof document !== 'object') {
    throw new Error('docling-markdown-formatter: response has no document')
  }
  let markdown = typeof document.md_content === 'string' ? document.md_content : ''
  if (!markdown.trim()) {
    const errors = Array.isArray(response?.errors) && response.errors.length
      ? `: ${JSON.stringify(response.errors).slice(0, 400)}`
      : ''
    throw new Error(`docling-markdown-formatter: response contained no markdown content${errors}`)
  }

  const furniture = new Set()
  collectFurniture(document.json_content, furniture)
  if (furniture.size > 0) {
    markdown = markdown.split('\n').filter((line) => {
      const normalized = normalize(line)
      return !normalized || !furniture.has(normalized)
    }).join('\n')
  }

  // Convert Docling's page-break placeholder into neutral page-provenance comments. The first page
  // is implicit; every subsequent page starts at its marker. No page heading enters the document
  // structure graph.
  if (markdown.includes(DOCLING_PAGE_BREAK)) {
    const pages = markdown.split(DOCLING_PAGE_BREAK)
    markdown = pages.map((page, index) => index === 0
      ? page
      : `${index > 0 ? `<!-- page: ${index + 1} -->\n\n` : ''}${page.replace(/^\n+/, '')}`).join('')
  }

  const assets = []
  const links = []
  const byHash = new Map()
  const imageRegex = /!\[([^\]]*)\]\((data:image\/([a-zA-Z0-9.+-]+);base64,([^)]+))\)/g
  markdown = markdown.replace(imageRegex, (whole, alt, _uri, subtype, base64) => {
    const mime = `image/${subtype.toLowerCase()}`
    const clean = String(base64).replace(/\s+/g, '')
    let bytes
    try { bytes = Buffer.from(clean, 'base64') } catch { return whole }
    if (!bytes.length) return whole
    const sha = createHash('sha256').update(bytes).digest('hex')
    let key = byHash.get(sha)
    if (!key) {
      key = `figure-${byHash.size + 1}${EXT_BY_MIME[mime] ?? '.bin'}`
      byHash.set(sha, key)
      assets.push({
        key,
        mime,
        data: new Uint8Array(bytes),
        alt: normalize(alt) || key,
        source: meta?.source,
      })
    }
    links.push({ kind: 'image', target: `assets/${key}`, label: normalize(alt) || key })
    return `![${alt}](assets/${key})`
  })

  return { intermediate: markdown.trim(), assets, links }
}

export default {
  name: 'docling-markdown-formatter',
  format: formatDoclingResponse,
}
