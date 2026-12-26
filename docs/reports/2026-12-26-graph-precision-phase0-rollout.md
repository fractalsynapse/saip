# Graph precision Phase 0 rollout

- **Issue:** #545
- **Before:** `snap:770255b32c005c49` (321,344 nodes, 378,071 edges, 66,128 external placeholder nodes)
- **After:** `snap:142845c00d55a96e` (255,363 nodes, 316,701 edges, 147 canonical external nodes)
- **Command:** `saip docs graph --rebuild machine-learning fractalsynapse-projects engineer-knowledge-eval --json`
- **Precision baseline:** [2026-12-26-graph-precision-phase0-baseline.md](./2026-12-26-graph-precision-phase0-baseline.md)

## Edge accounting

| Resolution status | Before | After | Delta |
|---|---:|---:|---:|
| `declared` (structural/occurrence edges: `contains`, `asset`, and adapter-declared document→reference links) | 257,131 | 257,131 | 0 |
| `resolved` | 54,812 | 54,812 | 0 |
| `external` | 4,758 | 4,758 | 0 |
| `unresolved` | 54,955 | 0 | −54,955 |
| `ambiguous` | 6,415 | 0 | −6,415 |
| **Total** | **378,071** | **316,701** | **−61,370** |

Published semantic edges remain **59,570** (54,812 resolved + 4,758 external). The predicted removal was exactly **61,370** edges, leaving **316,701**.

## Removed edges by rule group

| Relation / rule | Unresolved | Ambiguous | Removed edges |
|---|---:|---:|---:|
| calls / call-symbol | 18,720 | 5,784 | 24,504 |
| calls / call-import-binding | 13,643 | 1 | 13,644 |
| calls / call-qualified-binding | 12,821 | 17 | 12,838 |
| calls / call-variable-type | 4,010 | 57 | 4,067 |
| calls / call-local-qualified | 1,316 | 30 | 1,346 |
| calls / call-local | 0 | 521 | 521 |
| references / type-symbol | 3,501 | 5 | 3,506 |
| references / type-import-binding | 678 | 0 | 678 |
| references / markdown-relative | 115 | 0 | 115 |
| imports / python-package | 75 | 0 | 75 |
| references / type-qualified-binding | 26 | 0 | 26 |
| implements / type-import-binding | 20 | 0 | 20 |
| references / markdown-link | 10 | 0 | 10 |
| imports / ts-relative | 8 | 0 | 8 |
| extends / type-import-binding | 5 | 0 | 5 |
| extends / type-symbol | 3 | 0 | 3 |
| extends / type-qualified-binding | 2 | 0 | 2 |
| imports / bash-source | 2 | 0 | 2 |
| **Total** | **54,955** | **6,415** | **61,370** |

The two largest groups are name-based `call-symbol` lookups (24,504) and imported/qualified call bindings that could not find a target symbol (13,644 + 12,838 = 26,482).

## Canonical external identities

- Before: **66,128** `external:<hash>` placeholder nodes, because unresolved/ambiguous links each created an external node.
- After: **147** external nodes — **70** `npm:` and **77** `url:` (no `npm:` node is an `external:<hash>` placeholder).
- Existing external edges remain published: **4,758**, now targeting canonical external identities.
- The 65,981 removed nodes are external placeholders; node count moved from 321,344 to 255,363.
- `npm:` covers TypeScript/JavaScript package imports (including Node builtin specifiers). `python:` and `cargo:` are supported by the canonicalizer for future external outcomes; Phase 0 does not reclassify currently unresolved Python imports.

## Diagnostics and pending-link retention

The old and new graphs both report **61,718 diagnostics**, but the meaning changed: **61,370** gated link diagnostics now carry `resolution` explicitly (54,955 unresolved + 6,415 ambiguous), with **all 61,370** carrying `source_node`, `char_range` and `rule`. All **6,415 ambiguous** diagnostics carry `candidates`. The remaining 348 diagnostics are 335 missing imported symbols and 13 AST syntax errors. The CLI/status quality field `unresolved_links` reports 55,290 because it also counts those 335 missing-import diagnostics; the gated unresolved edge count is 54,955.

`pending_links` remains **16,825** unique pending entries. Every one carries `source_node`, `source_link.char_range`, `rule` and `resolution`; **2,064** unique pending entries carry candidate lists (candidate lists are always retained on the full diagnostic set, where repeated occurrences can share one pending key).

The gated evidence is therefore queryable without edges:

```json
{
  "code": "call_target_not_found",
  "resolution": "unresolved",
  "source_node": "node:doc-…:call-…",
  "char_range": [1234, 1257],
  "rule": "call-symbol",
  "link": { "kind": "call", "target": "missing", "char_range": [1234, 1257] }
}
```

Pending links are derived from these diagnostics and can be re-promoted when a target arrives; external canonical edges are not treated as successful re-resolutions during pending-link matching.

## What this does and does not change

Phase 0 removes unresolved/ambiguous **edges**; it does not improve the precision of edges that were already published as `resolved`. The pre-change baseline population is exactly the surviving semantic population (59,570): **45/52 correct (86.5%)** in the labeled sample. The six incorrect resolved call targets in the baseline (built-in methods resolved by name, plus the cross-language test-helper collisions) remain Phase 1 work, as does the internal `@saip/shared` workspace import misclassified as external. The next phases are the module/export index (including tsconfig aliases and re-exports) and type-aware member resolution.

## Evaluation caveat

The checked-in live recall evidence is for an older snapshot, `snap:ce9c5196f380ca64`, and evaluated only **4 tests over 2 held-out documents**. It is not evidence for `snap:142845c00d55a96e` or for this change. Graph-quality and recall evidence must be regenerated on the new snapshot with a larger held-out set.

## Verification

- Root build passed (`pnpm -r build`).
- Inference: 73 files / 513 tests passed.
- Training: 67 files / 613 passed + 1 skipped.
- CLI: 54 files / 586 passed + 1 skipped.
- Shared: 25 files / 332 passed + 9 skipped.
- Documentation: 3,983 internal links valid.
- Live rebuild completed with exit 0; snapshot `snap:142845c00d55a96e`; previous snapshot `snap:770255b32c005c49` remains immutable.
