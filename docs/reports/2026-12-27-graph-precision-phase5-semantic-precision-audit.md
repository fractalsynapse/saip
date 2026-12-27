# Graph precision Phase 5: independently audited semantic benchmark and export facts

- **Issue:** #565
- **Branch:** `feat/graph-semantic-precision-audit-565`
- **Before:** `snap:2a7ff7997eaf8d1c` (270,845 nodes, 326,325 edges, 82,386 diagnostics, 28,620 pending links; freshness fresh)
- **After:** `snap:3d00867e8d31cc00` (271,113 nodes, 327,439 edges, 81,869 diagnostics, 28,359 pending links; freshness fresh)
- **Published semantic edges:** 0 unresolved and 0 ambiguous (49,821 resolved, 7,180 external, 270,438 declared structural)
- **Canonical externals:** 65 `npm:`, 910 `arxiv:`, 1,085 `doi:` and 526 `url:` nodes; the `python:` identity remains supported and this corpus publishes no Python external edges (external Python modules remain on the diagnostic/pending path)
- **Graph quality (engineer knowledge):** score `0.7294761436843362` (was `0.7219994457519522`); 1,280 documents, 14,973 resolved links, 28,339 pending links (was 28,600), 1,802 ambiguous links (was 1,790)
- **Live recall:** `recall-my5pc7d1`, 24/24 completion probes, test-set digest `256cae26a26dea22b7e33968a796418a30aaf20f1a185a34d08c1b8e3b3b44d3`
- **Backfill:** 832/832 code structures updated, 0 failures; parser identity `code-ast@2.3.0`

The backfill was required because the extractor now persists exported-value/default/re-export facts and
parses TypeScript import-type syntax. Dry-run reported 832 changed documents, apply updated all 832, and
the unified graph was rebuilt from the resulting structures rather than reusing old adapter facts.

## Semantic precision benchmark

The semantic benchmark is
[2026-12-27-graph-precision-phase5-semantic-labeled-edges.json](./2026-12-27-graph-precision-phase5-semantic-labeled-edges.json).
It keeps the Phase 4 sample population exactly: 252 published semantic edges and 80 gated samples. Every
item was independently reviewed against stored source, the documented resolution proof, target symbols,
and external metadata rather than accepted from the structural oracle or resolver output. The resulting
artifact records `semantic_label`, `phase4_label`, an `audit` object, and a disagreement note for every
label that changed or refined the Phase 4 result.

