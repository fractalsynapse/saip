import { decode, extOf } from '../../lib/text.js'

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

export default yamlProcessor
