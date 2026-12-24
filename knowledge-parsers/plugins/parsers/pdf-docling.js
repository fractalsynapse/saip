import { DoclingError, convertWithDocling, doclingConfig } from '../../lib/docling-client.js'
import { doclingFormatFor } from '../../lib/docling-formats.js'
import { formatDoclingResponse } from '../formatters/docling-markdown.js'

const FORMATTER = 'docling-markdown-formatter'

const pdfDoclingProcessor = {
  name: 'pdf-docling-processor',
  // Docling is the primary parser for every format it advertises. PDFs are always
  // claimed so an unconfigured service fails visibly; other formats fall back to the
  // local parsers only when no Docling URL is configured.
  priority: 50,
  accepts: (meta) => {
    const format = doclingFormatFor(meta)
    if (!format) return false
    if (format === 'pdf') return true
    return Boolean(doclingConfig(meta.env ?? process.env).baseUrl)
  },
  async process(content, meta) {
    let response
    try {
      response = await convertWithDocling(content, meta, meta.env)
    } catch (error) {
      if (error instanceof DoclingError) {
        if (!error.formatter) error.formatter = FORMATTER
        throw error
      }
      throw new DoclingError('docling_conversion_failed', error?.message ?? String(error), { formatter: FORMATTER })
    }
    let formatted
    try {
      formatted = formatDoclingResponse(response, meta)
    } catch (error) {
      const taskId = response?.__saipTaskId ?? response?.task_id
      throw new DoclingError(
        'docling_malformed_result',
        `docling-markdown-formatter: ${error?.message ?? String(error)}`,
        {
          taskId: typeof taskId === 'string' ? taskId : undefined,
          phase: 'format',
          formatter: FORMATTER,
          serverMessage: Array.isArray(response?.errors) && response.errors.length
            ? JSON.stringify(response.errors).slice(0, 600) : undefined,
        },
      )
    }
    return {
      intermediate: formatted.intermediate,
      processedBy: `pdf-docling-processor+${FORMATTER}`,
      assets: formatted.assets,
      links: formatted.links,
    }
  },
}

export default pdfDoclingProcessor
