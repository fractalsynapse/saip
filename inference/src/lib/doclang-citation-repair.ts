/**
 * Local repair of DocLang citation identifiers using the stored source text (#567).
 *
 * The DocLang artifact is the graph's input and is not re-run through Docling here.
 * A local source-text extraction (for example pdftotext over the stored PDF) can
 * identify OCR-damaged DOIs/URLs that differ slightly from the identifier printed
 * in the same reference. Matching is reference-scoped, scheme-preserving, unique
 * and bounded by an edit distance threshold, so unrelated identifiers are never
 * substituted.
 */
import { adaptDocLang, extractCitationIdentifiers } from './doclang-graph.js'

export interface DocLangIdentifierRepair {
  from: string
  to: string
  distance: number
}

export interface DocLangIdentifierRepairResult {
  xml: string
  repairs: DocLangIdentifierRepair[]
  changed: boolean
}

interface SourceToken {
  token: string
  start: number
  end: number
}

function levenshtein(left: string, right: string): number {
  if (left === right) return 0
  const a = [...left]
  const b = [...right]
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i]
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(
        (current[j - 1] ?? 0) + 1,
        (previous[j] ?? 0) + 1,
        (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      )
    }
    previous = current
  }
  return previous[b.length] ?? 0
}

function tokenize(text: string): SourceToken[] {
  const tokens: SourceToken[] = []
  for (const match of text.matchAll(/[A-Za-z0-9]+/g)) {
    tokens.push({ token: match[0].toLowerCase(), start: match.index ?? 0, end: (match.index ?? 0) + match[0].length })
  }
  return tokens
}

function findTokenSequence(source: SourceToken[], needle: string[]): number | undefined {
  if (!needle.length) return undefined
  outer: for (let index = 0; index + needle.length <= source.length; index += 1) {
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (source[index + offset]?.token !== needle[offset]) continue outer
    }
    return index
  }
  return undefined
}

function canonicalIdentifierMatches(xml: string, identifier: string): boolean {
  const needle = identifier.replace(/^(?:doi|arxiv|url):/, '').replace(/\s+/g, '').toLowerCase()
  const haystack = xml.toLowerCase()
  if (!needle) return false
  for (let start = haystack.indexOf(needle[0] ?? ''); start !== -1; start = haystack.indexOf(needle[0] ?? '', start + 1)) {
    let xmlIndex = start
    let needleIndex = 0
    let matched = true
    while (needleIndex < needle.length) {
      if (xmlIndex >= xml.length || xml[xmlIndex] === '<') { matched = false; break }
      if (/\s/.test(xml[xmlIndex] ?? '')) { xmlIndex += 1; continue }
      if (haystack[xmlIndex] !== needle[needleIndex]) { matched = false; break }
      xmlIndex += 1
      needleIndex += 1
    }
    if (matched) return true
  }
  return false
}

function rawSpans(xml: string, identifier: string): Array<[number, number]> {
  const needle = identifier.replace(/^(?:doi|arxiv|url):/, '').replace(/\s+/g, '').toLowerCase()
  const haystack = xml.toLowerCase()
  const spans: Array<[number, number]> = []
  if (!needle) return spans
  for (let start = haystack.indexOf(needle[0] ?? ''); start !== -1; start = haystack.indexOf(needle[0] ?? '', start + 1)) {
    let xmlIndex = start
    let needleIndex = 0
    let matched = true
    while (needleIndex < needle.length) {
      if (xmlIndex >= xml.length || xml[xmlIndex] === '<') { matched = false; break }
      if (/\s/.test(xml[xmlIndex] ?? '')) { xmlIndex += 1; continue }
      if (haystack[xmlIndex] !== needle[needleIndex]) { matched = false; break }
      xmlIndex += 1
      needleIndex += 1
    }
    if (matched) spans.push([start, xmlIndex])
  }
  return spans
}

