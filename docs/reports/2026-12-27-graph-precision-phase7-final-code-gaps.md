# Graph precision Phase 7: final code resolver gaps and automated benchmark guard

- **Issue:** #569
- **Branch:** `feat/graph-resolver-gaps-569`
- **Before:** `snap:1dec759ffcc12696` (282,805 nodes, 343,899 edges, 80,723 diagnostics, 27,773 pending links; freshness fresh)
- **After:** `snap:8ae9d757f6add49b` (282,972 nodes, 344,594 edges, 80,455 diagnostics, 27,692 pending links; freshness fresh)
- **Residual `ast_syntax_error` diagnostics:** 4 -> **0**; all 832 code structures backfilled with `tree-sitter-wasms@0.1.13/web-tree-sitter@0.22.6+code-ast@2.4.0` (832/832 updated, 0 failures)
- **Published semantic edges:** 0 unresolved and 0 ambiguous (canonical `npm:`, `python:`, `arxiv:`, `doi:` and `url:` identities preserved)
- **Semantic benchmark:** 245 correct retained, 0 incorrect retained, 5 retargeted, 2 correctly withheld identifier-missing, 250/250 currently published sampled edges semantically correct; **26/26 gated missed targets recovered**, 0 still missed, 0 incorrect resolutions
- **Baseline:** 46/46 equivalent published precision, 0 regressions
- **Graph quality (engineer knowledge):** score `0.7337921402552089` (was `0.7315490604882064`); 1,280 documents, 14,973 resolved links, 27,672 pending links (was 27,753), 1,597 ambiguous links (was 1,616), **0 parse errors** (was 4), 80,431 diagnostics (was 80,699)
- **Live recall with repeats:** `recall-my66zhpl` (3 runs: `recall-my66zhpl`, `recall-my67gsio`, `recall-my680xwj`), 24 tests, 24/24 completion probes per run, test-set digest `1c6f6a2bd66fb0a6fc7c5a8047c78efae1a56debd6b64bbf9f989a3d29bb0b67`; overall mean fidelity 0.233268 ± 0.015456

## Resolver and parser changes

### Callable-member receiver return types (G4-006)

Interface and class property signatures whose type is a callable function type now produce both a method symbol node and a member fact carrying the symbol target. Unannotated local functions that return an object literal are inspected for object properties; when a property value is a call such as `createEnrichQueue(deps)`, destructuring that property (`const { q } = harness()`) records the variable as having the callee's return type. Resolution follows the imported/local callee's declared return type (`EnrichQueue`) and then looks up the callable property member (`drainAll`) with its symbol target.

- `EnrichQueue.drainAll` was previously only a structure member with no graph symbol; it is now `node:doc-20261225-616:sym-575469eaadd70e9a`.
- `q.drainAll` in `enrich-queue.test.ts` resolves with rule `call-variable-return-type` to that member.
- Explicitly return-annotated functions are intentionally not inferred from their body return object. This avoids mis-inferring a callable property type (the `loadCorpus` regression in `search.ts`); explicit return annotations remain handled by the existing return-type path.

### Interface overload signatures and import-type annotations (G4-012)

Multiple direct method declarations with the same owner and name (TypeScript overload signatures) are one callable member identity. Member lookup selects the earliest declaration deterministically instead of treating the overload signatures as competing unrelated targets. Inline `import('./store.ts').DomainLike` parameter annotations in a file that also contained the `abstract` property parse error now resolve through the import-type binding, and `domain.table(...)` resolves to the first `DomainLike.table` overload (`node:doc-20261222-259:sym-1426d8e484fd58b0`). Unmatched or ambiguous accesses remain on the diagnostic and pending-link path; heritage ambiguity still gates.

### Residual parse errors cleared

