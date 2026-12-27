# Graph precision Phase 4: labeled benchmark, return-type and module-member resolution

- **Issue:** #563
- **Branch:** `feat/graph-precision-member-return-563`
- **Before:** `snap:8bb188b642388a24` (270,831 nodes, 326,297 edges, 82,379 diagnostics, 28,623 pending links; freshness fresh)
- **After:** `snap:2a7ff7997eaf8d1c` (270,845 nodes, 326,325 edges, 82,386 diagnostics, 28,620 pending links; freshness fresh)
- **Published semantic edges:** 0 unresolved and 0 ambiguous (48,975 resolved, 7,180 external, 20,091 declared structural references)
- **Graph quality (engineer knowledge):** score `0.7219994457519522` (was `0.7219891846499952`); 1,280 documents, 14,545 resolved links, 28,600 pending links (was 28,603), 1,790 ambiguous links (unchanged)
- **Live recall:** `recall-my5frikk`, 24/24 completion probes, test-set digest `62fd97f22c99f6b821bb4156f0ed8da15e074e2402d5cc26f112704e6d5bbb3d`
- **Backfill:** 832/832 `fractalsynapse-projects` code structures updated, 0 failures; `engineer-knowledge-eval` and `machine-learning` had no code documents to backfill; parser identity `code-ast@2.1.0`

The code backfill was required because the extractor now persists return types, typed Python parameters,
Rust members/fields and receiver-chain links. Dry-run reported 832 changed documents, apply updated all
832, and the unified graph was rebuilt from the resulting structures rather than reusing old adapter facts.

## Labeled precision/recall benchmark

The benchmark is [2026-12-27-graph-precision-phase4-labeled-edges.json](./2026-12-27-graph-precision-phase4-labeled-edges.json)
and is reproducible from the live graph with `node tools/build-graph-precision-benchmark.mjs`.
It samples **published semantic edges** with `resolved` or `external` resolution across imports, calls,
type references, extends/implements, citations and equation references, stratified by relation type and
source language. Declared `contains`/`asset` edges and duplicate document projections of a symbol edge
are excluded; unresolved/ambiguous links are recorded separately as gated samples.

| Relation | Population | Sampled | Correct | Incorrect |
|---|---:|---:|---:|---:|
| imports | 7,270 | 44 | 44 | 0 |
| calls | 17,135 | 64 | 64 | 0 |
| type references | 4,175 | 44 | 44 | 0 |
| extends | 14 | 14 | 14 | 0 |
| implements | 59 | 22 | 22 | 0 |
| citations | 4,841 | 40 | 40 | 0 |
| equation references | 1,040 | 24 | 24 | 0 |
| **Total** | **34,534** | **252** | **252** | **0** |

Sampling is deterministic: edges are ordered by relation, language, then `sha256(seed|relation|edge.id)`;
quotas are allocated across non-empty language strata with at least one sample per stratum where the
quota allows. The artifact records seed, quotas, relation/language mappings, label basis and target
granularity. The 252 published samples span 12 relation×language cells (TypeScript, JavaScript, Python,
Bash and PDF/DocLang); the live corpus contains no Elixir or Rust code, so those languages are covered
by the committed hermetic fixtures.

The publication label oracle is structural: target existence and expected kind/title, canonical
`npm:`/`python:`/`arxiv:`/`doi:`/`url:` externals, known import rules, and matching formula labels.
On the pre-change `8bb188b642388a24` snapshot all 252 sampled published edges passed the oracle. That
is consistent with the earlier phases: the Phase 0 incorrect examples were already gated or corrected
in `snap:d72124492d8b9b25`, so the published sample has no structurally wrong edges to target. The
80 deterministic gated samples (20 each for calls, type references, imports and other links) and the
current rule-group diagnostics therefore guided this phase. The highest-volume gated groups remain
external/untyped receiver cases (`call-member`, `call-qualified-binding`, `call-import-binding`,
`call-variable-type`, `call-symbol`, `type-symbol`); the scope of this phase was the requested internal
resolution paths, and the remaining cases stay on the existing diagnostic and pending-link path.

**Labels are structural, not human semantic review.** A target with the right name/kind can still be
semantically wrong. The benchmark measures published-edge precision; the gated samples track recall
pressure separately. The sample is committed so a later phase can rescore the same 252 labeled edges
against another snapshot.

