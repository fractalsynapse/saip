import { DoclingError, convertPdfWithDocling, shouldUseDocling } from '../../lib/docling-client.js'
import { formatDoclingResponse } from '../formatters/docling-markdown.js'

const FORMATTER = 'docling-markdown-formatter'

const pdfDoclingProcessor = {
  name: 'pdf-docling-processor',
  // Outrank the built-in PDF.js fallback only when selected by the deployment's PDF parser mode.
  priority: 50,
  accepts: (meta) => meta.ext === '.pdf' && shouldUseDocling(meta.env),
  async process(content, meta) {
    let response
    try {
      response = await convertPdfWithDocling(content, meta, meta.env)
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
