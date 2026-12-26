# Graph precision Phase 1: module/export index rollout

- **Issue:** #547
- **Branch:** `feat/graph-phase1-module-index-547`
- **Before:** `snap:142845c00d55a96e` (255,363 nodes, 316,701 edges, 147 canonical external nodes)
- **After:** `snap:459922dbef3ba0f7` (251,977 nodes, 311,995 edges, 142 canonical external nodes)
- **Previous snapshot:** immutable (`snap:142845c00d55a96e`)

The rebuild also backfilled code structures: 832 code documents selected, 813 changed, 832 updated, and
0 failures. This persists explicit TypeScript/JavaScript export facts (direct symbols, local export
lists, named/aliased re-exports and star re-exports) and removes duplicate import links that had
accumulated in earlier v3 structure rebuilds. The unified graph was rebuilt over the three selected
collections with the new module/export index.

## What changed

- Added a module/export index built from selected `package.json` and `tsconfig*.json` documents.
  TypeScript/JavaScript imports resolve tsconfig `paths` aliases, `baseUrl` imports, internal workspace
  package export maps (mapping build-output targets to source when needed) and relative modules.
- Added recursive export resolution for direct exports, named/aliased re-exports, star barrels and
  `.js`-to-`.ts` module specifiers. Unresolved, ambiguous and cyclic export chains stay on the Phase 0
  diagnostic and pending-link path; no gated semantic edge is published.
- The resolver now emits export-target outcomes; the builder adds additive symbol-level import edges
  to the real exported target and names the responsible rule. Graph-context traversal exposes
  `resolution` and confidence on edge summaries. Graph-quality accounting counts resolved
  workspace/alias/barrel imports as resolved cross-document targets while preserving gated diagnostic
  and pending-link counts.
- Regression fixtures cover workspace packages and subpath exports, tsconfig path/baseUrl imports,
  barrel alias/star chains, missing alias targets, ambiguous re-exports, cyclic barrels and the
  Phase 0 gated path.

## Snapshot accounting

| Metric | Before | After | Delta |
| --- | ---: | ---: | ---: |
| Nodes | 255,363 | 251,977 | −3,386 |
| Total edges | 316,701 | 311,995 | −4,706 |
| Declared edges | 257,131 | 253,750 | −3,381 |
| Resolved semantic edges | 54,812 | 55,906 | +1,094 |
| External edges | 4,758 | 2,339 | −2,419 |
| Diagnostics | 61,718 | 60,914 | −804 |
| Pending links | 16,825 | 16,408 | −417 |
| External nodes | 147 | 142 | −5 |

The 3,381 declared-edge drop is the structure-backfill deduplication of duplicate import occurrence
edges/reference nodes. The node count drop of 3,386 is those 3,381 duplicate reference nodes plus five
workspace package placeholders that are no longer external (`npm:@saip/extensions`,
`npm:@saip/shared`, `npm:@saip/shared/services`, `npm:@saip/shared/storage`,
`npm:@saip/shared/testing`). No external nodes were added.

### Rule-group deltas

| Edge group | Before | After | Delta |
| --- | ---: | ---: | ---: |
| `imports` / `external-ts-package` / external | 4,665 | 2,246 | −2,419 |
| `imports` / `ts-relative` / resolved | 5,318 | 4,260 | −1,058 |
| `imports` / `workspace-package` / resolved | 0 | 648 | +648 |
| `imports` / `ts-export` / resolved | 75 | 80 | +5 |
| `imports` / `python-package-suffix` / resolved | 2 | 1 | −1 |
| `imports` declared occurrences | 7,340 | 3,959 | −3,381 |
| `calls` / `call-import-binding` / resolved | 10,972 | 11,482 | +510 |
| `calls` / `call-qualified-binding` / resolved | 60 | 8 | −52 |
| `references` / `type-import-binding` / resolved | 3,078 | 4,078 | +1,000 |
| `implements` / `type-import-binding` / resolved | 48 | 88 | +40 |
| `extends` / `type-import-binding` / resolved | 12 | 14 | +2 |

The import deltas mix two causes: duplicate import links removed by backfill (declared occurrences,
duplicate `ts-relative` and some duplicate external entries) and Phase 1 reclassification of internal
workspace packages/export targets. The `workspace-package` rule appears only after Phase 1; live
tsconfig configuration supplied no matching path aliases, so alias rules are covered by fixtures.
The `call-qualified-binding` drop is intentional Phase 1 abstention: receiver member calls such as
`plainRenderer.render` and `RecallBenchmarkSuite.import` are no longer resolved by scanning arbitrary
non-exported member symbols. They remain diagnostics/pending until Phase 2 type-aware member
resolution.

Diagnostic changes include `type_target_not_found` −521, `call_target_not_found` −211,
`python_module_not_found` −28, `imported_symbol_not_found` −23, `ambiguous_call_target` −18 and
`module_not_found` −3. On the final snapshot there are **60,901** diagnostics carrying an
unresolved/ambiguous resolution (54,504 unresolved, 6,397 ambiguous), all with source node and
character range; all 6,397 ambiguous diagnostics retain candidates. All **16,408** pending links carry
`source_node`, character range, rule and resolution. No published semantic edge has status
`unresolved` or `ambiguous`.

## Baseline comparison

The committed 52-edge Phase 0 sample was mapped by its pre-change source document, relation, target
string and symbol to equivalent Phase 1 edges (the mapping is retained in
`docs/reports/2026-12-26-graph-precision-phase1-baseline-comparison.json`).

- **51** baseline targets have an equivalent edge with the same intended target.
- **1** target is corrected: **P0-038** (`imports|typescript`) previously pointed at the canonical
  external `@saip/shared` placeholder; it now resolves through `workspace-package` to the internal
  module target and exported symbol targets.
- **6** pre-existing incorrect targets remain: P0-006, P0-007, P0-008, P0-012, P0-013 and P0-015
  (all gated call-symbol cases for Phase 2 type-aware resolution).
- No baseline sample is missing.

Equivalent baseline precision is therefore **46/52 (88.5%)**, up from **45/52 (86.5%)**. This is a
small pre-change sample, not a full precision measurement of the new edges. The new workspace,
alias/barrel and re-export paths are covered by regression fixtures; new live edges outside the
sample have not been exhaustively labeled.

## Recall evidence

The checked-in live recall evidence predates this change: it is for `snap:ce9c5196f380ca64` and
evaluated **4 tests over 2 held-out documents**. It is not evidence for `snap:459922dbef3ba0f7`.
Fresh held-out recall evaluation on the new snapshot is still required; no new recall benchmark was
run in this change.

## Verification

- `pnpm -r build` passed.
- Inference: 74 test files, 516 tests passed.
- Training: 67 test files passed (1 skipped), 614 tests passed (1 skipped).
- CLI: 54 test files, 586 tests passed (1 skipped).
- Shared: 25 test files passed (1 skipped), 332 tests passed (9 skipped).
- Extensions: 2 test files, 8 tests passed.
- Live graph rebuild completed with exit 0; snapshot accounting and invariants were audited from the
  materialized graph above.
- Local live artifacts from the rebuild: `var/docling-smoke/code-structure-backfill-547.json`,
  `var/docling-smoke/knowledge-graph-rebuild-547.json`.
