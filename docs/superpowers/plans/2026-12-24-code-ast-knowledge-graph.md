# Code AST + DocLang Knowledge Graph — Implementation Plan

> Work record: [issue #506](https://github.com/fractalsynapse/saip/issues/506). This is the execution
> plan for replacing heuristic code extraction with AST parsing and making the knowledge graph a
> durable, provenance-aware, incrementally maintained index over DocLang documents and code.

**Goal:** Parse TypeScript, JavaScript, Python, Elixir, Rust and Bash with a real AST; normalize AST
facts and DocLang document facts into one knowledge-graph schema; maintain that graph incrementally
as documents and relationships are added; and give knowledge training strategies graph-aware data
with measurable coverage.

**Current baseline (verified against `staging` before Phase 1):**

- Heuristic extractor: `inference/src/lib/code-structure-extractor.ts` (regex; TS/JS/Python/Rust
  symbols/imports; Go/Java/Ruby recognized but empty).
- Graph assembly: `inference/src/lib/structure-extractor.ts` (`structure.json` v2) and
  `inference/src/lib/collection-graph.ts` (`collections/<name>/graph.json`).
- Training: `training/src/plugins/strategy-knowledge-embedding.ts` reads `structure.json`;
  graph headers are skipped for DocLang documents; collection-graph edges are not loaded.
- Live evaluation: 524 of 1,320 internal code imports unresolved; 210 of 331 internal Markdown
  links unresolved; 282 legacy code documents lack manifest `ext`; 171 `.ts` documents have zero
  extracted symbols; asset links are counted as unresolved.

## Decisions

1. **Parser substrate:** use `@ast-grep/napi` (tree-sitter-based, MIT, built-in language support for
   all six required languages) behind a SAIP-owned `CodeLanguageAdapter` interface. Keep the
   interface independent so a direct tree-sitter or SCIP provider can replace/add to it later.
   Do not expose ast-grep's API outside the adapter layer.
2. **Canonical formats:** DocLang XML remains the canonical document representation. Code AST facts
   are stored as a versioned extraction artifact alongside DocLang, never forced into DocLang XML.
3. **Unified graph:** define common `GraphNode`/`GraphEdge` contracts with stable IDs, provenance,
   confidence, resolution status and temporal fields. DocLang and AST adapters both project into
   that schema.
4. **Growth over time:** graph updates are observation-based. New/changed documents emit new
   observations keyed by content hash and parser version; relationships can be added, resolved,
   superseded or retired without rebuilding unrelated documents. Training and evaluation consume
   versioned graph snapshots.
5. **Explicit uncertainty:** dynamic, macro-expanded, unresolved or external relationships are
   recorded with status/confidence, not silently dropped or promoted to resolved facts.
6. **Compatibility:** existing `structure.json`, `collections/*/graph.json` and training consumers
   continue to work during migration; compatibility projections are generated from the new graph.

## Ordered work

### Phase 0 — Plan and acceptance

- [x] Record this plan and expand issue #506 with observable acceptance.
- [x] Create work branch from verified `origin/staging`.

### Phase 1 — AST substrate and six language adapters

- Add `@ast-grep/napi` as an inference runtime dependency and isolate it in a code-AST provider.
- Define normalized code facts: definitions, imports/exports, references, comments, source ranges,
  language, parser/grammar identity and diagnostics.
- Implement adapters for TypeScript, JavaScript, Python, Elixir, Rust and Bash:
  - TS/JS: functions, arrow functions, classes/methods, interfaces/types, namespaces, imports
    (including multiline and type-only), exports/re-exports.
  - Python: functions, classes/methods, decorators, `import` and `from ... import` forms.
  - Elixir: `defmodule`, `def`/`defp`/`defmacro`, `alias`, `import`, `use`, `require`,
    module attributes and calls.
  - Rust: `mod`, `fn`, `struct`, `enum`, `trait`, `impl` methods, `use` declarations.
  - Bash: functions, assignments, `source`/`.` commands, commands and aliases.
- Replace the heuristic path for supported extensions, retain a clearly labelled fallback for
  unsupported languages, and record AST error/partial-parse information.
- Add per-language fixtures and tests proving symbols, imports, parent relationships and ranges;
  retain existing code-graph tests as compatibility coverage.
- **Acceptance:** the six languages return `parser: "tree-sitter"`-equivalent AST facts; fixtures
  pass; unsupported files are labelled, not silently treated as empty ASTs; build and tests pass.

**Status (2026-12-24): complete in the first AST increment.** `web-tree-sitter@0.22.6` + pinned
`tree-sitter-wasms@0.1.13` grammars; adapters for TS/JS/TSX, Python, Elixir, Rust and Bash;
`parser_version` and AST diagnostics in `structure.json`; 16 extractor tests and 5 graph tests pass.

### Phase 2 — Resolution, stable IDs and graph v3

- Replace extension-only path guessing with language-aware resolvers:
  - TS/JS `.js`→`.ts`/`.tsx`, barrels/index files, local module paths; record unresolved externals.
  - Python relative imports and package/`__init__` resolution.
  - Elixir module aliases/use/import resolution; Bash `source`/`.` resolution.
  - Markdown root-relative and relative links; do not count stored `assets/` links as unresolved.
- Give nodes stable IDs based on document identity + qualified symbol identity; record symbol-level
  edges where resolved (import → target symbol, not only target document).
- Introduce structure/graph schema v3 with parser identity/version, diagnostics and provenance;
  keep a compatibility projection for existing v2 readers.
- Add backfill/rebuild tooling for legacy structures and regenerate collection graphs.
- **Acceptance:** resolution tests cover all six languages and asset/Markdown cases; a rebuild on
  fixtures produces expected resolved/unresolved counts; legacy readers still pass.

**Status (2026-12-24): complete in the second increment.** `graph-resolution.ts` resolves TS/JS
specifiers/barrels, Python relative/package imports, Elixir modules, Rust crate/self/super modules,
Bash source and Markdown root-relative links; stored assets resolve to asset nodes; unresolved and
missing-symbol cases emit named diagnostics; v3 stable IDs and legacy rebuild mappings are tested.

### Phase 3 — Unified DocLang + AST knowledge graph

- Define the canonical graph contract (nodes, edges, observation records) in a shared package.
- Implement a DocLang graph adapter: headings, paragraphs, tables, formulas, figures/pictures,
  assets and `href` links into the unified entity model.
- Implement an AST graph adapter: code modules/symbols/imports/references/calls into the same
  model, with node IDs that can be targeted by DocLang links and cross-document references.
- Build a merged projection over collections and cross-collection links; preserve existing
  collection-graph query shapes as compatibility views.
- Include provenance: extractor, parser/grammar version, document hash, evidence range, observed
  timestamp, confidence and resolution status.
- **Acceptance:** one graph node/edge query can traverse from a DocLang heading/picture to a code
  symbol and back; asset and code links are represented once with provenance; fixture tests prove
  merge behaviour and deterministic IDs.

**Status (2026-12-24): complete in the third increment.** Shared `@saip/shared/knowledge-graph`
schema, DocLang adapter (headings, paragraphs, tables, formulas, figures, assets, hrefs), AST adapter
on the same schema, and deterministic cross-collection builder with per-collection/adapter
observations. Materialization/incremental storage remains Phase 4.

**Semantic facts extension (2026-12-25):** AST extraction now also records call references
(TS/JS, Python, Elixir, Rust, Bash) and type references (TS, Python, Rust, Elixir typespecs) as
stable reference nodes and `call`/`type` links. Unified resolution produces document- and
symbol-level `calls`/`references`/`extends`/`implements` edges, named unresolved/ambiguous
diagnostics, pending links and tombstones; incremental reuse re-resolves them when targets arrive.

### Phase 4 — Incremental and temporal graph management

- Store per-document extraction observations keyed by content hash and parser version.
- Add delta ingestion: only re-extract changed/new documents; tombstone/retire removed observations;
  retain prior versions for audit.
- Re-resolve unresolved relationships when new target documents arrive; infer/accept new
  relationships as new observations with separate provenance/confidence.
- Add graph materialization/indexing (embedded local index or indexed projections behind a
  `GraphStore` contract) and versioned snapshots for training/evaluation.
- Expose graph status/rebuild through the existing service/CLI boundaries; add metrics for parse
  success, error nodes, symbol/import coverage, resolution rates and stale observations.
- **Acceptance:** adding a document updates only that document’s observations and affected
  resolutions; deleting it retires its edges; a snapshot can be reproduced by digest; tests cover
  add/update/delete/re-resolution.

**Status (2026-12-24): complete in the fourth increment.** Added durable `graph/unified/` current
state, immutable content-addressed snapshots, content-hash/parser-version observation fields,
pending/re-resolved link tracking, document/symbol/observation tombstones, Data API routes and
`saip docs graph` CLI paths.

**Incremental adapter-skip optimization (2026-12-25):** observations now carry manifest/artifact
`fingerprint` values and raw `links`. Rebuilds reuse unchanged adapter facts without invoking DocLang
or AST adapters (or re-reading DocLang when the manifest has its hash), while re-resolving links,
preserving pending re-resolution, tombstones and snapshot dedup; the stored DocLang artifact is
validated against manifest `doclang_sha256`/`doclang_version` and disagreements force re-adaptation;
a `reuse: false` path proves byte identity in tests.

### Phase 5 — Training data integration

- Load the unified graph (including cross-document edges) into knowledge training strategies.
- Build DocLang-aware graph context: heading path, assets/pictures, links and collection edges.
- Include code symbol/import/reference context in graph-enriched rows; keep graph metadata in a
  row sidecar where supported, with text compatibility.
- Replace literal row duplication for `code_weight`/`boost_docs` with trainer-supported weighting
  where available, or document why duplication remains.
- Preserve graph snapshot/digest in dataset manifests so training runs are reproducible.
- **Acceptance:** strategies emit graph context for DocLang documents, include resolved cross-
  document edges and emit deterministic dataset digests; tests cover both strategies and export.

**Status (2026-12-24): complete in the fifth increment.** `knowledge_embedding` loads the materialized
unified graph for resolved training collections, emits deterministic DocLang/code/cross-document
context envelopes, writes `graph_metadata.jsonl` sidecars, records snapshot/coverage/used/unused fields
in the dataset manifest, filters held-out collections, and raises named stale/missing graph errors.

### Phase 6 — Evaluation, rollout and documentation

- Add parser/graph benchmarks: per-language symbol/import extraction, AST error rate, resolution
  rate, graph precision/recall on fixtures and code/graph held-out tasks.
- Align knowledge recall evaluation with the canonical training representation (DocLang); include
  coverage/hallucination and graph-enriched vs flat ablations in reports.
- Rebuild live structured artifacts after parser/graph changes (with backfill coordination), record
  before/after metrics and limitations.
- Update reference docs, bucket layout, schema docs and changelogs; close #506 only when all
  acceptance evidence is recorded.

**Status (2026-12-24): evaluation implemented in the sixth increment.** Added graph-quality
metrics/provider, DocLang/code-aligned recall generation, representation/graph-context ablation arms,
snapshot/test-set/reviewer/held-out identity evidence and durable graph-quality/recall artifacts.

**Module-qualified resolution (2026-12-25):** call/type links carry local qualifiers and structure
bindings (import aliases, namespace/module imports, Rust `use`, Elixir aliases, Bash `source`);
resolution prefers local symbols and binding-scoped modules before global name matching, preserving
named ambiguous/unresolved diagnostics, pending-link re-resolution and tombstones.

**Live evaluation evidence (2026-12-25):** DocLang backfill completed 549/551 with the two
documented terminal-capture `.txt` failures (`doc-20261222-839`, `doc-20261222-840`). Unified graph
snapshot `snap:ce9c5196f380ca64` / graph digest `ce9c5196f380ca64` materialized over 4 collections
and 1,990 documents (1,266 documents, 1,251 observations, 152,872 nodes, 156,074 edges). Engineer
knowledge graph-quality evidence: reviewer `graph-quality`, held-out `engineer-knowledge-eval`,
test-set digest `6ab28534f77a1a8ef211642fa1bcc7e090c7798baf9ed91eec6496cb18f533c0`, score **0.7933**
(2 documents, 2 observations, 0 symbols/imports, 5 cross-document edges, 4 pending links).
Engineer-knowledge recall (`engineer-knowledge@000001`, reviewer `recall-benchmark`, 8 completion-probe
tests, test-set digest `7296ca85725269c0be056abbc152392b879402c008f623295132edf3a278475d`): `auto`
(DocLang) fidelity **0.2341**, coverage 0.0167, hallucination 1.0; `graph_context` fidelity **0.2566**,
coverage 0.2843, hallucination 0.9488. The checked-in validator passes on the evidence files.

**Audit closures (2026-12-25):** AST extractors now emit normalized comments persisted in
structure graphs; graph nodes/edges carry confidence and edges carry resolution status; graph status
(service, `GET /v1/data/graph/status` and CLI) exposes parse-success, symbol, import/call/reference,
resolution-rate, pending-link, diagnostic and parser-version quality metrics.

**Local-variable receiver types (2026-12-25):** TypeScript, Python, Rust and Elixir extractors infer
simple local-variable types and persist them as structure `variables`; resolver maps local receiver
qualifiers through those type bindings before falling back to global name matching, including
shadowed locals and duplicate names across collections.

**Closeout evidence validator (2026-12-25):** `tools/validate-graph-eval-evidence.mjs` validates the
staged graph-quality and engineer-knowledge recall evidence and prints the issue #506 summary; see the
knowledge-graph reference for the exact post-backfill commands and expected summary format.
`tools/run-graph-eval.mjs` is the checked-in live runner (dry-run supported; never starts the GPU or
serving stack) and invokes the validator on completion. Live snapshot/graph-quality/recall evidence
remains pending while the DocLang backfill and gated jobs run.

## Checks

- Targeted: `pnpm --filter @saip/inference test`, `pnpm --filter @saip/knowledge-parsers test`,
  `pnpm --filter @saip/training test`, plus the new parser/graph test files.
- Build: `pnpm -r build` and docs build/context-pack validation.
- Program-level: built gateway upload + DocLang render smoke; code-file structure extraction smoke
  on fixtures and live documents.
- Live graph: rebuild collection graph from stored documents and record resolution/coverage metrics
  before and after; do not mutate the live corpus while the DocLang backfill is running without
  coordinating locks.
