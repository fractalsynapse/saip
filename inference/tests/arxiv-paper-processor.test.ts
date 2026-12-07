/**
 * Arxiv paper processor tests (#376 Phase 4c).
 *
 * Tests extraction of section hierarchy, abstract, and citation references
 * from arxiv paper text. Works with both abstract-only content (from Phase 2b)
 * and full paper text (future PDF-to-text conversion).
 */
import { describe, it, expect } from 'vitest'
import { extractPaperStructure, type PaperSection } from '../src/lib/arxiv-paper-processor.js'

const SAMPLE_PAPER = `# Attention Is All You Need

## Abstract
The dominant sequence transduction models are based on complex recurrent or
convolutional neural networks. We propose a new simple network architecture,
the Transformer, based solely on attention mechanisms.

## 1 Introduction
Recurrent neural networks have been the dominant approach for sequence modeling.
However, they preclude parallelization within training examples [1, 2].

## 2 Background
The goal of reducing sequential computation also forms the foundation of the
Extended Neural GPU [3] and ByteNet [4].

## 3 Model Architecture
### 3.1 Encoder and Decoder Stacks
The encoder is composed of a stack of N = 6 identical layers.

### 3.2 Attention
An attention function maps a query and a set of key-value pairs to an output.

## 4 Training
This section describes the training regime for our models.

## 5 Results
In this section we present the results of our model on machine translation
and English constituency parsing.

## References
[1] Bahdanau et al., "Neural Machine Translation", 2014
[2] Sutskever et al., "Sequence to Sequence Learning", 2014
[3] Kaiser & Bengio, "Can Active Memory Replace Attention?", 2016
[4] Kalchbrenner et al., "Neural Machine Translation in Linear Time", 2016
`

describe('extractPaperStructure — section hierarchy', () => {
  it('extracts all sections with correct depth', () => {
    const result = extractPaperStructure(SAMPLE_PAPER)
    expect(result.sections.length).toBeGreaterThan(5)

    const abstract = result.sections.find((s) => s.title === 'Abstract')
    expect(abstract).toBeDefined()
    expect(abstract!.depth).toBe(2)

    const intro = result.sections.find((s) => s.title === '1 Introduction')
    expect(intro).toBeDefined()
    expect(intro!.depth).toBe(2)

    const encoder = result.sections.find((s) => s.title === '3.1 Encoder and Decoder Stacks')
    expect(encoder).toBeDefined()
    expect(encoder!.depth).toBe(3)
  })

  it('extracts abstract content separately', () => {
    const result = extractPaperStructure(SAMPLE_PAPER)
    expect(result.abstract).toContain('Transformer')
    expect(result.abstract).toContain('attention mechanisms')
  })

  it('extracts title from first heading', () => {
    const result = extractPaperStructure(SAMPLE_PAPER)
    expect(result.title).toBe('Attention Is All You Need')
  })

  it('char_range covers section content correctly', () => {
    const result = extractPaperStructure(SAMPLE_PAPER)
    for (const section of result.sections) {
      const extracted = SAMPLE_PAPER.slice(section.char_range[0], section.char_range[1])
      expect(extracted.length).toBeGreaterThan(0)
    }
  })
})

describe('extractPaperStructure — citations', () => {
  it('extracts bracketed citation references', () => {
    const result = extractPaperStructure(SAMPLE_PAPER)
    expect(result.citations.length).toBeGreaterThanOrEqual(4)
    expect(result.citations).toContain('[1]')
    expect(result.citations).toContain('[2]')
  })

  it('links citations to their reference entries when available', () => {
    const result = extractPaperStructure(SAMPLE_PAPER)
    expect(result.references.length).toBeGreaterThanOrEqual(4)
    expect(result.references.some((r) => r.id === '[1]' && r.text.includes('Bahdanau'))).toBe(true)
  })
})

describe('extractPaperStructure — edge cases', () => {
  it('handles abstract-only content (no sections)', () => {
    const abstractOnly = `# Short Paper\n\n## Abstract\nThis is just an abstract with no body sections.\n`
    const result = extractPaperStructure(abstractOnly)
    expect(result.title).toBe('Short Paper')
    expect(result.abstract).toContain('just an abstract')
    expect(result.sections.length).toBeGreaterThanOrEqual(1) // at least the abstract section
  })

  it('handles paper with no abstract section', () => {
    const noAbstract = `# Title\n\n## 1 Introduction\nSome intro text.\n`
    const result = extractPaperStructure(noAbstract)
    expect(result.title).toBe('Title')
    expect(result.abstract).toBeUndefined()
  })

  it('returns empty structure for empty input', () => {
    const result = extractPaperStructure('')
    expect(result.sections).toHaveLength(0)
    expect(result.citations).toHaveLength(0)
    expect(result.references).toHaveLength(0)
  })
})
