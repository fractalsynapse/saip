import { createHash } from 'node:crypto'
import mammoth from 'mammoth'
import { extractImages, extractText, getDocumentProxy } from 'unpdf'

/**
 * Document processor plugins (data type registry). Each converts a raw upload
 * into an intermediate text format that training strategy plugins consume.
 * Processors transform; they never chunk or index. New formats register here.
 *
 * #376 Phase 1d: processors are now async and accept Uint8Array input.
 * This enables binary-capable processing (PDF, images) and async operations
 * (OCR, model-assisted extraction). Text-based processors decode UTF-8 internally.
 */

export interface ProcessMeta {
  sourceType: 'document' | 'repository' | 'dataset'
  ext?: string
  /** Original source path/URL, useful for image names and graph links. */
  source?: string
}

/** A binary asset preserved from a document (embedded image or a tracked image file). */
export interface ProcessedAsset {
  /** Filename under knowledge/<doc-id>/assets/ (already sanitized, no path traversal). */
  key: string
  mime: string
  data: Uint8Array
  alt?: string
  /** Page number / original relationship for provenance. */
  source?: string
}

/** An outbound reference/link parsed from a document, with its position in the intermediate text. */
export interface ProcessedLink {
  kind: 'markdown' | 'image' | 'import' | 'reference' | 'url'
  target: string
  char_range?: [number, number]
  label?: string
}

export interface ProcessedDoc {
  intermediate: string
  processedBy: string
  /** Parsed frontmatter metadata (YAML). Present when the source document contains a YAML frontmatter block. (#376 Phase 1c) */
  frontmatter?: Record<string, unknown>
  /** Binary assets preserved from the source; written alongside processed.md and linked in the graph. */
  assets?: ProcessedAsset[]
  /** Links/references extracted by the processor for graph construction. */
  links?: ProcessedLink[]
}

/**
 * Document processor plugin contract (#376 Phase 1d).
 * Async to support OCR, model-assisted parsing, and I/O-bound operations.
 * Accepts Uint8Array to support binary inputs (PDF, images, archives).
 */
export interface DocProcessor {
  name: string
  accepts(meta: ProcessMeta): boolean
  process(content: Uint8Array, meta: ProcessMeta): Promise<ProcessedDoc>
}

/**
 * Optional OCR/converter seam for PDFs whose pages have no extractable text (#422). The built-in
 * gateway supplies no OCR backend; a deployment or extension can pass one to `createPdfProcessor`.
 */
export interface PdfOcrBackend {
  name: string
  extractText(content: Uint8Array): Promise<string>
}

/** Decode UTF-8 bytes to string. Shared helper for text-based processors. */
const decodeUtf8 = (bytes: Uint8Array): string => new TextDecoder('utf-8', { fatal: false }).decode(bytes)

/** Parse and extract YAML frontmatter from markdown content. Returns parsed metadata and stripped text. (#376 Phase 1c) */
function parseFrontmatter(s: string): { text: string; frontmatter?: Record<string, unknown> } {
  const match = s.match(/^---\n([\s\S]*?)\n---\n?/)
  if (!match) return { text: s }
  try {
    // Lazy import to avoid loading yaml for non-markdown processors
    const { parse } = require('yaml') as typeof import('yaml')
    const parsed = parse(match[1])
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { text: s.slice(match[0].length), frontmatter: parsed as Record<string, unknown> }
    }
  } catch { /* invalid YAML — strip but don't preserve */ }
  return { text: s.slice(match[0].length) }
}

export const markdownProcessor: DocProcessor = {
  name: 'markdown-processor',
  accepts: (m) => m.ext === '.md' || m.ext === '.mdx',
  async process(content) {
    const { text, frontmatter } = parseFrontmatter(decodeUtf8(content))
    return { intermediate: text, processedBy: this.name, ...(frontmatter ? { frontmatter } : {}) }
  },
}

const LANG_BY_EXT: Record<string, string> = {
  '.py': 'python', '.ts': 'typescript', '.js': 'javascript', '.rs': 'rust', '.go': 'go', '.java': 'java', '.rb': 'ruby',
}

export const codeProcessor: DocProcessor = {
  name: 'code-processor',
  accepts: (m) => !!m.ext && m.ext in LANG_BY_EXT,
  async process(content, m) {
    const lang = LANG_BY_EXT[m.ext ?? ''] ?? 'text'
    return { intermediate: `// language: ${lang}\n${decodeUtf8(content)}`, processedBy: this.name }
  },
}

