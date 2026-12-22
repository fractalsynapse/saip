/**
 * First-party knowledge parser adapters (#487).
 *
 * Each contribution implements the inference gateway's document-processor contract:
 * `{ name, accepts(meta), process(bytes, meta) -> { intermediate, processedBy, assets?, links? } }`.
 * The core gateway runs markdown/code/JSONL/PDF/DOCX first; these processors handle the rest of a
 * repository's tracked files. Anything not matched by a specialised processor reaches the fallback,
 * which keeps readable text as text and preserves every other byte as a linked asset.
 */
import { createHash } from 'node:crypto'

const TEXT_DECODER = new TextDecoder('utf-8', { fatal: false })
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const decode = (bytes) => TEXT_DECODER.decode(bytes)
const safeName = (value) => String(value || 'document').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^_+/, '') || 'document'
const baseName = (source) => String(source || '').split('/').pop() || 'document'
const extOf = (source) => {
  const m = String(source || '').match(/(\.[A-Za-z0-9]+)$/)
  return m ? m[1].toLowerCase() : ''
}

const isLikelyText = (bytes) => {
  if (bytes.byteLength === 0) return true
  let sample = bytes.subarray(0, Math.min(bytes.byteLength, 8192))
  let zeros = 0
  let nonText = 0
  for (const byte of sample) {
    if (byte === 0) zeros++
    else if (byte < 9 || (byte > 13 && byte < 32)) nonText++
  }
  return zeros === 0 && nonText / sample.length < 0.02
}

const link = (kind, target, text, start, label) => {
  const match = typeof target === 'string' && target.length > 0 ? text.indexOf(target, Math.max(0, start ?? 0)) : -1
  return {
    kind,
    target,
    ...(match >= 0 ? { char_range: [match, match + target.length] } : {}),
    ...(label ? { label } : {}),
  }
}

const imageDimensions = (bytes, ext) => {
  try {
    if (ext === '.png' && bytes.length >= 24) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      return [view.getUint32(16), view.getUint32(20)]
    }
    if (ext === '.gif' && bytes.length >= 10) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      return [view.getUint16(6, true), view.getUint16(8, true)]
    }
    if ((ext === '.jpg' || ext === '.jpeg') && bytes.length > 4) {
      let i = 2
      while (i + 9 < bytes.length) {
        if (bytes[i] !== 0xff) { i++; continue }
        const marker = bytes[i + 1]
        const length = (bytes[i + 2] << 8) + bytes[i + 3]
        if (marker >= 0xc0 && marker <= 0xc3 && i + 8 < bytes.length) {
          return [(bytes[i + 7] << 8) + bytes[i + 8], (bytes[i + 5] << 8) + bytes[i + 6]]
        }
        i += Math.max(2, length + 2)
      }
    }
    if (ext === '.svg') {
      const text = decode(bytes)
      const box = text.match(/viewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)/i)
      if (box) return [Math.round(Number(box[1])), Math.round(Number(box[2]))]
    }
  } catch { /* dimensions are descriptive only */ }
  return undefined
}

const imageMime = (ext) => ({
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.tif': 'image/tiff',
  '.tiff': 'image/tiff', '.avif': 'image/avif', '.svg': 'image/svg+xml',
}[ext] || 'application/octet-stream')

const imageProcessor = {
  name: 'image-processor',
  accepts: (meta) => ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.tif', '.tiff', '.avif', '.svg'].includes(extOf(meta.source)),
  async process(content, meta) {
    const ext = extOf(meta.source)
    const key = safeName(baseName(meta.source))
    const dims = imageDimensions(content, ext)
    const mime = imageMime(ext)
    const asset = { key, mime, data: content, alt: baseName(meta.source), source: meta.source }
    if (ext === '.svg') {
      // SVG is text; keeping the markup means the training row retains every vector detail as well
      // as the binary asset entry for reconstruction.
      const text = decode(content)
      const links = []
      const hrefRegex = /(?:href|src)\s*=\s*["']([^"']+)["']/gi
      let m
      while ((m = hrefRegex.exec(text)) !== null) links.push(link('image', m[1], text, m.index, 'SVG reference'))
      return {
        intermediate: `<!-- language: svg; asset: assets/${key} -->\n${text}`,
        processedBy: 'svg-processor', assets: [asset], links,
      }
    }
    const descriptor = [
      `# Image: ${baseName(meta.source)}`, '',
      `- asset: assets/${key}`, `- mime: ${mime}`, `- bytes: ${content.byteLength}`,
      ...(dims ? [`- dimensions: ${dims[0]}x${dims[1]}`] : []),
      `- sha256: ${sha256(content)}`, '',
      `![${baseName(meta.source)}](assets/${key})`, '',
    ].join('\n')
    return { intermediate: descriptor, processedBy: 'image-processor', assets: [asset], links: [{ kind: 'image', target: `assets/${key}`, label: baseName(meta.source) }] }
  },
}

