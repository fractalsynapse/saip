/**
 * Document processor contracts and dispatch. Format-specific implementations live in
 * `plugins/document-processors/*`; extension packages contribute additional plugins through the
 * standard document-processor contract.
 */
import type { DocProcessor, ProcessMeta } from './doc-processor-contracts.js'
import { markdownProcessor } from '../plugins/document-processors/markdown.js'
import { codeProcessor } from '../plugins/document-processors/code.js'
import { jsonlProcessor } from '../plugins/document-processors/jsonl.js'
import { pdfProcessor } from '../plugins/document-processors/pdf-pdfjs.js'
import { docxProcessor } from '../plugins/document-processors/docx.js'

export * from './doc-processor-contracts.js'
export { markdownProcessor, codeProcessor, jsonlProcessor, pdfProcessor, docxProcessor }
export { createPdfProcessor } from '../plugins/document-processors/pdf-pdfjs.js'

export const BUILTIN_PROCESSORS: DocProcessor[] = [markdownProcessor, codeProcessor, jsonlProcessor, pdfProcessor, docxProcessor]

/**
 * Pick the accepting processor with the highest priority. Equal priorities preserve registration
 * order, so the built-in registry and repository fallback retain their historical dispatch unless
 * a plugin explicitly outranks them (for example the configured Docling PDF parser).
 */
export function processorFor(meta: ProcessMeta, registered: DocProcessor[] = BUILTIN_PROCESSORS): DocProcessor | undefined {
  let selected: DocProcessor | undefined
  for (const processor of registered) {
    if (!processor.accepts(meta)) continue
    if (!selected || (processor.priority ?? 0) > (selected.priority ?? 0)) selected = processor
  }
  return selected
}