export const jsonlProcessor: DocProcessor = {
  name: 'jsonl-processor',
  accepts: (m) => m.ext === '.jsonl' || m.sourceType === 'dataset',
  async process(content) {
    const text = decodeUtf8(content)
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean)
    let count = 0
    for (const line of lines) {
      try { JSON.parse(line); count++ } catch { throw new Error(`invalid JSONL line: ${line.slice(0, 40)}`) }
    }
    return { intermediate: `${count} records\n` + lines.join('\n'), processedBy: this.name }
  },
}

/**
 * PDF text extraction via PDF.js. A text-bearing PDF is converted locally; a valid PDF with no
 * extractable text (typically scanned) is either handed to the optional OCR backend or rejected.
 */
export function createPdfProcessor(ocr?: PdfOcrBackend): DocProcessor {
  return {
    name: 'pdf-processor',
    accepts: (m) => m.ext === '.pdf',
    async process(content, meta) {
      let text = ''
      let pdf: Awaited<ReturnType<typeof getDocumentProxy>> | undefined
      const assets: ProcessedAsset[] = []
      const links: ProcessedLink[] = []
      let hasPageText = false
      try {
        pdf = await getDocumentProxy(content, { verbosity: 0 })
        const result = await extractText(pdf, { mergePages: false })
        const pages = Array.isArray(result.text) ? result.text : [String(result.text ?? '')]
        hasPageText = pages.some((page) => page.trim().length > 0)
        const seen = new Set<string>()
        const parts: string[] = []
        const pageCount = Math.max(pages.length, pdf.numPages ?? 0)
        for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
          const pageText = pages[pageNumber - 1] ?? ''
          parts.push(`# Page ${pageNumber}`)
          if (pageText.trim()) parts.push(pageText)
          let images: Awaited<ReturnType<typeof extractImages>> = []
          try {
            images = await extractImages(pdf, pageNumber, { format: 'png' })
          } catch { /* an image decode failure must not lose the page text */ }
          for (let imageIndex = 0; imageIndex < images.length; imageIndex++) {
            const image = images[imageIndex]
            const hash = createHash('sha256').update(image.data).digest('hex')
            const key = `page-${pageNumber}-image-${imageIndex + 1}.png`
            if (!seen.has(hash)) {
              seen.add(hash)
              assets.push({
                key, mime: 'image/png', data: image.data,
                alt: `Page ${pageNumber} image ${imageIndex + 1} (${image.width}x${image.height})`,
                source: `page:${pageNumber}#${image.key ?? 'inline'}`,
              })
            }
            const label = `![Page ${pageNumber} image ${imageIndex + 1} (${image.width}x${image.height})](assets/${key})`
            parts.push(label)
            links.push({ kind: 'image', target: `assets/${key}`, label: `Page ${pageNumber} image ${imageIndex + 1}` })
          }
        }
        text = parts.join('\n\n')
      } catch (e) {
        throw new Error(`pdf-processor: invalid PDF: ${(e as Error).message}`)
      } finally {
        if (pdf) {
          try { await pdf.loadingTask.destroy() } catch { /* best effort cleanup */ }
        }
      }
      if (!hasPageText) {
        if (ocr) {
          let ocrText: string
          try {
            ocrText = await ocr.extractText(content)
          } catch (e) {
            throw new Error(`pdf-processor: OCR backend "${ocr.name}" failed: ${(e as Error).message}`)
          }
          if (ocrText.trim()) return { intermediate: ocrText, processedBy: `pdf-processor+${ocr.name}`, assets, links }
        }
        if (assets.length === 0) {
          if (meta.sourceType === 'repository') {
            return {
              intermediate: `${text}\n\n[PDF has no extractable text or images; source bytes preserved as a tracked repository file.]`,
              processedBy: 'pdf-processor', assets, links,
            }
          }
          throw new Error('pdf-processor: no extractable text (the PDF may be scanned); no OCR backend is configured')
        }
        return { intermediate: text, processedBy: 'pdf-processor', assets, links }
      }
      return { intermediate: text, processedBy: 'pdf-processor', assets, links }
    },
  }
}

export const pdfProcessor: DocProcessor = createPdfProcessor()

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

export const BUILTIN_PROCESSORS: DocProcessor[] = [markdownProcessor, codeProcessor, jsonlProcessor, pdfProcessor, docxProcessor]

export function processorFor(meta: ProcessMeta, registered: DocProcessor[] = BUILTIN_PROCESSORS): DocProcessor | undefined {
  return registered.find((p) => p.accepts(meta))
}
