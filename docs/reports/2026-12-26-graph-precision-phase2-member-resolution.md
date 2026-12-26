# Graph precision Phase 2: type-aware member resolution rollout

- **Issue:** #549
- **Branch:** `feat/graph-phase2-member-resolution-549`
- **Before:** `snap:459922dbef3ba0f7` (251,977 nodes, 311,995 edges, 142 external nodes)
- **After:** `snap:b5919ef6cbe1e092` (252,770 nodes, 304,803 edges, 142 external nodes)
- **Previous snapshot:** immutable (`snap:459922dbef3ba0f7`)
- **Baseline snapshot:** `snap:770255b32c005c49`

The rebuild also backfilled code structures: 832 code documents selected, 794 changed, 832 updated, and
0 failures. This persists member facts (classes, interfaces, object values and exported values),
heritage facts (`extends`/`implements`), scoped parameter/local receiver types and the corrected
member-call marker used for receiver expressions without a simple path.

## What changed

- Code structures now persist class/interface/object/value members, static flags, return/value types,
  inheritance facts, scoped annotated parameters and locals, and a member marker for member-access
  calls whose receiver expression is not a simple path.
- The resolver performs type-aware receiver and member-chain resolution for TypeScript/JavaScript/Python
  calls: imported/local value symbols, named and namespace bindings, typed parameters/locals,
  `this`/`self`/`super`, class-valued static receivers, instance receivers, property chains, and
  members inherited through `extends`/`implements`, including re-exported classes/interfaces.
- Member calls with an unknown receiver, missing member, static/instance mismatch, ambiguous inherited
  member or non-path member expression no longer fall back to global `call-symbol` matching. They emit
  `call_target_not_found` or `ambiguous_call_target` with source node, character range, rule and
  candidates, and remain in `pending_links`. Receiverless calls keep local/import-binding/global
  `call-symbol` resolution, excluding class/interface/object member symbols from that fallback.
- Graph context exposes resolved member edges through the existing symbol/rule/resolution edge summary;
  graph quality reports `resolved_member_calls` while preserving gated diagnostics/pending counts.
- The checked-in live evaluation runner now reads sharded unified graphs via
  `readStoredKnowledgeGraph` and falls back to active training collections for the engineer knowledge
  graph-quality report when the historical `engineer-knowledge` collection is absent.

## Snapshot accounting

| Metric | Before | After | Delta |
| --- | ---: | ---: | ---: |
| Nodes | 251,977 | 252,770 | +793 |
| Total edges | 311,995 | 304,803 | −7,192 |
| Declared edges | 253,750 | 254,543 | +793 |
| Resolved semantic edges | 55,906 | 47,921 | −7,985 |
| External edges | 2,339 | 2,339 | 0 |
| Diagnostics | 60,914 | 64,889 | +3,975 |
| Pending links | 16,408 | 17,784 | +1,376 |
| External nodes | 142 | 142 | 0 |

The 793 added nodes/declared contains edges are persisted interface-method, object-value and exported
value symbols; member lookup uses them as real targets. The 7,192 edge reduction is the deliberate
withdrawal of unproven member-call targets that previously fell back to global name matching; no
unresolved/ambiguous semantic edge was published. Canonical external identities are unchanged: 142
nodes (65 `npm:`, 77 `url:`), 2,339 external edges, and no external nodes added or removed.

### Rule-group deltas

| Edge group | Before | After | Delta |
| --- | ---: | ---: | ---: |
| `calls` / `call-symbol` / resolved | 10,946 | 894 | −10,052 |
| `calls` / `call-variable-type` / resolved | 686 | 2,466 | +1,780 |
| `calls` / `call-qualified-binding` / resolved | 8 | 114 | +106 |
| `calls` / `call-local` / resolved | 18,378 | 18,504 | +126 |
| `calls` / `call-local-qualified` / resolved | 790 | 794 | +4 |
| `calls` / `call-member-imported` / resolved | 0 | 8 | +8 |
| `calls` / `call-import-binding` / resolved | 11,482 | 11,490 | +8 |
| `imports` / `ts-relative` / resolved | 4,260 | 4,294 | +34 |
| `imports` / `workspace-package` / resolved | 648 | 649 | +1 |

The `call-variable-type`, `call-qualified-binding`, `call-local-qualified` and `call-member-imported`
groups include the new type-aware receiver/member resolutions and inherited members. The
`call-symbol` reduction is the removal of unproven member-call name matches: receiverless calls remain
on local/import/global resolution, while member calls must now prove a receiver/member target.
`call-local` increases because nested local functions are kept eligible while class/interface/object
member symbols are excluded. The small import increases come from newly resolvable exported const and
interface member targets.

