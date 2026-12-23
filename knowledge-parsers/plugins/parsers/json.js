import { decode } from '../../lib/text.js'

const jsonProcessor = {
  name: 'json-processor',
  accepts: (meta) => String(meta.source || '').toLowerCase().endsWith('.json'),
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

export default jsonProcessor
