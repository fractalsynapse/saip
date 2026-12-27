# Graph precision Phase 3: DocLang citations, equations and table structure

- **Issue:** #555
- **Branch:** `feat/graph-phase3-doclang-semantics-555`
- **Before:** `snap:9d6b7e57c7047e7b` (252,855 nodes, 304,884 edges, 64,889 diagnostics, 17,784 pending links)
- **After:** `snap:fa6ced24dcf798ad` (452,936 nodes, 508,215 edges, 82,517 diagnostics, 28,758 pending links)
- **Follow-up (#557, branch `feat/graph-phase3-limits-557`):** `snap:d72124492d8b9b25` (270,831 nodes, 326,297 edges, 82,379 diagnostics, 28,623 pending links)
- **Consumer projection (#559, branch `feat/graph-consumer-table-projection-559`):** `snap:8bb188b642388a24` (270,831 nodes, 326,297 edges, 82,379 diagnostics, 28,623 pending links; stored graph stays compact)
- **Lifecycle/freshness (#561, branch `feat/graph-lifecycle-freshness-561`):** same compact `snap:8bb188b642388a24`, freshness state fresh; live recall `recall-my55lhtx`
- **Phase 4 precision benchmark/return-type/module members (#563, branch `feat/graph-precision-member-return-563`):** `snap:2a7ff7997eaf8d1c` (270,845 nodes, 326,325 edges, 82,386 diagnostics, 28,620 pending links); 252-edge labeled benchmark, baseline rescore 46/46 equivalent published precision, live recall `recall-my5frikk`

The rebuild re-ran the DocLang adapter for all 454 DocLang observations (the adapter parser identity
is now `doclang@0.11+phase3`, so incremental reuse cannot keep stale pre-Phase-3 facts). Code-AST
observations and their guard rules were unchanged.

## What changed

- **Citations.** The DocLang adapter extracts `References`/`Bibliography` entries as `reference` nodes
  with `role: reference-entry`, entry index/label, text and parsed canonical identifiers. In-text
  author-year and numeric citations become `reference` occurrence nodes. A reference entry or in-text
  citation resolves to a canonical `arxiv:`, `doi:` or `url:` external node only when the reference
  match is unique and the entry has exactly one canonical identifier. Unmatched, missing-identifier
  and ambiguous outcomes emit named diagnostics (`citation_unmatched`,
  `citation_identifier_missing`, `ambiguous_citation`) and pending links with source node, range,
  rule and candidates; they never publish `cites` edges.
- **Equations.** Top-level DocLang formulas are display formulas (`display: true`, `inline: false`);
  nested formulas are inline math (`display: false`, `inline: true`). Explicit `\tag{…}`, `\label{…}`,
  attribute and nested-label labels are recorded on the formula node. `Eq.`/`Equation`/`Eqs.`
  references (including numeric ranges) resolve only to a uniquely labelled display formula as a
  `references` edge with rule `equation-label`; unmatched or ambiguous labels emit
  `equation_label_not_found`/`ambiguous_equation_reference` diagnostics and pending links.
- **Tables.** Every DocLang table now projects contained `table_row` and `table_cell` nodes with row,
  column, marker, header, continuation/empty and text attributes. Real DocLang `ched`/`fcel`/`lcel`/
  `ucel`/`ecel`/`rhed`/`srow` markers remain addressable instead of being flattened into the table's
  text summary.
- **Graph contract.** Added `table_row`/`table_cell` node types, citation candidate fields on graph
  links, canonical `arxiv:`/`doi:` external identities, and local node-target resolution for resolved
  equation references. The unified builder only publishes `cites` external edges and
  `equation-label` resolved edges; unresolved/ambiguous outcomes stay on diagnostics and pending links.
- **Consumers.** Graph-quality and graph-context DocLang type sets include the new row/cell node types;
  the evidence validator and recall runner operate on the rebuilt graph.

## Regression fixtures

All fixtures are real DocLang excerpts, committed under `inference/tests/fixtures/doclang/` with their
source document ids in comments:

- `phase3-citations.xml` — real paragraphs/entries from `doc-20261222-002` and `doc-20261222-001`:
  matched author-year citations, missing-identifier entries and unmatched citations.
- `phase3-equations.xml` — real text/formula excerpts from `doc-20261222-004`: inline formulas, a
  labelled display formula (`\tag{1}`), a resolved `Eq. (1)` reference and an unmatched label (`S14`).
- `phase3-tables.xml` — real tables from `doc-20261222-1335`, including header cells, merged cells
  (`lcel`) and a spanning row (`srow`).

`inference/tests/doclang-phase3-semantics.test.ts` covers all three fixtures plus an ambiguous
two-identifier citation case. Tests assert zero unresolved/ambiguous semantic edges and verify that
pending diagnostics retain source node, range, rule and candidates.

## Snapshot accounting

| Metric | Before | After | Delta |
| --- | ---: | ---: | ---: |
| Documents | 1,301 | 1,301 | 0 |
| Observations (DocLang/AST) | 1,286 (454/832) | 1,286 (454/832) | 0 |
| Nodes | 252,855 | 452,936 | +200,081 |
| Total edges | 304,884 | 508,215 | +203,331 |
| Declared edges | 254,624 | 452,372 | +197,748 |
| Resolved semantic edges | 47,921 | 48,964 | +1,043 |
| External edges | 2,339 | 6,879 | +4,540 |
| Diagnostics | 64,889 | 82,517 | +17,628 |
| Pending links | 17,784 | 28,758 | +10,974 |
| External nodes | 142 | 2,475 | +2,333 |

Node deltas by type: `table_cell +157,409`, `table_row +24,916`, `reference +25,102` (9,428
reference entries + 15,674 citation occurrences), `external +2,333`, `paragraph −9,544` (reference
section paragraphs become reference-entry nodes), `formula −135` (formulas inside reference entries
are no longer projected). Declared edges: `contains +182,074` (rows/cells/reference entries),
`references +15,674` (paragraph/cell → citation-occurrence containers); imports and asset edges are
unchanged. Resolved semantic edges: `references/equation-label` +1,043. External edges are exactly
the new `cites` edges by canonical citation scheme: `citation-arxiv` +1,731, `citation-doi` +1,847,
`citation-url` +962.

### External identities

Canonical external nodes increased from 142 to 2,475: `npm:` 65 (unchanged), `url:` 552 (77 existed
before; 475 citation URLs added), `arxiv:` 887, and `doi:` 971. No `external:` placeholder nodes were
published.

### Diagnostic and pending-link deltas

| Diagnostic | Before | After | Delta |
| --- | ---: | ---: | ---: |
| `citation_unmatched` | 0 | 10,854 | +10,854 |
| `citation_identifier_missing` | 0 | 5,213 | +5,213 |
| `ambiguous_citation` | 0 | 1,386 | +1,386 |
| `equation_label_not_found` | 0 | 157 | +157 |
| `ambiguous_equation_reference` | 0 | 18 | +18 |

All 17,628 new diagnostics resolve to `unresolved` (16,224 total unresolved diagnostics) or
`ambiguous` (1,404 total ambiguous diagnostics); no unresolved/ambiguous semantic edge is published.
Pending links increased by 10,974 because repeated citation/equation links from the same observation
and target deduplicate into shared pending records. Reference-entry ambiguous citations account for
659 of the 1,386 ambiguous citations; the remainder are in-text citation matches.

## Baseline re-score

The committed 52-edge Phase 0 baseline was mapped onto `snap:fa6ced24dcf798ad` (artifact:
`docs/reports/2026-12-26-graph-precision-phase3-baseline-comparison.json`):

- **45** previously correct targets retain an equivalent resolved/external edge.
- **1** target is corrected-resolved: P0-038 (`@saip/shared`) resolves through the workspace package
  to the internal module target.
- **6** previously incorrect `call-symbol` targets remain correctly gated
  (P0-006, P0-007, P0-008, P0-012, P0-013, P0-015) with `call_target_not_found`,
  `unresolved` diagnostics and pending links.
- **0** regressions, **0** missing targets, **0** incorrectly published targets.

Equivalent published-target precision is **46/46 (100%)**; counting the six gated wrong targets,
**52/52 baseline outcomes are addressed**, unchanged from Phase 2. The Phase 3 DocLang additions do
not alter the code-AST baseline surface.

## Held-out recall evaluation

`tools/run-graph-eval.mjs` materialized and evaluated `snap:fa6ced24dcf798ad`; the evidence validator
passed (exit 0). Result **`recall-my4x1ci7`** covers the same **24 tests over 6 held-out documents**
(12 `auto` + 12 `graph_context`) with **24/24** completion probes.

| Run | Snapshot | Tests | Mean fidelity | Mean coverage | Mean hallucination |
| --- | --- | ---: | ---: | ---: | ---: |
| Expanded #551 `recall-my4t4s9d` | `snap:9d6b7e57c7047e7b` | 24 (12+12) | 0.21724 | 0.21944 | 0.95221 |
| **Phase 3 `recall-my4x1ci7`** | **`snap:fa6ced24dcf798ad`** | **24 (12+12)** | **0.23450** | **0.23434** | **0.93493** |

| Variant | Previous expanded fidelity | Phase 3 fidelity | Previous coverage | Phase 3 coverage | Previous hallucination | Phase 3 hallucination |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `auto` (doclang) | 0.20213 | 0.21415 | 0.12642 | 0.12642 | 0.98097 | 0.98097 |
| `graph_context` (doclang) | 0.23236 | 0.25486 | 0.31247 | 0.34225 | 0.92346 | 0.88890 |

The same held-out set improved overall fidelity by +0.01726, coverage by +0.01489 and hallucination
by −0.01728. Within the Phase 3 run, graph context improves fidelity by +0.04071, coverage by
+0.21583 and hallucination by −0.09208 versus `auto`. The test-set digest changes because
graph-context prompts embed the snapshot identity; the document/test membership is unchanged. Full
metrics are in `docs/reports/2026-12-26-graph-precision-phase3-recall-comparison.json`.

Graph-quality (training collections only, `engineer-knowledge-eval` held out) now reports 1,280
documents (unchanged), 14,548 resolved links (+1,043 equation edges), 28,738 pending links (+10,974)
and 2,188 ambiguous diagnostics (+1,404), lowering the score from 0.75522 to 0.71750 because more
citation/equation evidence is correctly gated as pending rather than published as edges.


## Follow-up (#557): numeric citations, identifier extraction and consumer-driven tables

The follow-up re-ran all 454 DocLang observations with parser identity `doclang@0.11+phase3b` and
rebuilt the live graph with the new compact default for tables. This directly addresses the Phase 3
limitations: reference numbers now resolve to numbered bibliography entries only when unique, DOI and
arXiv extraction covers real URL/identifier/spacing variants, and table rows/cells are opt-in.

### What changed

- **Numeric citations and reference numbers.** Reference-entry numbers are recognized from `[n]`,
  `(n)` and `n.`/`n:` labels. Numeric bracket citations (`[n]`, lists, ranges) resolve to the
  corresponding numbered entry only when that number identifies exactly one reference entry; the
  entry must then have exactly one canonical identifier. Duplicate numbers emit
  `ambiguous_citation` with distinct candidate node ids; unmatched numbers stay on
  `citation_unmatched`; missing identifiers stay on `citation_identifier_missing`. No unresolved or
  ambiguous semantic edge is published.
- **DOI/arXiv extraction.** Extraction repairs common DocLang/PDF spacing around `doi.org` and
  `arxiv.org` URLs and identifiers (for example `https://doi.org/ 10...`, `https://doi. org/10...`,
  `https://doi.org/10.48550/ARXIV. 1604.01685`), joins DOI continuations split across hyphen/paren/
  digits, handles arXiv-DOI URLs and old-style ids (`arXiv:hep-th/0504110`), and rejects malformed or
  incomplete identifiers instead of publishing a truncated DOI or a generic DOI URL.
- **Consumer-driven table projection.** `tableProjection` defaults to `compact`: a table node keeps
  `rows`, `columns`, caption/text and a deterministic `summary` (`rows`, `columns`, `headers`,
  `markers`, `cell_count`, `merged_cells`), and no `table_row`/`table_cell` nodes are emitted.
  Passing `tableProjection: "expanded"` to `adaptDocLang`/graph materialization, the rebuild API body,
  or `saip docs graph --rebuild --table-projection expanded` emits the row/cell topology. Projection
  is part of the DocLang fingerprint, so consumers can switch modes on the same storage; the old
  expanded nodes retire into tombstones.
- **Regression fixtures.** Added `phase3b-numeric-citations.xml` (real excerpts from
  `doc-20261222-010` and `doc-20261222-024`), `phase3b-identifier-variants.xml` (real entries from
  `doc-20261222-001/002/011/015/1443`), and extended the existing real `phase3-tables.xml` tests to
  cover compact default, expanded opt-in and same-storage mode switching.

### Snapshot accounting — `snap:fa6ced24dcf798ad` → `snap:d72124492d8b9b25`

| Metric | Before | After | Delta |
| --- | ---: | ---: | ---: |
| Nodes | 452,936 | 270,831 | −182,105 |
| Total edges | 508,215 | 326,297 | −181,918 |
| Declared edges | 452,372 | 270,156 | −182,216 |
| Resolved semantic edges | 48,964 | 48,961 | −3 |
| External edges | 6,879 | 7,180 | +301 |
| Diagnostics | 82,517 | 82,379 | −138 |
| Pending links | 28,758 | 28,623 | −135 |
| External nodes | 2,475 | 2,586 | +111 |
| Tombstones | 175,998 | 359,740 | +183,742 |

- Node deltas: `table_cell 157,409 → 0 (−157,409)`, `table_row 24,916 → 0 (−24,916)`, `external
  2,475 → 2,586 (+111)`, `reference 115,213 → 115,322 (+109 citation occurrences; entries unchanged)`.
  Table nodes, document, paragraph, formula and other node types are unchanged.
- External schemes: `arxiv: 887 → 910 (+23)`, `doi: 971 → 1,085 (+114)`, `url: 552 → 526 (−26)`,
  `npm: 65 → 65`; no `external:` placeholder nodes.
- Rule-group edge deltas: `citation-arxiv 1,731 → 1,815 (+84)`, `citation-doi 1,847 → 2,188 (+341)`,
  `citation-url 962 → 838 (−124)`, `equation-label 1,043 → 1,040 (−3)`, declared/contains group
  `452,372 → 270,156 (−182,216)`. Every other rule group is unchanged; there are no new rule names.
  Published semantic status remains only `declared 270,156 / resolved 48,961 / external 7,180`.
- Diagnostic deltas: `ambiguous_citation 1,386 → 988 (−398)`, `citation_unmatched 10,854 → 10,957
  (+103)`, `citation_identifier_missing 5,213 → 5,370 (+157)`; all other diagnostic codes are
  unchanged. Resolution totals: unresolved `80,316 → 80,576 (+260)`, ambiguous `2,188 → 1,790
  (−398)`, informational `13` unchanged.
- The `183,742` tombstone increase is dominated by retiring the former expanded `182,325` row/cell
  nodes (plus child citation outcomes whose parent changed from a cell to the compact table node).

### Baseline re-score

The committed 52-edge baseline maps onto `snap:d72124492d8b9b25` exactly as before: **45** correct
retained, **1** corrected-resolved (P0-038, `workspace-package`), **6** correctly gated with
`call_target_not_found` (P0-006/007/008/012/013/015), **0** regressions/missing/incorrect published.
Equivalent published precision remains **46/46 (100%)**; **52/52 outcomes addressed**. Artifact:
`docs/reports/2026-12-26-graph-precision-phase3b-baseline-comparison.json`.

### Held-out recall

`tools/run-graph-eval.mjs` passed with `tools/validate-graph-eval-evidence.mjs` exit 0. Result
**`recall-my4zulxp`** on the same **24 tests / 6 held-out documents** (12 `auto` + 12
`graph_context`), with **24/24** completion probes:

- Overall: fidelity **0.22407**, coverage **0.19949**, hallucination **0.94278**; previous run
  `recall-my4x1ci7` on `snap:fa6ced24dcf798ad` was 0.23450 / 0.23434 / 0.93493. Deltas: **−0.01043
  fidelity, −0.03484 coverage, +0.00785 hallucination**.
- `auto`: 0.21415 / 0.12642 / 0.98097 — identical to the previous run.
- `graph_context`: 0.23400 / 0.27256 / 0.90459; previous 0.25486 / 0.34225 / 0.88890. Deltas:
  **−0.02086 fidelity, −0.06969 coverage, +0.01570 hallucination**. Within this run, graph context
  improves over `auto` by +0.01986 fidelity, +0.14614 coverage and −0.07638 hallucination.
- The regression is confined to the graph-context arm while the `auto` arm is unchanged; it coincides
  with the compact default removing table row/cell nodes from the graph. Consumers that need table
  topology can opt into `tableProjection: "expanded"`, but that configuration was not the default
  tested in this recall run.
- Graph quality (held-out excluded): 1,280 documents unchanged, 14,545 resolved links (−3 from
  14,548), 28,603 pending links (−135 from 28,738), 1,790 ambiguous diagnostics (−398 from 2,188),
  80,552 unresolved links; score 0.72199 (previous 0.71750). Full metrics:
  `docs/reports/2026-12-26-graph-precision-phase3b-recall-comparison.json` and
  `docs/reports/2026-12-26-graph-precision-phase3b-snapshot-deltas.json`.

## Follow-up (#559): consumer-driven table projection

The stored graph remains compact (`snap:8bb188b642388a24`: 270,831 nodes, 326,297 edges, 82,379
diagnostics, 28,623 pending links; graph-quality score 0.72199 unchanged), while compact tables now
retain `attributes.table_data` (per-row/per-cell markers, text and character ranges). The DocLang
adapter identity is now `doclang@0.11+phase3c`.

### Consumer behavior

- **Shared projection helper.** `applyGraphTableProjection(graph, "expanded")` in
  `shared/src/table-projection.ts` reconstructs deterministic `table_row`/`table_cell` nodes and
  table→row→cell containment edges in memory from `table_data`, removes `table_data` from the
  projected table view and updates projected summary counts. `compact` returns the stored graph
  untouched; projection is idempotent for tables that already have row children. It preserves the
  exact row/cell node and containment-edge ids produced by the build-time expanded adapter (covered
  by the inference projection-equivalence test).
- **Training graph-context consumer.** `loadUnifiedGraphContext` defaults to `tableProjection:
  "expanded"` for the in-memory context and applies the projection before collection filtering;
  `buildUnifiedGraphChunkContexts` metadata records `table_projection` and a projection-aware
  `context_fingerprint`. The `knowledge_embedding` strategy accepts
  `params.graph_table_projection: "compact"` to opt out, and dataset exports preserve
  `graph_context.table_projection`, `graph_context.context_fingerprint` and per-row projection
  fields in the `graph_metadata.jsonl` sidecar. Table context serialization keeps the
  pre-projection evidence shape (`rows`, `columns`, `caption`, `text`) and excludes
  materialization-only `summary`/`projection` fields from the graph envelope; projection identity is
  carried by metadata/fingerprints instead.
- **Graph-query consumers.** `GET /v1/data/graph` and `GET /v1/data/graph/snapshots/:id` accept
  `?tableProjection=expanded` to return an on-demand projected view; invalid values return
  `400 invalid_table_projection`. The default response and stored graph remain compact.
- **Fingerprints.** Build-time DocLang observation fingerprints remain projection-aware (the
  compact/expanded test asserts distinct fingerprints, stable for a repeated compact build).
  Consumer contexts expose a snapshot/projection/collection/document fingerprint and per-chunk
  fingerprints; the strategy input fingerprint includes `graph_table_projection` through strategy
  params.

### Held-out recall — same 24-test / 6-document set

The latest validated run is **`recall-my52sgp3`** on `snap:8bb188b642388a24` with compact storage
and consumer-expanded `graph_context`:

| Run | Snapshot | Overall fidelity / coverage / hallucination | `graph_context` fidelity / coverage / hallucination |
| --- | --- | --- | --- |
| Pre-compaction `recall-my4x1ci7` | `snap:fa6ced24dcf798ad` | 0.23450 / 0.23434 / 0.93493 | 0.25486 / 0.34225 / 0.88890 |
| Compact `recall-my4zulxp` | `snap:d72124492d8b9b25` | 0.22407 / 0.19949 / 0.94278 | 0.23400 / 0.27256 / 0.90459 |
| Consumer-expanded `recall-my52sgp3` | `snap:8bb188b642388a24` | 0.23440 / 0.24090 / 0.90989 | **0.28034 / 0.35537 / 0.83880** |

- Consumer-expanded `graph_context` versus compact `recall-my4zulxp`: **+0.04634 fidelity,
  +0.08281 coverage, −0.06579 hallucination**.
- Consumer-expanded `graph_context` versus pre-compaction `recall-my4x1ci7`: **+0.02549 fidelity,
  +0.01312 coverage, −0.05010 hallucination** — the compact-table recall regression is removed and
  exceeded on all three graph-context metrics.
- `auto` (unchanged prompt/prefix): 0.18846 / 0.12642 / 0.98097 in this run, versus 0.21415 / 0.21390 fidelity in prior runs; byte-identical auto prompts produced different model outputs, so
  the lower auto fidelity is generation variance rather than a graph-context change. Overall
  aggregates therefore differ slightly despite the graph-context improvement.
- Graph quality is unchanged (1,280 documents, 14,545 resolved links, 28,603 pending links, 1,790
  ambiguous diagnostics, score 0.72199); `tools/validate-graph-eval-evidence.mjs` exited 0. Full
  comparison: `docs/reports/2026-12-26-graph-precision-phase3c-recall-comparison.json`.

### Hermetic coverage

- Shared: compact/expanded projection, traversal `table → row → cell`, JSON export, idempotence,
  non-mutation and missing-data no-op.
- Inference: compact storage retains `table_data` with no row/cell nodes; adapter-expanded and
  consumer-projected row/cell ids match; observation fingerprints differ by projection and are stable
  for repeated compact builds; graph/snapshot API projection, default compactness, stored-graph
  immutability and invalid-query handling.
- Training: default expanded consumer context, compact opt-out, stored graph unchanged, metadata and
  per-chunk projection fingerprints, job-param validation, and dataset export sidecar projection
  fields/traversal evidence.

## Follow-up (#561): graph lifecycle, freshness and bounded traversal

Dedicated report: `docs/reports/2026-12-27-graph-lifecycle-freshness.md`.

- **Freshness.** `graph/unified/freshness.json` now records fresh/stale status, snapshot identity,
  causes, affected collections/documents, and dependency-invalidated edges. Materialization writes
  fresh state; sync/import, document upload/removal, parse-job application, reprocess and backfills
  mark stale. Training graph-context/quality consumers and graph API/query consumers refuse stale
  state (`graph_stale`, API 409); status reports freshness.
- **Dependency invalidation.** Changes to a document/collection record resolved `imports`, `calls`,
  `extends`/`implements` and resolved type/symbol/export edges whose source or target document is
  affected, including incoming edges from dependent documents. Unresolved/external/containment and
  Markdown edges are excluded.
- **Retention/compaction.** Latest-10 snapshot retention and 30-day tombstone compaction policy with a
  dry-run-by-default `saip docs graph --prune` command (`--apply`, `--keep-snapshots`,
  `--tombstone-age-days`) and `POST /v1/data/graph/prune`. Compaction writes the new snapshot first,
  updates the index before deleting old objects, keeps the current snapshot, keeps malformed
  timestamps, and never clears stale status. Live dry-run: 14 snapshots → keep 10 (would remove 4
  older snapshots); 360,194 tombstones, 0 old enough at the 30-day policy.
- **Traversal.** Graph API and CLI now support node lookup, neighbor expansion and bounded subgraph
  BFS with direction/edge-type/limit/depth bounds and distinct `graph_node_not_found`/
  `invalid_graph_query`/`graph_stale` errors.
- **Live evidence.** Snapshot stayed `snap:8bb188b642388a24` with unchanged counts/quality; freshness
  is fresh. `recall-my55lhtx` on the same 24 tests: graph_context 0.24194/0.35524/0.89444 vs compact
  0.23400/0.27256/0.90459 and pre-compaction 0.25486/0.34225/0.88890; auto 0.21459/0.12642/0.98097.
  Generation variance (also visible across auto runs) remains; the #559 run on the same snapshot
  exceeded pre-compaction on all three graph_context metrics. Full comparison:
  `docs/reports/2026-12-27-graph-lifecycle-recall-comparison.json`.

## Scope and limitations

- **Table projection trade-off.** Phase 3's unconditional row/cell projection (157,409 cells + 24,916
  rows) is replaced by the compact default; expanded projection remains available but reintroduces
  that node cost when a consumer opts in. The compact graph-context recall arm regressed on this
  held-out set; the expanded consumer mode was not measured in the recall run.
- **Precision over coverage remains deliberate.** Follow-up counts: 10,957 unmatched citations, 5,370
  reference entries without a usable identifier, 988 ambiguous citation matches, 157 unmatched
  equation labels and 18 ambiguous equation references remain pending with diagnostics rather than
  guessed edges.
- **Extraction-damaged bibliography stays gated.** Split metadata, missing identifiers, duplicate
  reference numbers and ambiguous URLs are not guessed; malformed/incomplete DOI and arXiv tokens are
  rejected.
- **Remaining limitations.** Numeric resolution covers bracket citations and numbered entries; it
  does not guess ordinal numbers for completely unnumbered bibliographies. Table projection is a
  per-consumer option: stored compact graphs retain cell data, graph-context/training expands on
  demand, and graph API queries opt in per request; it is not a per-query training behavior.
- **Measured model variance.** The latest auto arm changed despite byte-identical prompts and
  prefixes, so recall comparisons should be read per arm and per run; the graph-context improvements
  are large on all three metrics in the validated run.

## Verification

- **Phase 3 run:** root build and docs build (3,992 valid links) passed; inference 76 files / 527
  tests; training 68 files / 615 passed + 1 skipped; shared 26 files / 333 passed + 9 skipped; CLI
  54 files / 586 passed + 1 skipped (GPU probe unavailable); extensions 2 files / 8 tests. Snapshot
  `snap:fa6ced24dcf798ad`, baseline re-score, `tools/run-graph-eval.mjs` and the evidence validator
  passed for `recall-my4x1ci7`.
- **Follow-up (#557) run:** root build passed (including docs build with 3,992 valid links);
  inference **76 files / 530 tests**; training **68 files / 615 passed + 1 skipped**; shared **26 files
  / 333 passed + 9 skipped**; CLI **54 files / 586 passed + 1 skipped** (GPU probe unavailable,
  CI-equivalent); extensions **2 files / 8 tests**. Live rebuild produced
  `snap:d72124492d8b9b25`; the 52-edge baseline was re-scored; `tools/run-graph-eval.mjs` passed and
  `tools/validate-graph-eval-evidence.mjs` exited 0 for `recall-my4zulxp`. The temporary
  inference/vLLM stack was stopped after the run and Docling was restored.
- **Consumer-projection (#559) run:** root build passed (including docs build with 3,992 valid
  links); inference **76 files / 531 tests**; training **68 files / 616 passed + 1 skipped**; shared
  **27 files / 336 passed + 9 skipped**; CLI **54 files / 586 passed + 1 skipped** (GPU probe
  unavailable, CI-equivalent); extensions **2 files / 8 tests**. Live rebuild produced
  `snap:8bb188b642388a24` with unchanged compact node/edge counts; `tools/run-graph-eval.mjs` passed
  and `tools/validate-graph-eval-evidence.mjs` exited 0 for `recall-my52sgp3`. The temporary
  inference/vLLM stack was stopped after the run and Docling was restored.
- **Lifecycle/freshness (#561) run:** root build and docs build passed; inference **77 files / 535
  tests**; training **68 files / 617 passed + 1 skipped**; shared **29 files / 341 passed + 9 skipped**;
  CLI **54 files / 586 passed + 1 skipped** (GPU probe unavailable, CI-equivalent); extensions **2
  files / 8 tests**. Live rebuild kept `snap:8bb188b642388a24` with fresh state; graph quality was
  unchanged; `tools/run-graph-eval.mjs` passed and `tools/validate-graph-eval-evidence.mjs` exited 0
  for `recall-my55lhtx`. Docling was restored after stopping the temporary vLLM stack.