Diagnostic changes include `call_target_not_found` +9,623, `ambiguous_call_target` −5,613 and
`imported_symbol_not_found` −35 (+3,975 total). On the final snapshot **64,876** diagnostics carry an
unresolved/ambiguous resolution (64,092 unresolved, 784 ambiguous), all with source node and
character range; all 784 ambiguous diagnostics retain candidates. All **17,784** pending links carry
`source_node`, character range, rule and resolution.

## Baseline re-score

The committed 52-edge Phase 0 baseline was mapped from its pre-change descriptors onto the Phase 2
graph and diagnostics (artifact:
`docs/reports/2026-12-26-graph-precision-phase2-baseline-comparison.json`):

- **45** previously correct targets retain an equivalent correct edge.
- **1** target is corrected by resolution: P0-038 (`@saip/shared`) remains corrected by Phase 1's
  `workspace-package` fix and is still resolved to the internal module target.
- **6** previously wrong `call-symbol` targets are corrected by gating: P0-006, P0-007, P0-008,
  P0-012, P0-013 and P0-015 no longer publish arbitrary map/find/gather_for_metrics/split targets;
  each has an unresolved diagnostic and pending link. Their rules are `call-member`,
  `call-local-qualified` or `call-member-imported`.
- **0** regressions, **0** missing baseline targets, **0** incorrect published targets.

Equivalent published-target precision is **46/46 (100%)** on targets that remain published. Counting
the six gated wrong targets as correctly handled, **52/52 baseline outcomes are addressed**, up from
**45/52** in the pre-change baseline and **46/52** after Phase 1. P0-014 (`_compute_loss`) remains
resolved through the Python imported-module member path; P0-009 remains a receiverless top-level
function target.

## Fresh held-out recall evaluation

The checked-in live runner evaluated the rebuilt snapshot with the serving stack **`engineer-knowledge@000001`**
and the held-out collection **`engineer-knowledge-eval`**. Two fresh runs completed on
`snap:b5919ef6cbe1e092`; both cover the same **8 tests (4 `auto` + 4 `graph_context`) over 2 held-out
documents** as the stale `snap:ce9c5196f380ca64` evidence, so this is a fresh-snapshot evaluation of the
same small held-out set, not a larger held-out benchmark. Full metrics are retained in
`docs/reports/2026-12-26-graph-precision-phase2-recall-comparison.json`.

| Run | Snapshot | Tests | Mean fidelity | Mean coverage | Mean hallucination |
| --- | --- | ---: | ---: | ---: | ---: |
| Stale `recall-my39flww` | `snap:ce9c5196f380ca64` | 8 (4+4) | 0.24534 | 0.15046 | 0.97439 |
| Fresh `recall-my4qhjgw` | `snap:b5919ef6cbe1e092` | 8 (4+4) | 0.24695 | 0.13204 | 0.95482 |
| Fresh `recall-my4qxh6d` (latest validated) | `snap:b5919ef6cbe1e092` | 8 (4+4) | 0.23037 | 0.16537 | 0.96762 |

| Variant | Stale fidelity | Fresh run 1 | Fresh run 2 |
| --- | ---: | ---: | ---: |
| `auto` (doclang) | 0.23407 | 0.23429 | 0.19495 |
| `graph_context` (doclang) | 0.25661 | 0.25961 | 0.26579 |

The graph-context arm improved in both fresh runs (fidelity +0.0030 and +0.0092 over the stale
0.25661); its coverage shifted (−0.0368 and +0.0298) and hallucination improved in both runs.
The `auto` arm was effectively unchanged in run 1 and lower in run 2, and overall fidelity straddles
the stale value (run 1 +0.0016, run 2 −0.0150). With only four tests per arm and temperature 0.1,
this variance is expected; it does not establish a general recall improvement. Both fresh result
records are in `benchmarks/engineer-knowledge/` and the latest summary is
`var/docling-smoke/live-recall-eval.json`. The test-set digest changed because graph-context prompts
embed the snapshot identity; the underlying test IDs and holdout membership are unchanged.

The evidence validation now passes for the fresh graph-quality and recall artifacts after the runner
and validator fixes (the historical `engineer-knowledge` collection name fallback and sharded graph
read regression).

## Expanded held-out evaluation follow-up (#551)

The original held-out set contained only two documents (8 tests total, 4 per arm). Four genuinely new
DocLang-backed documents were sourced from public Wikipedia articles under **CC BY-SA 4.0**
(`LoRA (machine learning)`, `Mixture of experts`, `Data parallelism`, `Vector database`), converted
to PDF, ingested through the inference gateway into **`engineer-knowledge-eval` only**, and processed
through Docling into DocLang v0.11. Attribution, source URLs, hashes, document ids and ingestion
metadata are in `docs/reports/2026-12-26-heldout-recall-expansion-sources.json`.