function referenceWindows(xml: string, sourceText: string): Array<{ entry: { text: string; identifiers: string[] }; window: string }> {
  const adapted = adaptDocLang({ id: 'repair', source: 'repair' }, xml, [])
  const sourceTokens = tokenize(sourceText)
  const results: Array<{ entry: { text: string; identifiers: string[] }; window: string }> = []
  for (const node of adapted.nodes) {
    if (node.attributes?.role !== 'reference-entry') continue
    const text = typeof node.attributes.text === 'string' ? node.attributes.text : ''
    const identifiers = Array.isArray(node.attributes.identifiers)
      ? node.attributes.identifiers.filter((value): value is string => typeof value === 'string')
      : []
    const entryTokens = tokenize(text).map((item) => item.token)
    const windows: string[] = []
    for (const size of [8, 6, 5]) {
      for (let index = 0; index + size <= entryTokens.length; index += 1) {
        const sequence = entryTokens.slice(index, index + size)
        if (sequence.every((token) => token.length < 3)) continue
        const found = findTokenSequence(sourceTokens, sequence)
        if (found === undefined) continue
        const start = Math.max(0, (sourceTokens[found]?.start ?? 0) - 200)
        const end = Math.min(sourceText.length, (sourceTokens[found + size - 1]?.end ?? 0) + 600)
        windows.push(sourceText.slice(start, end))
      }
      if (windows.length) break
    }
    if (windows.length) results.push({ entry: { text, identifiers }, window: windows.join('\n') })
  }
  return results
}

/**
 * Compare DocLang identifiers with identifiers extracted from the matching reference
 * window in the stored source text. Only a unique closest same-scheme identifier
 * within a small edit distance is used.
 */
export function repairDocLangCitationIdentifiers(
  xml: string,
  sourceText: string,
  accept?: (repair: DocLangIdentifierRepair) => boolean,
): DocLangIdentifierRepairResult {
  const cleanedSource = sourceText
    .split('\n')
    .filter((line) => !/^\s*\d{1,4}\s*$/.test(line))
    .map((line) => line.replace(/^\s*(?:\[\d+\]|\(?\d+\)?[.):])\s+/, ''))
    .join('\n')
  const repairs: DocLangIdentifierRepair[] = []
  for (const { entry, window } of referenceWindows(xml, cleanedSource)) {
    const windowIds = extractCitationIdentifiers(window)
    const windowSet = new Set(windowIds)
    for (const oldId of entry.identifiers) {
      if (windowSet.has(oldId)) continue
      const scheme = oldId.slice(0, oldId.indexOf(':') + 1)
      const candidates = windowIds
        .filter((candidate) => candidate.startsWith(scheme) && candidate !== oldId)
        .map((candidate) => {
          const left = oldId.toLowerCase()
          const right = candidate.toLowerCase()
          const distance = left === right ? 0 : levenshtein(left, right)
          const maxLength = Math.max(left.length, right.length)
          const allowed = Math.max(2, Math.min(4, Math.floor(maxLength * 0.05)))
          return { candidate, distance, allowed }
        })
        .filter(({ candidate, distance, allowed }) => {
          if (distance > allowed) return false
          const oldCompact = oldId.replace(/[^A-Za-z0-9]/g, '').toLowerCase()
          const newCompact = candidate.replace(/[^A-Za-z0-9]/g, '').toLowerCase()
          return oldCompact !== newCompact
        })
        .sort((a, b) => a.distance - b.distance)
      if (!candidates.length) continue
      const best = candidates[0]!
      if (candidates.filter((item) => item.distance === best.distance).length !== 1) continue
      const externalId = (id: string): string => /^https?:\/\//i.test(id) ? `url:${id}` : id
      const repair = { from: externalId(oldId), to: externalId(best.candidate), distance: best.distance }
      if (!repairs.some((item) => item.from === repair.from && item.to === repair.to)) repairs.push(repair)
    }
  }
  const accepted = accept ? repairs.filter(accept) : repairs
  if (!accepted.length) return { xml, repairs: [], changed: false }
  const replacements: Array<{ start: number; end: number; replacement: string; repair: DocLangIdentifierRepair }> = []
  for (const repair of accepted) {
    const raw = repair.to.replace(/^(?:doi|arxiv|url):/, '')
    for (const [start, end] of rawSpans(xml, repair.from)) {
      replacements.push({ start, end, replacement: raw, repair })
    }
  }
  replacements.sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start)
  const selected: typeof replacements = []
  for (const replacement of replacements) {
    if (selected.some((other) => replacement.start < other.end && replacement.end > other.start)) continue
    selected.push(replacement)
  }
  selected.sort((a, b) => b.start - a.start)
  let updated = xml
  for (const replacement of selected) {
    updated = updated.slice(0, replacement.start) + replacement.replacement + updated.slice(replacement.end)
  }
  return { xml: updated, repairs: accepted.filter((repair) => selected.some((item) => item.repair === repair)), changed: updated !== xml }
}

/** True when the identifier still appears in the XML after a repair pass. */
export function docLangHasIdentifier(xml: string, identifier: string): boolean {
  return canonicalIdentifierMatches(xml, identifier)
}