| Document | Shape | Recovery |
|---|---|---|
| `doc-20261222-966` | TypeScript interface property named `abstract` | Masked the reserved-word property key for parsing and restored the member name; recovered the `abstract` member and surrounding exported interface body |
| `doc-20261222-975` | TypeScript interface property named `abstract` | Same mask/restore; recovered the `abstract` member in the exported `ArxivPaper` interface |
| `doc-20261222-134` | JavaScript script with shell-style `#` header comment lines | Masked comment-only lines outside shebang/private-field syntax; recovered declarations and calls after the header |
| `doc-20261222-038` | Bash `[ ... 2>/dev/null ]` test redirection | Masked the valid test-command redirection for the pinned bash grammar; recovered `need_key` and surrounding shell functions |

No exports or members remain hidden behind parser errors in these documents; all four diagnostics are gone and all unmatched/ambiguous links remain gated.

## Semantic benchmark and gated disposition

The 252-published / 80-gated benchmark was rescored with `node tools/score-graph-semantic-benchmark.mjs`:
[2026-12-27-graph-precision-phase7-semantic-rescore.json](./2026-12-27-graph-precision-phase7-semantic-rescore.json).

| Audited category | Count |
|---|---:|
| Published correct, retained | 245 |
| Published incorrect, retained | 0 |
| Published corrected by retarget (`P4-189`, `P4-191`, `P4-210`, `P4-213`, `P4-215`) | 5 |
| Published corrected by withholding identifier-missing (`P4-204`, `P4-209`) | 2 |
| Published changed / missing / new incorrect | 0 |
| Currently published sampled edges semantically correct | **250/250 (100%)** |
| Gated missed targets recovered (`G4-006`, `G4-012`, plus the 24 earlier recoveries) | **26/26** |
| Gated missed targets still missed | **0** |
| Incorrect resolutions of gated targets | **0** |

`P4-204` and `P4-209` remain correctly withheld: their source references print no identifier. The 54 previously `gated_correct` samples remain gated except for the one semantically justified earlier recovery; no formerly gated correct target was newly published by this phase. The 52-edge baseline remained 46/46 equivalent with 0 regressions:
[2026-12-27-graph-precision-phase7-baseline-comparison.json](./2026-12-27-graph-precision-phase7-baseline-comparison.json).

## Snapshot accounting

Full evidence is in [2026-12-27-graph-precision-phase7-snapshot-deltas.json](./2026-12-27-graph-precision-phase7-snapshot-deltas.json).

| Measure | Before | After | Delta |
|---|---:|---:|---:|
| Nodes | 282,805 | 282,972 | +167 (method +167) |
| Edges | 343,899 | 344,594 | +695 (semantic +530, structural contains +165) |
| Diagnostics | 80,723 | 80,455 | -268 |
| Pending links | 27,773 | 27,692 | -81 |
| Tombstones | 365,671 | 366,529 | +858 |
| Freshness | fresh | fresh | no stale causes |

Semantic edge growth is `calls` +528 (`call-variable-type` +394, `call-variable-return-type` +118, `call-local-qualified` +16) and `references` +2 (declared `.mjs` type references). Structural contains edges grew by 165 for the new callable-property method symbols.

Rule-group accounting (edges / diagnostics / pending, before -> after):

| Rule group | Edges | Diagnostics | Pending |
|---|---|---|---:|
| `ast-parse` | 0 -> 0 | **4 -> 0 (-4)** | 0 -> 0 |
| `call-variable-type` | 2,704 -> 3,098 (+394) | 5,596 -> 5,399 (-197) | 1,772 -> 1,695 (-77) |
| `call-variable-return-type` | 0 -> 118 (+118) | 0 -> 0 | 0 -> 0 |
| `call-local-qualified` | 796 -> 812 (+16) | 600 -> 592 (-8) | 266 -> 263 (-3) |
| `call-member` | 0 -> 0 | 24,223 -> 24,164 (-59) | 8,042 -> 8,038 (-4) |
| `call-symbol` | 858 -> 858 | 3,608 -> 3,608 | 1,284 -> 1,287 (+3) |
| declared `(none)` type references | 23,263 -> 23,265 (+2) | 0 -> 0 | 0 -> 0 |

