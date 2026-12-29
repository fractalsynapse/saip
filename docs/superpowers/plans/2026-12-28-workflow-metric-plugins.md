# Engineer training evidence and workflow metrics architecture plan

## 1. What the evidence shows

### Evidence inspected

- Three Trackio runs (`train-20261228-my71y5cq-t503`, `train-20261228-my75bha0-5scy`, `train-20261228-my7774qk-zyko`): 753 metric rows, 594 system-metric rows, 3 configs, **0 traces, 0 artifacts**.
- Optuna study `saip-engineer-knowledge`: 5 trials; trial 0 and 2 `FAIL`, trials 1, 3, 4 `COMPLETE`.
- Benchmark records, adapter manifests, job records, dataset manifests and knowledge-vector manifests for `engineer-knowledge@000001..000005` and `engineer@000001..000006`.
- Perses dashboards, Prometheus compose/scrape configuration and emitted `saip_*` names.

### Run inventory

| Run / adapter | Data actually seen | Parent | Optuna | Profile-leg result | Gate |
|---|---|---|---|---|---|
| knowledge `v1` (Dec 21) | 19 rows | base | — | 0.25 knowledge in incumbent profile | accepted profile v1 |
| knowledge `v2` | 48,144-row export, `max_steps=500` → first 500 rows consumed; **337/500 had no graph envelope**, 298/500 were plain 1,600-char chunks | base | — | baseline candidate history | — |
| knowledge `v3` | 48,144-row export, same 500 rows | `v2` (explicit pin) | trial 1, lr 1.7829e-5, cw 2 | profile v4: knowledge 0.26269 vs 0.25117, aggregate 0.129986 vs 0.128113 (+0.00187) | **deferred** (margin 0.02) |
| knowledge `v4` | 500-row cursor window, first 7 documents, all graph-prefixed; **69.4% of row text was graph envelope**; 71/500 rows > 8,192 chars | `v1` default | trial 3, lr 2.4006e-5, cw 2 | profile v5: knowledge 0.11714 vs 0.24952; aggregate 0.071635 vs 0.127453 | **deferred** |
| knowledge `v5` | identical 500-row window (JSONL SHA `67a67f98…`), replay 0 | `v1` default | trial 4, lr 1.4102e-5, cw 2 | profile v6: knowledge 0.24971 vs 0.24933; aggregate 0.124844 vs 0.127377 | **deferred** |

Additional facts:

- Behavior adapter `v1` was trained on **4 rows**; preference adapter `v1` on **8 rows**. Current resolved collections contain **2,343 sessions and 155 feedback records**, so the current profile candidate is still scored with stale, tiny behavior/preference adapters (weights 0.35 and 0.25). The two live cursor cycles cancelled the behavior/preference jobs to isolate knowledge training, so candidate profiles v5/v6 used those old adapters.
- Knowledge `v2`/`v3` consumed rows sorted by `created_at` and sampled the oldest exported rows; `v4`/`v5` selected the first 500 chunks in document-id order and trained on 7 documents (new-row coverage 1.04%, replay 0). The two data-selection policies are not comparable.
- Held-out knowledge benchmark: 12 tests over 6 held-out documents disjoint from training. Prompt asks the model to **reproduce word-for-word** a held-out document section from a 60-character prefix. Incumbent scores: fidelity 0.250, coverage 0.106, token overlap 0.026, **hallucination 0.979**. Candidate v4 hallucination 0.824; candidate v6 hallucination 0.944. This benchmark cannot measure learning of the training corpus as currently constructed.
- Behavior/preference benchmark suites produce **1 sample each** (`samples: 1, mean_overlap: …`), despite `sampleSize: 20`, because only two model-review records exist. Profile weights put 60% of the aggregate on these two single observations plus knowledge’s 12 tests.
- Knowledge leaf versions are committed to the index without a leaf gate; only the profile gate compares. `v2`–`v5` are staged leaf versions that are not accepted into the serving profile because the profile gate deferred. No accepted chain beyond `v1` exists.
- Graph context: 1,636 training documents requested, 1,280 covered, **356 missing (21.8%)**; 78,834 unresolved links, 27,672 pending, 1,597 ambiguous; graph used 395,765/459,422 nodes and 74,450/525,850 edges (14.2%). The v4/v5 window used no symbols/imports and no assets. Graph quality precision/recall is not measured.
- Prometheus/Perses were **not running** during the live runs. `.env` had no `SAIP_MONITORING_PROVIDER`; only the dev compose sets it. The host-launched training gateway therefore exposed no Prometheus metrics, and there is no Prometheus TSDB history to analyze. Perses had no live data.
- Current Prometheus coverage is about twenty application metrics: HTTP, chat/session/data counts, Docling conversions, collection sync attempts, review pending/failed/outcomes, learning-job lifecycle/duration/fidelity, and profile runs/decisions/aggregates. There are no metrics for import source progress, parse jobs, graph construction/resolution/quality, chunking, dataset preparation, cursor progression/loss, per-step training, Optuna trials, per-suite/per-test benchmark results, composite compilation, adapter loading, inference quality, or feedback coverage.
- Trackio contains only Axolotl-generated training metrics/system GPU metrics and the raw Hugging Face config. It has no SAIP job/dataset/cursor/graph/benchmark/gate/Optuna context, no evaluation metrics, no artifacts, no traces and no alerts. Optuna has only trial params/values; no job, parent, dataset/cursor, graph snapshot, benchmark digest or gate decision is attached to trials.
- Optuna `best` is trial 1 (0.129986), which was a **deferred** candidate; trial 3 and 4 used a different parent and data window, so the study is not optimizing a comparable objective. Trial 2 was leaked by the queue-race failure and has been repaired; the job-transition hook now closes failed trials as FAIL.

