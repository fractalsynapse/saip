import { createHash } from 'node:crypto'
import { extractImages, extractText, getDocumentProxy } from 'unpdf'
import type { DocProcessor, PdfOcrBackend, ProcessedAsset, ProcessedLink } from '../../lib/doc-processor-contracts.js'

/**
 * PDF text extraction via PDF.js. A text-bearing PDF is converted locally; a valid PDF with no
 * extractable text (typically scanned) is either handed to the optional OCR backend or rejected.
 * This is the always-local fallback plugin; Docling is selected by its higher-priority plugin.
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
