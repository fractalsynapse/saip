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
import { budgetTextRow } from '../lib/phase5-policy.js'
import { assertNoHeldoutAnswerLeakage, generateClozeExamples, generateRefusalExamples, REFUSAL_ANSWER_CONTRACT, stripKnowledgeMarkup } from '../lib/knowledge-training-format.js'
import { Service } from 'cordis'
import { resolveScopes, type StorageProvider } from '@saip/shared'
import { readJson, type StrategyBuildResult, type StrategyInput, type StrategyRow, type TrainingStrategyPlugin } from '../lib/strategy.js'
import { chunkText, paragraphChunker, type Chunker } from '../lib/chunker.js'
import {
  buildUnifiedGraphChunkContexts, chartAvailableIds, countGraphEntities, graphContextCoverage,
  loadUnifiedGraphContext, type GraphEntityCounts, type LoadedGraphContext,
} from '../lib/unified-graph-context.js'
import {
  currentKnowledgeCollectionSnapshots, knowledgeDocumentFingerprint, loadAcceptedKnowledgeCursor,
  planKnowledgeCursorWindow,
} from '../lib/knowledge-cursor.js'

/** Characters per record. Sized to the profile's `sequence_len` at the call site; this is the default. */
const DEFAULT_CHUNK_CHARS = 1800

export interface KnowledgeManifest {
  id: string
  source?: string
  source_type?: string
  ext?: string
  processed_key?: string
  source_key?: string
  doclang_key?: string
}

/**
 * @deprecated Use `chunkText()` from `../lib/chunker.js` instead. Kept for backward compatibility
 * with existing tests that import `chunk` directly. New code should use the chunker registry.
 * (#376 Phase 0c)
 */
export function chunk(text: string, maxChars = DEFAULT_CHUNK_CHARS): string[] {
  return chunkText(text, { maxChars, sequenceLen: Math.ceil(maxChars / 2) }).map((c) => c.content)
}

/**
 * Pick the readable object for a document key returned by the scope resolver.
 */
function docId(key: string): string {
  const m = /^knowledge\/([^/]+)\//.exec(key)
  return m?.[1] ?? key
}

/** Dotted extension ('.ts'), or undefined. Real manifests omit `ext` — derive from source (#230). */
function resolveExt(manifest: KnowledgeManifest | undefined, key: string): string | undefined {
  if (manifest?.ext) return manifest.ext.startsWith('.') ? manifest.ext : `.${manifest.ext}`
  // source is like 'training/src/lib/strategy.ts' or 'arxiv/2612.04462v1'; the storage key's
  // basename is the last-resort carrier of the extension.
  const src = manifest?.source ?? key
  const base = src.split('/').pop() ?? src
  const m = /\.([A-Za-z0-9]+)$/.exec(base)
  return m ? `.${m[1].toLowerCase()}` : undefined
}

const CODE_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.py', '.rs', '.go', '.java', '.rb', '.c', '.cpp'])

export class KnowledgeEmbeddingService extends Service implements TrainingStrategyPlugin {
  static readonly provide = 'knowledgeEmbedding'
  readonly name = 'knowledge_embedding'
  readonly consumes = ['documents'] as const
  // Verified against the installed schemas: continued pretraining is the `pretrain` dataset type.
  readonly format = 'pretrain'

  constructor(ctx: any) {
    super(ctx, 'knowledgeEmbedding')
  }

  async build(input: StrategyInput): Promise<StrategyRow[]> {
    return (await this.buildData(input)).rows
  }

  async buildWithMetadata(input: StrategyInput): Promise<StrategyBuildResult> {
    return this.buildData(input)
  }

