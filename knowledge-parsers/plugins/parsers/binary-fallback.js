import { baseName, decode, isLikelyText, safeName, sha256 } from '../../lib/text.js'

const fallbackProcessor = {
  name: 'binary-text-fallback-processor',
  // Repository ingestion must never silently skip a tracked file. Uploads retain the explicit
  // unsupported-type contract unless a specialised processor (image/text/etc.) claims them.
  accepts: (meta) => meta.sourceType === 'repository',
  async process(content, meta) {
    if (isLikelyText(content)) {
      return { intermediate: `# language: text\n${decode(content)}`, processedBy: 'plain-text-processor' }
    }
    const key = safeName(baseName(meta.source) || `binary-${sha256(content).slice(0, 12)}.bin`)
    const asset = { key, mime: 'application/octet-stream', data: content, alt: baseName(meta.source), source: meta.source }
    const descriptor = [
      `# Binary file: ${baseName(meta.source)}`, '',
      `- asset: assets/${key}`, `- bytes: ${content.byteLength}`, `- sha256: ${sha256(content)}`, '',
      `![${baseName(meta.source)}](assets/${key})`, '',
    ].join('\n')
    return { intermediate: descriptor, processedBy: 'binary-preserve-processor', assets: [asset], links: [{ kind: 'image', target: `assets/${key}`, label: baseName(meta.source) }] }
  },
}

export default fallbackProcessor