### Diagnosis: all four problems are real, in this priority order

1. **Benchmark validity is the biggest interpretation blocker.** Asking for verbatim reproduction of unseen held-out documents guarantees high hallucination; 12 tests and 1-sample behavior/preference suites cannot support a 0.02 profile margin. Candidate comparisons are dominated by noise and unrelated model drift, not measured learning of the corpus.
2. **Data quality/formatting is the biggest driver of observed model behavior.** Two-thirds of the baseline consumed rows lacked graph context; the cursor window concentrated on 7 documents; graph envelopes consumed about 70% of row text and created likely truncation at `sequence_len=2048`; training data ordering changed radically between cycles. Graph coverage (21.8% missing documents), unresolved links (15%), and unused edges (85.8%) are unmeasured quality risks.
3. **Training and hyperparameter choices explain the regressions, but cannot be tuned against the present benchmark.** Trial 3’s high learning rate (2.4e-5) caused a severe knowledge regression while training loss fell; trial 4’s lower rate stayed near incumbent. There is no training-corpus validation split, checkpoint selection, forgetting/retention check, early stopping or adequate behavior/preference data. Optuna’s narrow lr/code-weight space and tiny, failed/noisy trial set cannot separate data-window effects from hyperparameter effects.
4. **Monitoring/tracking is the capability gap that prevents systematic improvement.** Trackio, Optuna, Prometheus, benchmark history and job/dataset/graph records are disconnected. Prometheus was not active or persistent; Trackio lacks run metadata/eval/artifacts/traces; Perses cannot show workflows that emit no metrics. We cannot currently answer most “why did this change?” questions from dashboards.

The rest of this plan fixes the measurement layer so every one of these can be diagnosed and improved continuously, and includes the immediate corrective work that the evidence already justifies.

---

## 2. Goal, success criteria, and scope

### Goal

Introduce a first-class **workflow metric plugin architecture** in `@saip/shared`, instrument every SAIP workflow through typed observations, export all aggregate metrics to Prometheus, make every training cycle a fully correlated Trackio run and Optuna study entry, and provide workflow-focused Perses dashboards. In parallel, correct the highest-impact benchmark/data/training defects identified above.

### Success criteria

