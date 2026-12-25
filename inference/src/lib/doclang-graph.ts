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
import type { KnowledgeGraphLink } from '@saip/shared'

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
    if (['ched', 'fcel', 'lcel', 'ucel', 'ecel'].includes(child.name)) current += 1
    if (child.name === 'nl') { rows += 1; columns = Math.max(columns, current); current = 0 }
  }
  columns = Math.max(columns, current)
  if (columns > 0 && rows === 0) rows = 1
  return { rows, columns }
}

interface PendingNode extends AdaptedNode {
  _section?: string
}

export function adaptDocLang(
  doc: DocLangDocument,
  xml: string,
  assets: DocLangAsset[] = [],
): GraphAdapterResult {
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
  const rootNode = nodeMap.get(`doc:${doc.id}`)!

  const childOf = (parent: AdaptedNode, child: AdaptedNode, type: AdaptedEdge['type'] = 'contains') => {
    if (!parent.children) parent.children = []
    if (!parent.children.includes(child.id)) parent.children.push(child.id)
    if (child.parent === undefined) child.parent = parent.id
    edges.push({ id: stableEdgeId(parent.id, child.id, type), from: parent.id, to: child.id, type, source: doc.source })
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
  const addFormulas = (container: XmlNode, parent: AdaptedNode) => {
    for (const formula of descendants(container, 'formula')) {
      const body = normalize(textContent(formula, { skip: METADATA }))
      if (!body) continue
      const local = stableNodeId('formula', `formula:${body}`, usedIds)
      const node = adapterNode(doc, local, 'formula', {
        title: body.slice(0, 160), char_range: [formula.start, formula.end], parent: parent.id, children: [],
        attributes: { formula: body },
      })
      nodes.push(node); nodeMap.set(node.id, node); childOf(parent, node, 'contains')
    }
  }

  const top = doclang?.children ?? []
  for (const element of top) {
    if (element.name === '#text') continue
    if (element.name === 'heading') {
      const level = Math.max(1, Math.min(6, Number(element.attrs.level ?? '1') || 1))
      const title = normalize(textContent(element, { skip: METADATA }))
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
      addHrefs(element, node)
      addFormulas(element, node)
      continue
    }
    if (['text', 'list'].includes(element.name)) {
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
      continue
    }
    if (element.name === 'table') {
      const caption = normalize(textContent(descendants(element, 'caption')[0] ?? { name: '#empty', attrs: {}, children: [], start: 0, end: 0 }, { skip: METADATA }))
      const shape = tableShape(element)
      const body = normalize(textContent(element, { skip: new Set([...METADATA, 'caption']) }))
      const local = stableNodeId('table', `table:${caption || body.slice(0, 120)}`, usedIds)
      const node = adapterNode(doc, local, 'table', {
        title: caption || body.slice(0, 160), char_range: [element.start, element.end], parent: currentSection.id, children: [],
        attributes: { rows: shape.rows, columns: shape.columns, ...(caption ? { caption } : {}), ...(body ? { text: body } : {}) },
      })
      nodes.push(node); nodeMap.set(node.id, node); childOf(currentSection, node)
      addHrefs(element, node); addFormulas(element, node)
      continue
    }
    if (element.name === 'formula') {
      const body = normalize(textContent(element, { skip: METADATA }))
      if (!body) continue
      const local = stableNodeId('formula', `formula:${body}`, usedIds)
      const node = adapterNode(doc, local, 'formula', {
        title: body.slice(0, 160), char_range: [element.start, element.end], parent: currentSection.id, children: [],
        attributes: { formula: body },
      })
      nodes.push(node); nodeMap.set(node.id, node); childOf(currentSection, node)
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
