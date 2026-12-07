# Document-Based Training System Redesign

**Status:** Draft Recommendation  
**Date:** 2026-12-06  
**Author:** Lead Agent (with operator input)  
**Related Issues:** #196, #198, #230, #294, #317, #322, #350

---

## Executive Summary

SAIP's document-based training pipeline has real architectural bones — the two-gateway split, R2-as-handoff, scope resolution, strategy plugins, library views — but the implementation layer is incomplete and contains several hastily-erected patterns that will not scale to the specialist adapters this platform is designed to grow. This document recommends a phased redesign addressing five structural gaps:

1. **Chunking ownership is inverted** — lives in one strategy instead of being sequence-length-driven and content-type-aware
2. **No structure extraction exists** — processors are regexes, not parsers; no graph, no hierarchy, no symbol awareness
3. **No continuous ingestion path** — only synchronous JSON POST; no pull-based sources, no streaming, no scheduling
4. **Library taxonomy is flat** — no nesting, no repository-as-library, no hierarchy for specialization domains
5. **The trainer cannot consume relational structure** — Axolotl's `pretrain` path bypasses packing, so any graph stored in R2 would be causally inert

The target state supports three specialist families (scientists, analysts, engineers) with fundamentally different knowledge pools, continuous update streams, and composable adapter identities. Getting there requires fixing the substrate before building the specializations on top.

---

## Current State Assessment

### What Works

These are load-bearing decisions worth preserving:

