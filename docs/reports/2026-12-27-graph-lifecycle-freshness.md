# Graph lifecycle and freshness phase: invalidation, retention and bounded traversal

- **Issue:** #561
- **Branch:** `feat/graph-lifecycle-freshness-561`
- **Stored snapshot:** `snap:8bb188b642388a24` (compact; unchanged content from the #559 run)
- **Freshness state:** `graph/unified/freshness.json` — `status: fresh`, no causes or invalidated edges
- **Graph quality:** score 0.72199 (1,280 documents, 14,545 resolved links, 28,603 pending links, 1,790 ambiguous diagnostics) — unchanged
- **Held-out recall:** `recall-my55lhtx` on the same 24 tests / 6 documents, 24/24 completion probes

The live rebuild rewrote the materialized graph with the new durable freshness state; node, edge,
diagnostic and pending-link counts stayed identical to the compact snapshot. Graph content and the
consumer-expanded graph context were not changed by this phase, so recall variation below is model
generation variance rather than a lifecycle prompt change.

## What changed

### Durable freshness and automatic invalidation

- Added `graph/unified/freshness.json` (`version: 1`) with `status: "fresh" | "stale"`, snapshot
  identity, `checked_at`, `stale_at`, `last_materialized_at`, invalidation causes
  (`collection`/`document`/`parse`/`dependency`), affected collections/documents, and detailed
  `invalidated_edges`.
- Successful materialization marks the graph fresh and clears stale causes. The live graph's state
  is fresh with empty causes and invalidated edges.
- Collection sync/import/layout changes, document uploads/removals, collection reprocessing,
  structure/code backfills, and applied parse jobs write a stale record automatically through the
  existing mutation paths; failed/partial work never silently resets freshness.
- Dependency-aware invalidation classifies resolved `imports`, `calls`, `extends`/`implements`, and
  resolved `type-*`/`*-symbol`/`ts-export`/import/export/call rules. When a changed document or
  collection is supplied, edges whose source or target document is affected are recorded—including
  incoming edges from other documents that depend on the changed provider. Unresolved edges,
  external citations, containment edges and Markdown targets are not dependency-invalidated.
- Consumers refuse stale state instead of serving it:
  - training graph-context loading and graph-quality evaluation raise `graph_stale` with freshness
    causes and invalidated-edge details;
  - graph API reads, graph queries and snapshot reads return HTTP `409 graph_stale` (with
    `X-Graph-Freshness` on successful responses);
  - `GET /v1/data/graph/status` and `saip docs graph` report freshness/`stale` (status never refuses);
  - status/rebuild/prune remain available to diagnose or repair.
  A missing legacy freshness record is treated as unknown and existing dynamic document/hash checks
  still apply.

### Snapshot retention and safe tombstone compaction

- **Policy:** keep the newest `10` snapshots including the current snapshot; compact current-graph
  tombstones retired more than `30` days ago. Malformed tombstone timestamps are kept. Snapshot
  objects are immutable; compaction writes a new content-addressed snapshot and updates the snapshot
  index before any retired object is deleted, never deletes the current snapshot, and never turns a
  stale graph fresh.
- **Command:** `saip docs graph --prune` is dry-run by default. `--apply` commits,
  `--keep-snapshots <n>` and `--tombstone-age-days <n>` adjust the policy.
  `POST /v1/data/graph/prune` accepts the equivalent `{ apply, keepSnapshots, tombstoneAgeDays }`
  body; `saip docs graph --prune --json` emits the report.
- **Live dry-run evidence:** 14 snapshots existed; the default policy keeps 10 and would remove
  `snap:b79b3efa9a6c302e`, `snap:b9436c2258dc03dd`, `snap:ce9c5196f380ca64` and
  `snap:ea129f7b62375b1d`; current `snap:8bb188b642388a24` stays. Tombstones were 360,194, all
  retired today, so the 30-day policy would compact 0. No live snapshots or tombstones were deleted by
  this run.

### Node lookup and bounded traversal

- Graph API:
  - `GET /v1/data/graph/node?id=<id>` (alias `GET /v1/data/graph/nodes/:id`)
  - `GET /v1/data/graph/neighbors?id=<id>` (alias
    `GET /v1/data/graph/nodes/:id/neighbors`)
  - `GET /v1/data/graph/subgraph?start=<id>`
- Options: `direction=both|in|out`, `edgeTypes=<csv>`, neighbor `limit` (default 50, max 500),
  subgraph `depth` (default 2, max 5) and `limit` (default 200, max 1000), plus optional
  `tableProjection=expanded`. Invalid bounds/direction return `400 invalid_graph_query`; missing nodes
  return `404 graph_node_not_found`; stale graphs return `409 graph_stale`.
- CLI: `saip docs graph --node <id>`, `--neighbors <id>`, `--subgraph <id>` with `--direction`,
  `--limit`, `--depth`, `--edge-types` and `--json`.

### Hermetic coverage

- Shared: freshness fresh/stale transitions, cumulative causes, dependency-edge classification and
  invalidation, malformed freshness state, bounded neighbor/subgraph traversal, direction/type/limit
  bounds and truncation.
- Inference: snapshot retention/tombstone compaction dry-run/apply and invalid options; stale API
  refusal and status reporting; node/neighbor/subgraph API validation; upload/delete automatic
  invalidation and dependency-edge capture for resolved imports/calls; live-enough store/API
  assembly through the booted app.
- Training: stale graph refusal for graph context and graph-quality evaluation with freshness and
  invalidated-edge details; fresh state restoration.
- CLI: graph lifecycle/traversal/prune flags registered and documented (flag-parity guard).

## Held-out recall (same 24-test / 6-document set)

`tools/run-graph-eval.mjs` passed and `tools/validate-graph-eval-evidence.mjs` exited 0; latest result
**`recall-my55lhtx`**:

| Run | Snapshot | Overall fidelity / coverage / hallucination | `graph_context` fidelity / coverage / hallucination |
| --- | --- | --- | --- |
| Pre-compaction `recall-my4x1ci7` | `snap:fa6ced24dcf798ad` | 0.23450 / 0.23434 / 0.93493 | 0.25486 / 0.34225 / 0.88890 |
| Compact `recall-my4zulxp` | `snap:d72124492d8b9b25` | 0.22407 / 0.19949 / 0.94278 | 0.23400 / 0.27256 / 0.90459 |
| Consumer-expanded #559 `recall-my52sgp3` | `snap:8bb188b642388a24` | 0.23440 / 0.24090 / 0.90989 | 0.28034 / 0.35537 / 0.83880 |
| Lifecycle `recall-my55lhtx` | `snap:8bb188b642388a24` | 0.22826 / 0.24083 / 0.93771 | 0.24194 / 0.35524 / 0.89444 |

- Latest `graph_context` versus compact `recall-my4zulxp`: **+0.00794 fidelity, +0.08268 coverage,
  −0.01015 hallucination**.
- Latest `graph_context` versus pre-compaction `recall-my4x1ci7`: **−0.01292 fidelity, +0.01299
  coverage, +0.00555 hallucination**. The earlier #559 run on the same snapshot exceeded
  pre-compaction on all three metrics; the differences are generation variance on identical stored
  graph content/prompts, and are reported per run.
- Auto arm: 0.21459 / 0.12642 / 0.98097 in this run; across the #559/current runs auto fidelity
  moved between 0.18846 and 0.21459 with byte-identical auto prompts, confirming model-output
  variance. The latest graph-context arm still improves over auto by +0.02735 fidelity, +0.22882
  coverage and −0.08653 hallucination.
- Full metrics: `docs/reports/2026-12-27-graph-lifecycle-recall-comparison.json`.

## Verification

- Root build and docs build passed (3,995 valid links after the lifecycle docs update).
- Inference **77 files / 535 tests**; training **68 files / 617 passed + 1 skipped**; shared **29 files
  / 341 passed + 9 skipped**; CLI **54 files / 586 passed + 1 skipped** (GPU probe unavailable,
  CI-equivalent); extensions **2 files / 8 tests**.
- Live rebuild, graph-quality evaluation, `tools/run-graph-eval.mjs` and
  `tools/validate-graph-eval-evidence.mjs` passed on `snap:8bb188b642388a24` with fresh state.
- Repository-vocabulary guard, hosted build/test checks and PR evidence are recorded on the follow-up PR.

## Limitations

- Freshness is durable and hook-driven; a mutation path that bypasses the collection/document/parse
  writers would not invalidate it until an explicit rebuild or freshness check.
- Missing legacy freshness records are unknown rather than retroactively stale; consumers still use
  dynamic manifest/hash checks, and materialization writes the new record.
- The top-level `stale` flag in status is `false` for missing freshness state with a graph; inspect
  `freshness` to distinguish fresh from unknown.
- Snapshot retention/tombstone compaction is policy-enforced by `--prune`/`POST .../prune`, not
  applied implicitly by rebuilding; recent tombstones remain until they age out or an operator sets a
  shorter age.
- Traversal is deliberately bounded (max depth 5, max nodes 1000, max neighbors 500) and returns
  `truncated` when a bound prevents further exploration.
