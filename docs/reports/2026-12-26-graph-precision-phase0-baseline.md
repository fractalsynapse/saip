# Graph precision baseline — Phase 0 pre-change

- **Issue:** #545
- **Snapshot:** `snap:770255b32c005c49` (generated `2026-12-26T05:57:16.527Z`)
- **Captured:** `2026-12-26T08:32:59Z`
- **Scope:** published semantic edges that survive Phase 0 — `imports`, `calls`, `references`, `extends`, `implements` with resolution `resolved` or `external`. Declared structural/occurrence edges (`contains`, `asset`, and adapter-declared document/container→reference links) are excluded; edges with unresolved/ambiguous targets were never part of the pre-change semantic population used here.
- **Labeled set:** [2026-12-26-graph-precision-phase0-labeled-edges.json](./2026-12-26-graph-precision-phase0-labeled-edges.json)

## Method

Population: **59,570** published semantic edges in the pre-change snapshot.

Sampling is stratified by **relation type × source language**. Within each non-empty stratum, edges are ordered by `sha256(edge.id)` and the first `min(5, population)` are taken. `imports|python` has only two members, so both were sampled. Source language comes from the referring document's extension.

Each sampled edge was reviewed against the stored source (manifest `source_key`/`processed_key`) and target document metadata. `correct` means the target node identifies the referenced definition, defining document, or external package/URL at the recorded target granularity. Document-level targets are recorded separately because they resolve to the containing file rather than a specific symbol.

**Limitations:** n=52, five samples per stratum (two of two for `imports|python`). These are indicative precision estimates, not population-grade measurements. Wilson 95% intervals are included for context. The baseline measures precision of the **surviving** published edges, not recall lost by gating unresolved/ambiguous links.

## Overall measurement

| Sample | Correct | Incorrect | Precision | Wilson 95% CI |
|---:|---:|---:|---:|---:|
| 52 | 45 | 7 | **86.5%** | 74.7%–93.3% |

## By relation × language

| Stratum | Population | Sample | Correct | Incorrect | Precision |
|---|---:|---:|---:|---:|---:|
| calls / bash | 280 | 5 | 5 | 0 | 100.0% |
| calls / javascript | 988 | 5 | 2 | 3 | 40.0% |
| calls / python | 150 | 5 | 2 | 3 | 40.0% |
| calls / typescript | 40,414 | 5 | 5 | 0 | 100.0% |
| extends / typescript | 26 | 5 | 5 | 0 | 100.0% |
| implements / typescript | 78 | 5 | 5 | 0 | 100.0% |
| imports / javascript | 243 | 5 | 5 | 0 | 100.0% |
| imports / python | 2 | 2 | 2 | 0 | 100.0% |
| imports / typescript | 9,815 | 5 | 4 | 1 | 80.0% |
| references / markdown | 224 | 5 | 5 | 0 | 100.0% |
| references / typescript | 7,350 | 5 | 5 | 0 | 100.0% |

## By relation

| Relation | Population | Sample | Correct | Incorrect | Precision |
|---|---:|---:|---:|---:|---:|
| calls | 41,832 | 20 | 14 | 6 | 70.0% |
| extends | 26 | 5 | 5 | 0 | 100.0% |
| implements | 78 | 5 | 5 | 0 | 100.0% |
| imports | 10,060 | 12 | 11 | 1 | 91.7% |
| references | 7,574 | 10 | 10 | 0 | 100.0% |

## By language

| Language | Population | Sample | Correct | Incorrect | Precision |
|---|---:|---:|---:|---:|---:|
| bash | 280 | 5 | 5 | 0 | 100.0% |
| javascript | 1,231 | 10 | 7 | 3 | 70.0% |
| markdown | 224 | 5 | 5 | 0 | 100.0% |
| python | 152 | 7 | 4 | 3 | 57.1% |
| typescript | 57,683 | 25 | 24 | 1 | 96.0% |

## By target granularity

| Granularity | Population | Sample | Correct | Incorrect | Precision |
|---|---:|---:|---:|---:|---:|
| document | 27,364 | 24 | 20 | 4 | 83.3% |
| external | 4,758 | 9 | 8 | 1 | 88.9% |
| symbol | 27,448 | 19 | 17 | 2 | 89.5% |

Correct document-level targets are real but coarse: they identify the file containing the definition without a symbol node. The baseline reports them separately so the next phases can track symbol-level precision without conflating it with document-level correctness.

## Incorrect targets

| Sample | Stratum | Rule | Why it is wrong |
|---|---|---|---|
| P0-006 | calls / javascript | call-symbol | `Array.prototype.map` resolved by global name to an unrelated document (`secrets-store.ts`). |
| P0-007 | calls / javascript | call-symbol | `process.argv.find` built-in array method resolved to an unrelated test document. |
| P0-008 | calls / javascript | call-symbol | `.map` on a chapters array resolved to an unrelated function named `map`. |
| P0-012 | calls / python | call-symbol | External library method `self.accelerator.gather_for_metrics` resolved to a test helper method in `test_saip_kto.py`. |
| P0-013 | calls / python | call-symbol | Built-in `str.split` resolved to a TypeScript test-support document. |
| P0-015 | calls / python | call-symbol | Same external library method as P0-012 resolved to the wrong test file. |
| P0-038 | imports / typescript | external-ts-package | `@saip/shared` is an internal workspace package (`shared/package.json`), not an external package. |

Error categories (overlapping): **built-in method resolved to corpus symbol** (4 samples), **cross-language name collision** (3), **internal workspace package marked external** (1).

## What this baseline says

- TypeScript published edges looked strong in this sample: 24/25 correct (96%), with one failure caused by the internal `@saip/shared` workspace package being treated as external.
- JavaScript and Python calls were the weak cells (2/5 correct each). The failures are exactly the name-based `call-symbol` fallback: built-in methods and external library methods found unrelated corpus symbols by name.
- Every non-call relation and Markdown link was correct in this sample, but cells of five carry wide uncertainty.
- 20/24 correct document-level targets are coarse rather than symbol-level; symbol-level precision (17/19) is already higher but the counts are small.

## Prior evaluation evidence caveat

The checked-in live recall evidence (`var/docling-smoke/live-recall-eval.json`) is for an older snapshot, `snap:ce9c5196f380ca64`, and evaluated only **4 tests over 2 held-out documents**. It is not evidence for `snap:770255b32c005c49` and is too small to validate this change. The graph-quality evidence is similarly stale. A fresh evaluation on the post-Phase-0 snapshot and a larger held-out set is required before drawing conclusions about downstream recall.

## Related

- Phase 0 implementation and post-change accounting: [2026-12-26-graph-precision-phase0-rollout.md](./2026-12-26-graph-precision-phase0-rollout.md)
- Schema and graph contract: [Knowledge Graph](/saip/reference/knowledge-graph/)
