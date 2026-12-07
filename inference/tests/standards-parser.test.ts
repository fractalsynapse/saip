/**
 * Standards/RFC parser tests (#376 Phase 4d).
 *
 * Tests parsing of RFC-style and standards documents into structured sections
 * with requirement levels (MUST/SHOULD/MAY), cross-references, and version info.
 */
import { describe, it, expect } from 'vitest'
import { extractStandardStructure, type RequirementLevel } from '../src/lib/standards-parser.js'

const SAMPLE_RFC = `# HTTP/2 Specification

## Status of This Memo
This is an Internet Standards Track document.

## 1. Introduction
HTTP/2 enables a more efficient use of network resources.
See [RFC7230] for HTTP/1.1 semantics.

## 2. HTTP/2 Protocol Overview
### 2.1. Connection Preface
The client connection preface MUST consist of the string "PRI * HTTP/2.0\\r\\n\\r\\nSM\\r\\n\\r\\n".

Clients SHOULD send the preface immediately upon connection establishment.

### 2.2. Frame Format
All frames begin with a fixed 9-octet header followed by a variable-length payload.
Implementations MAY ignore unknown frame types.

## 3. Stream States
Streams are identified by an integer. Stream identifiers MUST NOT be reused.

## 4. Error Codes
Error codes are 32-bit fields. The following error codes are defined:

NO_ERROR (0x0): Graceful shutdown.
PROTOCOL_ERROR (0x1): Generic protocol error.

## Normative References
[RFC7230] Fielding, R., "Hypertext Transfer Protocol (HTTP/1.1)", 2014.
[RFC7540] Iyengar, J., "HTTP/2", 2015.

## Informative References
[WEBSOCKETS] Fette, I., "The WebSocket Protocol", 2011.
`

describe('extractStandardStructure — section extraction', () => {
  it('extracts all sections with correct depth', () => {
    const result = extractStandardStructure(SAMPLE_RFC)
    expect(result.sections.length).toBeGreaterThan(5)

    const intro = result.sections.find((s) => s.title.includes('Introduction'))
    expect(intro).toBeDefined()
    expect(intro!.depth).toBe(2)

    const connPreface = result.sections.find((s) => s.title.includes('Connection Preface'))
    expect(connPreface).toBeDefined()
    expect(connPreface!.depth).toBe(3)
  })

  it('extracts title from first heading', () => {
    const result = extractStandardStructure(SAMPLE_RFC)
    expect(result.title).toBe('HTTP/2 Specification')
  })
})

describe('extractStandardStructure — requirement levels', () => {
  it('detects MUST and MUST NOT requirements', () => {
    const result = extractStandardStructure(SAMPLE_RFC)
    const mustReqs = result.requirements.filter((r) => r.level === 'MUST')
    expect(mustReqs.length).toBeGreaterThanOrEqual(1)
    expect(mustReqs.some((r) => r.text.includes('connection preface'))).toBe(true)

    // "Stream identifiers MUST NOT be reused" is MUST NOT, not MUST
    const mustNotReqs = result.requirements.filter((r) => r.level === 'MUST NOT')
    expect(mustNotReqs.length).toBeGreaterThanOrEqual(1)
    expect(mustNotReqs.some((r) => r.text.includes('Stream identifiers'))).toBe(true)
  })

  it('detects SHOULD requirements', () => {
    const result = extractStandardStructure(SAMPLE_RFC)
    const shouldReqs = result.requirements.filter((r) => r.level === 'SHOULD')
    expect(shouldReqs.length).toBeGreaterThanOrEqual(1)
    expect(shouldReqs.some((r) => r.text.includes('preface immediately'))).toBe(true)
  })

  it('detects MAY requirements', () => {
    const result = extractStandardStructure(SAMPLE_RFC)
    const mayReqs = result.requirements.filter((r) => r.level === 'MAY')
    expect(mayReqs.length).toBeGreaterThanOrEqual(1)
    expect(mayReqs.some((r) => r.text.includes('ignore unknown'))).toBe(true)
  })

  it('associates requirements with their containing section', () => {
    const result = extractStandardStructure(SAMPLE_RFC)
    const mustInPreface = result.requirements.find(
      (r) => r.level === 'MUST' && r.section?.includes('Connection Preface'),
    )
    expect(mustInPreface).toBeDefined()
  })
})

describe('extractStandardStructure — cross-references', () => {
  it('extracts bracketed references like [RFC7230]', () => {
    const result = extractStandardStructure(SAMPLE_RFC)
    expect(result.crossReferences).toContain('[RFC7230]')
    expect(result.crossReferences).toContain('[RFC7540]')
  })

  it('deduplicates cross-references', () => {
    const dupRef = `# Test\n\nSee [RFC1234]. Also see [RFC1234].\n`
    const result = extractStandardStructure(dupRef)
    const count = result.crossReferences.filter((r) => r === '[RFC1234]').length
    expect(count).toBe(1)
  })
})

describe('extractStandardStructure — normative vs informative', () => {
  it('identifies normative reference sections', () => {
    const result = extractStandardStructure(SAMPLE_RFC)
    const normSection = result.sections.find((s) => s.title.toLowerCase().includes('normative'))
    expect(normSection).toBeDefined()
  })

  it('identifies informative reference sections', () => {
    const result = extractStandardStructure(SAMPLE_RFC)
    const infoSection = result.sections.find((s) => s.title.toLowerCase().includes('informative'))
    expect(infoSection).toBeDefined()
  })
})

describe('extractStandardStructure — edge cases', () => {
  it('handles empty input', () => {
    const result = extractStandardStructure('')
    expect(result.sections).toHaveLength(0)
    expect(result.requirements).toHaveLength(0)
    expect(result.crossReferences).toHaveLength(0)
  })

  it('handles document with no requirements keywords', () => {
    const plain = `# Simple Doc\n\nJust some text with no requirement keywords.\n`
    const result = extractStandardStructure(plain)
    expect(result.requirements).toHaveLength(0)
    expect(result.sections.length).toBeGreaterThan(0)
  })
})
