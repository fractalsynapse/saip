/**
 * strategy-knowledge-assembled — structure-aware assembled-context rows (#376 Phase 3a).
 *
 * WHY THIS PLUGIN EXISTS
 * The flat `knowledge_embedding` strategy teaches raw content absorption via pretrain rows.
 * This complementary strategy teaches *relational structure* by assembling parent headings
 * and sibling context into alpaca-format instruction/output pairs. The model learns not
 * just what a section says, but where it sits in the document hierarchy.
 *
 * HOW IT WORKS
 * For each heading node in the structure graph, this strategy:
 * 1. Builds an instruction from ancestor headings (breadcrumb path)
 * 2. Sets the output to the section's content text
 * 3. Produces one alpaca row per heading node
 *
 * When structure.json is absent, falls back to flat chunking (same as knowledge_embedding).
 *
 * FORMAT
 * Alpaca format: each row has `instruction` (assembled context) and `output` (section content).
 * This is distinct from pretrain format which has only `text`. Both strategies can run in the
 * same job, producing separate dataset files that Axolotl consumes independently.
 */
import { Service } from 'cordis'
import { resolveScopes, type StorageProvider } from '@saip/shared'
import { readJson, type StrategyInput, type StrategyRow, type TrainingStrategyPlugin } from '../lib/strategy.js'
import { chunkText } from '../lib/chunker.js'

const DEFAULT_CHUNK_CHARS = 1800

interface StructureNode {
  id: string
  type: string
  depth?: number
  title?: string
  char_range: [number, number]
  parent: string | null
  children: string[]
}

interface StructureGraph {
  version: string
  structured_by: string
  nodes: StructureNode[]
  edges?: Array<{ from: string; to: string; type: string }>
}

export class KnowledgeAssembledService extends Service implements TrainingStrategyPlugin {
  static readonly provide = 'knowledgeAssembled'
  readonly name = 'knowledge_assembled'
  readonly consumes = ['documents'] as const
  readonly format = 'alpaca'

  constructor(ctx: any) {
    super(ctx, 'knowledgeAssembled')
  }

  async build({ storage, job }: StrategyInput): Promise<StrategyRow[]> {
    const resolution = await resolveScopes(job, storage)
    if (!resolution.ok) throw new Error(`${this.name}: ${resolution.error.message}`)
    const keys = (resolution.scopes.find((s) => s.kind === 'documents')?.keys ?? [])

    const rows: StrategyRow[] = []
    const empty: string[] = []

    for (const key of keys) {
      const id = docId(key)
      const manifest = await readJson<{ processed_key?: string; source_key?: string; doclang_key?: string; created_at?: string }>(storage, `knowledge/${id}/manifest.json`)
      let text = manifest?.doclang_key ? await storage.get(manifest.doclang_key) : undefined
      const usesDoclang = text !== undefined
      if (!usesDoclang) {
        const textKey = manifest?.processed_key ?? key
        text = await storage.get(textKey)
        if (text === undefined && manifest?.source_key) text = await storage.get(manifest.source_key)
        if (text === undefined) text = await storage.get(key)
      }
      if (!text || !text.trim()) { empty.push(id); continue }

      // Try to load structure graph
      const structure = usesDoclang ? undefined : await readJson<StructureGraph>(storage, `knowledge/${id}/structure.json`)

      if (structure && structure.nodes.length > 1) {
        // Structure-aware assembly: one row per heading node
        const nodeMap = new Map(structure.nodes.map((n) => [n.id, n]))
        const headings = structure.nodes.filter((n) => n.type === 'heading')

        for (const heading of headings) {
          // Build ancestor breadcrumb
          const ancestors = buildAncestorPath(heading, nodeMap)
          const instruction = ancestors.length > 0
            ? ancestors.join(' > ') + '\n\n'
            : ''

          // Extract section content from char_range
          const sectionText = text.slice(heading.char_range[0], heading.char_range[1]).trim()
          if (!sectionText) continue

          rows.push({
            role: 'assistant',
            content: instruction + sectionText,
            provenance: { session_id: '', doc_id: id, node_id: heading.id } as never,
            created_at: String(manifest?.created_at ?? '0000-00-00T00:00:00Z'),
          })
        }
      } else {
        // Fallback: flat chunking when no structure available
        const maxChars = Number(job.params?.chunk_chars ?? DEFAULT_CHUNK_CHARS)
        const chunks = chunkText(text, { maxChars, sequenceLen: Math.ceil(maxChars / 2) }, usesDoclang ? { format: 'doclang' } : {})
        chunks.forEach((c) => {
          rows.push({
            role: 'assistant',
            content: c.content,
            provenance: { session_id: '', doc_id: id, chunk: c.index, chunks: c.total ?? chunks.length } as never,
            created_at: String(manifest?.created_at ?? '0000-00-00T00:00:00Z'),
          })
        })
      }
    }

    if (!rows.length) {
      throw new Error(`${this.name}: no processed document content in the resolved scope`
        + (empty.length ? ` (${empty.length} document(s) had empty processed text: ${empty.slice(0, 3).join(', ')})` : '')
        + ' — upload through POST /v1/data/documents')
    }
    if (empty.length) {
      this.ctx.logger?.warn?.(`${this.name}: skipped ${empty.length} empty document(s): ${empty.slice(0, 5).join(', ')}`)
    }
    return rows
  }
}

function docId(key: string): string {
  const m = /^knowledge\/([^/]+)\//.exec(key)
  return m?.[1] ?? key
}

/** Build ancestor path from root to this node (excluding doc-root). */
function buildAncestorPath(node: StructureNode, nodeMap: Map<string, StructureNode>): string[] {
  const path: string[] = []
  let current: StructureNode | undefined = node
  while (current) {
    if (current.title) path.unshift(current.title)
    current = current.parent ? nodeMap.get(current.parent) : undefined
  }
  return path
}

declare module 'cordis' { interface Context { knowledgeAssembled?: KnowledgeAssembledService } }
