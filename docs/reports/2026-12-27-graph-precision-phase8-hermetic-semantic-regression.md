# Graph precision Phase 8: hermetic semantic-benchmark rebuild and regression meta-test

- **Issue:** #571
- **Branch:** `feat/hermetic-semantic-rebuild-571`
- **CI correctness path:** committed source/DocLang corpus -> in-process tree-sitter/DocLang adapters -> current resolver -> unified graph -> committed semantic labeled set rescore -> invariant gate
- **Committed corpus:** [graph-semantic-regression-corpus.json.gz](../../inference/tests/fixtures/graph-semantic-regression-corpus.json.gz)
  - 924 documents: 832 code files (750 `.ts`, 10 `.mts`, 5 `.tsx`, 4 `.js`, 3 `.cjs`, 34 `.mjs`, 20 `.sh`, 6 `.py`), 25 package/tsconfig config files, and 67 DocLang XML documents.
  - Covers every labeled source document (259) and every labeled target/reference document; 22,497,967 bytes uncompressed, 5,428,106 bytes gzip.
- **Hermetic rebuilt graph:** `snap:17bff4963a5ecc05`; 147,301 nodes, 200,675 edges, 20,356 pending links, 69,042 diagnostics, 56,019 published resolved/external edges.
- **Semantic result:** 245 correct retained, 0 incorrect retained, 5 retargeted, 2 correctly withheld identifier-missing, 250/250 currently published sampled edges correct; 26/26 gated missed targets recovered, 0 still missed, 0 incorrect resolutions; `now_resolved_ids` = `['G4-041']`.
- **Invariants:** 259 labeled source documents present (0 missing); 0 unresolved/ambiguous published edges; external schemes emitted: `arxiv:` 500, `doi:` 883, `npm:` 60, `url:` 303. `python:` is part of the canonical external scheme predicate and is exercised by `isCanonicalExternalIdentity('python:requests')`; this corpus emits no Python external edge because unresolved Python imports stay gated rather than being published.

## What changed

- **Replaced the captured graph projection with committed source inputs.** The old `inference/tests/fixtures/graph-semantic-regression.json.gz` captured graph snapshot and `tools/build-graph-semantic-regression-fixture.mjs` were removed from the CI correctness path. `tools/build-graph-semantic-regression-corpus.mjs` now only refreshes the committed representative source and DocLang corpus when inputs change.
- **In-process rebuild at test time.** `tools/lib/hermetic-semantic-regression.mjs` builds a `MemoryStorage` corpus, runs the current tree-sitter adapters through `extractDocumentGraph` for code documents, loads DocLang XML through the current DocLang adapter in `materializeUnifiedKnowledgeGraph`, and runs the current resolver. No live storage, captured graph, or manual refresh is consulted.
- **Full CI invariant gate.** `checkSemanticRegression` rescores the committed labeled set with the extracted pure scorer and fails with explicit codes on:
  - `published_incorrect_target`, `published_changed_target`, `published_missing_target`, `published_newly_published_target`, `published_withheld_target_changed` and `published_precision_regressed`;
  - `gated_target_regressed`, `gated_incorrect_resolution`, `gated_newly_published_target` and `gated_target_disposition_changed`;
  - `labeled_source_document_missing` (corpus or graph projection);
  - `unresolved_or_ambiguous_published_edge` and `invalid_published_edge_resolution`;
  - `noncanonical_external_identity` (all emitted external nodes/edges must use `npm:`, `python:`, `arxiv:`, `doi:` or `url:`).
- **CI entry point.** `.github/workflows/ci.yml` now runs `node tools/run-hermetic-semantic-regression.mjs --out /tmp/semantic-rescore.json` as `Semantic graph benchmark regression (hermetic rebuild)`. The scorer CLI keeps `--graph`/`--ci` for diagnostic scoring of an existing graph, but it is not the CI correctness source.
- **Meta-test.** `inference/tests/graph-semantic-regression.test.ts` rebuilds the corpus graph once, then injects deliberate resolver regressions into cloned graphs and proves the CI invariant gate rejects them:
  - retargeting the recovered gated `DomainLike.table` call to a wrong `table` method produces `gated_incorrect_resolution`;
  - retargeting a published call to a different workspace function produces `published_changed_target`;
  - removing a labeled source document, adding an unresolved published edge, and replacing an external identity with a noncanonical `https:` identity produce `labeled_source_document_missing`, `unresolved_or_ambiguous_published_edge` and `noncanonical_external_identity`.
- **Documentation.** Knowledge-graph reference, root/inference changelogs and the Phase 7 report's CI note were updated; the Phase 4/5/6/7 historical evidence remains unchanged.

## Verification

- Hermetic regression file: 3 tests passed (one corpus rebuild plus two deliberate-regression/meta-invariant tests); the corpus graph rebuild takes about 30s in-process and the whole file about 35s.
- Hermetic CI runner: `node tools/run-hermetic-semantic-regression.mjs` exited 0 and printed `semantic_regression: ok (hermetic rebuild, 0 incorrect published, 0 missed targets, 0 incorrect resolutions)`.
- Build: `pnpm build` exited 0; docs build produced 35 pages, 4,004 valid internal links and regenerated context packs.
- Package suites: shared 29 passed + 1 skipped / 341 passed + 9 skipped; extensions 2 / 8 passed; knowledge-parsers 3 / 18 passed; inference 85 / 569 passed; CLI 54 / 586 passed + 1 skipped; training 68 passed + 1 skipped / 617 passed + 1 skipped. All package suites exited 0.

## Limitations

- The committed corpus is representative of the labeled benchmark population (all code/config documents in the indexed corpus plus the 67 labeled DocLang documents), not the entire live 1,301-document corpus. A future labeled sample whose source is not in the committed corpus fails loudly with `labeled_source_document_missing` rather than silently passing.
- Python external identities are canonicalized by the shared identity rule but no Python external edge is published in this corpus because unresolved Python imports remain gated; the predicate still accepts `python:` and the meta-test covers noncanonical rejection.
- The rebuilt hermetic graph's snapshot id is deterministic for the committed corpus/adapters (`snap:17bff4963a5ecc05` at this revision); it is not expected to equal the live full-corpus snapshot.
