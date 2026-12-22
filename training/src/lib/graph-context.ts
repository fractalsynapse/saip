/**
 * Reconstructable graph context for knowledge chunks (#487).
 *
 * The graph is stored separately from the training text (structure.json + the collection graph).
 * When a strategy opts into `graph_context`, each emitted row gets a compact header naming the
 * document, chunk position, section/symbol path, neighbouring chunk ids, image assets and resolved
 * links. The chunk body itself remains the untouched chunker output, so the byte-exact reassembly
 * invariant still holds for the chunks.
 */
export interface GraphContextNode {
  id: string
  type: string
  title?: string
  char_range?: [number, number]
  parent?: string | null
  children?: string[]
  asset_key?: string
  target?: string
}

export interface GraphContextStructure {
  nodes?: GraphContextNode[]
  edges?: Array<{ from: string; to: string; type: string }>
  links?: Array<{ kind: string; target: string; label?: string; char_range?: [number, number] }>
}

const SECTION_TYPES = new Set(['heading', 'function', 'class', 'method', 'interface', 'type', 'struct', 'enum', 'const'])

function rangesForChunks(text: string, chunks: Array<{ content: string }>): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  let cursor = 0
  for (const chunk of chunks) {
    let at = text.indexOf(chunk.content, cursor)
    if (at < 0) at = text.indexOf(chunk.content)
    if (at >= 0) {
      ranges.push([at, at + chunk.content.length])
      cursor = at + chunk.content.length
    } else {
      ranges.push([cursor, cursor + chunk.content.length])
      cursor += chunk.content.length
    }
  }
  return ranges
}

export function buildChunkGraphContext(args: {
  docId: string
  source: string
  structure?: GraphContextStructure
  chunks: Array<{ content: string }>
  text: string
}): string[] {
  const structure = args.structure
  if (!structure || args.chunks.length === 0) return []
  const ranges = rangesForChunks(args.text, args.chunks)
  const byId = new Map((structure.nodes ?? []).map((node) => [node.id, node]))
  const sections = (structure.nodes ?? []).filter((node) => SECTION_TYPES.has(node.type) && node.char_range)
  const assets = (structure.nodes ?? []).filter((node) => node.type === 'asset' && node.asset_key)
  const links = structure.links ?? []

  return args.chunks.map((_chunk, index) => {
    const [start, end] = ranges[index]
    const containing = sections.filter((node) => node.char_range && node.char_range[0] <= start && node.char_range[1] > start)
      .sort((a, b) => (b.char_range![1] - b.char_range![0]) - (a.char_range![1] - a.char_range![0]))
    let sectionPath: string[] = []
    if (containing[0]) {
      let current: GraphContextNode | undefined = containing[0]
      const visited = new Set<string>()
      while (current && !visited.has(current.id)) {
        visited.add(current.id)
        if (current.title) sectionPath.unshift(current.title)
        current = current.parent ? byId.get(current.parent) : undefined
      }
    }
    const chunkAssets = assets.filter((node) => node.char_range && node.char_range[0] < end && node.char_range[1] > start)
      .map((node) => node.asset_key!)
    const chunkLinks = links.filter((link) => link.char_range && link.char_range[0] < end && link.char_range[1] > start)
      .map((link) => link.target)
    const prev = index > 0 ? `${args.docId}#c${index - 1}` : 'none'
    const next = index + 1 < args.chunks.length ? `${args.docId}#c${index + 1}` : 'none'
    return `[graph doc=${args.docId} source=${args.source} chunk=${index + 1}/${args.chunks.length}`
      + ` section=${sectionPath.length ? JSON.stringify(sectionPath.join(' > ')) : 'none'}`
      + ` prev=${prev} next=${next}`
      + ` assets=${chunkAssets.length ? JSON.stringify(chunkAssets) : 'none'}`
      + ` links=${chunkLinks.length ? JSON.stringify([...new Set(chunkLinks)]) : 'none'}]`
  })
}
