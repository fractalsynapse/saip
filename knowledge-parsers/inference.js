/**
 * Registration manifest for the first-party knowledge parser plugins.
 *
 * Format-specific implementation lives in `plugins/parsers/*` and `plugins/formatters/*`; this file
 * only registers the parser contributions in dispatch order. The repository fallback stays last.
 */
import pdfDocling from './plugins/parsers/pdf-docling.js'
import jsonProcessor from './plugins/parsers/json.js'
import yamlProcessor from './plugins/parsers/yaml-toml.js'
import markupProcessor from './plugins/parsers/markup.js'
import extraCodeProcessor from './plugins/parsers/extra-code.js'
import plainTextProcessor from './plugins/parsers/plain-text.js'
import imageProcessor from './plugins/parsers/image.js'
import fallbackProcessor from './plugins/parsers/binary-fallback.js'

export default function register(context) {
  // Registration order is dispatch order for equal priorities; the fallback must stay last.
  for (const processor of [
    pdfDocling, jsonProcessor, yamlProcessor, markupProcessor, extraCodeProcessor,
    plainTextProcessor, imageProcessor, fallbackProcessor,
  ]) context.add('document-processor', processor.name, processor)
}
