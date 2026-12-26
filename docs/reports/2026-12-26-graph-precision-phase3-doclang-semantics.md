# Graph precision Phase 3: DocLang citations, equations and table structure

- **Issue:** #555
- **Branch:** `feat/graph-phase3-doclang-semantics-555`
- **Before:** `snap:9d6b7e57c7047e7b` (252,855 nodes, 304,884 edges, 64,889 diagnostics, 17,784 pending links)
- **After:** `snap:fa6ced24dcf798ad` (452,936 nodes, 508,215 edges, 82,517 diagnostics, 28,758 pending links)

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


## Scope and limitations

- Every DocLang table marker is projected, including continuation/empty cells (`lcel`/`ucel`/`ecel`)
  because table consumers need full coordinate/merged-cell structure. That accounts for most of the
  node growth (157,409 cells + 24,916 rows) and increases snapshot serialization and graph-context
  selection cost; consumer-specific table filtering would be a separate change.
- Precision is preferred to coverage: 10,854 unmatched citations, 5,213 references without a usable
  identifier, 1,386 ambiguous citation matches, 157 unmatched equation labels and 18 ambiguous
  equation references remain pending with diagnostics rather than guessed edges. The graph-quality
  score falls because the pending-link denominator grows, not because an unresolved edge was
  published.
- Some real DocLang bibliography entries are extraction-damaged (split metadata, missing identifiers
  or ambiguous URLs). Those outcomes stay gated; no heuristic guesses a target for them.

## Verification

- Root build passed; docs build passed with 3,992 valid links.
- Inference: 76 files / 527 tests passed (including the four Phase 3 fixture/gating tests).
- Training: 68 files passed (1 skipped), 615 tests passed (1 skipped).
- Shared: 26 files passed (1 skipped), 333 tests passed (9 skipped).
- CLI: 54 files, 586 tests passed (1 skipped) with the GPU probe unavailable (CI-equivalent).
- Extensions: 2 files / 8 tests passed.
- Live snapshot rebuild passed (`snap:fa6ced24dcf798ad`); the 52-edge baseline was re-scored; 
  `tools/run-graph-eval.mjs` passed and `tools/validate-graph-eval-evidence.mjs` exited 0 for result
  `recall-my4x1ci7`.