- Eval collection members: 2 → 6 (`doc-20261226-024` through `doc-20261226-027` added).
- All four documents are members only of `engineer-knowledge-eval`; `machine-learning` and
  `fractalsynapse-projects` have zero overlap.
- Training scopes exclude all evaluation members, including wide scopes. The engineer knowledge legs
  resolve 309 + 1,327 training document keys with no new document keys; the wide `documents` scope
  resolves 1,636 keys with no evaluation-collection keys. Scope evidence:
  `docs/reports/2026-12-26-heldout-recall-expansion-scope-verification.json`.
- DocLang/ingestion evidence: all four have `processed_by: pdf-docling-processor+docling-markdown-formatter`,
  `canonical_format: doclang`, and a `doclang.dclg.xml` artifact at version 0.11.

### Snapshot accounting vs `snap:b5919ef6cbe1e092`

The expanded snapshot is **`snap:9d6b7e57c7047e7b`**.

| Metric | Before | After | Delta |
| --- | ---: | ---: | ---: |
| Documents | 1,297 | 1,301 | +4 |
| Observations | 1,282 | 1,286 | +4 |
| DocLang observations | 450 | 454 | +4 |
| Nodes | 252,770 | 252,855 | +85 |
| Total edges | 304,803 | 304,884 | +81 |
| Declared edges | 254,543 | 254,624 | +81 |
| Resolved semantic edges | 47,921 | 47,921 | 0 |
| External edges | 2,339 | 2,339 | 0 |
| Diagnostics | 64,889 | 64,889 | 0 |
| Pending links | 17,784 | 17,784 | 0 |
| External nodes | 142 | 142 | 0 |

All 81 added edges are declared `contains` edges for the new DocLang documents/nodes; no rule-group,
resolved/external, diagnostic or pending-link delta occurred. Canonical external identities remain 65
`npm:` and 77 `url:` nodes.

### Expanded recall evaluation

`tools/run-graph-eval.mjs` ran on the expanded six-document set after the graph rebuild and validated
with `tools/validate-graph-eval-evidence.mjs` (exit 0). The new result is **`recall-my4t4s9d`** on
`snap:9d6b7e57c7047e7b`: **24 tests over 6 documents** (12 `auto` + 12 `graph_context`), **24/24**
completion probes.

| Run | Snapshot | Docs/tests | Mean fidelity | Mean coverage | Mean hallucination |
| --- | --- | --- | ---: | ---: | ---: |
| Stale `recall-my39flww` | `snap:ce9c5196f380ca64` | 2 / 8 | 0.24534 | 0.15046 | 0.97439 |
| Fresh `recall-my4qhjgw` | `snap:b5919ef6cbe1e092` | 2 / 8 | 0.24695 | 0.13204 | 0.95482 |
| Fresh `recall-my4qxh6d` | `snap:b5919ef6cbe1e092` | 2 / 8 | 0.23037 | 0.16537 | 0.96762 |
| **Expanded `recall-my4t4s9d`** | **`snap:9d6b7e57c7047e7b`** | **6 / 24** | **0.21724** | **0.21944** | **0.95221** |

| Variant (expanded run) | Fidelity | Coverage | Hallucination |
| --- | ---: | ---: | ---: |
| `auto` (doclang, n=12) | 0.20213 | 0.12642 | 0.98097 |
| `graph_context` (doclang, n=12) | 0.23236 | 0.31247 | 0.92346 |

Within the expanded held-out set, graph context improves fidelity by +0.03023, increases coverage by
+0.18604 and reduces hallucination by 0.05751 versus the `auto` arm. Compared with the earlier
two-document runs, the expanded set's fidelity is lower (0.21724 vs 0.23037–0.24695) while coverage is
higher and hallucination lower; because the test set is larger and different, these cross-set
differences are not an apples-to-apples graph-quality comparison. The graph-quality evaluation held
out `engineer-knowledge-eval` and measured the same 1,280 training documents across both snapshots
(score 0.75522; no training-collection change). Full metrics are in
`docs/reports/2026-12-26-graph-precision-phase2-recall-comparison.json`.

## Permanent scope-isolation guard (#553)

The #551 fix makes `resolveScopes` subtract evaluation-collection memberships, but a one-off
verification cannot keep a future collection, library, strategy or scope change from reintroducing
the leak. The invariant is now executable in two layers:

