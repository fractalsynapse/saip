import type { DocProcessor } from '../../lib/doc-processor-contracts.js'
import { decodeUtf8 } from '../../lib/processor-support.js'

const LANG_BY_EXT: Record<string, string> = {
  '.py': 'python', '.ts': 'typescript', '.js': 'javascript', '.rs': 'rust', '.go': 'go', '.java': 'java', '.rb': 'ruby',
}

export const codeProcessor: DocProcessor = {
  name: 'code-processor',
  accepts: (m) => !!m.ext && m.ext in LANG_BY_EXT,
  async process(content, m) {
    const lang = LANG_BY_EXT[m.ext ?? ''] ?? 'text'
    return { intermediate: `// language: ${lang}\n${decodeUtf8(content)}`, processedBy: this.name }
  },
}
