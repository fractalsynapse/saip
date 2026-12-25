import { baseName, decode, extOf } from '../../lib/text.js'

const plainTextProcessor = {
  name: 'plain-text-processor',
  accepts: (meta) => ['.txt', '.text', '.log', '.rst', '.example', '.dev', '.vllm', '.worker', '.env'].includes(extOf(meta.source))
    || ['license', 'copying', 'notice', 'authors', 'corpus_host', 'readme'].includes(baseName(meta.source).toLowerCase()),
  async process(content, meta) {
    return { intermediate: `# language: ${extOf(meta.source).slice(1) || 'text'}\n${decode(content)}`, processedBy: 'plain-text-processor' }
  },
}

export default plainTextProcessor