  private async buildData({ storage, job }: StrategyInput): Promise<StrategyBuildResult> {
    const resolution = await resolveScopes(job, storage)
    if (!resolution.ok) throw new Error(`${this.name}: ${resolution.error.message}`)
    const documentScopes = resolution.scopes.filter((scope) => scope.kind === 'documents')
    const keys = [...new Set(documentScopes.flatMap((scope) => scope.keys))].sort()
    // Curated retention runs name focus documents: filter before graph loading and document reads so
    // a focused run does not load the entire corpus only to discard it.
    const focusDocs = Array.isArray(job.params?.focus_documents)
      ? new Set(job.params.focus_documents.map(String))
      : undefined
    const scopedKeys = focusDocs && focusDocs.size > 0 ? keys.filter((key) => focusDocs.has(docId(key))) : keys
    const resolvedCollections = [...new Set(documentScopes.map((scope) => scope.collection).filter((name): name is string => Boolean(name)))].sort()
    const graphContextEnabled = job.params?.graph_context === true
    const graphTableProjection = job.params?.graph_table_projection
    if (graphTableProjection !== undefined && graphTableProjection !== 'compact' && graphTableProjection !== 'expanded') {
      throw new Error(`${this.name}: graph_table_projection must be compact or expanded (received ${String(graphTableProjection)})`)
    }
    const trainingFormat = typeof job.params?.training_format === 'string' ? job.params.training_format : undefined
    const explicitClozeCount = job.params?.cloze_count
    const rawOnly = trainingFormat === 'raw' || trainingFormat === 'raw_only' || job.params?.raw_only === true || (explicitClozeCount !== undefined && Number(explicitClozeCount) === 0)
    const mixedText = !rawOnly && (trainingFormat === 'clean_mixed' || job.params?.clean_mix === true)
    const cleanText = !rawOnly && (job.params?.clean_text === true || trainingFormat === 'clean' || trainingFormat === 'clean_cloze' || mixedText)
    const clozeAugment = !rawOnly && (job.params?.cloze_augment === true || trainingFormat === 'clean_cloze')
    const clozeCountCap = rawOnly ? 0 : Number(job.params?.cloze_count ?? job.params?.cloze_max_examples ?? 30)
    const clozeMaxExamples = Number.isFinite(clozeCountCap) ? Math.max(0, Math.floor(clozeCountCap)) : 30
    const refusalAugment = job.params?.abstention_augment === true
    const useGraphHeader = graphContextEnabled && !cleanText
    const heldoutAnswers = [...new Set((Array.isArray(job.params?.heldout_answers) ? job.params.heldout_answers : Array.isArray(job.params?.cloze_exclude_answers) ? job.params.cloze_exclude_answers : []).map(String).filter((value: string) => value.length > 0))]
    const heldoutQuestions = [...new Set((Array.isArray(job.params?.heldout_questions) ? job.params.heldout_questions : Array.isArray(job.params?.cloze_exclude_questions) ? job.params.cloze_exclude_questions : []).map(String).filter((value: string) => value.length > 0))]
    const evaluationCollections = new Set((Array.isArray(job.params?.evaluation_collections) ? job.params.evaluation_collections : []).map(String))
    let loadedGraph: LoadedGraphContext | undefined
    if (graphContextEnabled) {
      loadedGraph = await loadUnifiedGraphContext(storage, {
        ...(resolvedCollections.length ? { collections: resolvedCollections } : {}),
        documentIds: [...new Set(scopedKeys.map(docId))].sort(),
        ...(graphTableProjection ? { tableProjection: graphTableProjection } : {}),
      })
    }

    // Read the knowledge index once for stable document fingerprints (used by the data cursor).
    let knowledgeIndexDocs: Record<string, Record<string, unknown>> = {}
    try {
      const rawIndex = await storage.get('knowledge/_index.json')
      if (rawIndex) {
        const parsed = JSON.parse(rawIndex) as { documents?: Record<string, Record<string, unknown>> }
        knowledgeIndexDocs = parsed.documents ?? {}
      }
    } catch { knowledgeIndexDocs = {} }

    // The scope resolver hands back ONE object per document (selectKnowledgeObject). Read the manifest so
    // the *processed* text is used when it exists — that is the normalized form the processors produce —
    // while never needing the raw upload to have been kept under the same key (#198).
    interface PreparedKnowledgeDoc {
  graphCovered: boolean;
      id: string
      manifest: KnowledgeManifest | undefined
      text: string
      chunks: ReturnType<typeof chunkText>
      sampleWeight: number
      createdAt: string
    }
    const prepared: PreparedKnowledgeDoc[] = []
    const empty: string[] = []
    const maxChars = Number(job.params?.chunk_chars ?? DEFAULT_CHUNK_CHARS)
    const focusChunks = Array.isArray(job.params?.focus_chunks)
      ? new Set(job.params.focus_chunks.map(String))
      : undefined
    for (const key of scopedKeys) {
      const id = docId(key)
      const manifest = await readJson<KnowledgeManifest>(storage, `knowledge/${id}/manifest.json`)
      // DocLang is the canonical stored representation; prefer it for training.
      let text = manifest?.doclang_key ? await storage.get(manifest.doclang_key) : undefined
      const usesDoclang = text !== undefined
      if (!usesDoclang) {
        const textKey = manifest?.processed_key ?? key
        text = await storage.get(textKey)
        if (text === undefined && manifest?.source_key) text = await storage.get(manifest.source_key)
        if (text === undefined) text = await storage.get(key)
      }
      if (!text || !text.trim()) { empty.push(id); continue }

      // #376: Load structure graph for structure-aware chunking when available.
      // This chunks by semantic boundaries (headings, functions) instead of paragraph breaks.
      let structure: any = undefined
      if (!usesDoclang) {
        try {
          const structRaw = await storage.get(`knowledge/${id}/structure.json`)
          if (structRaw) structure = JSON.parse(structRaw)
        } catch { /* no structure available, chunker falls back to paragraphs */ }
      }

      // #376: Weighted sampling — oversample code files relative to prose.
      // ext is derived from the source path when the manifest omits it: the upload path only
      // began recording ext with this fix, so every pre-existing document needs the fallback,
      // or code_weight is a knob that reads nothing (#230 class — proven by the first
      // ml-engineer cycle exporting 2936 rows with AND without code_weight).
      const ext = resolveExt(manifest, key)
      const isCode = ext !== undefined && CODE_EXT.has(ext)
      // #376: boost_docs lets a benchmark's weak-spot analysis drive the next cycle's sampling.
      // job.params.boost_docs = { "<doc-id>": <weight> } — the continuous improvement loop's tuning knob.
      const boost = (job.params?.boost_docs ?? {}) as Record<string, number>
      const docBoost = Number(boost[id]) || 0
      // Default weight 1: the byte-exact reassembly invariant holds unless a caller asks otherwise.
      // The ml-engineer adapter opts into 2x code weighting via adapters[].training.params.
      const base = isCode ? Number(job.params?.code_weight ?? 1) : 1
      const sampleWeight = Math.max(1, docBoost, Number.isFinite(base) ? base : 1)

      const chunkerMeta = {
        ext,
        ...(usesDoclang ? { format: 'doclang' as const } : { structure }),
        sourceType: manifest?.source_type as 'document' | 'repository' | 'dataset' | undefined,
      }
      const allChunks = chunkText(text, { maxChars, sequenceLen: Math.ceil(maxChars / 2) }, chunkerMeta)
      const chunks = focusChunks && focusChunks.size > 0
        ? allChunks.filter((chunk) => focusChunks.has(`${id}:${chunk.index}`))
        : allChunks
      if (focusChunks && focusChunks.size > 0 && chunks.length === 0) continue
      prepared.push({
        id, manifest, text, chunks, sampleWeight,
        createdAt: String((manifest as unknown as { created_at?: string })?.created_at ?? '0000-00-00T00:00:00Z'),
        graphCovered: !graphContextEnabled || !loadedGraph ? true : loadedGraph.documents.has(id),
      })
    }

    let excludedEvaluationDocs = 0
    if (evaluationCollections.size > 0) {
      for (let i = prepared.length - 1; i >= 0; i--) {
        const collections = (prepared[i].manifest as unknown as { collections?: unknown })?.collections
        if (Array.isArray(collections) && collections.some((name) => evaluationCollections.has(String(name)))) {
          prepared.splice(i, 1)
          excludedEvaluationDocs++
        }
      }
    }

    // #579: warm-started knowledge cycles select new/changed chunks plus a deterministic replay
    // window from the accepted parent's cursor. The proposal is carried in metadata -> dataset
    // manifest -> job record, and is persisted to lineage only by the leaf gate on this version.
    const replayFocusChunks = job.params?.replay_focus_chunks === true
    const cursorParent = !replayFocusChunks && job.params?.warm_start === true && typeof job.warm_start_parent === 'string' && job.warm_start_parent.length > 0
      ? job.warm_start_parent
      : undefined
    let cursorPlan: ReturnType<typeof planKnowledgeCursorWindow> | undefined
    if (cursorParent) {
      const accepted = await loadAcceptedKnowledgeCursor({ storage, adapter: job.adapter, parentId: cursorParent })
      const snapshots = await currentKnowledgeCollectionSnapshots(storage, resolvedCollections)
      const maxSteps = Number(job.params?.max_steps)
      const microBatch = Number(job.params?.micro_batch_size ?? 1)
      const gradAccum = Number(job.params?.gradient_accumulation_steps ?? 1)
      // max_steps bounds trainable optimization steps; it must not collapse the export window to a
      // single row. Keep a representative multi-record window (bounded above) while max_steps still
      // controls how many steps the trainer runs.
      const requestedBudget = maxSteps * (Number.isFinite(microBatch) && microBatch > 0 ? microBatch : 1) * (Number.isFinite(gradAccum) && gradAccum > 0 ? gradAccum : 1)
      const minSelection = Number.isFinite(Number(job.params?.min_selection_rows)) && Number(job.params?.min_selection_rows) > 0
        ? Math.floor(Number(job.params?.min_selection_rows))
        : 32
      const maxSelection = Number.isFinite(Number(job.params?.max_selection_rows)) && Number(job.params?.max_selection_rows) > 0
        ? Math.max(minSelection, Math.floor(Number(job.params?.max_selection_rows)))
        : 500
      const rowBudget = Number.isFinite(maxSteps) && maxSteps > 0
        ? Math.min(maxSelection, Math.max(requestedBudget, minSelection))
        : undefined
      cursorPlan = planKnowledgeCursorWindow({
        adapter: job.adapter,
        parentId: cursorParent,
        collections: snapshots,
        documents: prepared.map((doc) => ({
          id: doc.id,
          fingerprint: knowledgeDocumentFingerprint(doc.id, knowledgeIndexDocs[doc.id] ?? null, doc.manifest as unknown as Record<string, unknown>),
          chunks: doc.chunks.map((c) => ({ content: c.content, index: c.index })),
          sampleWeight: doc.sampleWeight,
          collection: resolvedCollections.length === 1 ? resolvedCollections[0] : 'multi',
          format: typeof ((doc.manifest as unknown as Record<string, unknown>)?.source_type) === 'string' ? String((doc.manifest as unknown as Record<string, unknown>).source_type) : 'document',
          sourceType: typeof ((doc.manifest as unknown as Record<string, unknown>)?.source_type) === 'string' ? String((doc.manifest as unknown as Record<string, unknown>).source_type) : 'unknown',
          graphCovered: doc.graphCovered,
        })),
        baseline: accepted.cursor,
        ...(rowBudget !== undefined ? { rowBudget } : {}),
        ...(job.params?.replay_fraction !== undefined ? { replayFraction: Number(job.params.replay_fraction) } : {}),
        maxChunksPerDocument: Number(job.params?.max_chunks_per_document ?? 4),
        seed: `${job.adapter}|${cursorParent}|${job.profile ?? 'default'}|${maxSteps ?? 'unbounded'}`,
      })
    }

    const rows: StrategyRow[] = []
    const sequenceLen = Number(job.params?.sequence_len ?? 2048)
    const charBudget = Number.isFinite(sequenceLen) && sequenceLen > 0 ? sequenceLen * 4 : 8192
    let envelopeChars = 0
    let totalRowChars = 0
    let truncationRiskRows = 0
    let selectedChunkChars = 0
    let selectedChunkCount = 0
    let maxChunkChars = 0
    let headerTruncatedChunks = 0
    let missingGraphRows = 0
    let cleanTextRows = 0
    let cleanTextChars = 0
    const selectedDocIds = new Set<string>()
    const selectedChunks: Array<{ docId: string; chunkIndex: number; text: string }> = []
    const graphRows: Array<Record<string, unknown>> = []
    const graphRowKeys = new Set<string>()
    const usedNodeIds = new Set<string>()
    const usedEdgeIds = new Set<string>()
    const graphContextCache = new Map<string, ReturnType<typeof buildUnifiedGraphChunkContexts>>()
    const graphContextsFor = (doc: PreparedKnowledgeDoc) => {
      if (!useGraphHeader || !loadedGraph || !loadedGraph.documents.has(doc.id)) return []
      let cached = graphContextCache.get(doc.id)
      if (!cached) {
        cached = buildUnifiedGraphChunkContexts({ loaded: loadedGraph, documentId: doc.id, chunks: doc.chunks, text: doc.text, maxHeaderChars: Number(job.params?.graph_header_max_chars ?? 4000) })
        graphContextCache.set(doc.id, cached)
      }
      return cached
    }
    const emit = (doc: PreparedKnowledgeDoc, chunkIndexes: number[]) => {
      const graphContexts = graphContextsFor(doc)
      for (const chunkIndex of chunkIndexes) {
        const c = doc.chunks[chunkIndex]
        if (!c) continue
        const context = graphContexts[chunkIndex]
        if (context) {
          for (const nodeId of context.nodeIds) usedNodeIds.add(nodeId)
          for (const edgeId of context.edgeIds) usedEdgeIds.add(edgeId)
          if (!graphRowKeys.has(String(context.metadata.row_key))) {
            graphRowKeys.add(String(context.metadata.row_key))
            graphRows.push(context.metadata)
          }
        }
        // Duplicate rows for weighted sampling (simple oversampling). Clean mode drops the graph
        // envelope and doclang tags so the model trains on the plain-text body the QA prompts use;
        // mixed mode emits both the raw graph-envelope row and the clean body for each chunk.
        const rawRowContent = context ? `${context.header}\n${c.content}` : c.content
        const cleanRowContent = stripKnowledgeMarkup(c.content)
        const variants: Array<{ content: string; clean: boolean }> = mixedText
          ? [{ content: rawRowContent, clean: false }, { content: cleanRowContent, clean: true }]
          : cleanText
            ? [{ content: cleanRowContent, clean: true }]
            : [{ content: rawRowContent, clean: false }]
        if (!cleanText && context && (context.metadata as Record<string, unknown>).header_truncated === true) headerTruncatedChunks++
        if (!cleanText && graphContextEnabled && loadedGraph && !loadedGraph.documents.has(doc.id)) missingGraphRows += doc.sampleWeight
        selectedChunkCount++
        selectedChunkChars += c.content.length
        maxChunkChars = Math.max(maxChunkChars, c.content.length)
        selectedDocIds.add(doc.id)
        selectedChunks.push({ docId: doc.id, chunkIndex: c.index, text: c.content })
        for (const variant of variants) {
          const budgetedRow = budgetTextRow(variant.content, charBudget)
          const rowContent = budgetedRow.content
          totalRowChars += rowContent.length * doc.sampleWeight
          if (variant.clean) { cleanTextRows += doc.sampleWeight; cleanTextChars += rowContent.length * doc.sampleWeight }
          if (!variant.clean) envelopeChars += Math.max(0, rowContent.length - c.content.length) * doc.sampleWeight
          if (budgetedRow.truncated) truncationRiskRows += doc.sampleWeight
          for (let w = 0; w < doc.sampleWeight; w++) {
            rows.push({
              role: 'assistant',
              content: rowContent,
              provenance: { session_id: '', doc_id: doc.id, chunk: c.index, chunks: c.total ?? doc.chunks.length } as never,
              created_at: doc.createdAt,
            })
          }
        }
      }
    }

    if (cursorPlan) {
      const byId = new Map(prepared.map((doc) => [doc.id, doc]))
      for (const selection of cursorPlan.selected) {
        const doc = byId.get(selection.documentId)
        if (doc) emit(doc, [selection.chunkIndex])
      }
    } else {
      for (const doc of prepared) emit(doc, doc.chunks.map((_, index) => index))
    }

    let clozeExamples: ReturnType<typeof generateClozeExamples> | undefined
    if (clozeAugment) {
      clozeExamples = generateClozeExamples({
        chunks: selectedChunks,
        excludedAnswers: heldoutAnswers,
        excludedQuestions: heldoutQuestions,
        maxExamples: clozeMaxExamples,
      })
      assertNoHeldoutAnswerLeakage(clozeExamples.examples.map((example) => example.trainingText), heldoutAnswers)
      for (const example of clozeExamples.examples) {
        // The synthetic rows contain no held-out retention answer: any sentence or candidate that
        // matched an excluded answer/question was skipped by the deterministic generator.
        rows.push({
          role: 'assistant',
          content: example.trainingText,
          provenance: { session_id: '', doc_id: example.docId, chunk: example.chunkIndex, chunks: selectedChunks.filter((chunk) => chunk.docId === example.docId).length } as never,
          created_at: '1970-01-01T00:00:00Z',
        })
        totalRowChars += example.trainingText.length
      }
    }
    let refusalExamples: ReturnType<typeof generateRefusalExamples> | undefined
    if (refusalAugment) {
      refusalExamples = generateRefusalExamples({
        count: Number(job.params?.refusal_count ?? 24),
        excludedAnswers: heldoutAnswers,
        excludedQuestions: heldoutQuestions,
      })
      assertNoHeldoutAnswerLeakage(refusalExamples.map((example) => example.trainingText), heldoutAnswers)
      for (const example of refusalExamples) {
        rows.push({
          role: 'assistant',
          content: example.trainingText,
          provenance: { session_id: '', doc_id: 'abstention-refusal-replay', chunk: 0, chunks: refusalExamples.length } as never,
          created_at: '1970-01-01T00:00:00Z',
        })
        totalRowChars += example.trainingText.length
      }
    }
    const cleanTextFraction = totalRowChars > 0 ? cleanTextChars / totalRowChars : 0
    const cleanTextRowFraction = rows.length > 0 ? cleanTextRows / rows.length : 0

    const dataQuality = {
      chunk_count: prepared.reduce((sum, doc) => sum + doc.chunks.length, 0),
      selected_chunks: selectedChunkCount,
      document_count: prepared.length,
      selected_document_count: selectedDocIds.size,
      chunk_chars: selectedChunkCount > 0 ? selectedChunkChars / selectedChunkCount : 0,
      max_chunk_chars: maxChunkChars,
      graph_envelope_ratio: totalRowChars > 0 ? envelopeChars / totalRowChars : 0,
      truncation_risk: truncationRiskRows,
      truncation_char_budget: charBudget,
      max_row_chars: rows.reduce((max, row) => Math.max(max, String(row.content).length), 0),
      graph_header_truncated_chunks: headerTruncatedChunks,
      graph_header_max_chars: Number(job.params?.graph_header_max_chars ?? 4000),
      graph_missing_rows: missingGraphRows,
      graph_uncovered_documents: prepared.filter((doc) => doc.graphCovered === false).map((doc) => doc.id),
      rows: rows.length,
      training_format: rawOnly ? 'raw' : mixedText ? 'clean_mixed' : cleanText && clozeAugment ? 'clean_cloze' : cleanText ? 'clean' : clozeAugment ? 'cloze' : 'graph_envelope',
      raw_only: rawOnly,
      raw_row_count: rows.length - (clozeExamples?.examples.length ?? 0) - (refusalExamples?.length ?? 0),
      raw_row_chars: totalRowChars - (clozeExamples?.examples.reduce((sum, example) => sum + example.trainingText.length, 0) ?? 0) - (refusalExamples?.reduce((sum, example) => sum + example.trainingText.length, 0) ?? 0),
      clean_text: cleanText,
      clean_text_fraction: cleanTextFraction,
      clean_text_row_fraction: cleanTextRowFraction,
      cloze_count: clozeExamples?.examples.length ?? 0,
      abstention_augment: refusalAugment,
      refusal_count: refusalExamples?.length ?? 0,
      refusal_topics: refusalExamples?.map((example) => example.topic) ?? [],
      refusal_answer_contract: REFUSAL_ANSWER_CONTRACT,
      cloze_max_examples: clozeMaxExamples,
      heldout_answers_excluded: heldoutAnswers.length,
      heldout_questions_excluded: heldoutQuestions.length,
      evaluation_collections: [...evaluationCollections].sort(),
      evaluation_collection_documents_excluded: excludedEvaluationDocs,
      heldout_answer_leakage: 0,
      heldout_answer_assertion: 'no_heldout_answer_in_generated_cloze_rows',
      heldout_answer_assertion_scope: 'cloze_rows',
      ...(clozeExamples ? { cloze_generation: { scanned_sentences: clozeExamples.scanned_sentences, skipped_excluded_answers: clozeExamples.skipped_excluded_answers, skipped_excluded_sentences: clozeExamples.skipped_excluded_sentences, skipped_no_candidate: clozeExamples.skipped_no_candidate } } : {}),
      ...(cursorPlan ? {
        new_row_coverage: cursorPlan.cursor.window.new_row_coverage,
        replay_fraction: cursorPlan.cursor.window.replay_fraction,
        selected_rows: cursorPlan.cursor.window.selected_rows,
        new_rows: cursorPlan.cursor.window.new_rows,
        replay_rows: cursorPlan.cursor.window.replay_rows,
      } : {}),
      documents: prepared.map((doc) => ({
        id: doc.id,
        chunks: doc.chunks.length,
        chars: doc.chunks.reduce((sum, chunk) => sum + chunk.content.length, 0),
        max_chunk_chars: doc.chunks.reduce((max, chunk) => Math.max(max, chunk.content.length), 0),
        graph_covered: doc.graphCovered,
        graph_context_status: doc.graphCovered === false ? 'missing' : 'covered',
      })),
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
    if (!graphContextEnabled || !loadedGraph) {
      return { rows, metadata: { data_quality: dataQuality, ...(cursorPlan ? { cursor: cursorPlan.cursor } : {}) } }
    }
    const documentIds = [...new Set(keys.map(docId))].sort()
    const available = chartAvailableIds(loadedGraph, documentIds)
    const availableCounts = countGraphEntities(loadedGraph, available.nodeIds, available.edgeIds, documentIds)
    const usedCounts = countGraphEntities(loadedGraph, usedNodeIds, usedEdgeIds, documentIds)
    const unusedCounts = Object.fromEntries(Object.keys(availableCounts).map((key) => {
      const name = key as keyof GraphEntityCounts
      return [key, Math.max(0, availableCounts[name] - usedCounts[name])]
    })) as unknown as GraphEntityCounts
    const graphRowsSorted = graphRows.sort((a, b) => String(a.row_key).localeCompare(String(b.row_key)))
    const coverage = graphContextCoverage(loadedGraph)
    const metadata = {
      graph_context: {
        snapshot_id: loadedGraph.snapshotId,
        ...(loadedGraph.graph.previous_snapshot_id ? { previous_snapshot_id: loadedGraph.graph.previous_snapshot_id } : {}),
        graph_digest: loadedGraph.digest,
        table_projection: loadedGraph.tableProjection,
        context_fingerprint: loadedGraph.contextFingerprint,
        collections: loadedGraph.collections,
        coverage: { ...coverage, documents_requested: documentIds.length, documents_covered: loadedGraph.documents.size, documents_missing: Math.max(0, documentIds.length - loadedGraph.documents.size) },
        available: availableCounts,
        used: { ...usedCounts, documents: loadedGraph.documents.size, observations: coverage.observations, chunks: graphRowsSorted.length, emitted_rows: rows.length },
        unused: unusedCounts,
      },
      graph_rows: graphRowsSorted,
      data_quality: dataQuality,
      ...(cursorPlan ? { cursor: cursorPlan.cursor } : {}),
    }
    return { rows, metadata }
  }
}

declare module 'cordis' { interface Context { knowledgeEmbedding?: KnowledgeEmbeddingService } }