- A registry of named workflows covers: data submission, import, parsing/collections, knowledge graph, chunking/linking, dataset preparation, training, hyperparameter optimization, benchmarking, compilation/promotion, inference via composites, session processing, and feedback/rating generation.
- Every workflow has at least one metric plugin, descriptor set, observation emission site, and Perses panel; a coverage guard fails when a declared workflow or capability has none.
- All Prometheus labels are bounded and allowlisted; no job/session/document/test IDs or free text enter labels. Detailed per-record evidence remains in job/dataset/graph/benchmark records, the durable observation ledger, and Trackio tables/artifacts, linked by digests/exemplars.
- Prometheus is active by default in every supported launch path and persists its TSDB across container recreation.
- Every training cycle has one correlated identity across job record, dataset manifest, graph snapshot, cursor, Optuna trial, Trackio run, benchmark records and gate decision.
- Trackio captures run config/group, training and evaluation metrics, system/GPU metrics, workflow traces, artifacts/tables and alerts for every run; Optuna trials record job/data/parent/graph/benchmark/gate context and never remain RUNNING after terminal job outcomes.
- Perses provisions workflow dashboards for every workflow plus a catalog/health dashboard; all panels query real emitted series and all declared descriptors appear in a panel or catalog.
- The engineer loop emits data-quality, cursor, benchmark and gate metrics sufficient to explain the preceding runs; the immediate fixes in Phase 5 have measurable acceptance criteria.

### Out of scope

- Replacing Prometheus, Trackio, Optuna or Perses.
- Putting raw per-record documents/sessions/test cases into Prometheus labels; Prometheus is the aggregate/temporal store, with durable evidence/Trackio serving drilldown.
- Changing benchmark semantics, gate margin or profile weights without the explicit approval noted in Section 8.
- Production release/tagging; this plan produces code, docs, tests and live validation evidence under the normal issue/branch/PR workflow.

---

## 3. Metric plugin architecture

### 3.1 Core contracts (`shared/src/metrics/`)

Add a Cordis service `WorkflowMetricsService` alongside the existing `MetricsService`, reusing `MonitoringProvider` as the transport seam rather than replacing it.

**Typed workflow observations** (the input from workflow code):

- `workflow`: one of the declared workflow IDs.
- `stage` / `event`: stable enum-like stage names (e.g. `parse.finished`, `graph.resolved`, `dataset.exported`, `training.step`, `benchmark.suite`, `gate.decided`).
- `outcome`: `succeeded | failed | skipped | deferred | cancelled` where applicable.
- `source`: `inference | training | cli | worker`.
- `run`: optional `RunCorrelation` (`jobId`, `profile`, `leg`, `adapter`, `version`, `parent`, dataset/graph/cursor/Optuna/Trackio references).
- `dimensions`: bounded, allowlisted categorical values used by Prometheus labels.
- `measures`: numeric measures with units (counts, seconds, bytes, ratios, tokens).
- `subject`: durable per-record reference (document/collection/session/feedback/job/adapter/graph/dataset id), used only by the ledger/Trackio sinks, never as a Prometheus label.

**Metric plugins** declare descriptors and map observations to metrics:

- `id`, `workflows`, `descriptors[]` (name, kind, unit, description, allowed label keys, histogram buckets, stability).
- `install(api)` receives `registerDescriptor`, `onObservation`, `emitMetric`, `logRunEvent`, `registerCollector`.
- A plugin can be a pure event mapper (most workflow packs), or additionally register a pull collector/reconciler for state that exists without an event (collection size, graph coverage, Optuna study state, benchmark history, adapter inventory).
- Built-in plugins live in `shared/src/metrics/plugins/<workflow>.ts`; gateway-specific instrumentation emits observations. Third-party metric plugins are contributed through the extension contract (new `metrics`/`metricPlugins` contribution in `extensions/src/types.ts` and loader, mirroring strategy plugins).

**Kernel behavior** (`shared/src/metrics/hub.ts`):

- Load/validate all plugins at startup; reject duplicate metric names with incompatible descriptors, invalid label names, non-finite values and non-allowlisted labels.
- Dispatch observations synchronously/async safely; every plugin and sink is isolated so a failing plugin/sink never fails a workflow (same observe-only contract as `MetricsService`).
- Keep existing `MetricsService.counter/gauge/histogram` working for backward compatibility and migrate existing `saip_*` names into built-in plugins/descriptors without breaking current dashboards.
- Ordinary `PrometheusMonitoring` output remains the transport. Extend it with optional exemplar support (`job_id`/`trace_id`/`run_id` via OpenMetrics exemplars) and a bounded label allowlist per descriptor.
- Metric naming: `saip_<workflow>_<subject>_<measure>[_total|_seconds|_bytes]`; counters end `_total`, histograms carry unit suffixes. Descriptors are the single source of truth for dashboards and coverage tests.

**Durable observation ledger** (`shared/src/metrics/ledger.ts`):

