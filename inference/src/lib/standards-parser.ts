/**
 * Standards/RFC parser (#376 Phase 4d).
 *
 * Parses RFC-style and standards documents into structured sections with
 * requirement levels (MUST/SHOULD/MAY per RFC 2119), cross-references,
 * and normative/informative section classification.
 *
 * This is the backbone of engineer specialization for protocol and API
 * standards knowledge.
 */

/** Requirement level per RFC 2119. */
export type RequirementLevel = 'MUST' | 'MUST NOT' | 'SHOULD' | 'SHOULD NOT' | 'MAY' | 'REQUIRED' | 'RECOMMENDED' | 'NOT RECOMMENDED' | 'OPTIONAL'

/** A requirement statement extracted from a standards document. */
export interface Requirement {
  /** The requirement level keyword. */
  level: RequirementLevel
  /** The sentence containing the requirement. */
  text: string
  /** Section title where this requirement appears. */
  section?: string
}

/** A section in a standards document. */
export interface StandardSection {
  title: string
  depth: number
  char_range: [number, number]
  parent: string | null
  /** Whether this is a normative or informative section (if detectable). */
  referenceType?: 'normative' | 'informative'
}

/** Result of standards document structure extraction. */
export interface StandardStructureResult {
  title?: string
  sections: StandardSection[]
  requirements: Requirement[]
  crossReferences: string[]
}

const REQUIREMENT_KEYWORDS: RequirementLevel[] = [
  'MUST NOT', 'SHOULD NOT', 'NOT RECOMMENDED',
  'MUST', 'REQUIRED', 'SHOULD', 'RECOMMENDED', 'MAY', 'OPTIONAL',
]

/**
 * Extract structure from a standards/RFC document.
 */
export function extractStandardStructure(text: string): StandardStructureResult {
  if (!text.trim()) {
    return { sections: [], requirements: [], crossReferences: [] }
  }

  const sections: StandardSection[] = []
  const requirements: Requirement[] = []
  const crossRefSet = new Set<string>()
  let title: string | undefined

  // Extract headings
  const headingRegex = /^(#{1,6})\s+(.+)$/gm
  const headings: Array<{ depth: number; title: string; start: number; lineEnd: number }> = []
  let match: RegExpExecArray | null

  while ((match = headingRegex.exec(text)) !== null) {
    headings.push({
      depth: match[1].length,
      title: match[2].trim(),
      start: match.index,
      lineEnd: match.index + match[0].length,
    })
  }

  // First H1 is the title
  const h1 = headings.find((h) => h.depth === 1)
  if (h1) title = h1.title

  // Build sections
  const stack: StandardSection[] = []
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i]
    const end = i + 1 < headings.length ? headings[i + 1].start : text.length

    let parent: string | null = null
    for (let j = stack.length - 1; j >= 0; j--) {
      if (stack[j].depth < h.depth) {
        parent = stack[j].title
        break
      }
    }

    // Detect normative/informative reference sections
    let referenceType: 'normative' | 'informative' | undefined
    const lowerTitle = h.title.toLowerCase()
    if (lowerTitle.includes('normative')) referenceType = 'normative'
    else if (lowerTitle.includes('informative')) referenceType = 'informative'

    const section: StandardSection = {
      title: h.title,
      depth: h.depth,
      char_range: [h.lineEnd, end],
      parent,
      ...(referenceType ? { referenceType } : {}),
    }
    sections.push(section)
    stack.push(section)

    // Extract requirements from this section's content
    const sectionText = text.slice(h.lineEnd, end)
    extractRequirements(sectionText, h.title, requirements)

    // Extract cross-references from this section
    const refRegex = /\[([A-Z]{2,}[0-9]+)\]/g
    let refMatch: RegExpExecArray | null
    while ((refMatch = refRegex.exec(sectionText)) !== null) {
      crossRefSet.add(`[${refMatch[1]}]`)
    }
  }

  return {
    title,
    sections,
    requirements,
    crossReferences: [...crossRefSet],
  }
}

/**
 * Extract requirement statements from a text block.
 * Looks for RFC 2119 keywords in uppercase within sentences.
 */
function extractRequirements(text: string, sectionTitle: string, out: Requirement[]): void {
  // Split into sentences (roughly by period/newline)
  const sentences = text.split(/[.\n]/).map((s) => s.trim()).filter(Boolean)

  for (const sentence of sentences) {
    // Check for requirement keywords (longest match first to catch "MUST NOT" before "MUST")
    for (const keyword of REQUIREMENT_KEYWORDS) {
      // Match keyword as whole word (case-sensitive, uppercase)
      const regex = new RegExp(`\\b${keyword.replace(/\s+/g, '\\s+')}\\b`)
      if (regex.test(sentence)) {
        out.push({
          level: keyword,
          text: sentence,
          section: sectionTitle,
        })
        break // Only one requirement level per sentence
      }
    }
  }
}