Status changes: `calls|call-variable-type|.ts` 2,680 -> 3,070 and `.tsx` 24 -> 28, all resolved; `calls|call-local-qualified|.ts` 750 -> 762 and `.tsx` 34 -> 38, all resolved; `calls|call-variable-return-type|.ts` 0 -> 118, all resolved; `references|(none)|.mjs` declared 0 -> 2. Every other status bucket is unchanged; no new unresolved or ambiguous status bucket was created.

## Automated semantic benchmark CI regression
>
> **Phase 8 follow-up (#571):** the captured graph projection and manual refresh described below were
> replaced by a hermetic in-process rebuild from committed source/DocLang corpus documents. See
> [2026-12-27-graph-precision-phase8-hermetic-semantic-regression.md](./2026-12-27-graph-precision-phase8-hermetic-semantic-regression.md).

- `tools/score-graph-semantic-benchmark.mjs` now accepts `--graph <file[.gz]>` (storage-free scoring against a committed graph projection) and `--ci` (exit 1 on any incorrect/changed/missing published target, any still-missed or incorrectly-resolved gated target, or below the 245 retained / 26 fixed floors).
- `tools/build-graph-semantic-regression-fixture.mjs` builds the minimal graph projection needed by the committed labeled set (259 source documents; 25,986 nodes, 24,644 edges, 8,155 pending links) from a rebuilt graph. The committed fixture is `inference/tests/fixtures/graph-semantic-regression.json.gz`, snapshot `snap:8ae9d757f6add49b`.
- `inference/tests/graph-semantic-regression.test.ts` runs the scorer against the committed labeled set and fixture on every inference/CI test run, and verifies that an empty graph fails `--ci`.
- `.github/workflows/ci.yml` adds a `Semantic graph benchmark regression` step on every build, invoking the scorer with `--ci` against the fixture. The refresh command after any unified-graph rebuild is `node tools/build-graph-semantic-regression-fixture.mjs`; the projection keeps the exact source docs and semantic edge/pending evidence needed by all 252+80 samples so the scorer result matches the full graph.

## Repeated-run live evaluation

`tools/run-graph-eval.mjs --repeats <n>` runs the same 24-test held-out recall suite `n` times per invocation. Single-run mode is unchanged; repeated mode preserves the single-run top-level schema for the validator and adds:

- `repeats.count`, `repeats.completed`, `repeats.runs[]` (one record per run with result id/key, digest, probe count and per-arm scores);
- `repeats.overall` and `repeats.perArm[variant]` with `n`, `mean`, `min`, `max`, `range` and population `stdDev` for fidelity, coverage and hallucination.

`tools/validate-graph-eval-evidence.mjs` validates repeat metadata and reports per-arm mean±stdDev in the markdown summary. The same 24-test held-out suite and 24 completion probes were used; single-run mode remains the default.

`node tools/run-graph-eval.mjs --repeats 3` and `node tools/validate-graph-eval-evidence.mjs` both exited 0 on
`snap:8ae9d757f6add49b`. The same 24-test held-out suite was generated each run with 24/24 completion probes;
the test-set digest is `1c6f6a2bd66fb0a6fc7c5a8047c78efae1a56debd6b64bbf9f989a3d29bb0b67`. The run was
recorded as three storage results (`recall-my66zhpl`, `recall-my67gsio`, `recall-my680xwj`).

| Arm / measure | Mean | Min | Max | Range | StdDev |
|---|---:|---:|---:|---:|---:|
| Overall fidelity | 0.233268 | 0.215058 | 0.252844 | 0.037786 | 0.015456 |
| Overall coverage | 0.228741 | 0.202075 | 0.259037 | 0.056962 | 0.023396 |
| Overall hallucination | 0.942898 | 0.932964 | 0.954629 | 0.021665 | 0.008935 |
| `auto` fidelity (12 tests/run) | 0.209159 | 0.194920 | 0.221296 | 0.026376 | 0.010870 |
| `auto` coverage | 0.126421 | 0.126421 | 0.126421 | 0.000000 | 0.000000 |
| `auto` hallucination | 0.980971 | 0.980971 | 0.980971 | 0.000000 | 0.000000 |
| `graph_context` fidelity | 0.257376 | 0.235196 | 0.284393 | 0.049196 | 0.020373 |
| `graph_context` coverage | 0.331062 | 0.277730 | 0.391653 | 0.113923 | 0.046791 |
| `graph_context` hallucination | 0.904826 | 0.884957 | 0.928286 | 0.043329 | 0.017870 |

For comparison, the Phase 6 single run was overall fidelity 0.228803, coverage 0.191536 and hallucination
0.959163; the Phase 5 single run was 0.237133 / 0.281405 / 0.924764. The repeated mean fidelity lies between
those two single runs and each single run falls within or close to the three-run fidelity range; the
single-run coverage swings (0.191536 vs 0.281405) are comparable to the repeated-run spread (range 0.056962,
stdDev 0.023396; `graph_context` coverage range 0.113923). This sample cannot attribute a recall change to
the Phase 7 graph changes; graph quality improved (0.731549 -> 0.733792) and parse errors fell 4 -> 0. Full
comparison, including per-arm deltas and validation fields, is in
[2026-12-27-graph-precision-phase7-recall-comparison.json](./2026-12-27-graph-precision-phase7-recall-comparison.json).

## Verification

- Focused regression suites: `graph-resolution-phase7.test.ts` (5 cases: callable-member receiver return, import-type + overload + parse-recovery, reserved-word interface properties, shell-style JS headers, bash test redirection), `run-graph-eval.test.ts` (10 cases including repeats/spread/validator), `graph-semantic-regression.test.ts` (2 cases including `--ci` failure), `graph-semantic-benchmark.test.ts` (6 cases).
- Backfill: `node cli/dist/bin.js docs backfill-code-structures --apply` selected 832/832 changed/updated code structures with 0 failures across the corpus.
- Graph rebuild: `node cli/dist/bin.js docs graph --rebuild engineer-knowledge-eval fractalsynapse-projects machine-learning` exited 0; snapshot `snap:8ae9d757f6add49b`.
- Semantic benchmark refresh and CI fixture generation: scorer and fixture builder exited 0.
- Live evidence: `node tools/run-graph-eval.mjs --repeats 3` exited 0 and wrote the graph-quality and repeated recall evidence; `node tools/validate-graph-eval-evidence.mjs` exited 0 (3/3 repeats, per-arm mean±stdDev verified).
- Build: `pnpm build` exited 0; docs build produced 35 pages, 4,004 valid internal links and regenerated context packs.
- Package suites: shared 29 passed + 1 skipped / 341 passed + 9 skipped; extensions 2 / 8 passed; knowledge-parsers 3 / 18 passed; inference 85 / 568 passed; CLI 54 / 586 passed + 1 skipped; training 68 passed + 1 skipped / 617 passed + 1 skipped. All package suites exited 0.

## Limitations

- The CI fixture is a captured projection of the rebuild (not the live corpus); it is refreshed with `tools/build-graph-semantic-regression-fixture.mjs` after each unified-graph rebuild. The resolver defect classes are additionally exercised by committed unit fixtures that rebuild the graph from source in CI.
- Array built-ins and other external library members remain unresolved and gated; the resolver does not invent targets.
- `P4-204`/`P4-209` remain identifier-missing by design; `P4-213` remains URL-equivalent to its audit hint (case/trailing slash).
- Explicit object return annotations are not used to synthesize destructured local variable types; only callable properties inferred from unannotated local function return objects are added.