- Optional storage-backed sink for CLI/offline commands and cross-workflow traces: append compact observation batches under `metrics/observations/<date>/<source>/…` with retention; a reconciler/rollup exposes latest gauges and aggregates at gateway `/metrics`.
- CLI workflows that can reach a gateway may emit through the gateway observation endpoint; when offline they write the ledger. This closes the gap where import/parse/graph CLI work never appears in Prometheus.
- Reconciliation runs at boot and periodically to repopulate gauges after gateway restarts and to import ledger observations; Prometheus cumulative counters remain safe across resets because all panels use rate/increase.

### 3.2 Correlation and evidence policy

- Add a canonical `RunCorrelation` record to job/dataset/graph/benchmark/gate/Optuna/Trackio metadata. Trackio run name remains the job id; Trackio group is profile/leg; Optuna trial user attributes carry job/data/graph/gate context.
- Prometheus gets stable dimensions only (`workflow`, `stage`, `outcome`, `source`, `profile`, `leg`, `adapter`, `strategy`, `provider`, `format`, `collection`, `decision`, `reason-code`, etc.). A cardinality/allowlist test rejects IDs, paths, emails and free text.
- Per-run drilldown works through: Prometheus exemplars → job id → job record/dataset manifest/graph snapshot/cursor → Trackio run/artifacts/tables → benchmark/gate records. No second source of truth for aggregate metrics; no raw record store inside Prometheus.
- Metric plugin health itself is measured (`saip_metrics_plugin_errors_total{plugin}`, `saip_metrics_observations_total{workflow,plugin}`, `saip_metrics_ledger_lag_seconds`) so a broken instrumentation path is visible rather than silent.

---

## 4. Workflow metric catalog and instrumentation

Every workflow ships a plugin plus emission points. Representative required metrics (exact names finalized in descriptors; all bounded labels):

| Workflow | Primary observations / metrics |
|---|---|
| **Data submission** | submissions by kind/format/outcome; validation failures by reason; duplicate rate; accepted bytes; submission latency; documents/sessions/feedback stored. |
| **Import** | runs by source/collection/status; documents added/changed/removed; bytes fetched; source-cursor timestamps; duplicates, rate-limit and auth failures; import duration. |
| **Parsing & collections** | parse jobs by format/processor/outcome/fallback; parse duration/input/output bytes; extraction status; collection materialization runs and member counts; freshness age; dirty/stale markers; skipped/empty documents. |
| **Knowledge graph** | ingestion runs; documents covered/missing; nodes and edges by type/resolution; resolved/unresolved/ambiguous/pending link counts and rates; stale collections; graph build/rebuild duration; graph quality benchmark precision/recall/F1 on the current snapshot; graph-context coverage and envelope overhead. |
| **Chunking & linking** | chunks/documents by chunker, format, strategy and kind; chunk size histograms (chars/tokens); graph-envelope ratio; truncation-risk/oversize counts; weighted row counts; per-chunk link diagnostics; documents without graph context. |
| **Dataset preparation** | exports by strategy/outcome; selected/new/replay/total rows; row budget; new-row coverage; replay fraction; skipped/truncated/rejected rows by reason; row length and weight distributions; export bytes/duration; cursor age/rollback; held-out exclusion checks. |
| **Training** | job starts/terminal outcomes; steps/epochs; duration; loss/grad-norm/ppl/lr summaries; tokens/sec and tokens seen; GPU memory; OOM/NaN; warm-start parent staging; checkpoint/artifact bytes; optional validation metrics and retention/forgetting score. |
| **Hyperparameter optimization** | Optuna ask/tell counts and latency by study/space/outcome; trial states (running/complete/fail/pruned); trial duration; value and best value; active trials; failed-trial causes; parameter distributions (bounded buckets); trial↔job/gate linkage. |
| **Benchmarking** | suite/provider runs, repeats, outcomes/unmeasured reasons; test and eligible-sample counts; durations; fidelity/overlap/coverage/hallucination/structural scores by suite/leg; per-category/variant aggregates; weak-spot counts; score variance and paired delta; gate decision and margin. |
| **Compilation & promotion** | composite compile runs/duration/failures; component versions/weights/rank; merge strategy; manifest/artifact size; leaf and profile promotion decisions by gate; cursor commit/rollback; promotion retry/engine-unavailable counts. |
| **Inference via composites** | requests/duration/tokens/errors by profile/adapter/route; adapter load/evict/failure; fallback to base; active adapters/LoRA slots; streaming vs non-streaming; composite vs component routing. |
| **Sessions & feedback/rating** | sessions stored/imported/parsed by source/outcome; message/turn histograms; parse failures; feedback records by source/review-kind/rating bucket; review attempts/latency/failures; review backlog/coverage; held-out evaluation membership. |