> **Phase 5 semantic follow-up (#565):** an independent review of these same 252 published and 80 gated
> samples confirmed 245/252 published edges semantically correct and found 7 citation-target errors; it
> also identified 26 gated links that had an existing semantic target. The audited labels, correction
> notes and post-fix rescore are in
> [2026-12-27-graph-precision-phase5-semantic-precision-audit.md](./2026-12-27-graph-precision-phase5-semantic-precision-audit.md)
> and [2026-12-27-graph-precision-phase5-semantic-labeled-edges.json](./2026-12-27-graph-precision-phase5-semantic-labeled-edges.json).

## Resolution changes

- **Return-type inference for call chains.** TypeScript/JavaScript functions and methods, Python
  functions/methods and Rust functions persist declared return types; typed Python parameters and
  scoped variables add receiver types. `makeClient().run()` resolves through the function return type
  (`call-return-type`), and `client.getService().run()` through the intermediate member return type
  (`call-member-return`). Constructors yield an instance of the class/struct. A call with a known
  receiver path but no usable return type stays unresolved instead of falling back to a global name.
- **Imported namespace and re-exported member chains.** Namespace imports (`import * as ns`) and
  namespace re-exports (`export * as ns from`) resolve through their target module before member
  lookup; named re-exports carry function/class return types into chains. Namespace import/export
  targets no longer emit spurious `imported_symbol_not_found` diagnostics.
- **Python/Elixir/Rust module members.** Qualified module paths (`pkg.mod.fn`, `Foo.Bar.run`,
  `crate::b::Client::new`) resolve by the longest existing module prefix and then through that
  module's member symbols (`call-module-member`). Python typed receivers and imported module members,
  Elixir aliases/fully qualified module calls, and Rust associated functions (`Self` methods,
  static/instance members and struct fields) are covered by hermetic fixtures.
- **Gating and externals.** Missing members, unresolved receiver/return types, ambiguous inherited or
  exported members and unknown module prefixes emit the existing diagnostics and remain pending; no
  unresolved/ambiguous semantic edge is published. Canonical external identities are unchanged.
- **Operational fix.** `saip docs backfill-structure` and `backfill-code-structures` now honor the
  docs command's parsed `--apply` flag as well as the provider-local flag, so the documented backfill
  command commits instead of silently staying in dry-run.

## Snapshot accounting

Full evidence is in [2026-12-27-graph-precision-phase4-snapshot-deltas.json](./2026-12-27-graph-precision-phase4-snapshot-deltas.json).
Nodes, edges, diagnostics and pending links changed as follows (before → after → delta):

| Measure | Before | After | Delta |
|---|---:|---:|---:|
| Nodes | 270,831 | 270,845 | +14 (all `reference` nodes for chained receiver links) |
| Edges | 326,297 | 326,325 | +14 (all `calls`) |
| Diagnostics | 82,379 | 82,386 | +7 |
| Pending links | 28,623 | 28,620 | -3 |
| Tombstones | 360,194 | 361,790 | +1,596 |
| Freshness | fresh | fresh | no stale causes |

Published semantic edge resolutions by rule group (edges/diagnostics/pending links, before → after):

| Rule group | Edges | Diagnostics | Pending |
|---|---|---|---:|
| `call-member` | 0 → 0 | 24,672 → 24,247 (-425) | 8,134 → 8,049 (-85) |
| `call-qualified-binding` | 114 → 106 (-8) | 12,858 → 13,135 (+277) | 2,419 → 2,443 (+24) |
| `call-import-binding` | 11,490 → 11,490 | 13,050 → 13,050 | 2,136 → 2,136 |
| `call-variable-type` | 2,466 → 2,466 | 5,629 → 5,705 (+76) | 1,778 → 1,801 (+23) |
| `call-local-qualified` | 794 → 794 | 534 → 593 (+59) | 231 → 262 (+31) |
| `call-return-type` | 0 → 8 (+8) | 0 → 19 (+19) | 0 → 1 (+1) |
| `call-member-return` | 0 → 6 (+6) | 0 → 3 (+3) | 0 → 2 (+2) |
| `call-module-member` | 0 → 8 (+8) | 0 → 2 (+2) | 0 → 1 (+1) |
| `type-symbol` | 38 → 38 | 3,509 → 3,509 | 1,291 → 1,291 |
| `type-import-binding` | 4,180 → 4,180 | 182 → 182 | 93 → 93 |

All 8 `call-module-member` edges are Python module-member calls that were previously recorded as
`call-qualified-binding`; the new `call-return-type` (8) and `call-member-return` (6) edges are the
net +14 published calls. The diagnostics/pending movements in the other call groups are primarily
reclassification from `call-member` to a more specific receiver rule when a chained receiver path is
now extracted: total pending links fell by 3 and no new unresolved/ambiguous semantic edge was
published. The tombstone increase comes from the parser-identity refresh and is expected.

## Baseline and benchmark rescores

The committed 52-edge Phase 0 baseline was rescored without resampling:

- 45 correct samples retained, 1 corrected-resolved (`P0-038`, workspace package),
  6 corrected-gated (the prior builtin/global-fallback errors stay gated), 0 regressions,
  0 incorrect published, 0 missing.
- Equivalent published precision: **46/46 (100%)**, up from the original 45/52 (86.5%) precision
  measurement. Evidence: [2026-12-27-graph-precision-phase4-baseline-comparison.json](./2026-12-27-graph-precision-phase4-baseline-comparison.json).

The new 252-edge benchmark was rescored against the rebuilt snapshot:
252 correct retained, 0 corrected, 0 regressed, 0 missing. Evidence:
[2026-12-27-graph-precision-phase4-benchmark-rescore.json](./2026-12-27-graph-precision-phase4-benchmark-rescore.json).

Matching for the old baseline accepts equivalent published edges after canonical external ids, parser
node ids and document-level import projections changed across phases; the method is recorded in the
comparison artifact.

## Live evaluation and recall

`tools/run-graph-eval.mjs` and `tools/validate-graph-eval-evidence.mjs` both exited 0 on
`snap:2a7ff7997eaf8d1c`. Graph quality used the same engineer knowledge collections (1,280 documents;
14,545 resolved links) and ranked gated cases by rule. The held-out suite has the **same 24 tests**:
IDs, expected outputs and prompts with the graph-snapshot header removed are byte-identical to the
previous `recall-my55lhtx` run. The raw test-set digest changes only because graph-context prompts embed
the new snapshot digest.

| Run | Result | Fidelity | Coverage | Hallucination |
|---|---|---:|---:|---:|
| Current overall | `recall-my5frikk` | 0.23976 | 0.22936 | 0.93972 |
| Previous overall (#561) | `recall-my55lhtx` | 0.22826 | 0.24083 | 0.93771 |
| Current `auto` | 12 probes | 0.21756 | 0.12642 | 0.98097 |
| Current `graph_context` | 12 probes | **0.26196** | 0.33230 | 0.89848 |

The current `graph_context` fidelity improved by +0.0200 over the previous run while coverage fell
by 0.0229 and hallucination rose by 0.0040; the full run’s fidelity rose by +0.0115. The pre-compaction
reference (`recall-my4x1ci7`) remains higher on coverage and lower on hallucination in this generation;
generation variance is visible and these small deltas should not be read as a monotonic trend. Details
and deltas are in
[2026-12-27-graph-precision-phase4-recall-comparison.json](./2026-12-27-graph-precision-phase4-recall-comparison.json).

## Verification

- Build: `pnpm build` exit 0; docs build produced 35 pages, 3,998 validated internal links, and regenerated context packs.
- Package suites (`pnpm test`, exit 0): shared 29 files / 341 passed + 9 skipped; extensions 2 files / 8 passed; knowledge-parsers 3 files / 18 passed; inference 79 files / 544 passed; CLI 54 files / 586 passed + 1 skipped; training 68 files / 617 passed + 1 skipped. The training log's intentional unmeasured profile (`engineer@v2`) remains a fixture warning, not a failure.
- Documentation build/links: `pnpm build` included the docs site; 3,998 internal links valid.
- Inference focused tests: `unified-graph-return-type-resolution.test.ts` (6),
  `graph-precision-benchmark.test.ts` (3), existing member/qualified-resolution suites, and the
  parser-identity regression in `data-collection-sync.test.ts` passed.
- Live evidence: `tools/run-graph-eval.mjs` exit 0 and `tools/validate-graph-eval-evidence.mjs` exit 0.
- The temporary inference/vLLM stack was stopped after the run (`saip sleep` could not rebuild the training image in this environment, so the owned `inference-api` and `vllm` services were stopped directly); Docling remains healthy. The running checkout was not switched to training mode.

## Limitations

- The published benchmark sample was 252/252 structurally correct under this phase's oracle; the
  Phase 5 independent semantic audit found 7 citation-target errors (245/252 correct) and is the
  authority for semantic precision claims. Structural labels remain deterministic and auditable.
- Live code is TypeScript/JavaScript/Python/Bash; Elixir and Rust resolution is verified by hermetic
  fixtures, not live corpus edges. Python covers module members, typed receivers and declared return
  types; Elixir covers module aliases/qualified members but not `@spec`-based return chaining; Rust
  covers associated functions, `Self` returns, static/instance methods and struct fields.
- External package symbols and untyped/unknown receivers remain gated; this phase did not invent
  symbol-level external member resolution. The largest gated groups are therefore still
  `call-member`, `call-qualified-binding`, `call-import-binding` and `call-variable-type`.
- Return-type inference is declaration-driven: missing annotations, dynamic receivers and argument-
  dependent return types stay on the diagnostic/pending-link path.
- The backfill parser-identity bump refreshes all 832 code structures and adds tombstones; this is
  expected and does not publish any unresolved/ambiguous semantic edge.