const codeLanguages = {
  '.mjs': 'javascript', '.cjs': 'javascript', '.mts': 'typescript', '.cts': 'typescript',
  '.tsx': 'tsx', '.jsx': 'jsx', '.astro': 'astro', '.vue': 'vue', '.svelte': 'svelte',
  '.tf': 'hcl', '.hcl': 'hcl', '.sh': 'shell', '.bash': 'shell', '.zsh': 'shell', '.fish': 'fish',
  '.ps1': 'powershell', '.sql': 'sql', '.graphql': 'graphql', '.gql': 'graphql', '.proto': 'protobuf',
  '.dockerfile': 'dockerfile', '.mk': 'make', '.cmake': 'cmake', '.gradle': 'gradle',
  '.kt': 'kotlin', '.kts': 'kotlin', '.swift': 'swift', '.scala': 'scala', '.php': 'php',
  '.lua': 'lua', '.r': 'r', '.jl': 'julia', '.dart': 'dart', '.ex': 'elixir', '.exs': 'elixir',
  '.erl': 'erlang', '.hs': 'haskell', '.ml': 'ocaml', '.clj': 'clojure', '.pl': 'perl',
  '.nim': 'nim', '.zig': 'zig', '.asm': 'assembly', '.s': 'assembly', '.sol': 'solidity',
  '.c': 'c', '.cpp': 'cpp', '.h': 'c', '.hpp': 'cpp', '.css': 'css', '.scss': 'scss',
  '.less': 'less', '.txt': 'text', '.rst': 'rst', '.csv': 'csv', '.tsv': 'tsv',
}
const specialCodeNames = new Map([
  ['dockerfile', 'dockerfile'], ['makefile', 'make'], ['cmakelists.txt', 'cmake'],
])

const codeProcessor = {
  name: 'extra-code-processor',
  accepts: (meta) => {
    const ext = extOf(meta.source)
    if (codeLanguages[ext]) return true
    return specialCodeNames.has(baseName(meta.source).toLowerCase())
  },
  async process(content, meta) {
    const ext = extOf(meta.source)
    const language = codeLanguages[ext] || specialCodeNames.get(baseName(meta.source).toLowerCase()) || 'text'
    const text = decode(content)
    const links = []
    // Preserve every source byte, with a language marker as the first line. Code-structure
    // extraction runs on this exact text so its char offsets match the stored processed object.
    if (language === 'shell' || language === 'python' || language === 'javascript' || language === 'typescript' || language === 'tsx') {
      const importRegex = /(?:^|\n)\s*(?:import|from|source|require)\s+[^\n]+/g
      let m
      while ((m = importRegex.exec(text)) !== null) {
        const target = m[0].match(/['"]([^'"]+)['"]/)?.[1]
        if (target) links.push({ kind: 'import', target, ...(m.index >= 0 ? { char_range: [m.index, m.index + m[0].length] } : {}) })
      }
    }
    return { intermediate: `// language: ${language}\n${text}`, processedBy: 'extra-code-processor', links }
  },
}

const jsonProcessor = {
  name: 'json-processor',
  accepts: (meta) => extOf(meta.source) === '.json',
  async process(content) {
    const raw = decode(content)
    try {
      const parsed = JSON.parse(raw)
      return { intermediate: `// language: json\n${JSON.stringify(parsed, null, 2)}\n`, processedBy: 'json-processor' }
    } catch {
      // Invalid JSON is still source data; retain every byte and name the parse failure instead of
      // dropping the tracked file.
      return { intermediate: `// language: json; parse_error: invalid JSON\n${raw}`, processedBy: 'json-processor' }
    }
  },
}

const yamlProcessor = {
  name: 'yaml-toml-processor',
  accepts: (meta) => ['.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf', '.properties'].includes(extOf(meta.source)),
  async process(content, meta) {
    const ext = extOf(meta.source)
    const raw = decode(content)
    // Keep comments and ordering intact; the language marker tells the model how to read the block.
    const keys = []
    for (const line of raw.split('\n')) {
      const m = line.match(/^([A-Za-z0-9_.-]+)\s*[:=]/)
      if (m && keys.length < 40 && !keys.includes(m[1])) keys.push(m[1])
    }
    return {
      intermediate: `# language: ${ext.slice(1)}${keys.length ? `; top-level keys: ${keys.join(', ')}` : ''}\n${raw}`,
      processedBy: 'yaml-toml-processor',
    }
  },
}

const markupProcessor = {
  name: 'markup-processor',
  accepts: (meta) => ['.html', '.htm', '.xml', '.xhtml'].includes(extOf(meta.source)),
  async process(content, meta) {
    const ext = extOf(meta.source)
    const text = decode(content)
    const links = []
    const attrRegex = /<(?:a|img|link|script)\b[^>]*?(?:href|src)\s*=\s*["']([^"']+)["']/gi
    let m
    while ((m = attrRegex.exec(text)) !== null) {
      links.push(link(m[0].trim().startsWith('<img') ? 'image' : 'url', m[1], text, m.index, ext))
    }
    return { intermediate: `<!-- language: ${ext.slice(1)} -->\n${text}`, processedBy: 'markup-processor', links }
  },
}

const plainTextProcessor = {
  name: 'plain-text-processor',
  accepts: (meta) => ['.txt', '.rst', '.example', '.dev', '.vllm', '.worker', '.env'].includes(extOf(meta.source))
    || ['license', 'copying', 'notice', 'authors', 'corpus_host', 'readme'].includes(baseName(meta.source).toLowerCase()),
  async process(content, meta) {
    return { intermediate: `# language: ${extOf(meta.source).slice(1) || 'text'}\n${decode(content)}`, processedBy: 'plain-text-processor' }
  },
}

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

export default function register(context) {
  // Registration order is dispatch order; the fallback must stay last.
  for (const processor of [
    jsonProcessor, yamlProcessor, markupProcessor, codeProcessor, plainTextProcessor, imageProcessor, fallbackProcessor,
  ]) context.add('document-processor', processor.name, processor)
}