Instrumentation approach:

- Add observation emissions at existing and new workflow boundary points, replacing scattered metric-name calls with typed observations:
  - Inference: `plugins/data-documents.ts`, `data-sessions.ts`, `data-feedback.ts`, `import-operations.ts`, `arxiv-import-provider.ts`, `github-import-provider.ts`, `document-operations.ts`, `document-processors/*`, `review-service.ts`, `session-collector.ts`, `api-chat.ts`, `adapter-loader.ts`, `adapter-compiler.ts`; libraries in `inference/src/lib/*` for ingestion, parsing, graph, collection operations and graph precision.
  - Training: `lib/dataset-export.ts`, `lib/chunker.ts`, `lib/unified-graph-context.ts`, `lib/knowledge-cursor.ts`, `plugins/strategy-knowledge-embedding.ts` and other strategies, `plugins/axolotl-runner.ts`, `lib/optuna-advisor.ts`, benchmark libraries/providers, `lib/profile-benchmark.ts`, `lib/composite-trigger.ts`, `plugins/composite-merge.ts`, `plugins/r2-sync.ts`, `plugins/learning-api.ts`.
  - CLI/offline: `commands/import.ts`, `collections.ts`, `benchmark.ts`, `profiles.ts` emit through the ledger or gateway observation endpoint; add a CLI metrics adapter so `sync`/`parse`/`graph` work is measurable even without a long-lived gateway.
- Persist the measures needed for drilldown at the point of truth (dataset manifest cursor row stats, graph context coverage/envelope/truncation, benchmark sample counts/CIs, job trial/linkage metadata, review/batch counts). A metric plugin must never need to scrape process memory to recover state that exists durably.
- Add a **workflow capability registry** (`shared/src/metrics/workflows.ts`) listing every workflow and required capability groups; the plugin loader and tests use it to assert coverage. Adding a new workflow/capability requires a plugin descriptor and instrumentation, not a core edit.

---

## 5. Prometheus, Trackio, Optuna and Perses integration

### 5.1 Prometheus

- Set `SAIP_MONITORING_PROVIDER=prometheus` in every local launch path, including host-launched gateways and harness profiles; document that noop is only an explicit opt-out. Add startup assertion/logging that reports the selected provider and whether `/metrics` is active.
- Add a persistent Prometheus TSDB volume (`prometheus-data`) and retention configuration so restarting containers does not erase history. Include Prometheus and gateway targets in health checks; add scrape health for `saip-training`, `saip-inference`, `vllm-engine`, `docling`.
- Expose training/Trackio-derived summaries and workflow observation metrics from the training gateway so Perses does not depend directly on Trackio SQLite. Keep per-step detail in Trackio and expose aggregate/histogram series in Prometheus through metric plugins and reconcilers.
- Update `docs/src/content/docs/guides/deploy-local.mdx` and monitoring docs; extend `training/tests/monitoring-dashboards.test.ts`/shared exposition tests with descriptor/label/cardinality coverage.

### 5.2 Trackio (v0.47.1 capabilities)

Add a Trackio sink/adapter (Python bridge helper under `training/scripts/`, same pattern as the Optuna helper, invoked only when URL + write token are configured; failures never affect training):

