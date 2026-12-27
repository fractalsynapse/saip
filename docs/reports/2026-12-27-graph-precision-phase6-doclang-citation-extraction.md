# Graph precision Phase 6: DocLang reference-list and citation extraction

- **Issue:** #567
- **Branch:** `feat/graph-citation-extraction-567`
- **Before:** `snap:3d00867e8d31cc00` (271,113 nodes, 327,439 edges, 81,869 diagnostics, 28,359 pending links; freshness fresh)
- **After:** `snap:1dec759ffcc12696` (282,805 nodes, 343,899 edges, 80,723 diagnostics, 27,773 pending links; freshness fresh)
- **Published semantic edges:** 0 unresolved and 0 ambiguous (49,821 resolved, 14,172 external, 279,906 declared structural)
- **Canonical externals:** 65 `npm:`, 1,455 `arxiv:`, 2,315 `doi:` and 975 `url:` nodes; the `python:` identity remains supported and this corpus publishes no Python external edges (external Python modules remain on the diagnostic/pending path)
- **Graph quality (engineer knowledge):** score `0.7315490604882064` (was `0.7294761436843362`); 1,280 documents, 14,973 resolved links, 27,753 pending links (was 28,339), 1,616 ambiguous links (was 1,802)
- **Live recall:** `recall-my639z8q`, 24/24 completion probes, test-set digest `979254652125b1db91fe20ca09a7e80506bf855f6f42b65474634c5588984376`
- **Stored DocLang re-extraction:** 4 documents locally patched from their stored source PDF text, 5 OCR-damaged identifiers repaired, 0 failures; no Docling model run. DocLang adapter identity: `doclang@0.11+phase6b`

