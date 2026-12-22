/**
 * Arxiv paper processor (#376 Phase 4c).
 *
 * Extracts section hierarchy, abstract, and citation references from arxiv paper text.
 * Works with both abstract-only content (from Phase 2b arxiv search) and full paper
 * text (future full-text PDF conversion via the configured PDF processor).
 *
 * Produces a PaperStructureResult compatible with the StructureGraph format from
 * Phase 1a, enabling the knowledge_assembled strategy to train on paper structure.
 */

/** A section extracted from a paper. */
export interface PaperSection {
  /** Section title (including numbering if present, e.g. "3.1 Encoder"). */
  title: string
  /** Heading depth (1 = #, 2 = ##, etc.). */
  depth: number
  /** Character range [start, end) within the source text. */
  char_range: [number, number]
  /** Parent section title, or null for top-level sections. */
  parent: string | null
}

/** A reference entry parsed from the References section. */
export interface ReferenceEntry {
  /** Citation ID as it appears in text (e.g. "[1]"). */
  id: string
  /** Full reference text. */
  text: string
}

/** Result of paper structure extraction. */
export interface PaperStructureResult {
  /** Paper title (from first H1 heading). */
  title?: string
  /** Abstract text (from Abstract section), if present. */
  abstract?: string
  /** All sections in document order. */
  sections: PaperSection[]
  /** Citation IDs found in body text (e.g. ["[1]", "[2]"]). */
  citations: string[]
  /** Parsed reference entries from the References section. */
  references: ReferenceEntry[]
}

/**
 * Extract paper structure from markdown-formatted paper text.
 * Handles both full papers and abstract-only content.
 */
export function extractPaperStructure(text: string): PaperStructureResult {
  if (!text.trim()) {
    return { sections: [], citations: [], references: [] }
  }

  const sections: PaperSection[] = []
  const citations: string[] = []
  const references: ReferenceEntry[] = []
  let title: string | undefined
  let abstractText: string | undefined

  // Extract headings with positions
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

  // Build sections from headings
  const stack: PaperSection[] = []
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i]
    const end = i + 1 < headings.length ? headings[i + 1].start : text.length

    // Find parent: most recent heading with lower depth
    let parent: string | null = null
    for (let j = stack.length - 1; j >= 0; j--) {
      if (stack[j].depth < h.depth) {
        parent = stack[j].title
        break
      }
    }

    const section: PaperSection = {
      title: h.title,
      depth: h.depth,
      char_range: [h.lineEnd, end],
      parent,
    }
    sections.push(section)
    stack.push(section)

    // Extract abstract
    if (h.title.toLowerCase() === 'abstract') {
      abstractText = text.slice(h.lineEnd, end).trim()
    }
  }

  // Extract citations from body text (bracketed numbers like [1], [2, 3])
  const citationRegex = /\[(\d+(?:\s*,\s*\d+)*)\]/g
  const citationSet = new Set<string>()
  while ((match = citationRegex.exec(text)) !== null) {
    citationSet.add(`[${match[1]}]`)
  }
  citations.push(...citationSet)

  // Parse References section
  const refSection = sections.find((s) => s.title.toLowerCase().includes('reference'))
  if (refSection) {
    const refText = text.slice(refSection.char_range[0], refSection.char_range[1])
    const refRegex = /^\[(\d+)\]\s*(.+)$/gm
    while ((match = refRegex.exec(refText)) !== null) {
      references.push({ id: `[${match[1]}]`, text: match[2].trim() })
    }
  }

  return { title, abstract: abstractText, sections, citations, references }
}