- **Runs/groups/config**: init/open run `project=saip`, `name=jobId`, `group=profile/leg`; log the full SAIP correlation config (job, profile, leg, adapter, base, parent, dataset sha, cursor key/window, graph snapshot/digest/coverage, collection digests, Optuna study/trial, benchmark suite/test digest, git commit, profile weights). Keep the Axolotl run and attach enriched config/metrics to the same run.
- **Metrics/tables**: training metrics remain from Axolotl; add evaluation metrics per suite/leg/category/variant, gate aggregate/incumbent/delta/margin/decision, cursor/replay/coverage, graph/coverage diagnostics, Optuna value/params, and Trackio tables for benchmark per-test results, weak spots, dataset/cursor window summaries, graph coverage/resolution summaries.
- **Artifacts**: dataset manifest, graph metadata/coverage summary (full sidecar as optional artifact), adapter config/manifest, benchmark records, gate decision, cursor state and Optuna trial summary, with `latest`/`accepted` aliases where appropriate. Link artifacts to job/dataset digests.
- **Traces**: emit workflow spans for import/parse/graph/chunk/dataset/train/benchmark/gate/compile with outcome, duration, correlation IDs and key measures; attach trace/span IDs to Prometheus exemplars and job records.
- **Alerts/webhooks**: Trackio alerts for gate deferral streaks, unmeasured/failed gates, loss NaN/Inf, OOM/deferral, cursor stall/stale/rollback, benchmark sample-size insufficiency and graph staleness; optional webhook config from environment. No secrets in configs/logs.
- **System/console**: retain Trackio auto GPU/system metrics; enable console capture only with redaction if useful; do not log secret-bearing commands.

Add tests with a fake Trackio bridge/exec: run config, metrics, table, artifact, trace and alert calls; failure isolation; no duplicate run creation; redaction.

### 5.3 Optuna

- Extend `saip-optuna.py`/`OptunaAdvisor` to record trial user attributes and metrics: job id, profile, leg, parent, dataset sha, cursor key/window, graph snapshot/digest, benchmark suite/test digest, leg scores, profile aggregate/incumbent/margin, gate decision. Add trial-state read/reconciliation for dashboards/metrics.
- Store Optuna study metadata (space, seed/sampler, search bounds, parameter space version) and ensure trials are only compared for a declared parent/data window, or record those as covariates so the study can stratify. Separate studies/spaces by objective (e.g. knowledge hyperparameters, data-window/chunk policy) rather than mixing incomparable candidates.
- Tell every terminal state: measured candidate aggregate for gate decisions, `FAIL` for unmeasured/failed/cancelled-before-evaluation jobs (including enqueue and cancellation paths), and `PRUNED` where intermediate evaluation exists. Record ask/tell failures as Prometheus counters and job metadata.
- Expose best/latest trial metrics to Prometheus via the gateway reconciler; keep full trial history in Optuna. Trackio run config/artifacts also name the study/trial. Add adapter tests for attributes/failure/cancel and a live smoke assertion that no trial is left RUNNING.

### 5.4 Perses workflow dashboards

Add provisioned dashboards under `monitoring/perses/provisioning/dashboards/` (and update project links/docs):

1. **Data Acquisition & Submission** — uploads/git/arxiv imports, validation failures, duplicates, bytes, latency, source cursors.
2. **Parsing & Collections** — parse/Docling conversions, fallbacks, structure extraction, collection sizes/freshness/dirty markers, skipped/empty documents.
3. **Knowledge Graph** — coverage/missing, nodes/edges, resolved/unresolved/ambiguous/pending, rates, staleness, quality precision/recall, graph-context usage/envelope.
4. **Chunking & Dataset Preparation** — chunk sizes/weights/overhead, truncation risk, cursor selected/new/replay/coverage, row drops, export duration/bytes, held-out exclusion.
5. **Training & Optimization** — jobs/duration/failures, loss/throughput/memory, parent/warm-start, Optuna trials/params/outcomes, per-run links to Trackio.
6. **Benchmarking & Promotion** — suite/leg/category scores, eligible sample counts, variance/CI, unmeasured reasons, paired deltas, gate decisions/margin, composite compile/promotion.
7. **Inference & Composite Serving** — requests/latency/errors/tokens by profile/adapter/route, adapter loads/fallbacks/LoRA activity.
8. **Sessions & Feedback** — session/feedback counts by source/kind, rating distribution, review coverage/backlog/latency/failures, behavior/preference dataset sizes.
9. **Workflow Health & Catalog** — scrape health, plugin errors/observation rates, ledger lag, metric catalog including every workflow descriptor, coverage matrix and links to Trackio/Prometheus.

Dashboard standards: bounded variables (profile, leg, adapter, collection, workflow, strategy, version where bounded), panels covering every descriptor or an explicit catalog table, links to Trackio run search/benchmark/job artifacts, and a test that checks descriptor/dashboard coverage, no orphan queries, valid labels and project provisioning.

---

## 6. Ordered implementation work

### Phase 0 — Activate and persist the measurement spine (small, immediate)

