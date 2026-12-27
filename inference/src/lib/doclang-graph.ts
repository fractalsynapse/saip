/**
 * DocLang -> unified knowledge-graph adapter (#506).
 *
 * DocLang is the canonical document representation. This adapter projects its
 * headings, text/list paragraphs, tables, formulas, pictures/figures, stored
 * assets and hrefs into the same node/edge schema the AST adapter uses. It only
 * adapts document facts; cross-document link resolution happens in the unified
 * builder so both adapters share one resolver and one diagnostic vocabulary.
 */
import { createHash } from 'node:crypto'
import { stableEdgeId, stableNodeId } from './graph-identity.js'
import type { GraphAdapterResult, AdaptedNode, AdaptedEdge } from './unified-graph-types.js'
import type { CompactTableData, KnowledgeGraphLink } from '@saip/shared'

export interface DocLangDocument {
  id: string
  source: string
  ext?: string
  language?: string
  hash?: string
}

export interface DocLangAsset {
  key: string
  mime?: string
  alt?: string
  caption?: string
}

export type DocLangTableProjection = 'compact' | 'expanded'

export interface DocLangGraphOptions {
  /** `compact` (default) keeps table attributes + summary; `expanded` also emits table_row/table_cell nodes. */
  tableProjection?: DocLangTableProjection
}

interface XmlNode {
  name: string
  attrs: Record<string, string>
  children: XmlNode[]
  text?: string
  start: number
  end: number
}

const METADATA = new Set(['location', 'layer', 'label', 'marker'])

function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
}

/** Tiny XML reader for DocLang; returns a `#document` root whose first element is `<doclang>`. */
function parseXml(xml: string): XmlNode {
  const root: XmlNode = { name: '#document', attrs: {}, children: [], start: 0, end: xml.length }
  const stack: XmlNode[] = [root]
  let i = 0
  const addText = (raw: string, start: number, end: number) => {
    if (!raw) return
    const parent = stack[stack.length - 1]
    parent.children.push({ name: '#text', attrs: {}, children: [], text: decodeEntities(raw), start, end })
  }
  while (i < xml.length) {
    if (xml.startsWith('<![CDATA[', i)) {
      const end = xml.indexOf(']]>', i + 9)
      if (end < 0) break
      addText(xml.slice(i + 9, end), i, end + 3)
      i = end + 3
      continue
    }
    if (xml.startsWith('<!--', i)) {
      const end = xml.indexOf('-->', i + 4)
      if (end < 0) break
      i = end + 3
      continue
    }
    if (xml.startsWith('<?', i)) {
      const end = xml.indexOf('?>', i + 2)
      if (end < 0) break
      i = end + 2
      continue
    }
    if (xml[i] === '<') {
      const end = xml.indexOf('>', i + 1)
      if (end < 0) break
      const raw = xml.slice(i + 1, end).trim()
      if (raw.startsWith('!')) { i = end + 1; continue }
      if (raw.startsWith('/')) {
        const name = raw.slice(1).trim()
        const open = [...stack].reverse().find((node) => node.name === name)
        if (open) {
          while (stack.length > stack.indexOf(open) + 1) stack.pop()
          open.end = end + 1
          stack.pop()
        }
        i = end + 1
        continue
      }
      const selfClosing = raw.endsWith('/')
      const body = selfClosing ? raw.slice(0, -1).trim() : raw
      const nameMatch = /^([A-Za-z_][\w:.-]*)/.exec(body)
      if (!nameMatch) { i = end + 1; continue }
      const name = nameMatch[1]
      const attrs: Record<string, string> = {}
      for (const match of body.slice(name.length).matchAll(/([A-Za-z_][\w:.-]*)\s*=\s*"([^"]*)"/g)) attrs[match[1]] = decodeEntities(match[2])
      for (const match of body.slice(name.length).matchAll(/([A-Za-z_][\w:.-]*)\s*=\s*'([^']*)'/g)) attrs[match[1]] = decodeEntities(match[2])
      const node: XmlNode = { name, attrs, children: [], start: i, end: end + 1 }
      stack[stack.length - 1].children.push(node)
      if (!selfClosing) stack.push(node)
      i = end + 1
      continue
    }
    const next = xml.indexOf('<', i + 1)
    const end = next < 0 ? xml.length : next
    addText(xml.slice(i, end), i, end)
    i = end
  }
  return root
}

function normalize(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function textContent(node: XmlNode, options: { skip?: Set<string>; preserveNewlines?: boolean } = {}): string {
  if (node.name === '#text') return node.text ?? ''
  if (options.skip?.has(node.name)) return ''
  const joined = node.children.map((child) => textContent(child, options)).join('')
  return options.preserveNewlines ? joined : normalize(joined)
}

function descendants(node: XmlNode, name: string): XmlNode[] {
  const out: XmlNode[] = []
  const walk = (current: XmlNode) => {
    for (const child of current.children) {
      if (child.name === name) out.push(child)
      walk(child)
    }
  }
  walk(node)
  return out
}

function hrefs(node: XmlNode): XmlNode[] {
  return descendants(node, 'href').filter((href) => Boolean(href.attrs.uri))
}

function nodeId(docId: string, local: string): string {
  return local === 'doc-root' ? `doc:${docId}` : `node:${docId}:${local}`
}

function adapterNode(
  doc: DocLangDocument,
  localId: string,
  type: AdaptedNode['type'],
  fields: Omit<Partial<AdaptedNode>, 'id' | 'local' | 'type'> & { title?: string; char_range?: [number, number] },
): AdaptedNode {
  return {
    id: nodeId(doc.id, localId),
    type,
    doc_id: doc.id,
    source: doc.source,
    ...(doc.ext ? { ext: doc.ext } : {}),
    ...(doc.language ? { language: doc.language } : {}),
    ...fields,
  }
}

function tableShape(node: XmlNode): { rows: number; columns: number } {
  let rows = 0
  let columns = 0
  let current = 0
  for (const child of node.children) {
    if (TABLE_CELL_MARKERS.has(child.name)) current += 1
    if (child.name === 'nl') { rows += 1; columns = Math.max(columns, current); current = 0 }
  }
  columns = Math.max(columns, current)
  if (columns > 0 && rows === 0) rows = 1
  return { rows, columns }
}


const TABLE_CELL_MARKERS = new Set(['ched', 'fcel', 'lcel', 'ucel', 'ecel', 'rhed', 'srow'])
const REFERENCE_HEADING = /^(?:references|bibliography|works cited|literature cited|references and notes)$/i
const CITATION_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'being', 'between', 'both', 'but', 'by',
  'can', 'could', 'data', 'dataset', 'did', 'do', 'does', 'during', 'each', 'either', 'eq', 'eqs',
  'equation', 'equations', 'every', 'fig', 'figure', 'first', 'for', 'from', 'had', 'has', 'have',
  'however', 'if', 'in', 'is', 'it', 'its', 'least', 'less', 'may', 'method', 'methods', 'model',
  'models', 'more', 'most', 'neither', 'new', 'no', 'nor', 'not', 'of', 'on', 'one', 'or', 'other',
  'our', 'over', 'page', 'result', 'results', 'second', 'section', 'since', 'so', 'some', 'such',
  'system', 'systems', 'table', 'than', 'that', 'the', 'their', 'them', 'then', 'these', 'they',
  'third', 'this', 'those', 'three', 'to', 'too', 'two', 'under', 'used', 'using', 'very', 'via',
  'was', 'we', 'were', 'when', 'where', 'which', 'while', 'will', 'with', 'within', 'without', 'would',
])

