import { convertPdfWithDocling, shouldUseDocling } from '../../lib/docling-client.js'
import { formatDoclingResponse } from '../formatters/docling-markdown.js'

const pdfDoclingProcessor = {
  name: 'pdf-docling-processor',
  // Outrank the built-in PDF.js fallback only when selected by the deployment's PDF parser mode.
  priority: 50,
  accepts: (meta) => meta.ext === '.pdf' && shouldUseDocling(meta.env),
  async process(content, meta) {
    const response = await convertPdfWithDocling(content, meta, meta.env)
    const formatted = formatDoclingResponse(response, meta)
    return {
      intermediate: formatted.intermediate,
      processedBy: 'pdf-docling-processor+docling-markdown-formatter',
      assets: formatted.assets,
      links: formatted.links,
    }
  },
}

export default pdfDoclingProcessor