| Decision | Location | Why It Matters |
|----------|----------|----------------|
| Two-gateway split (inference processes, training trains) | Architecture | Processors may need model inference; training GPU stays dedicated |
| R2 as sole handoff | `shared/src/storage.ts` | Clean boundary; same corpus feeds any strategy |
| Source/processed separation (#198) | `data-documents.ts:224-230` | Processor changes never destroy the corpus |
| Scope resolution in shared | `shared/src/scopes.ts` | Both gateways get identical answers; no drift |
| Libraries as derived views | `data-documents.ts:128-174` | No byte duplication; filter edits don't rewrite corpus |
| Fail-closed empty-scope rejection | `scopes.ts:15-18` | Training on nothing can't silently "succeed" |
| Strategy plugin contract | `training/src/lib/strategy.ts:107-127` | Name/consumes/format/build is clean and extensible |
| Composite adapter merging | `composite-merge.ts`, `adapter-composition.mdx` | Weighted linear merge is exact arithmetic; mixing-console model works |
| Harness loop (awake/sleep cycle) | `harness-loop.ts`, `learning-loop.mdx` | Continuous train→serve→chat cycle exists end-to-end |
| SystemOne structured output | `api-systemone.ts` | Model-assisted parsing endpoint exists (gated by config) |

### What Doesn't Work

#### 1. Chunking Is in the Wrong Place

`chunk()` lives inside `strategy-knowledge-embedding.ts` (line 50). The file's own header says processors should never chunk, yet the only chunker is coupled to one strategy. Changing paragraph packing means editing a strategy plugin. Changing `sequence_len` doesn't re-pack. One library cannot be chunked differently for different strategies.

The operator's rule from #294 states: *"how should that file be parsed into completion records… largely determined by the type of file being parsed."* Type-aware splitting is the documented intent; the current implementation ignores it entirely.

#### 2. There Are No Parsers

Dependencies across all packages: `cordis`, `hono`, `yaml`, `dotenv`. No PDF library, no markdown AST, no tree-sitter, no tokenizer. The entire processing layer is:

| Processor | Mechanism | Information Extracted |
|-----------|-----------|----------------------|
| markdown | `replace(/^---\n[\s\S]*?\n---\n?/, '')` | Removes frontmatter (destroys metadata) |
| code | Extension lookup → prepend `// language: x` | Nothing structural |
| jsonl | Per-line `JSON.parse` + rejoin | Validity only |
| pdf | `throw new Error(...)` | Nothing |
| txt | No match → 422 | N/A |

Frontmatter — exactly the metadata needed for library taxonomy — is discarded. JSONL records are validated but never separated. Plain text via `source_type:'document'` is rejected outright.

#### 3. No Continuous Ingestion

Only `POST /v1/data/documents` exists. Content must arrive as an inline JSON string field. No multipart, no binary upload, no presigned URLs, no pull-based sources, no webhook receivers, no scheduled fetchers. The `MAX_BYTES = 10 MB` guard is the only size limit, applied uniformly despite docs claiming per-type limits that don't exist.

For scientists tracking arxiv, analysts watching SEC filings, or engineers following repository updates, there is no automated path. Every document requires manual POST.

#### 4. Library Taxonomy Is Flat

`LibraryFilter` supports `{tags[], source_type, ids[]}` — intersection-only tag matching, no nesting, no union, no exclusion. Libraries cannot contain libraries. The `repository` source_type is declared in the schema and filter enum but has no processor behind it (textbook #230/#297 pattern).

No libraries are configured in `saip.yaml` today. The feature is wired end-to-end and used by nobody.

#### 5. The Trainer Cannot Consume Structure

Verified against installed Axolotl (`saip-axolotl:worker-2026-11-28`):

```python
# axolotl/utils/data/sft.py:154-157
if cfg.pretraining_dataset:          # pretrain takes THIS branch
    train_dataset = _load_streaming_dataset(...)
elif cfg.sample_packing:             # unreachable for knowledge jobs
```

`sample_packing` is `elif` after `pretraining_dataset`. Continued-pretraining data bypasses packing entirely. Rows are `{"text": piece}` alone — no cross-row join, no packing, no graph traversal at training time.

A chunk graph stored in R2 would be structurally sound and causally inert. Every node trains (knowledge gets embedded), but no window ever contains a section *and* its siblings. The model learns all pieces without seeing them assembled.

Additionally, `perDoc` chunk counts are computed in both `pretrainFiles()` and `KnowledgeEmbeddingService.build()` but never reach the manifest. The documented claim ("per-document chunk count in the manifest") is false. Dead code in two places.

#### 6. Doc-vs-Code Contract Violations

Per AGENTS.md's documented-contract rule:

- Docs claim per-type size limits (5 MB code / 50 MB JSONL / 20 MB PDF). Code has one 10 MB guard.
- Docs claim `perDoc` reaches the manifest. It doesn't.
- Docs diagram labels `pdf-processor (Marker)`. No `OcrBackend` interface exists anywhere.
- Docs describe pipeline step 5 as fan-out ("each registered training strategy receives the processed output"). Exactly one strategy runs per job.

---

## Target State: Specialist Adapter Families

The platform is designed to grow three kinds of specialists. Each has fundamentally different knowledge characteristics:

### Scientists

- **Knowledge pool:** Scientific papers (PDF/LaTeX), supplementary data, preprints, conference proceedings
- **Update cadence:** Continuous stream from arxiv, PubMed, conference feeds
- **Structure:** Sections, figures, tables, citations, equations, methodology
- **Specialization axes:** Domain (biology, physics, CS), methodology (experimental, theoretical, survey)
- **Training signal:** Knowledge absorption + methodological reasoning
- **Key challenge:** PDF parsing with figure/table/equation extraction; citation graph awareness

### Analysts

- **Knowledge pool:** Financial reports (XBRL, PDF), macro economic data (CSV/API), accounting standards, regulatory filings, economics texts
- **Update cadence:** Quarterly earnings, monthly economic indicators, real-time market data
- **Structure:** Highly structured numerical data, standardized schemas, time series, cross-referenced tables
- **Specialization axes:** Sector (tech, healthcare, energy), function (equity research, credit, macro)
- **Training signal:** Structured data interpretation + domain-specific reasoning frameworks
- **Key challenge:** XBRL/schema-aware parsing; temporal reasoning over time series; numerical accuracy

### Engineers

- **Knowledge pool:** Source code repositories, API documentation, RFCs/standards, engineering blog posts, issue trackers
- **Update cadence:** Repository commits, release notes, standard revisions
- **Structure:** Symbol-level (classes, functions, types), dependency graphs, version histories, changelogs
- **Specialization axes:** Stack (React, Rust, infrastructure), project type (frontend, backend, systems)
- **Training signal:** Code generation + architectural reasoning + best-practice adherence
- **Key challenge:** Tree-sitter-level symbol extraction; cross-file dependency awareness; version-aware knowledge (deprecated vs current APIs)

### Common Requirements Across All Three

1. **Continuous ingestion** from heterogeneous sources (APIs, feeds, repositories, file drops)
2. **Type-aware processing** that respects domain structure (not just file extension)
3. **Strategy-aligned chunking** where the same library chunks differently per training objective
4. **Relational assembly** at training time so the model sees connected knowledge together
5. **Composable specialization** via adapter composition (scientist + analyst + engineer as needed)
6. **Provenance and auditability** — every training row traceable to source document, processor version, and chunking policy

---

## Recommended Redesign

### Phase 0: Fix What's Broken (Foundation)

These are prerequisites. Nothing else should be built until these land.

#### 0a. Close Doc-vs-Code Gaps

File issues for each violation found in §Current State Assessment. Fix the documented claims or fix the code — pick one per item. The `perDoc` dead code should either be wired into the manifest or removed; computing it twice and discarding it twice is technical debt with a misleading doc trail.

#### 0b. Add Binary Upload Path

Add multipart/form-data support to `POST /v1/data/documents` alongside the existing JSON body. This unblocks PDF, images, archives, and large files regardless of what happens to `MAX_BYTES`. Make the size limit configurable per deployment (`storage.max_document_bytes`), not hardcoded.

#### 0c. Move Chunking Out of the Strategy

Refactor `chunk()` from `strategy-knowledge-embedding.ts` into a pluggable chunker registry:

```typescript
interface Chunker {
  name: string
  accepts(meta: ProcessMeta): boolean
  chunk(text: string, opts: ChunkOptions): Chunk[]
}

interface ChunkOptions {
  maxChars: number           // derived from resolved sequence_len
  sequenceLen: number        // token budget, for validation
  structure?: StructureGraph // if available from structure extraction
}

interface Chunk {
  content: string
  provenance: ChunkProvenance // node_id, position, parent, siblings
}
```

Default chunker preserves current paragraph-based behavior. Registration follows the same pattern as `DocProcessor` — and unlike `DocProcessor`, the registry parameter should actually be threaded from config/Cordis rather than defaulting to a hardcoded list.

Existing tests prove the byte-exact reassembly invariant; extend them to cover the registry dispatch.

#### 0d. Wire `chunk_chars` ↔ `sequence_len` Guard

Add validation at job acceptance: `chunk_chars` must be ≤ `f(sequence_len)` where `f` accounts for tokenization overhead. Without this, raising `chunk_chars` above ~3× `sequence_len` causes silent Axolotl truncation at the tokenizer level — precisely the failure class this repo keeps filing (#230, #320). Record the constraint in the manifest so a dataset can never claim fidelity it doesn't have.

### Phase 1: Structure Extraction

Build the substrate that makes type-aware processing possible.

#### 1a. Structure Sidecar Artifact

Emit `knowledge/<id>/structure.json` alongside `processed.md`:

```json
{
  "version": "1.0",
  "structured_by": "markdown-heading-parser@0.1.0",
  "nodes": [
    {
      "id": "sec-intro",
      "type": "section",
      "depth": 1,
      "title": "Introduction",
      "char_range": [0, 1200],
      "children": ["sec-intro-background", "sec-intro-motivation"],
      "parent": null
    }
  ],
  "edges": [
    {"from": "sec-intro", "to": "sec-intro-background", "type": "contains"},
    {"from": "sec-methods", "to": "sec-intro", "type": "references"}
  ]
}
```

Three properties:
1. **Derived, never authoritative.** Recomputable from `source.*`. Parser change destroys nothing (#198 lesson applied upward).
2. **Versioned by parser identity.** `structured_by` + version so stale graphs are detectable.
3. **Optional.** Strategies fall back to flat chunking when structure is absent. Backward compatible with all existing documents.

#### 1b. Markdown Heading Parser

First concrete parser. Splits on heading depth, builds ancestor-chain edges, preserves full subtree concatenation invariant. This covers the scientist and analyst text-document cases immediately.

#### 1c. Code Symbol Parser (Tree-Sitter)

Add tree-sitter as a dependency. Start with TypeScript/Python/Rust (the languages SAIP's own codebase uses). Extract classes, functions, methods, types with containment + import/call edges. Record which languages are structural vs heuristic in the manifest — same discipline as #327's `strategy_notes`.

#### 1d. Frontmatter Preservation

Stop destroying frontmatter. Parse it, store it as structured metadata in the manifest, and make it available to library filters and chunking policies. This unlocks tag-based library membership derived from document content rather than uploader annotation.

#### 1e. Make `DocProcessor` Async + Binary-Capable

Change signature to `process(content: Uint8Array, meta: ProcessMeta): Promise<ProcessedDoc>`. This unblocks OCR (Marker), PDF parsing, image description, and any processor that needs I/O or model inference. Thread the registry from config so new processors don't require source edits.

### Phase 2: Continuous Ingestion

Build the paths that let specialists stay current.

#### 2a. Ingestion Source Plugins

New seam, parallel to `DocProcessor`:

```typescript
interface IngestionSource {
  name: string
  type: 'pull' | 'push' | 'watch'
  poll?(config: SourceConfig): Promise<DocumentBatch>
  receive?(payload: unknown): Promise<DocumentBatch>
}
```

Concrete sources, prioritized by the engineering-first decision:

| Source | Priority | Type | Notes |
|--------|----------|------|-------|
| GitHub API / git clone | **P0** | pull | Full repo clone with all files at any depth; diff-based incremental updates; auto-tag by repo path |
| arxiv API | **P0** | pull | Category/author/query search; PDF download; incremental by date |
| SEC EDGAR / XBRL | P2 (deferred) | pull | Filing type filters; quarterly cadence |
| Webhook receiver | P2 (deferred) | push | Generic POST endpoint for external systems |
| File drop watcher | P2 (deferred) | watch | Local/S3 directory monitoring |
| RSS/Atom feed | P2 (deferred) | pull | Generic feed reader |

Each source produces `DocumentBatch` entries that flow through the existing `processorFor` → storage → index pipeline. Sources are configured in `saip.yaml` under a new `ingestion:` section.

#### 2b. Scheduling Infrastructure

Use the existing `schedule_create` tool pattern. Ingestion sources declare their cadence; the scheduler triggers polls. For real-time sources (webhooks, watches), use event-driven triggers instead.

Record every ingestion run as a job-like artifact with provenance: source, timestamp, documents produced, errors. Auditability is non-negotiable for financial and scientific use cases.

#### 2c. Incremental Processing

Track `last_processed_at` per source configuration. Pull-based sources fetch only new/updated content. Dedup-by-hash already handles duplicates at the storage layer; incremental fetching avoids re-processing.

For repositories, this means diff-based ingestion: new commits produce new documents (or updated documents), not full re-clones. The structure graph should be incrementally updatable, not rebuilt from scratch.

### Phase 3: Relational Assembly at Training Time

Solve the "graph is inert" problem identified in §Current State Assessment.

#### 3a. Dual-Dataset Strategy

For knowledge embedding jobs, emit **two** dataset files:

1. **`knowledge_flat.jsonl`** — current behavior, pure `pretrain` format, `{text}` only. Raw absorption.
2. **`knowledge_assembled.jsonl`** — alpaca-format rows where instruction = ancestor path + sibling headings + related sections; output = target section content. Relational learning.

Both files go into one job. The flat pass teaches content; the assembled pass teaches structure. This uses existing `instruction_context` machinery (#350) and doesn't require Axolotl packing changes.

Measure which contributes more to recall benchmarks before making assembled the default. The recall-extraction gate from #347 (rows satisfiable by copying install nothing) applies directly.

#### 3b. Nest Libraries

Add `includes: string[]` to `LibraryFilter` so libraries can contain other libraries. Resolve transitively at materialization time with cycle detection. **Configurable depth limit, default 3.** This limit applies to *library composition depth*, not to file tree traversal within a repository — all files in a cloned repo are included regardless of directory depth.

```yaml
libraries:
  # A single repo produces a flat library of ALL its files (no depth limit on file tree)
  - name: repo-react
    filter:
      source_type: repository
      tags: [github/facebook/react]

  # Compose repos into ecosystem libraries (nesting depth 1)
  - name: react-ecosystem
    includes: [repo-react, repo-react-router, repo-nextjs, repo-vite]

  # Compose ecosystems into specialist libraries (nesting depth 2)
  - name: frontend-engineer
    includes: [react-ecosystem, web-standards, css-frameworks]

  # Depth 3 is the configurable default maximum
  - name: senior-frontend-engineer
    includes: [frontend-engineer, testing-frameworks, performance-tools]
```

Keep libraries as views over flat documents. Never introduce a container object type that holds bytes — that breaks dedup-by-hash and makes membership edits expensive.

#### 3c. Repository-as-Library Convention

A repository remote URL is an ingestion source that produces a library. The GitHub/git clone source:

1. Clones the full repository (all files, all depths)
2. Tags every produced document with `github/<owner>/<repo>` and the file's relative path
3. Auto-declares a library named `repo-<owner>-<repo>` selecting those tags
4. Records the commit SHA and clone timestamp for incremental updates

This makes `repository` source_type concrete: it's not just a tag, it's an ingestion source that produces both documents and a library in one operation. Parent libraries then compose these repo-libraries via `includes`.

For engineers following multiple repos, compose via `includes`. The system supports feeding a list of remote URLs and parent library names, cloning and parsing them into the library hierarchy automatically.

### Phase 4: Domain-Specific Processors

Build the parsers that make each specialist family work well. **Engineering-first** means repository and code processors ship before scientific paper and financial parsers.

#### 4a. Tree-Sitter Code Parser (P0 — Engineering First)

Add tree-sitter WASM bindings. Start with TypeScript, Python, Rust (SAIP's own languages). Extract classes, functions, methods, types, interfaces with containment + import/call edges. Emit structure graph per file. This is the foundation for engineer adapters and also validates the structure sidecar format from Phase 1.

Record which languages are structural (tree-sitter) vs heuristic (regex fallback) in the manifest — same discipline as #327's `strategy_notes`.

#### 4b. Repository Diff Processor (P0 — Engineering First)

Given a git diff or commit range, produce structured change summaries: modified symbols, added/removed APIs, breaking changes. Link to the full-file structure graph from 4a. This enables incremental learning — engineers learn *what changed* rather than re-ingesting entire repositories on every update.

Pairs directly with the GitHub ingestion source from Phase 2.

#### 4c. Arxiv Paper Processor (P1 — Complements Engineering)

PDF → structured markdown with section hierarchy, abstract, author metadata, citation references. For initial implementation, use native text extraction for digital PDFs; defer Marker OCR for scanned papers. Emit structure graph with section and citation edges.

This complements the engineering focus: many engineering best practices come from CS papers, and arxiv provides good diversity of document structure for testing the chunker registry.

#### 4d. Standards/RFC Parser (P1 — Engineering Adjacent)

Parse IETF RFCs, W3C specs, ECMA standards into structured sections with normative/informative distinction, cross-references, and version history. These are the backbone of engineer specialization and often referenced by repository documentation.

#### 4e. Scientific Paper Parser (P2 — Deferred to Scientist Phase)

Full PDF parsing with figure/table/equation extraction via Marker OCR. Citation graph construction. Defer until scientist specialist family is prioritized.

#### 4f. XBRL/Financial Report Parser (P2 — Deferred to Analyst Phase)

Parse XBRL XML/JSON into structured numerical tables with temporal context. Preserve GAAP/IFRS taxonomy references. Defer until analyst specialist family is prioritized.

### Phase 5: Evaluation and Feedback Loops

Close the learning loop for document-trained knowledge.

#### 5a. Knowledge Recall Benchmarks

Per-specialist evaluation sets: questions answerable only from the trained corpus. Run after every knowledge embedding job. Track improvement/regression over time. This is the "did the model actually learn this?" check that currently doesn't exist.

#### 5b. Staleness Detection

Track document age vs. domain update cadence. Flag libraries where >N% of documents are older than the domain's typical revision cycle. For engineers following active repos, this might be weeks; for accounting standards, years.

#### 5c. Adapter Composition for Cross-Domain Specialists

The composite adapter mechanism already supports weighted linear merge. Define specialist compositions:

```yaml
- name: biotech-analyst
  composite:
    gain: 1.1
    merge: weighted_linear
    components:
      - adapter: scientist-biology
        weight: 0.7
      - adapter: analyst-financial
        weight: 0.8
      - adapter: general
        weight: 0.3
```

This lets a single agent serve as both domain scientist and financial analyst — critical for roles like biotech equity research.

---

## Sequencing and Dependencies

```
Phase 0 (Foundation) — start immediately
  ├── 0a: Doc/code contract gaps    ← independent, file issues now
  ├── 0b: Multipart binary upload   ← independent
  ├── 0c: Chunker registry          ← depends on 0d
  └── 0d: chunk_chars ↔ seq_len     ← independent

Phase 1 (Structure)
  ├── 1a: JSON structure sidecar    ← depends on 0c
  ├── 1b: Markdown heading parser   ← depends on 1a
  ├── 1c: Frontmatter preservation  ← depends on 1a
  └── 1d: Async+binary DocProcessor ← independent, needed before Phase 2 & 4

Phase 2 (Continuous Ingestion — Engineering First)
  ├── 2a: GitHub clone source       ← depends on 1d; P0
  ├── 2b: Arxiv search source       ← depends on 1d; P0
  ├── 2c: Scheduling infrastructure ← depends on 2a or 2b
  └── 2d: Incremental processing    ← depends on 2a

Phase 3 (Relational Assembly)
  ├── 3a: Dual-dataset strategy     ← depends on 1a (structure graph); both formats measured
  ├── 3b: Nested libraries (depth≤3)← independent
  └── 3c: Repo-as-library convention← depends on 2a + 3b

Phase 4 (Domain Processors — Engineering First)
  ├── 4a: Tree-sitter code parser   ← depends on 1a; P0
  ├── 4b: Repository diff processor ← depends on 4a + 2d; P0
  ├── 4c: Arxiv paper processor     ← depends on 1d; P1
  ├── 4d: Standards/RFC parser      ← depends on 1a; P1
  ├── 4e: Scientific paper (full)   ← DEFERRED to scientist phase
  └── 4f: XBRL/financial            ← DEFERRED to analyst phase

Phase 5 (Evaluation)
  ├── 5a: Recall benchmarks         ← depends on 3a
  ├── 5b: Staleness detection       ← depends on 2d
  └── 5c: Composition patterns      ← depends on Phase 4 specialists existing
```

Phase 0 starts immediately. Phases 1 and 2 have parallelism once 1d lands. Phase 3 depends on Phase 1's structure graph. Phase 4 is engineering-first: tree-sitter and repo diffs ship before arxiv/standards processors. Scientist and analyst processors defer to their respective specialist phases.

---

## Decisions Made (2026-12-06)

All open questions have been resolved by operator input:

1. **Engineers first.** The first specialist family is engineering adapters. The system must support feeding public repository remote links and parent libraries, cloning and parsing them into libraries. SAIP's own codebase serves as the initial test corpus. Tree-sitter covers the languages in use (TypeScript, Python, Rust).

2. **Both dataset formats, measured.** Run flat pretrain and assembled-context datasets simultaneously and compare via recall benchmarks. Both must be supported as first-class outputs of the knowledge embedding strategy. This is also a validation test for the Cordis plugin model — two dataset plugins consuming the same structure graph, producing different row shapes, coexisting in one job.

3. **Arxiv + GitHub first.** These two ingestion sources complement each other and provide good diversity of data types: regular documents (papers) and projects with many different file types (repositories). SEC EDGAR and generic webhooks defer to later phases.

4. **Library nesting: configurable default of 3, unlimited repo depth.** Library `includes` nesting is capped at a configurable default of 3 levels with cycle detection. However, all files within a GitHub repository are included regardless of directory depth — the nesting limit applies to *library composition*, not to file tree traversal within a single repository source.

5. **Multipart/form-data for binary upload.** Most initial files come from repository clones and arxiv downloads, which are not large enough to warrant presigned URL complexity. Multipart is simpler and sufficient. Presigned URLs can be added later if >100 MB files become common.

6. **JSON sidecar for structure graphs.** Simple, debuggable, best for machine consumption. Structure lives in `knowledge/<id>/structure.json`, separate from `processed.md`.

---

## Risks and Mitigations

| Risk | Impact | Mitigation |
|------|--------|------------|
| Tree-sitter WASM bundle size | Larger inference gateway image | Lazy-load per language; only load when processor matches |
| Dual-dataset doubles training cost | VRAM/time pressure on 16 GB card | Run both in same job (shared structure graph); measure then pick default |
| Full repo clones are large | Storage + processing time | Shallow clone by default; incremental diffs after first clone; configurable depth |
| Library nesting cycles | Infinite materialization loop | Cycle detection at resolution; reject at config validation time |
| Nesting depth 3 too shallow for some orgs | Can't model complex hierarchies | Configurable per deployment; default 3 is a safety limit, not a design constraint |
| GitHub API rate limits | Ingestion stalls | Token-based auth; cache aggressively; respect rate limit headers; queue retries |
| Arxiv PDF parsing quality varies | Bad structure graphs | Confidence score per parse; low-confidence falls back to flat chunking |
| Multipart upload memory pressure | Large repos OOM the gateway | Stream to temp file, process incrementally; never buffer entire upload |
| Structure graph staleness | Training on outdated structure | Version-tagged; re-derive on access if source hash changed |

---

## Success Criteria

The redesign succeeds when:

1. **Engineering adapters work end-to-end.** A React frontend engineer adapter can be trained by feeding public repository remote URLs and parent library names. The system clones, parses (tree-sitter), chunks (structure-aware), and trains. Updated weekly via automated GitHub ingestion. Demonstrably improves on frontend-specific recall benchmarks over successive training cycles.

2. **Dual-dataset measurement works.** Both flat pretrain and assembled-context datasets are produced from the same structure graph in one job. Recall benchmarks compare them. The better approach becomes the default based on evidence, not opinion. This validates the Cordis plugin model for competing dataset strategies.

3. **Library composition scales.** Nested libraries (up to configurable depth 3) compose repo-libraries into ecosystem-libraries into specialist-libraries. All files in a repository are included regardless of directory depth. Materialization is fast and correct.

4. **Arxiv + GitHub ingestion is continuous.** Both sources poll on schedule, produce documents with structure sidecars, auto-declare libraries, and integrate into the training pipeline without manual intervention. Incremental updates avoid re-processing.

5. **Extensibility is real.** Adding a new specialist type (scientist, analyst, legal, medical) requires configuring processors, sources, and libraries — not writing new strategy plugins or modifying core infrastructure. The seams proven by engineering specialization transfer directly.

6. **Full provenance, no silent transformations.** Every training row is traceable to source document, processor version, structure node, chunking policy, and strategy. Manifests record what was ignored. No documented claim contradicts the built program.

---

*This document is a recommendation, not a plan. Implementation requires issue creation, design review, and operator approval per AGENTS.md workflow. Phase 0 items should be filed as individual issues immediately; later phases should be planned after Phase 0 completes and operator priorities are clarified.*