interface CitationKey {
  key: string
  label?: string
  surname?: string
  year?: string
}

interface CitationMarker {
  start: number
  end: number
  raw: string
  kind: 'numeric' | 'author-year'
  keys: CitationKey[]
  numericLabels?: Set<string>
}

interface ParsedReferenceEntry {
  index: number
  text: string
  label?: string
  surnames: string[]
  years: Set<string>
  identifiers: string[]
}

interface ReferenceEntryInfo extends ParsedReferenceEntry {
  node: AdaptedNode
}

interface ParsedTableCell {
  marker: string
  text: string
  citationText: string
  char_range: [number, number]
}

interface ParsedTableRow {
  cells: ParsedTableCell[]
  char_range: [number, number]
}

interface TextScope {
  node: AdaptedNode
  text: string
  range: [number, number]
}

function stripCitationPunctuation(raw: string): string {
  let value = raw.trim()
  while (/[.,;:]+$/.test(value)) value = value.replace(/[.,;:]+$/, '').trimEnd()
  const pairs: Record<string, string> = { ')': '(', ']': '[', '}': '{' }
  while (value.length > 0 && pairs[value[value.length - 1]]) {
    const close = value[value.length - 1]
    const open = pairs[close]
    const openCount = value.split(open).length - 1
    const closeCount = value.split(close).length - 1
    if (closeCount > openCount) value = value.slice(0, -1).trimEnd()
    else break
  }
  return value
}

