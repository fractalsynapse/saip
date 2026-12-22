import mammoth from 'mammoth'
import { extractText, getDocumentProxy } from 'unpdf'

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
}

export interface ProcessedDoc {
  intermediate: string
  processedBy: string
  /** Parsed frontmatter metadata (YAML). Present when the source document contains a YAML frontmatter block. (#376 Phase 1c) */
  frontmatter?: Record<string, unknown>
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
    async process(content) {
      let text: string
      let pdf: Awaited<ReturnType<typeof getDocumentProxy>> | undefined
      try {
        pdf = await getDocumentProxy(content, { verbosity: 0 })
        const result = await extractText(pdf, { mergePages: true })
        text = Array.isArray(result.text) ? result.text.join('\n') : result.text
      } catch (e) {
        throw new Error(`pdf-processor: invalid PDF: ${(e as Error).message}`)
      } finally {
        if (pdf) {
          try { await pdf.loadingTask.destroy() } catch { /* best effort cleanup */ }
        }
      }
      if (text.trim()) return { intermediate: text, processedBy: 'pdf-processor' }
      if (ocr) {
        let ocrText: string
        try {
          ocrText = await ocr.extractText(content)
        } catch (e) {
          throw new Error(`pdf-processor: OCR backend "${ocr.name}" failed: ${(e as Error).message}`)
        }
        if (ocrText.trim()) return { intermediate: ocrText, processedBy: `pdf-processor+${ocr.name}` }
      }
      throw new Error('pdf-processor: no extractable text (the PDF may be scanned); no OCR backend is configured')
    },
  }
}

export const pdfProcessor: DocProcessor = createPdfProcessor()

/** Word `.docx` text extraction via Mammoth. The binary bytes are read directly (never decoded as UTF-8). */
export const docxProcessor: DocProcessor = {
  name: 'docx-processor',
  accepts: (m) => m.ext === '.docx',
  async process(content) {
    let text: string
    try {
      const result = await mammoth.extractRawText({ buffer: Buffer.from(content) })
      text = result.value
    } catch (e) {
      throw new Error(`docx-processor: invalid DOCX: ${(e as Error).message}`)
    }
    if (!text.trim()) throw new Error('docx-processor: no extractable text')
    return { intermediate: text, processedBy: this.name }
  },
}

export const BUILTIN_PROCESSORS: DocProcessor[] = [markdownProcessor, codeProcessor, jsonlProcessor, pdfProcessor, docxProcessor]

export function processorFor(meta: ProcessMeta, registered: DocProcessor[] = BUILTIN_PROCESSORS): DocProcessor | undefined {
  return registered.find((p) => p.accepts(meta))
}
