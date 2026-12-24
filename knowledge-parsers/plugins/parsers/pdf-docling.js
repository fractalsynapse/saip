import { DoclingError, convertWithDocling, doclingConfig, renderDocLangWithDocling } from '../../lib/docling-client.js'
import { doclingFormatFor } from '../../lib/docling-formats.js'
import { formatDoclingResponse } from '../formatters/docling-markdown.js'

const FORMATTER = 'docling-markdown-formatter'
const assetName = (asset) => asset.caption || asset.alt || asset.key

function rehydrateMarkdownAssets(markdown, assets = []) {
  let index = 0
  let out = markdown.replace(/<!--[\s\S]*?Image not available[\s\S]*?-->/g, () => {
    const asset = assets[index++]
    return asset ? `![${assetName(asset)}](assets/${asset.key})` : ''
  })
  for (const asset of assets.slice(index)) out += `\n\n![${assetName(asset)}](assets/${asset.key})`
  return out
}

function appendHtmlAssets(html, assets = []) {
  if (!assets.length) return html
  const figures = assets.map((asset) => `<figure data-saip-asset="${asset.key}"><img src="assets/${asset.key}" alt="${assetName(asset).replace(/"/g, '&quot;')}"><figcaption>${assetName(asset)}</figcaption></figure>`).join('\n')
  return html.includes('</body>') ? html.replace('</body>', `<section class="saip-assets">\n${figures}\n</section>\n</body>`) : `${html}\n${figures}`
}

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
  async renderDocLang(doclang, format, meta, assets = []) {
    const result = await renderDocLangWithDocling(doclang, format, meta?.env ?? process.env)
    if (format === 'md' && typeof result.content === 'string') result.content = rehydrateMarkdownAssets(result.content, assets)
    if (format === 'html' && typeof result.content === 'string') result.content = appendHtmlAssets(result.content, assets)
    return { ...result, assets }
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
    const doclang = response?.document?.doclang_content
    if (typeof doclang !== 'string' || !doclang.trim()) {
      throw new DoclingError('docling_malformed_result', 'docling response contained no DocLang content', { phase: 'format', formatter: FORMATTER })
    }
    return {
      intermediate: formatted.intermediate,
      processedBy: `pdf-docling-processor+${FORMATTER}`,
      doclang,
      assets: formatted.assets,
      links: formatted.links,
    }
  },
}

export default pdfDoclingProcessor