> **Phase 6 DocLang follow-up (#567):** the citation/reference extraction defects identified below were
> fixed in [2026-12-27-graph-precision-phase6-doclang-citation-extraction.md](./2026-12-27-graph-precision-phase6-doclang-citation-extraction.md).
> The 7 published citation-target errors are eliminated (5 retargeted, 2 correctly withheld as
> identifier-missing) and the 6 remaining gated citation misses were recovered; see the Phase 6 semantic
> rescore for the current 250/250 published semantic result and 24/26 gated cumulative recovery. The
> tables and limitations below describe the Phase 5 snapshot and remain as historical evidence.

> **Phase 7 resolver follow-up (#569):** the two remaining code-side missed targets were closed in
> [2026-12-27-graph-precision-phase7-final-code-gaps.md](./2026-12-27-graph-precision-phase7-final-code-gaps.md):
> callable-property receiver return types resolve `G4-006`, and import-type overload canonicalization
> resolves `G4-012`; the four residual `ast_syntax_error` diagnostics were cleared. The semantic rescore
> now reports **26/26 gated missed targets recovered, 0 still missed, 0 incorrect resolutions**, with
> 250/250 currently published sampled edges semantically correct and the same two identifier-missing
> withholdings (`P4-204`, `P4-209`).

Published semantic precision is **245/252 (97.22%)**:

| Relation | Sampled | Semantic correct | Semantic incorrect |
|---|---:|---:|---:|
| imports | 44 | 44 | 0 |
| calls | 64 | 64 | 0 |
| type references | 44 | 44 | 0 |
| extends | 14 | 14 | 0 |
| implements | 22 | 22 | 0 |
| citations | 40 | 33 | 7 |
| equation references | 24 | 24 | 0 |
| **Total** | **252** | **245** | **7** |

The gated population has 54 semantically justified gates and 26 missed targets:

| Relation | Gated | Gate justified | Missed target |
|---|---:|---:|---:|
| calls | 20 | 17 | 3 |
| type references | 20 | 20 | 0 |
| imports | 20 | 3 | 17 |
| citation in-text | 20 | 14 | 6 |
| **Total** | **80** | **54** | **26** |

Confirmed errors total 33 and fall into these categories:

| Category | Published | Gated | Evidence |
|---|---:|---:|---|
| wrong citation target | 7 | 0 | target does not identify the printed reference: malformed DOI stem, identifier truncated at a line-break space, or a merged bibliography entry whose target belongs to a different reference |
| missing export fact | 0 | 14 | existing `export const`, default export or local re-export was absent from the export table |
| parse-error target | 0 | 4 | existing exported declarations hidden behind a target parse error |
| missed workspace target | 0 | 2 | existing interface member not reached (untyped receiver or overload ambiguity) |
| citation extraction other | 0 | 6 | first-author surname parsing, split URLs, or lost/merged reference labels |

The 7 published citation corrections are `P4-189`, `P4-191`, `P4-204`, `P4-209`, `P4-210`, `P4-213`
and `P4-215`; each carries an incorrect label, a category, a corrected-target hint and a disagreement
note. All 252 published imports, calls, type references, heritage and equation references were confirmed
semantically correct; no same-name wrong target or external-package misclassification was found among
them.

### Post-fix rescore

`node tools/score-graph-semantic-benchmark.mjs` rescored the audited labels against `snap:3d00867e8d31cc00`.
Evidence: [2026-12-27-graph-precision-phase5-semantic-rescore.json](./2026-12-27-graph-precision-phase5-semantic-rescore.json).

| Measure | Result |
|---|---:|
| Published correct retained | 245/252 |
| Published incorrect retained | 7 |
| Published changed target / regressed / gated | 0 |
| Audited missed targets recovered | 18/26 (69.23%) |
| Audited missed targets still missing | 8 |
| New incorrect resolutions | 0 |

All 17 missed import targets were recovered, plus the parse-error target `G4-019`; `G4-054` resolves to
the defining declaration through its local re-export. The still-missed set is `G4-006` (callable
interface property behind an untyped local receiver), `G4-012` (overloaded interface member now correctly
on the ambiguous diagnostic path) and `G4-063`, `G4-068`, `G4-069`, `G4-075`, `G4-079`, `G4-080`
(citation/reference extraction). Every unmatched or ambiguous link remains on the diagnostic and
pending-link path; no unresolved or ambiguous semantic edge was published.

## Resolution changes

- **Export facts for values and defaults.** Code structures now add symbol export facts for
  `export const`/`export let` values, default-exported objects, arrows, named declarations and anonymous
  expressions, and default identifiers. `export { X }` after `import { X }` is a re-export of the
  imported binding rather than a missing local symbol. Default imports bind the imported name `default`
  in both structure bindings and link names, so they resolve the module's default export fact.
- **TypeScript import-type syntax.** The pinned grammar rejects `import('./mod').Type` in type positions.
  The extractor masks that syntax to a same-length identifier before parsing, preserving every character
  offset, and registers the referenced type as an `import-type` binding. This cleared target parse errors
  that hid exported interfaces, functions and members and restored typed member resolution for the
  recovered declarations. Parser identity is `code-ast@2.3.0`.
- **Gating and externals.** No fallback to global name matching was added. Missing, ambiguous or
  unsupported accesses stay on the existing diagnostics and pending links. Canonical external identities
  are unchanged, including `npm:`, `python:`, `arxiv:`, `doi:` and `url:`.
- **Evidence tooling.** Added `tools/score-graph-semantic-benchmark.mjs` for the audited benchmark and
  generalized `tools/rescore-graph-precision-baseline.mjs` to accept the previous snapshot id.

## Snapshot accounting

Full evidence is in
[2026-12-27-graph-precision-phase5-snapshot-deltas.json](./2026-12-27-graph-precision-phase5-snapshot-deltas.json).
Nodes, edges, diagnostics and pending links changed as follows (before -> after -> delta):

| Measure | Before | After | Delta |
|---|---:|---:|---:|
| Nodes | 270,845 | 271,113 | +268 (const +181, reference +48, method +24, function +9, interface +2, type +4) |
| Edges | 326,325 | 327,439 | +1,114 (imports +266, calls +418, references +206) |
| Diagnostics | 82,386 | 81,869 | -517 |
| Pending links | 28,620 | 28,359 | -261 |
| Tombstones | 361,790 | 363,629 | +1,839 |
| Freshness | fresh | fresh | no stale causes |

Published semantic edge resolutions by rule group (edges/diagnostics/pending links, before -> after):

| Rule group | Edges | Diagnostics | Pending |
|---|---|---|---:|
| `ts-relative` | 4,294 -> 4,530 (+236) | 252 -> 16 (-236) | 178 -> 14 (-164) |
| `workspace-package` | 649 -> 672 (+23) | 23 -> 0 (-23) | 16 -> 0 (-16) |
| `ts-export` | 80 -> 87 (+7) | 7 -> 0 (-7) | 2 -> 0 (-2) |
| `call-import-binding` | 11,490 -> 11,690 (+200) | 13,050 -> 12,955 (-95) | 2,136 -> 2,094 (-42) |
| `call-variable-type` | 2,466 -> 2,704 (+238) | 5,705 -> 5,596 (-109) | 1,801 -> 1,772 (-29) |
| `type-import-binding` | 4,180 -> 4,318 (+138) | 182 -> 175 (-7) | 93 -> 91 (-2) |
| `type-local` | 4,278 -> 4,320 (+42) | 0 -> 3 (+3) | 0 -> 1 (+1) |
| `type-symbol` | 38 -> 20 (-18) | 3,509 -> 3,521 (+12) | 1,291 -> 1,288 (-3) |
| `call-symbol` | 894 -> 858 (-36) | 3,637 -> 3,608 (-29) | 1,285 -> 1,284 (-1) |
| `call-member` | 0 -> 0 | 24,247 -> 24,223 (-24) | 8,049 -> 8,042 (-7) |
| `ast-parse` | 0 -> 0 | 13 -> 4 (-9) | 0 -> 0 |

The net +1,114 edges are the published target recoveries above plus the import-type binding pass; the
`ts-relative` and `workspace-package` diagnostic reductions are the encoded export-fact fix. `type-symbol`
edges fell by 18 while the more precise `type-import-binding` and `type-local` edges grew; the
`type-local` +3 diagnostics are new unresolved local-type candidates that remain gated. Some
`external-ts-package` edge ids were replaced one-for-one by the default-import name change; the
`contains` additions accompany the new nodes. Their target identities are unchanged. The tombstone
increase comes from the parser-identity refresh and is expected.

## Baseline and live evaluation

The committed 52-edge Phase 0 baseline was rescored without resampling:

- 45 correct samples retained, 1 corrected-resolved (`P0-038`, workspace package), 6 corrected-gated
  (prior builtin/global-fallback errors stay gated), 0 regressions, 0 incorrect published, 0 missing.
- Equivalent published precision: **46/46 (100%)**. Evidence:
  [2026-12-27-graph-precision-phase5-baseline-comparison.json](./2026-12-27-graph-precision-phase5-baseline-comparison.json).

`tools/run-graph-eval.mjs` and `tools/validate-graph-eval-evidence.mjs` both exited 0 on
`snap:3d00867e8d31cc00`. Graph quality used the same engineer knowledge collections (1,280 documents;
14,973 resolved links, 28,339 pending links, 1,802 ambiguous links; score `0.7294761436843362`, up from
`0.7219994457519522`). The held-out suite has 24 tests and 24/24 completion probes; the raw test-set
digest changes because graph-context prompts embed the new snapshot digest.

| Run | Result | Fidelity | Coverage | Hallucination |
|---|---|---:|---:|---:|
| Current overall | `recall-my5pc7d1` | 0.23713 | 0.28140 | 0.92476 |
| Previous overall (#563) | `recall-my5frikk` | 0.23976 | 0.22936 | 0.93972 |
| Current `auto` | 12 probes | 0.21394 | 0.12642 | 0.98097 |
| Previous `auto` | 12 probes | 0.21756 | 0.12642 | 0.98097 |
| Current `graph_context` | 12 probes | 0.26032 | **0.43639** | 0.86856 |
| Previous `graph_context` | 12 probes | 0.26196 | 0.33230 | 0.89848 |

The current run trades a small fidelity dip for materially higher coverage and lower hallucination,
driven by `graph_context`: coverage rose by +0.10409 while fidelity fell by 0.00164 and hallucination
fell by 0.02992. Recall is stochastic, so these per-run differences are not a monotonic trend. Details
and deltas are in
[2026-12-27-graph-precision-phase5-recall-comparison.json](./2026-12-27-graph-precision-phase5-recall-comparison.json).

## Verification

- Backfill: dry-run reported 832/832 changed; apply updated 832/832 with 0 failures. Only
  `fractalsynapse-projects` has code documents; the other two collections were unchanged.
- Focused inference suites: `unified-graph-export-facts.test.ts` (4 new regression cases for exported
  values, default exports and imports, local re-exports, and import-type parse offsets),
  `graph-semantic-benchmark.test.ts` (4 audited-label and rescore regressions), and the existing member,
  qualified-resolution, parser-identity and data-collection suites.
- Live evidence: `tools/run-graph-eval.mjs` exited 0 and wrote the graph-quality and recall evidence; `tools/validate-graph-eval-evidence.mjs` exited 0.
- Build: `pnpm build` exited 0; docs build produced 35 pages, 4,001 validated internal links and regenerated context packs.
- Package suites passed individually: shared 29 files / 341 passed + 9 skipped; extensions 2 / 8;
  knowledge-parsers 3 / 18; inference 81 / 552; CLI 54 / 586 + 1 skipped; training 68 / 617 + 1
  skipped. Concurrent or sequential aggregate workspace runs hit unrelated host-load 5 s timeouts in
  a few tests that passed alone on retry; the individual package-suite runs are the authoritative
  local evidence and no package regression was observed.

## Limitations

- The 7 published citation-target errors remained at the Phase 5 snapshot; this phase corrected their
  labels, not DocLang reference extraction. Phase 6 (#567) subsequently fixed the reference-list,
  surname, line-break and local source-window repair defects, eliminating those errors and recovering
  the six citation/reference misses; two out-of-scope code misses remain.
- Two code misses remain: a callable interface property reached only through an untyped local receiver,
  and an overloaded interface member that correctly enters the ambiguous diagnostic path.
- The audited semantic benchmark is a fixed stratified sample, not a full-population semantic proof;
  expanding it requires repeating the independent review. The structural Phase 4 benchmark remains
  reproducible for population sampling.
- External package members and untyped/unknown receivers remain gated, as in prior phases. No
  symbol-level external member resolution was introduced. Four residual `ast_syntax_error`
  diagnostics remain on non-TypeScript script probes/legacy zero-node entries; none publishes a
  semantic edge.