- Enable Prometheus in all launch paths; add persistent TSDB volume and scrape health; start/persist Prometheus and Perses in the dev stack; document that the previous live runs had no Prometheus history (monitoring gap).
- Add the Trackio/Optuna correlation fields to job/dataset/gate records so later instrumentation has stable identifiers.
- **Check:** both gateways expose `/metrics` with provider active; a restarted Prometheus retains prior samples; compose/config tests fail if provider/persistence is missing.

### Phase 1 — Metric plugin kernel and backward-compatible migration

- Implement contracts, descriptor validation, label allowlist/cardinality guard, plugin registry, observation hub, ledger sink, reconcilers, plugin health metrics.
- Migrate existing `saip_*` emissions into descriptor/plugin packs without changing names required by current panels; add extension metric-plugin loading.
- **Check:** new shared plugin tests (registration, duplicate/invalid/rejected label, plugin/sink failure isolation, exposition, extension loading); existing monitoring/dashboard tests stay green; docs describe how to add a workflow metric plugin.

### Phase 2 — Instrument every workflow through typed observations

- Add workflow capability registry and observation emissions across inference, training and CLI.
- Prioritize the continuous-loop chain first: import/parse/collection materialization → graph → chunk/chunking → dataset/cursor → training → Optuna → benchmark → gate → compile → inference. Add remaining session/feedback/submission instrumentation in the same contract.
- Persist missing quality measures (graph envelope ratio, truncation risk, chunk counts/sizes by doc, cursor replay/new coverage, benchmark eligible samples/CIs, behavior/preference training rows) at their source.
- **Check:** a coverage test fails if any declared workflow has no plugin/descriptor/emission; an end-to-end fixture emits at least one metric per workflow; no high-cardinality labels; all Prometheus metrics appear in Perses or the catalog.

### Phase 3 — Trackio and Optuna deep integration

- Add Trackio bridge/sink and attach config, evaluation metrics, tables, artifacts, traces and alerts to every training run; keep Axolotl step/system metrics; extend Optuna attrs, terminal-state handling, study/space metadata and Prometheus trial metrics.
- **Check:** fake bridge/exec tests; one live bounded cycle produces a correlated job/dataset/graph/cursor/Optuna/Trackio/benchmark/gate record; Trackio DB has config, metrics, eval tables, artifacts, traces and alerts; no trial remains RUNNING; failure isolation tested.

### Phase 4 — Perses workflow dashboards

- Provision dashboards 1–9, variables, links and catalog; update project provisioning and docs; extend dashboard drift/coverage guard to workflow coverage.
- **Check:** all dashboards load against the stack; every descriptor appears in a panel/catalog; no orphan series; link targets resolve.

### Phase 5 — Corrective training/data/benchmark fixes guided by the new metrics (starts alongside Phase 0; benchmark/gate policy changes require approval)