- **Shared regression (fabricated overlap).** `shared/tests/held-out-scope-invariant.test.ts` builds
  a fixture with evaluation-role knowledge, session and feedback collections; training collections
  deliberately contain the evaluation document; a materialized evaluation knowledge collection is
  deliberately missing a definition; and a `library:` includes both training and evaluation keys.
  Resolving wide `documents`/`sessions`/`feedback`, the library and named training collections must
  return only training keys. This is the wide-selector case that previously leaked.
- **Config-wide verifier.** `tools/verify-training-scope-isolation.mjs` loads the shipped `saip.yaml`
  plus extension definitions, discovers the engineer strategies from the `engineer` profile (and any
  `engineer-*` strategy), and for every strategy resolves each non-evaluation named collection,
  each configured `library:<name>`, all wide `documents`/`sessions`/`feedback` scopes, and any
  strategy-declared `collections`/`data_scopes`. It compares every resolved key against the set
  returned by `resolveEvaluationMemberKeys` and fails on any overlap. Default mode reads deployment
  storage; `--hermetic` builds an in-memory fixture from the same shipped definitions where training
  manifests deliberately include fabricated evaluation members and evaluation-role sessions,
  feedback and an unconfigured manifest are seeded.
- **CI wiring.** `training/tests/training-scope-isolation.test.ts` runs the verifier with
  `--hermetic --json` in the existing **Test training** step, so a new engineer strategy or selector
  in the shipped config is checked without a new workflow. The shared regression runs in the
  existing **Test shared** step.

**Live confirmation on the current deployment** (`node tools/verify-training-scope-isolation.mjs --json`;
3 engineer strategies × 7 selectors = 21 checks, zero leaks, zero resolution errors):

| Selector | Resolved training keys | Evaluation keys |
| --- | ---: | ---: |
| `collection:machine-learning` | 309 | 0 |
| `collection:fractalsynapse-projects` | 1,327 | 0 |
| `collection:engineer-sessions` | 2,320 | 0 |
| `collection:engineer-feedback` | 161 | 0 |
| `documents` | 1,636 | 0 |
| `sessions` | 2,320 | 0 |
| `feedback` | 161 | 0 |

The evaluation-key set contains `engineer-knowledge-eval`'s 6 keys; `engineer-sessions-eval` and
`engineer-feedback-eval` currently resolve no keys (`empty_scope`), and the shipped config declares no
`libraries:` entries. The hermetic fixture adds a fabricated `library:scope-guard-fixture` and
fabricated evaluation-role session/feedback/unconfigured-knowledge collections, resolving **24
checks (3 strategies × 8 selectors)** with zero evaluation keys. Evidence:
`docs/reports/2026-12-26-training-scope-isolation-verification.json`.

### Extending the invariant

- Add a new selector form/prefix to `selectorsForConfig` (configuration-derived) or
  `selectorsForStrategy` (strategy-declared) in `tools/verify-training-scope-isolation.mjs`, update
  `jobFor` if it needs a different job field, and seed representative keys in `buildHermeticFixture`.
- Add an engineer strategy to the `engineer` profile (or name it `engineer-*`); it is discovered from
  the merged definitions, and selectors it declares in `collections`/`data_scopes` are checked
  automatically. Keep any new strategy fixture data seeded so hermetic mode does not return `empty`.
- Add evaluation-role collections by setting `evaluation: true` in their definition or materializing
  a manifest with `evaluation: true`. `resolveEvaluationMemberKeys` discovers both definitions and
  materialized manifests, so no hard-coded collection list needs updating; named collections now also
  subtract manifest-only evaluation memberships.
- Extend `shared/tests/held-out-scope-invariant.test.ts` when a new scope kind or key-selection path
  needs fabricated-overlap coverage.

## Verification

- Root build passed; docs build passed with 3,989 valid links.
- Inference: 75 test files / 523 tests passed.
- Training: 68 files passed (1 skipped), 615 tests passed (1 skipped), including the hermetic scope-isolation guard.
- CLI: 54 files, 586 tests passed (1 skipped) with the GPU probe unavailable (CI-equivalent). On this
  GPU host two pre-existing hardware-profile CLI tests fail when the profile probe resolves; they are
  unrelated to #549/#551/#553.
- Shared: 26 files passed (1 skipped), 333 tests passed (9 skipped), including the fabricated-overlap
  regression for wide `documents`/`sessions`/`feedback` and library scopes.
- Extensions: 2 files, 8 tests passed.
- Live evaluation served `engineer-knowledge@000001`; the two-document runs used 8/8 probes and the expanded
  run used 24/24 probes; the expanded evidence passes `tools/validate-graph-eval-evidence.mjs` (exit 0).
- Scope verifier: live 21/21 strategy-selector checks and hermetic 24/24 fabricated-fixture checks passed with
  zero evaluation-key leaks; evidence is in `docs/reports/2026-12-26-training-scope-isolation-verification.json`.