> **Phase 7 follow-up (#569):** [2026-12-27-graph-precision-phase7-final-code-gaps.md](./2026-12-27-graph-precision-phase7-final-code-gaps.md)
> closes the final two gated misses (`G4-006`, `G4-012`) and clears all four residual `ast_syntax_error`
> diagnostics. The current graph is snapshot `snap:8ae9d757f6add49b`; the phase-6 tables below remain
> the historical snapshot `snap:1dec759ffcc12696` evidence. The semantic benchmark is now an automatic CI
> regression and live evaluation supports repeated runs.

## Extraction changes

- **Ordered reference lists are split by `ldiv` item boundaries.** Each reference entry now gets its own node and (when printed) its numeric label, including labels below 54 such as `[34]`; mixed reference markers (`[n]`, `n.`, empty markers) are preserved and parsed independently.
- **Unlabelled bullet references stay separate.** A page-break `<text>` continuation is merged into the previous list entry only when the previous and next numeric labels are sequential. An unlabelled bullet list followed by unlabelled text references keeps those references as separate entries.
- **Author-year matching uses the first author's surname.** Full-name-first authors (`Sinho Chewi`, `Shofia Della Penna`, `Shuli Zeng`), initials-first authors, surname-first entries and compound surnames resolve to surname keys instead of the first given name.
- **Line-broken DOIs and URLs are repaired.** URL and DOI continuations split by extraction whitespace are joined only when the continuation is identifier-like (not a short page/footnote number, year or a new URL scheme); DOI continuations after `.` (for example `dryad. q573n5tvq`) are joined.
- **Duplicate representations collapse to one canonical identity.** When a reference prints a DOI and a URL that embeds that DOI, or an arXiv ID and a URL embedding it, the URL duplicate is dropped so the reference resolves to the canonical DOI/arXiv identity instead of becoming ambiguous.
- **Local source-window repair for OCR-corrupted identifiers.** `tools/reextract-doclang-citations.mjs` reads each affected stored source PDF with local `pdftotext`, matches the DocLang reference window, verifies the committed repair plan and updates only the stored DocLang XML plus its manifest `doclang_sha256`. It never invokes Docling and never changes documents without a planned repair. The applied plan is [2026-12-27-graph-precision-phase6-doclang-repairs.json](./2026-12-27-graph-precision-phase6-doclang-repairs.json); the applied hashes and repairs are in [2026-12-27-graph-precision-phase6-doclang-reextraction.json](./2026-12-27-graph-precision-phase6-doclang-reextraction.json).
- **Gating preserved.** Unmatched, ambiguous and identifier-missing citations remain in diagnostics and pending links. No unresolved or ambiguous semantic edge is published and canonical external identities are unchanged.

## Semantic benchmark rescore

The 252-published / 80-gated benchmark was rescored with
`node tools/score-graph-semantic-benchmark.mjs`:
[2026-12-27-graph-precision-phase6-semantic-rescore.json](./2026-12-27-graph-precision-phase6-semantic-rescore.json).

| Audited published category | Count |
|---|---:|
| Previously correct, retained | 245 |
| Previously incorrect, retargeted to corrected target | 5 |
| Previously incorrect, now correctly withheld identifier-missing | 2 |
| Incorrect retargets still retained | 0 |
| Changed correct targets / regressions / missing | 0 |
| **Wrong published targets eliminated** | **7/7** |

The 5 retargeted errors are `P4-189`, `P4-191`, `P4-210`, `P4-213` and `P4-215`; `P4-204` and `P4-209` are now correctly withheld because the references they had been merged with print no identifier (their old wrong targets belonged to different merged references). The currently published sampled edges are **250/250 (100%) semantically correct**; 0 incorrect targets remain. The two withheld samples are identifier-missing diagnostics, not published edges.

Gated targets accumulated from the Phase 5/6 benchmark now stand at **24/26 fixed**; this phase recovered the 6 remaining DocLang misses `G4-063`, `G4-068`, `G4-069`, `G4-075`, `G4-079` and `G4-080` with 0 incorrect resolutions. The remaining 2 are the out-of-scope code cases `G4-006` (callable interface property behind an untyped receiver) and `G4-012` (overloaded member on the ambiguous diagnostic path).

The committed 52-edge Phase 0 baseline was rescored without resampling: 45 correct retained, 1 corrected-resolved (`P0-038`), 6 corrected-gated, 0 regressions, 0 incorrect published, 0 missing; equivalent published precision **46/46 (100%)**. Evidence:
[2026-12-27-graph-precision-phase6-baseline-comparison.json](./2026-12-27-graph-precision-phase6-baseline-comparison.json).

## Snapshot accounting

Full evidence is in [2026-12-27-graph-precision-phase6-snapshot-deltas.json](./2026-12-27-graph-precision-phase6-snapshot-deltas.json).
Nodes, edges, diagnostics and pending links changed as follows (before -> after -> delta):

| Measure | Before | After | Delta |
|---|---:|---:|---:|
| Nodes | 271,113 | 282,805 | +11,692 (reference +9,468, external +2,224) |
| Edges | 327,439 | 343,899 | +16,460 (cites +6,992, references +3,128, declared contains +3,128) |
| Diagnostics | 81,869 | 80,723 | -1,146 |
| Pending links | 28,359 | 27,773 | -586 |
| Tombstones | 363,629 | 365,671 | +2,042 |
| Freshness | fresh | fresh | no stale causes |

Rule-group accounting (edges/diagnostics/pending links, before -> after):

| Rule group | Edges | Diagnostics | Pending |
|---|---|---|---:|
| `citation-arxiv` | 1,815 -> 3,928 (+2,113) | 0 -> 0 | 0 -> 0 |
| `citation-doi` | 2,188 -> 5,848 (+3,660) | 0 -> 0 | 0 -> 0 |
| `citation-url` | 838 -> 2,057 (+1,219) | 0 -> 0 | 0 -> 0 |
| `citation-intext` | 0 -> 0 | 16,797 -> 15,937 (-860) | 10,220 -> 9,919 (-301) |
| `citation-reference-entry` | 0 -> 0 | 518 -> 232 (-286) | 516 -> 231 (-285) |
| declared contains (`(none)`) | 20,135 -> 23,263 (+3,128) | 0 -> 0 | 0 -> 0 |

The large increase in reference/external nodes and citation edges is the expected consequence of splitting merged reference lists into one entry per printed reference and publishing the identifier printed on each entry. The 1,146 diagnostic reduction and 586 pending-link reduction are the recovered reference/citation matches; every remaining unmatched, ambiguous or identifier-missing case stays gated. Of the new citation edges, 3,854 are `citation-doi`, 2,221 `citation-arxiv` and 1,483 `citation-url`; 194 DOI, 108 arXiv and 264 URL citation edge ids were replaced by corrected or withheld alternatives.

## Live evaluation and recall

`tools/run-graph-eval.mjs` and `tools/validate-graph-eval-evidence.mjs` both exited 0 on
`snap:1dec759ffcc12696`. The graph-quality score rose to `0.7315490604882064` (was `0.7294761436843362`)
with 1,280 documents, 14,973 resolved links, 27,753 pending links and 1,616 ambiguous links. The
held-out suite has the same 24 tests and 24/24 completion probes; the raw test-set digest changes because
graph-context prompts embed the snapshot digest.

| Run | Result | Fidelity | Coverage | Hallucination |
|---|---|---:|---:|---:|
| Current overall | `recall-my639z8q` | 0.22880 | 0.19154 | 0.95916 |
| Previous overall (#565) | `recall-my5pc7d1` | 0.23713 | 0.28140 | 0.92476 |
| Current `auto` | 12 probes | 0.20889 | 0.12642 | 0.98097 |
| Previous `auto` | 12 probes | 0.21394 | 0.12642 | 0.98097 |
| Current `graph_context` | 12 probes | 0.24872 | 0.25665 | 0.93736 |
| Previous `graph_context` | 12 probes | 0.26032 | 0.43639 | 0.86856 |

This run regressed on fidelity and coverage while hallucination rose; the `graph_context` coverage drop
(-0.17974) dominates the overall coverage drop (-0.08987). Recall is stochastic and the previous run's
`graph_context` coverage was unusually high; this run is recorded as observed and is not hidden or
extrapolated into a trend. Details and deltas are in
[2026-12-27-graph-precision-phase6-recall-comparison.json](./2026-12-27-graph-precision-phase6-recall-comparison.json).

## Verification

- Focused inference suites: `doclang-phase6-reference-extraction.test.ts` (3 regression cases for ordered/bullet lists, labels, continuation, surname and line-broken identifier classes), `doclang-citation-repair.test.ts` (2 local source-window repair cases), `doclang-phase3-semantics.test.ts`, `doclang-canonical.test.ts`, `unified-graph.test.ts`, `unified-graph-incremental.test.ts` and `graph-semantic-benchmark.test.ts` — 7 files / 28 tests passed. Full inference suite: 83 files / 558 tests passed.
- Local re-extraction: `node tools/reextract-doclang-citations.mjs --apply` exited 0 and updated 4 stored DocLang documents / 5 identifiers with manifest checksums.
- Live evidence: `tools/run-graph-eval.mjs` exited 0 and wrote the graph-quality and recall evidence; `tools/validate-graph-eval-evidence.mjs` exited 0.
- Build: `pnpm build` exited 0; docs build produced 35 pages, 4,004 validated internal links and regenerated context packs.
- Package suites: shared 29 files / 341 passed + 9 skipped; extensions 2 / 8 passed; knowledge-parsers 3 / 18 passed; inference 83 / 558 passed; CLI 54 files / 584 passed + 1 skipped and 2 environment-dependent failures (`profiles` output shape on this GPU host; both pass on the no-GPU CI path); training 68 / 617 passed + 1 skipped.

## Limitations

- `P4-204` and `P4-209` remain identifier-missing by design: the source reference text prints no DOI/URL, so the previously merged wrong target is removed rather than invented. The audit's external-metadata hints are not printed identifiers.
- `P4-213` resolves to the source-printed DeepMind URL with trailing slash and original path case; the audit hint is URL-equivalent (case/trailing slash insensitive).
- The local OCR identifier repair is limited to a verified local repair plan for source-text mismatches; it is not a general OCR correction engine. Other unrelated DocLang OCR issues are left untouched.
- `G4-006` and `G4-012` were left gated at this phase; Phase 7 (#569) resolves the callable-property receiver and canonical overload target, leaving all 26 audited gated targets dispositioned.
- External package members and untyped/unknown receivers remain gated; no symbol-level external member resolution was introduced. Four residual `ast_syntax_error` diagnostics from prior phases are unchanged.
