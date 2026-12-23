import { baseName, decode, extOf } from '../../lib/text.js'
import { codeLanguages, specialCodeNames } from '../../lib/code-languages.js'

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

export default codeProcessor
