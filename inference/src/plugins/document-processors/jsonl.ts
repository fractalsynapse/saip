import type { DocProcessor } from '../../lib/doc-processor-contracts.js'
import { decodeUtf8 } from '../../lib/processor-support.js'

export const jsonlProcessor: DocProcessor = {
  name: 'jsonl-processor',
  accepts: (m) => m.ext === '.jsonl' || m.sourceType === 'dataset',
  async process(content) {
    const text = decodeUtf8(content)
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean)
    let count = 0
    for (const line of lines) {
      try { JSON.parse(line); count++ } catch { throw new Error(`invalid JSONL line: ${line.slice(0, 40)}`) }
    }
    return { intermediate: `${count} records\n` + lines.join('\n'), processedBy: this.name }
  },
}
