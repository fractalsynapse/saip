/**
 * strategy-knowledge-embedding — uploaded documents become continued-pretraining records (#317, #294 item 2).
 *
 * WHY THIS PLUGIN EXISTS
 * The upload side already works: `POST /v1/data/documents` runs content through `processorFor(meta)`,
 * stores `knowledge/<id>/source<ext>` and `knowledge/<id>/processed.md` separately (#198 did that so a
 * processor change never destroys the corpus), writes a manifest and materializes library views. What was
 * missing was any reader: `scope === 'documents'` resolved keys that **no strategy consumed**, so a document
 * could be uploaded, indexed, and never train anything — the declared-but-unread pattern this goal keeps
 * filing (#230/#288/#297/#305).
 *
 * NOTHING IS DISCARDED
 * The operator's rule (2026-03-12, on #294): *"I don't want knowledge discarded. If I feed the model a file,
 * that is an indication that it is to be included… how should that file be parsed into completion records…
 * largely determined by the type of file being parsed."* So chunking here is a *formatting* decision, and
 * the rows concatenate back to the source verbatim — asserted in the test rather than claimed. A future
 * type-aware parser (the operator's own vision, including model-assisted structuring via systemone) replaces
 * `chunk()` for a given type; the "every byte appears exactly once" invariant is what any such parser must
 * still satisfy, which is why it is in the test suite now instead of being a review note.
 *
 * FORMAT
 * Axolotl's continued-pretraining dataset type is `pretrain`, whose row is a single `text` field — NOT an
 * instruction/output pair. `dataset-export.ts` writes whatever the strategy's `format` says, and
 * `axolotl-config.ts` maps the file's declared type, so a row here carries `content` and no `label`: emitting
 * `instruction`/`output` would quietly turn "the model learned this document" into "the model learned to
 * answer this question", which is a different claim about the artifact.
 */
import { Service } from 'cordis'
import { resolveScopes, type StorageProvider } from '@saip/shared'
import { readJson, type StrategyInput, type StrategyRow, type TrainingStrategyPlugin } from '../lib/strategy.js'
import { chunkText, paragraphChunker, type Chunker } from '../lib/chunker.js'

/** Characters per record. Sized to the profile's `sequence_len` at the call site; this is the default. */
const DEFAULT_CHUNK_CHARS = 1800

export interface KnowledgeManifest {
  id: string
  source?: string
  source_type?: string
  ext?: string
  processed_key?: string
  source_key?: string
}

/**
 * @deprecated Use `chunkText()` from `../lib/chunker.js` instead. Kept for backward compatibility
 * with existing tests that import `chunk` directly. New code should use the chunker registry.
 * (#376 Phase 0c)
 */
export function chunk(text: string, maxChars = DEFAULT_CHUNK_CHARS): string[] {
  return chunkText(text, { maxChars, sequenceLen: Math.ceil(maxChars / 2) }).map((c) => c.content)
}

/** Pick the readable object for a document key returned by the scope resolver. */
function docId(key: string): string {
  const m = /^knowledge\/([^/]+)\//.exec(key)
  return m?.[1] ?? key
}

export class KnowledgeEmbeddingService extends Service implements TrainingStrategyPlugin {
  static readonly provide = 'knowledgeEmbedding'
  readonly name = 'knowledge_embedding'
  readonly consumes = ['documents'] as const
  // Verified against the installed schemas: continued pretraining is the `pretrain` dataset type.
  readonly format = 'pretrain'

  constructor(ctx: any) {
    super(ctx, 'knowledgeEmbedding')
  }

  async build({ storage, job }: StrategyInput): Promise<StrategyRow[]> {
    const resolution = await resolveScopes(job, storage)
    if (!resolution.ok) throw new Error(`${this.name}: ${resolution.error.message}`)
    const keys = (resolution.scopes.find((s) => s.kind === 'documents')?.keys ?? [])

    // The scope resolver hands back ONE object per document (selectKnowledgeObject). Read the manifest so
    // the *processed* text is used when it exists — that is the normalized form the processors produce —
    // while never needing the raw upload to have been kept under the same key (#198).
    const rows: StrategyRow[] = []
    const empty: string[] = []
    const perDoc = new Map<string, number>()
    for (const key of keys) {
      const id = docId(key)
      const manifest = await readJson<KnowledgeManifest>(storage, `knowledge/${id}/manifest.json`)
      const textKey = manifest?.processed_key ?? key
      let text = await storage.get(textKey)
      if (text === undefined && manifest?.source_key) text = await storage.get(manifest.source_key)
      if (text === undefined) text = await storage.get(key)
      if (!text || !text.trim()) { empty.push(id); continue }
      const maxChars = Number(job.params?.chunk_chars ?? DEFAULT_CHUNK_CHARS)
      // #376 Phase 0c: use the chunker registry instead of inline chunk(). The registry dispatches
      // by content type and is driven by sequence_len. Future chunkers (structure-aware, symbol-level)
      // register in training/src/lib/chunker.ts without editing this strategy.
      const chunkerMeta = { ext: manifest?.ext, sourceType: manifest?.source_type as 'document' | 'repository' | 'dataset' | undefined }
      const chunks = chunkText(text, { maxChars, sequenceLen: Math.ceil(maxChars / 2) }, chunkerMeta)
      perDoc.set(id, chunks.length)
      chunks.forEach((c) => {
        rows.push({
          role: 'assistant',
          content: c.content,
          // No `label`: a pretraining row is content, not a rated turn. No `instruction` either — see the
          // header on why that would change what the artifact claims.
          provenance: { session_id: '', doc_id: id, chunk: c.index, chunks: c.total ?? chunks.length } as never,
          created_at: String((manifest as unknown as { created_at?: string })?.created_at ?? '0000-00-00T00:00:00Z'),
        })
      })
    }

    if (!rows.length) {
      // An empty dataset "succeeds" and un-learns behaviour (#252's lesson), and an empty document usually
      // means a processor returned nothing — a data fault to name, not a corpus to train on.
      throw new Error(`${this.name}: no processed document content in the resolved scope`
        + (empty.length ? ` (${empty.length} document(s) had empty processed text: ${empty.slice(0, 3).join(', ')})` : '')
        + ' — upload through POST /v1/data/documents, which stores knowledge/<id>/processed.md')
    }
    if (empty.length) {
      this.ctx.logger?.warn?.(`${this.name}: skipped ${empty.length} empty document(s): ${empty.slice(0, 5).join(', ')}`)
    }
    return rows
  }
}

declare module 'cordis' { interface Context { knowledgeEmbedding?: KnowledgeEmbeddingService } }
