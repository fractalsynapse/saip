import type { DocProcessor } from '../../lib/doc-processor-contracts.js'
import { decodeUtf8, parseFrontmatter } from '../../lib/processor-support.js'

export const markdownProcessor: DocProcessor = {
  name: 'markdown-processor',
  accepts: (m) => m.ext === '.md' || m.ext === '.mdx',
  async process(content) {
    const { text, frontmatter } = parseFrontmatter(decodeUtf8(content))
    return { intermediate: text, processedBy: this.name, ...(frontmatter ? { frontmatter } : {}) }
  },
}