function normalizeArxivId(raw: string): string {
  return raw.trim()
    .replace(/^arxiv\s*[:.]?\s*/i, '')
    .replace(/[?#].*$/, '')
    .replace(/\.pdf$/i, '')
    .replace(/v\d+$/i, '')
    .replace(/^\/+|\/+$/g, '')
}

function isPlausibleArxivId(value: string): boolean {
  return /^(?:[a-z-]+(?:\.[A-Za-z]{2})?\/\d{7}|\d{4}\.\d{4,5})$/i.test(value)
}

function normalizeDoi(raw: string): string | undefined {
  let clean = raw.trim().replace(/^doi\s*[:=]?\s*/i, '')
  clean = stripCitationPunctuation(clean).replace(/\s+/g, '')
  const arxivDoi = /^10\.48550\/arxiv[.:](.+)$/i.exec(clean)
  if (arxivDoi) {
    const id = normalizeArxivId(arxivDoi[1])
    return isPlausibleArxivId(id) ? `arxiv:${id}` : undefined
  }
  if (!/^10\.\d{4,9}\/[A-Za-z0-9._;()/:-]+$/.test(clean)) return undefined
  const suffix = clean.slice(clean.indexOf('/') + 1)
  if (!suffix || !/[A-Za-z0-9]/.test(suffix) || /[-/._:]$/.test(suffix)) return undefined
  return `doi:${clean.toLowerCase()}`
}

/** Repair common DocLang/PDF extraction spacing around DOI and arXiv URLs/identifiers. */
function normalizeCitationSource(text: string): string {
  let normalized = text
    .replace(/\b(?:https?:\/\/)?(?:dx\.)?doi\.\s*org\s*\/\s*/gi, 'https://doi.org/')
    .replace(/\b(?:https?:\/\/)?(?:www\.|export\.)?arxiv\.\s*org\s*\/\s*/gi, 'https://arxiv.org/')
    .replace(/(10\.48550\/arxiv)\.\s+(\d{4}\.\d{4,5})/gi, '$1.$2')
  // Join line-broken URLs whose continuation still carries URL syntax; a trailing prose word or
  // ordinary year after a URL is left alone rather than absorbed into the target.
  for (let pass = 0; pass < 3; pass += 1) {
    const next = normalized.replace(
      /(https?:\/\/[^\s<>"']*?[\/._-])\s+([A-Za-z0-9][A-Za-z0-9._~()/?#&=:%+-]*)/g,
      (match, prefix: string, continuation: string) => {
        if (continuation.length < 3) return match
        if (/^(?:https?:\/\/|doi\.org\/|arxiv)/i.test(continuation)) return match
        if (/^(?:19|20)\d{2}[.,;:]?$/.test(continuation)) return match
        if (!/[\/._?=&%#0-9-]/.test(continuation)) return match
        return `${prefix}${continuation}`
      },
    )
    if (next === normalized) break
    normalized = next
  }
  // Join one or more extraction-broken DOI continuations after a hyphen, slash, dot, paren or
  // digit; do not join an ordinary trailing word/year after an alphanumeric suffix.
  for (let pass = 0; pass < 3; pass += 1) {
    const next = normalized.replace(
      /(\b10\.\d{4,9}\/[^\s<>"']*(?:[-/().]|[0-9]))\s+([A-Za-z0-9][A-Za-z0-9._;()/:-]*)/g,
      (match, prefix: string, continuation: string) => {
        if (continuation.length < 3) return match
        if (/^(?:https?:\/\/|doi\.org\/|arxiv)/i.test(continuation)) return match
        if (!/\d/.test(continuation) || /^(?:19|20)\d{2}[.,;:]?$/.test(continuation)) return match
        return `${prefix}${continuation}`
      },
    )
    if (next === normalized) break
    normalized = next
  }
  return normalized
}

function canonicalCitationUrl(raw: string): string | undefined {
  const url = stripCitationPunctuation(raw)
  if (!/^https?:\/\//i.test(url)) return undefined
  let parsed: URL
  try {
    parsed = new URL(url)
    if (!parsed.hostname.includes('.') && parsed.pathname.replace(/\//g, '') === '') return undefined
    if (/^(?:dx\.|www\.)?doi\.org$/i.test(parsed.hostname) && parsed.pathname.replace(/\//g, '') === '') return undefined
    if (/^(?:www\.|export\.)?arxiv\.org$/i.test(parsed.hostname) && parsed.pathname.replace(/\//g, '') === '') return undefined
  } catch { return undefined }
  const doi = /^https?:\/\/(?:dx\.|www\.)?doi\.org\/(10\.\d{4,9}\/.+)$/i.exec(url)
  if (doi) return normalizeDoi(doi[1])
  const arxiv = /^https?:\/\/(?:www\.|export\.)?arxiv\.org\/(?:abs|pdf|html)\/(.+)$/i.exec(url)
  if (arxiv) {
    const id = normalizeArxivId(arxiv[1])
    if (isPlausibleArxivId(id)) return `arxiv:${id}`
  }
  if (/^(?:dx\.|www\.)?doi\.org$/i.test(parsed.hostname) || /^(?:www\.|export\.)?arxiv\.org$/i.test(parsed.hostname)) return undefined
  return url
}

export function extractCitationIdentifiers(text: string): string[] {
  const source = normalizeCitationSource(text)
  const targets = new Set<string>()
  for (const match of source.matchAll(/https?:\/\/[^\s<>"']+/g)) {
    const canonical = canonicalCitationUrl(match[0])
    if (canonical) targets.add(canonical)
  }
  for (const match of source.matchAll(/(?:\b(?:doi|DOI)\s*[:=]\s*)?10\.\d{4,9}\/[^\s<>"']+/g)) {
    const canonical = normalizeDoi(match[0])
    if (canonical) targets.add(canonical)
  }
  for (const match of source.matchAll(/\barXiv(?:\s*[:.]|\s+)\s*([A-Za-z-]+(?:\.[A-Za-z]{2})?\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?/gi)) {
    const id = normalizeArxivId(match[1])
    if (isPlausibleArxivId(id)) targets.add(`arxiv:${id}`)
  }
  return [...targets].sort()
}

function surnameVariants(surname: string): string[] {
  const words = surname.trim().split(/\s+/).filter(Boolean)
  if (!words.length) return []
  const variants = new Set<string>()
  variants.add(words[words.length - 1].toLowerCase())
  if (words.length > 1) variants.add(words.slice(-2).join(' ').toLowerCase())
  return [...variants]
}

function referenceSurnames(body: string): string[] {
  const cleaned = body.replace(/^\s*\[[^\]]+\]\s*/, '').replace(/^\s*\([^)]+\)\s*/, '').replace(/^\s*\d+[.):]\s+/, '').trim()
  const surnameFirst = /^([A-Z][\p{L}'’\-]+(?:\s+[A-Z][\p{L}'’\-]+)*),\s*(?:[A-Z]\.|et\s+al)/u.exec(cleaned)
  if (surnameFirst) return surnameVariants(surnameFirst[1])
  const initialsFirst = /^(?:(?:[A-Z]\.\s*)+)([A-Z][\p{L}'’\-]+)/u.exec(cleaned)
  if (initialsFirst) return surnameVariants(initialsFirst[1])
  const limits = [cleaned.indexOf(','), cleaned.search(/\s+(?:and|&)\s+/u)].filter((index) => index >= 0)
  let firstAuthor = limits.length ? cleaned.slice(0, Math.min(...limits)) : cleaned
  if (!limits.length) {
    // A single-author entry ends at the surname period, not at an initial's period.
    for (let index = 0; index < firstAuthor.length; index += 1) {
      if (firstAuthor[index] !== '.') continue
      const before = firstAuthor.slice(0, index).trim()
      const lastToken = before.split(/\s+/).pop() ?? ''
      if (lastToken.length > 1) { firstAuthor = before; break }
    }
  }
  const tokens = firstAuthor.split(/\s+/).filter(Boolean)
  const names = tokens.filter((token) => !/^[A-Z]\.?$/.test(token) && !/^[A-Z]$/.test(token))
  return names.length ? surnameVariants(names[names.length - 1]) : []
}

function consolidateReferenceIdentifiers(identifiers: string[]): string[] {
  const unique = [...new Set(identifiers)]
  const dois = unique.filter((id) => id.startsWith('doi:')).map((id) => id.slice(4).toLowerCase())
  const arxivs = unique.filter((id) => id.startsWith('arxiv:')).map((id) => id.slice(6).toLowerCase())
  return unique.filter((id) => {
    if (!id.startsWith('url:') && !/^https?:\/\//i.test(id)) return true
    const url = id.replace(/^url:/, '').toLowerCase()
    return !dois.some((doi) => url.includes(doi)) && !arxivs.some((arxiv) => url.includes(arxiv))
  })
}

function parseReferenceEntry(raw: string, index: number): ParsedReferenceEntry | undefined {
  const text = normalize(raw)
  if (text.length < 25 || /^(?:continued on next page|legend:|source:|note:)/i.test(text)) return undefined
  if (!/[A-Za-z]/.test(text)) return undefined
  const numeric = /^\s*\[(\d+)\]\s*/.exec(text) ?? /^\s*\((\d+)\)\s*/.exec(text) ?? /^\s*(\d+)[.):]\s+/.exec(text)
  const label = numeric?.[1]
  const body = text
    .replace(/^\s*\[(\d+)\]\s*/, '')
    .replace(/^\s*\((\d+)\)\s*/, '')
    .replace(/^\s*(\d+)[.):]\s+/, '')
  const identifiers = consolidateReferenceIdentifiers(extractCitationIdentifiers(body))
  const yearSource = body
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\b10\.\d{4,9}\/\S+/g, ' ')
    .replace(/\barXiv[:.]\s*\S+/gi, ' ')
  const years = new Set([...yearSource.matchAll(/\b(?:19|20)\d{2}\b/g)].map((match) => match[0]))
  return { index, text, ...(label ? { label } : {}), surnames: referenceSurnames(body), years, identifiers }
}

interface ReferenceItem {
  raw: string
  start: number
  end: number
  fromList: boolean
}

function referenceListItems(list: XmlNode): ReferenceItem[] {
  const items: ReferenceItem[] = []
  let marker = ''
  let bodyParts: string[] = []
  let start = list.start
  let active = false
  const flush = (end: number) => {
    if (!active) return
    const normalizedMarker = normalize(marker)
    const body = normalize(bodyParts.join(' '))
    const labelMarker = /^(?:\[\d+\]|\(\d+\)|\d+[.):])$/.test(normalizedMarker) ? normalizedMarker : ''
    const raw = normalize(`${labelMarker} ${body}`)
    if (raw) items.push({ raw, start, end, fromList: true })
  }
  for (const child of list.children) {
    if (child.name === 'ldiv') {
      flush(child.start)
      active = true
      marker = textContent(child)
      bodyParts = []
      start = child.start
      continue
    }
    if (!active) {
      active = true
      start = child.start
    }
    if (child.name === '#text') bodyParts.push(child.text ?? '')
    else if (!METADATA.has(child.name)) bodyParts.push(textContent(child, { skip: METADATA }))
  }
  flush(list.end)
  return items
}

function nextReferenceLabel(top: XmlNode[], fromIndex: number, headingLevel: number): string | undefined {
  for (let index = fromIndex + 1; index < top.length; index += 1) {
    const element = top[index]
    if (element.name === 'heading') {
      const level = Math.max(1, Math.min(6, Number(element.attrs.level ?? '1') || 1))
      if (level <= headingLevel) return undefined
      continue
    }
    if (element.name === 'list') {
      for (const item of referenceListItems(element)) {
        const parsed = parseReferenceEntry(item.raw, 0)
        if (parsed?.label) return parsed.label
      }
    } else if (element.name === 'text') {
      const parsed = parseReferenceEntry(normalize(textContent(element, { skip: METADATA })), 0)
      if (parsed?.label) return parsed.label
    }
  }
  return undefined
}

function applyReferenceEntry(node: AdaptedNode, entry: ReferenceEntryInfo, range: [number, number]): void {
  node.title = entry.text.slice(0, 160)
  node.char_range = range
  delete node.target
  if (entry.identifiers.length === 1) node.target = entry.identifiers[0]
  node.attributes = {
    role: 'reference-entry', entry_index: entry.index, text: entry.text,
    ...(entry.label ? { label: entry.label } : {}),
    ...(entry.identifiers.length ? { identifiers: entry.identifiers } : {}),
    ...(entry.identifiers.length === 1 ? { canonical_target: entry.identifiers[0] } : {}),
  }
}

function citationText(element: XmlNode): string {
  return normalize(textContent(element, { skip: new Set([...METADATA, 'formula']) }))
}

function citationKeyFor(name: string, year: string): string {
  return `${name.toLowerCase()}|${year.toLowerCase().slice(0, 4)}`
}

function extractCitationMarkers(text: string, numericLabels: Set<string>): CitationMarker[] {
  const candidates: CitationMarker[] = []
  if (numericLabels.size > 0) {
    for (const match of text.matchAll(/\[([0-9][0-9\s,;–—-]*)\]/g)) {
      const labels: string[] = []
      for (const part of match[1].split(/[,;]/).map((item) => item.trim()).filter(Boolean)) {
        const range = /^(\d+)\s*[-–—]\s*(\d+)$/.exec(part)
        if (range) {
          const start = Number(range[1]); const end = Number(range[2])
          if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && end >= start && end - start <= 50) {
            for (let value = start; value <= end; value += 1) labels.push(String(value))
          } else { labels.push(range[1], range[2]) }
        } else if (/^\d+$/.test(part)) labels.push(part)
      }
      if (labels.length) {
        candidates.push({
          start: match.index ?? 0, end: (match.index ?? 0) + match[0].length, raw: match[0], kind: 'numeric',
          keys: labels.map((label) => ({ key: `label:${label}`, label })), numericLabels,
        })
      }
    }
  }
  const authorPatterns = [
    /\b([A-Z][\p{L}'’.-]+)\s+et\s+al\.?,?\s*\(?((?:19|20)\d{2}[a-z]?)\)?/gu,
    /\b([A-Z][\p{L}'’.-]+)\s+(?:and|&)\s+[A-Z][\p{L}'’.-]+,?\s*\(?((?:19|20)\d{2}[a-z]?)\)?/gu,
    /\b([A-Z][\p{L}'’.-]+),\s*\(?((?:19|20)\d{2}[a-z]?)\)?/gu,
    /\b([A-Z][\p{L}'’.-]+)\s+\(((?:19|20)\d{2}[a-z]?)\)/gu,
  ]
  for (const pattern of authorPatterns) {
    for (const match of text.matchAll(pattern)) {
      const surname = String(match[1]).toLowerCase()
      const year = String(match[2]).toLowerCase().slice(0, 4)
      if (surname.length < 2 || CITATION_STOPWORDS.has(surname)) continue
      candidates.push({
        start: match.index ?? 0, end: (match.index ?? 0) + match[0].length, raw: match[0], kind: 'author-year',
        keys: [{ key: citationKeyFor(surname, year), surname, year }],
      })
    }
  }
  candidates.sort((a, b) => (a.start - b.start) || (b.end - b.start) - (a.end - a.start))
  const markers: CitationMarker[] = []
  let lastEnd = -1
  for (const candidate of candidates) {
    if (candidate.start < lastEnd) continue
    markers.push(candidate); lastEnd = candidate.end
  }
  return markers
}

function parseEquationReferences(text: string): Array<{ label: string; raw: string; start: number; end: number }> {
  const out: Array<{ label: string; raw: string; start: number; end: number }> = []
  const pattern = /\b(?:Equations?|Eqs?)\.?\s*\(?\s*([A-Za-z]?\d+(?:\.\d+)?[a-z]?)\s*\)?(?:\s*[-–]\s*\(?\s*([A-Za-z]?\d+(?:\.\d+)?[a-z]?)\s*\)?)?/g
  for (const match of text.matchAll(pattern)) {
    const raw = match[0]
    const start = match.index ?? 0
    const end = start + raw.length
    const first = String(match[1])
    const second = match[2] !== undefined ? String(match[2]) : undefined
    const labels = [first]
    if (second) {
      const firstNum = /^(\d+)$/.exec(first); const secondNum = /^(\d+)$/.exec(second)
      if (firstNum && secondNum && Number(secondNum[1]) >= Number(firstNum[1]) && Number(secondNum[1]) - Number(firstNum[1]) <= 50) {
        for (let value = Number(firstNum[1]); value <= Number(secondNum[1]); value += 1) labels.push(String(value))
      } else labels.push(second)
    }
    for (const label of [...new Set(labels)]) out.push({ label, raw, start, end })
  }
  return out
}

function parseTableRows(table: XmlNode): ParsedTableRow[] {
  const rows: ParsedTableRow[] = []
  let row: { cells: ParsedTableCell[]; boundary: number } | undefined
  let cell: { marker: string; start: number; parts: string[]; citationParts: string[] } | undefined
  const flushCell = (end: number) => {
    if (!row || !cell) return
    row.cells.push({
      marker: cell.marker, text: normalize(cell.parts.join('')),
      citationText: normalize(cell.citationParts.join('')), char_range: [cell.start, end],
    })
    cell = undefined
  }
  const flushRow = (end: number) => {
    flushCell(end)
    if (row && row.cells.length) rows.push({ cells: row.cells, char_range: [row.cells[0].char_range[0], end] })
    row = undefined
  }
  for (const child of table.children) {
    if (child.name === 'nl') { flushRow(child.end); continue }
    if (TABLE_CELL_MARKERS.has(child.name)) {
      if (!row) row = { cells: [], boundary: child.start }
      flushCell(child.start)
      cell = {
        marker: child.name, start: child.start,
        parts: [textContent(child, { skip: METADATA })],
        citationParts: [textContent(child, { skip: new Set([...METADATA, 'formula']) })],
      }
      continue
    }
    if (child.name === 'caption' || METADATA.has(child.name)) continue
    if (cell) {
      cell.parts.push(textContent(child, { skip: METADATA }))
      cell.citationParts.push(textContent(child, { skip: new Set([...METADATA, 'formula']) }))
    }
  }
  flushRow(table.end)
  return rows
}

interface PendingNode extends AdaptedNode {
  _section?: string
}

function summarizeTableRows(rows: ParsedTableRow[], shape: { rows: number; columns: number }) {
  const headers = rows[0]?.cells
    .filter((cell) => cell.marker === 'ched' || cell.marker === 'rhed')
    .map((cell) => cell.text)
    .filter(Boolean) ?? []
  const markers = [...new Set(rows.flatMap((row) => row.cells.map((cell) => cell.marker)))].sort()
  const cellCount = rows.reduce((sum, row) => sum + row.cells.length, 0)
  const mergedCells = rows.flatMap((row) => row.cells).filter((cell) => cell.marker === 'lcel' || cell.marker === 'ucel' || cell.marker === 'srow').length
  return {
    rows: shape.rows, columns: shape.columns, headers, markers, cell_count: cellCount,
    ...(mergedCells ? { merged_cells: mergedCells } : {}),
  }
}

export function adaptDocLang(
  doc: DocLangDocument,
  xml: string,
  assets: DocLangAsset[] = [],
  options: DocLangGraphOptions = {},
): GraphAdapterResult {
  const tableProjection: DocLangTableProjection = options.tableProjection === 'expanded' ? 'expanded' : 'compact'
  const root = parseXml(xml)
  const doclang = root.children.find((child) => child.name === 'doclang') ?? root.children.find((child) => child.name !== '#text')
  const nodes: AdaptedNode[] = [adapterNode(doc, 'doc-root', 'document', {
    title: doc.source, char_range: [0, xml.length], parent: null, children: [],
  })]
  const edges: AdaptedEdge[] = []
  const links: KnowledgeGraphLink[] = []
  const nodeMap = new Map<string, PendingNode>(nodes.map((node) => [node.id, node]))
  const usedIds = new Set<string>()
  const assetNodes = new Map<string, string>()
  const formulaByLabel = new Map<string, string[]>()
  const referenceEntries: ReferenceEntryInfo[] = []
  let lastReference: { entry: ReferenceEntryInfo; node: AdaptedNode; fromList: boolean; start: number } | undefined
  const textScopes: TextScope[] = []
  const seenCitationLinks = new Set<string>()
  const rootNode = nodeMap.get(`doc:${doc.id}`)!
  let referenceSectionLevel: number | null = null

  const childOf = (parent: AdaptedNode, child: AdaptedNode, type: AdaptedEdge['type'] = 'contains') => {
    if (!parent.children) parent.children = []
    if (!parent.children.includes(child.id)) parent.children.push(child.id)
    if (child.parent === undefined) child.parent = parent.id
    edges.push({ id: stableEdgeId(parent.id, child.id, type), from: parent.id, to: child.id, type, source: doc.source })
  }

  const pushCitationLink = (link: KnowledgeGraphLink) => {
    const key = `${link.id ?? ''}|${link.kind}|${link.target}|${link.syntax ?? ''}|${link.label ?? ''}`
    if (seenCitationLinks.has(key)) return
    seenCitationLinks.add(key)
    links.push(link)
  }

  // Assets are first-class nodes so a DocLang picture and an AST structure asset can share one identity.
  for (const asset of assets) {
    const local = stableNodeId('asset', `asset:${asset.key}`, usedIds)
    const node = adapterNode(doc, local, 'asset', {
      title: asset.caption ?? asset.alt ?? asset.key,
      asset_key: asset.key,
      ...(asset.mime ? { attributes: { mime: asset.mime } } : {}),
      ...(asset.caption ? { attributes: { ...(asset.mime ? { mime: asset.mime } : {}), caption: asset.caption } } : {}),
      ...(asset.alt ? { attributes: { ...(asset.mime ? { mime: asset.mime } : {}), ...(asset.caption ? { caption: asset.caption } : {}), alt: asset.alt } } : {}),
      parent: rootNode.id,
      children: [],
    })
    nodes.push(node); nodeMap.set(node.id, node); assetNodes.set(asset.key, node.id)
    childOf(rootNode, node, 'asset')
  }

  const headingStack: Array<{ level: number; id: string }> = []
  let currentSection = rootNode
  let pictureIndex = 0
  const addHrefs = (container: XmlNode, parent: AdaptedNode) => {
    for (const href of hrefs(container)) {
      const target = href.attrs.uri
      if (!target) continue
      const label = normalize(textContent(href))
      const local = stableNodeId('ref', `reference:markdown:${target}:${label}`, usedIds)
      const node = adapterNode(doc, local, 'reference', {
        title: label || target, target, char_range: [href.start, href.end], parent: parent.id, children: [],
        attributes: { href: target, ...(label ? { label } : {}) },
      })
      nodes.push(node); nodeMap.set(node.id, node); childOf(parent, node, 'references')
      links.push({ id: node.id, kind: 'markdown', target, ...(label ? { label } : {}), char_range: [href.start, href.end] })
    }
  }

  const formulaDetails = (formula: XmlNode) => {
    const body = normalize(textContent(formula, { skip: METADATA }))
    const labels = new Set<string>()
    for (const match of body.matchAll(/\\(?:tag|label)\{([^}]+)\}/g)) {
      const value = match[1].trim()
      if (value) labels.add(value)
    }
    for (const key of ['label', 'id', 'name']) {
      const value = formula.attrs[key]
      if (value && value.trim()) labels.add(value.trim())
    }
    for (const label of descendants(formula, 'label')) {
      const value = label.attrs.value
      if (value && value.trim()) labels.add(value.trim())
    }
    return { body, labels: [...labels] }
  }

  const addFormulaNode = (formula: XmlNode, parent: AdaptedNode, display: boolean): AdaptedNode | undefined => {
    const { body, labels } = formulaDetails(formula)
    if (!body) return undefined
    const local = stableNodeId('formula', `formula:${body}`, usedIds)
    const node = adapterNode(doc, local, 'formula', {
      title: body.slice(0, 160), char_range: [formula.start, formula.end], parent: parent.id, children: [],
      attributes: {
        formula: body, display, inline: !display, labelled: labels.length > 0,
        ...(labels.length ? { label: labels[0], ...(labels.length > 1 ? { labels } : {}) } : {}),
      },
    })
    nodes.push(node); nodeMap.set(node.id, node); childOf(parent, node, 'contains')
    for (const label of labels) {
      const key = label.toLowerCase()
      const existing = formulaByLabel.get(key) ?? []
      existing.push(node.id)
      formulaByLabel.set(key, existing)
    }
    return node
  }

  const addFormulas = (container: XmlNode, parent: AdaptedNode) => {
    for (const formula of descendants(container, 'formula')) addFormulaNode(formula, parent, false)
  }

  const top = doclang?.children ?? []
  for (let elementIndex = 0; elementIndex < top.length; elementIndex += 1) {
    const element = top[elementIndex]!
    if (element.name === '#text') continue
    if (element.name === 'heading') {
      const level = Math.max(1, Math.min(6, Number(element.attrs.level ?? '1') || 1))
      const title = normalize(textContent(element, { skip: METADATA }))
      if (referenceSectionLevel !== null && level <= referenceSectionLevel) {
        referenceSectionLevel = null
        lastReference = undefined
      }
      while (headingStack.length && headingStack[headingStack.length - 1].level >= level) headingStack.pop()
      const parentId = headingStack.length ? headingStack[headingStack.length - 1].id : rootNode.id
      const local = stableNodeId('h', `heading:${level}:${title}`, usedIds)
      const node = adapterNode(doc, local, 'heading', {
        title, char_range: [element.start, element.end], parent: parentId, children: [], attributes: { depth: level },
      })
      nodes.push(node); nodeMap.set(node.id, node)
      const parent = nodeMap.get(parentId) ?? rootNode
      childOf(parent, node)
      headingStack.push({ level, id: node.id })
      currentSection = node
      if (REFERENCE_HEADING.test(title.replace(/[.:]\s*$/, ''))) {
        referenceSectionLevel = level
        lastReference = undefined
      }
      addHrefs(element, node)
      addFormulas(element, node)
      continue
    }
    if (['text', 'list'].includes(element.name)) {
      if (referenceSectionLevel !== null) {
        const items: ReferenceItem[] = element.name === 'list'
          ? referenceListItems(element)
          : [{ raw: normalize(textContent(element, { skip: METADATA })), start: element.start, end: element.end, fromList: false }]
        for (const item of items) {
          if (!item.raw) continue
          const parsed = parseReferenceEntry(item.raw, referenceEntries.length + 1)
          const previous = lastReference
          if (element.name === 'text' && !item.fromList && previous?.fromList && !parsed?.label) {
            const nextLabel = nextReferenceLabel(top, elementIndex, referenceSectionLevel)
            const currentLabel = previous.entry.label
            const sequential = Boolean(
              currentLabel && nextLabel && /^\d+$/.test(currentLabel) && /^\d+$/.test(nextLabel)
              && Number(nextLabel) === Number(currentLabel) + 1,
            )
            if (sequential) {
              const combined = normalize(`${previous.entry.text} ${item.raw}`)
              const merged = parseReferenceEntry(combined, previous.entry.index)
              if (merged) {
                Object.assign(previous.entry, merged, { node: previous.node })
                applyReferenceEntry(previous.node, previous.entry, [previous.start, item.end])
                continue
              }
            }
          }
          if (!parsed) continue
          const local = stableNodeId('ref', `reference-entry:${parsed.label ?? parsed.index}:${parsed.text.slice(0, 120)}`, usedIds)
          const node = adapterNode(doc, local, 'reference', {
            title: parsed.text.slice(0, 160), char_range: [item.start, item.end], parent: currentSection.id, children: [],
            ...(parsed.identifiers.length === 1 ? { target: parsed.identifiers[0] } : {}),
          })
          const entry: ReferenceEntryInfo = { ...parsed, node }
          applyReferenceEntry(node, entry, [item.start, item.end])
          nodes.push(node); nodeMap.set(node.id, node); childOf(currentSection, node)
          referenceEntries.push(entry)
          lastReference = { entry, node, fromList: item.fromList, start: item.start }
        }
        continue
      }
      const paragraphText = normalize(textContent(element, { skip: METADATA }))
      if (!paragraphText) continue
      const local = stableNodeId('paragraph', `paragraph:${paragraphText}`, usedIds)
      const node = adapterNode(doc, local, 'paragraph', {
        title: paragraphText.split(' ').slice(0, 12).join(' ').slice(0, 160), char_range: [element.start, element.end],
        parent: currentSection.id, children: [], attributes: { text: paragraphText, ...(element.name === 'list' ? { list: true } : {}) },
      })
      nodes.push(node); nodeMap.set(node.id, node); childOf(currentSection, node)
      addHrefs(element, node)
      addFormulas(element, node)
      textScopes.push({ node, text: citationText(element), range: [element.start, element.end] })
      continue
    }
    if (element.name === 'table') {
      const caption = normalize(textContent(descendants(element, 'caption')[0] ?? { name: '#empty', attrs: {}, children: [], start: 0, end: 0 }, { skip: METADATA }))
      const rows = parseTableRows(element)
      const shape = rows.length
        ? { rows: rows.length, columns: rows.reduce((max, row) => Math.max(max, row.cells.length), 0) }
        : tableShape(element)
      const body = normalize(textContent(element, { skip: new Set([...METADATA, 'caption']) }))
      const tableKey = caption || body.slice(0, 120)
      const local = stableNodeId('table', `table:${tableKey}`, usedIds)
      const summary = summarizeTableRows(rows, shape)
      const tableData: CompactTableData = {
        rows: rows.map((rowInfo) => ({
          char_range: rowInfo.char_range,
          cells: rowInfo.cells.map((cellInfo) => ({ marker: cellInfo.marker, text: cellInfo.text, char_range: cellInfo.char_range })),
        })),
      }
      const node = adapterNode(doc, local, 'table', {
        title: caption || body.slice(0, 160), char_range: [element.start, element.end], parent: currentSection.id, children: [],
        attributes: {
          rows: shape.rows, columns: shape.columns, projection: tableProjection, summary,
          ...(tableProjection === 'compact' ? { table_data: tableData } : {}),
          ...(caption ? { caption } : {}), ...(body ? { text: body } : {}),
        },
      })
      nodes.push(node); nodeMap.set(node.id, node); childOf(currentSection, node)
      if (tableProjection === 'expanded') {
        rows.forEach((rowInfo, rowIndex) => {
          const rowLocal = stableNodeId('table_row', `table-row:${local}:${rowIndex}`, usedIds)
          const rowNode = adapterNode(doc, rowLocal, 'table_row', {
            title: `Row ${rowIndex + 1}`, char_range: rowInfo.char_range, parent: node.id, children: [],
            attributes: { row: rowIndex, columns: rowInfo.cells.length },
          })
          nodes.push(rowNode); nodeMap.set(rowNode.id, rowNode); childOf(node, rowNode)
          rowInfo.cells.forEach((cellInfo, columnIndex) => {
            const cellLocal = stableNodeId('table_cell', `table-cell:${local}:${rowIndex}:${columnIndex}:${cellInfo.marker}`, usedIds)
            const cellNode = adapterNode(doc, cellLocal, 'table_cell', {
              title: cellInfo.text.slice(0, 160) || `${cellInfo.marker} r${rowIndex + 1}c${columnIndex + 1}`,
              char_range: cellInfo.char_range, parent: rowNode.id, children: [],
              attributes: {
                marker: cellInfo.marker, row: rowIndex, column: columnIndex,
                header: cellInfo.marker === 'ched' || cellInfo.marker === 'rhed',
                ...(cellInfo.text ? { text: cellInfo.text } : {}),
                ...(cellInfo.marker === 'lcel' || cellInfo.marker === 'ucel' ? { continuation: true } : {}),
                ...(cellInfo.marker === 'ecel' ? { empty: true } : {}),
              },
            })
            nodes.push(cellNode); nodeMap.set(cellNode.id, cellNode); childOf(rowNode, cellNode)
            if (cellInfo.citationText) textScopes.push({ node: cellNode, text: cellInfo.citationText, range: cellInfo.char_range })
          })
        })
      } else {
        // Compact projection still scans cell text for citations/equations, anchored on the table node.
        for (const rowInfo of rows) {
          for (const cellInfo of rowInfo.cells) {
            if (cellInfo.citationText) textScopes.push({ node, text: cellInfo.citationText, range: cellInfo.char_range })
          }
        }
      }
      addHrefs(element, node); addFormulas(element, node)
      continue
    }
    if (element.name === 'formula') {
      addFormulaNode(element, currentSection, true)
      continue
    }
    if (element.name === 'code') {
      const body = textContent(element, { skip: new Set([...METADATA, 'label']) })
      if (!body.trim()) continue
      const local = stableNodeId('code', `code:${body}`, usedIds)
      const label = descendants(element, 'label')[0]?.attrs.value
      const node = adapterNode(doc, local, 'code', {
        title: body.trim().split('\n')[0].slice(0, 160), char_range: [element.start, element.end], parent: currentSection.id, children: [],
        attributes: { text: body, ...(label ? { language: label } : {}) },
      })
      nodes.push(node); nodeMap.set(node.id, node); childOf(currentSection, node)
      continue
    }
    if (element.name === 'picture') {
      const index = pictureIndex++
      const asset = assets[index]
      const caption = normalize(textContent(element, { skip: METADATA })) || asset?.caption || asset?.alt || ''
      const key = asset?.key
      const local = stableNodeId('figure', `figure:${index}:${key ?? caption}`, usedIds)
      const node = adapterNode(doc, local, 'figure', {
        title: caption || key || `Picture ${index + 1}`, char_range: [element.start, element.end], parent: currentSection.id, children: [],
        ...(key ? { asset_key: key } : {}),
        attributes: { picture_index: index, ...(caption ? { caption } : {}) },
      })
      nodes.push(node); nodeMap.set(node.id, node); childOf(currentSection, node)
      if (key) {
        const assetId = assetNodes.get(key)
        if (assetId) edges.push({ id: stableEdgeId(node.id, assetId, 'asset'), from: node.id, to: assetId, type: 'asset', target: `assets/${key}`, source: doc.source })
      }
      continue
    }
    // page_header/page_footer/page_break and unknown structural wrappers are not graph entities here.
  }

  // Reference-entry nodes resolve to canonical external identities when they carry exactly one.
  for (const entry of referenceEntries) {
    const label = entry.label ? `[${entry.label}]` : `reference ${entry.index}`
    if (entry.identifiers.length === 1) {
      pushCitationLink({
        id: entry.node.id, kind: 'citation', target: entry.identifiers[0], label,
        syntax: 'reference-entry', char_range: entry.node.char_range,
      })
    } else if (entry.identifiers.length > 1) {
      pushCitationLink({
        id: entry.node.id, kind: 'citation', target: `reference:${entry.label ?? entry.index}`, label,
        syntax: 'reference-entry-ambiguous', candidates: entry.identifiers, char_range: entry.node.char_range,
      })
    }
  }

  const numericLabels = new Set(referenceEntries.map((entry) => entry.label).filter((label): label is string => Boolean(label)))
  for (const scope of textScopes) {
    if (!scope.text) continue
    for (const marker of extractCitationMarkers(scope.text, numericLabels)) {
      const pendingTarget = (key: CitationKey) => marker.kind === 'numeric' ? `[${key.label}]` : `${key.surname}, ${key.year}`
      const resolutions = marker.keys.map((key) => {
        const matches = marker.kind === 'numeric'
          ? referenceEntries.filter((entry) => entry.label === key.label)
          : referenceEntries.filter((entry) => entry.surnames.includes(key.surname ?? '') && key.year !== undefined && entry.years.has(key.year))
        if (matches.length === 0) return { key, target: pendingTarget(key), syntax: 'unmatched', candidates: [] as string[], canonical: undefined as string | undefined, entryIds: [] as string[] }
        if (matches.length > 1) {
          return {
            key, target: pendingTarget(key), syntax: 'ambiguous',
            candidates: matches.map((entry) => entry.node.id),
            canonical: undefined as string | undefined, entryIds: matches.map((entry) => entry.node.id),
          }
        }
        const entry = matches[0]
        if (entry.identifiers.length === 1) return { key, target: entry.identifiers[0], syntax: 'in-text', candidates: [] as string[], canonical: entry.identifiers[0], entryIds: [entry.node.id] }
        if (entry.identifiers.length > 1) {
          return {
            key, target: pendingTarget(key), syntax: 'ambiguous', candidates: entry.identifiers,
            canonical: undefined as string | undefined, entryIds: [entry.node.id],
          }
        }
        return { key, target: pendingTarget(key), syntax: 'missing-identifier', candidates: [] as string[], canonical: undefined as string | undefined, entryIds: [entry.node.id] }
      })
      const canonicalTargets = resolutions.map((item) => item.canonical).filter((value): value is string => Boolean(value))
      const entryIds = [...new Set(resolutions.flatMap((item) => item.entryIds))]
      const local = stableNodeId('citation', `citation:${scope.node.id}:${marker.kind}:${marker.raw}:${marker.start}`, usedIds)
      const node = adapterNode(doc, local, 'reference', {
        title: marker.raw, char_range: scope.range, parent: scope.node.id, children: [],
        attributes: {
          role: 'citation-occurrence', citation_kind: marker.kind, marker: marker.raw,
          citation_keys: marker.keys.map((key) => key.label ?? `${key.surname}, ${key.year}`),
          ...(canonicalTargets.length ? { canonical_targets: canonicalTargets } : {}),
          ...(entryIds.length ? { reference_entry_ids: entryIds } : {}),
        },
      })
      nodes.push(node); nodeMap.set(node.id, node); childOf(scope.node, node, 'references')
      for (const resolution of resolutions) {
        pushCitationLink({
          id: node.id, kind: 'citation', target: resolution.target, label: marker.raw, syntax: resolution.syntax,
          ...(resolution.candidates.length ? { candidates: resolution.candidates } : {}), char_range: scope.range,
        })
      }
    }

    for (const reference of parseEquationReferences(scope.text)) {
      const targets = formulaByLabel.get(reference.label.toLowerCase()) ?? []
      if (targets.length === 1) {
        pushCitationLink({
          id: scope.node.id, kind: 'equation', target: targets[0], label: reference.label,
          syntax: 'resolved', char_range: scope.range,
        })
      } else if (targets.length > 1) {
        pushCitationLink({
          id: scope.node.id, kind: 'equation', target: `equation:${reference.label}`, label: reference.label,
          syntax: 'ambiguous', candidates: targets, char_range: scope.range,
        })
      } else {
        pushCitationLink({
          id: scope.node.id, kind: 'equation', target: `equation:${reference.label}`, label: reference.label,
          syntax: 'unmatched', char_range: scope.range,
        })
      }
    }
  }

  // Ensure asset nodes that were not referenced by a picture are still attached to the document.
  for (const asset of assets) {
    const assetId = assetNodes.get(asset.key)
    if (!assetId) continue
    const assetNode = nodeMap.get(assetId)
    if (assetNode && !rootNode.children?.includes(assetId)) childOf(rootNode, assetNode, 'asset')
  }
  // DocLang root children array already includes every direct child by childOf; preserve insertion order.
  return { nodes, edges, links, diagnostics: [] }
}