1. **Benchmark validity (P0, pending decision in §8).** Split measurement into (a) training-corpus holdout/retention, (b) grounded/retrieval application tasks, and (c) unseen-document abstention/hallucination; eliminate the impossible verbatim-unseen prompt or supply context. Increase knowledge test count/stratification (all eligible sections or a statistically defensible sample), curate enough held-out behavior/preference sessions and reviews (currently 1 sample each), add bootstrap confidence intervals/paired variance, minimum sample gates and required sample-size metadata. Make behavior/preference test sets independent of the two seed records.
2. **Data window and chunk format (P0).** Replace arbitrary doc-id-first / created_at-first selection with a deterministic balanced window: diversity across collections/formats/source types/graph coverage, per-document chunk caps, changed+new+replay reservation, and cursor progress. Record selection policy/seed and coverage. Compress or budget the graph envelope (e.g. bounded compact header, symbols/imports only when relevant), enforce a token/char budget per row, report envelope/body ratios and truncation risk, and sweep `chunk_chars`/`sequence_len`/header policy with dataset metrics. Include documents missing graph context explicitly rather than mixing them silently.
3. **Behavior/preference legs (P0).** Materialize and retrain behavior/preference on the current 2,343-session/155-feedback corpus (with quality filters and review coverage), not the legacy 4/8-row adapters. Add minimum-row/min-review thresholds before a leg can be a profile candidate; ensure a profile run does not score a candidate against stale legs that its own data invalidation should have retrained (explicit leg selection in experiments must mark/track skipped legs). Add review coverage/rating distribution metrics to validate the data before training.
4. **Training/forgetting controls (P1).** Use a validation split drawn from trainable documents (not held-out eval docs), checkpoint selection/early stopping, retention probes and replay/forgetting metrics; sweep LR/epochs/rank/chunk policy with Optuna after the benchmark is fixed; record loss and benchmark together in Trackio so divergent training loss vs benchmark is visible.
5. **Gate/promotion policy (P1, pending decision).** Run leaf gates for knowledge/behavior/preference, decide whether the profile aggregate should weight legs by data/sample reliability, and require significant paired improvement before commit. Document that a deferred candidate leaves accepted parent/cursor unchanged (already implemented) and surface accepted-parent/staged-leaf age metrics.
6. **Re-run the continual loop after 1–5.** Use Trackio/Prometheus/Perses evidence to demonstrate an accepted profile advancement or report a precise remaining blocker (e.g. benchmark not significant, insufficient data, gate margin), not just a deferred verdict. **Measured 2026-12-29:** bounded cycle with vLLM/inference serving produced `engineer@v16` DEFERRED — candidate aggregate `0.2806325714` vs incumbent `0.2799898278`, delta `+0.0006427436`, configured margin `0.02` unchanged; per-leg samples knowledge holdout/grounded/abstention 10/10/10, behavior 8, preference 8; Optuna study `saip-engineer-knowledge--2d67861fd6` trial 0 COMPLETE, `running: []`. Precise remaining blocker: measured improvement did not clear the required 0.02 margin (not a measurement failure).

---

## 7. Verification, failure handling and documentation

- **Unit/hermetic:** descriptor/allowlist/cardinality tests; plugin isolation; ledger/rollup; Trackio/Optuna bridge fakes; per-workflow emission tests; benchmark sample-size/CI tests; cursor/window selection determinism; graph envelope/truncation measures; Prometheus exposition; Perses JSON queries/labels.
- **Integration:** in-process/fake-S3 end-to-end loop plus a live bounded cycle with Prometheus, Perses, Trackio, Optuna and benchmark gate all active; inspect Trackio DB, Optuna study, Prometheus queries, Perses panels and job/dataset/gate records; verify no trial is RUNNING and Prometheus history survives restart.
- **Failure modes:** monitoring provider noop/misconfigured; Prometheus down or restart (counter reset; use rate and reconcile gauges); Trackio/Optuna unavailable (fire-and-forget, named health metric); plugin throws or emits invalid labels (isolated, counted); TSDB/ledger write failure (workflow unaffected); cardinality violation rejected in tests; stale graph/eval isolation; PII/secret redaction in Trackio logs/artifacts.
- **Docs/changelog:** update `shared`, inference/training docs, `deploy-local`, monitoring/reference pages, extension authoring guide, Perses dashboard table and every affected package changelog. Add a developer guide “Adding a workflow metric plugin” with descriptor naming, labels, observations, dashboards and tests.
- **Checks:** shared, inference, training, extensions, CLI and docs test/build suites; dashboard coverage guard; docs build/context pack. Record local simulated vs live evidence separately.

---

## 8. Decisions (resolved and implemented)

1. **Benchmark semantics — resolved/implemented.** Three-track knowledge split (`holdout`, `grounded`, `abstention`), per-track minimum samples, bounded suite budget, abstention probes on unseen topics, and paired confidence-based promotion rule are implemented and tested.
2. **Gate policy — resolved/implemented.** Leaf gates run for knowledge/behavior/preference; profile weights are 0.4/0.35/0.25; the 0.02 margin remains configured. The 2026-12-29 bounded live gate produced a measured `DEFERRED` verdict (delta 0.000643 < 0.02), leaving incumbent/parent cursor unchanged.
3. **Evidence policy — resolved/implemented.** Prometheus carries bounded aggregate metric families; durable ledger, dataset/artifact records, Trackio runs and Optuna trial attributes hold per-record details and correlation fields.
4. **Metric plugin loading — resolved/implemented.** Built-in metric plugin packs plus extension-package metric plugins through the existing trusted extension loader (no runtime plugin sandbox).

If approved, the first implementation increment should be Phase 0 + Phase 1 (activation/persistence and the core plugin kernel), with an issue-linked branch and tests; Phase 2 workflow instrumentation can then land per workflow without changing the core again.
