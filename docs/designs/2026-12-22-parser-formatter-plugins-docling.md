# Parser/formatter plugins and Docling V2 PDF pipeline

## Goal

Document ingestion must be composed of small, independently replaceable plugins. Every parser and
every formatter has its own plugin file; the gateway/core only owns contracts, registry dispatch and
storage. PDF ingestion moves from raw PDF.js page text to a resource-isolated Docling V2 service
based on Granite Docling V2 (DocLang output), while PDF.js remains an explicit fallback.

## Parser and formatter boundaries

- A parser plugin accepts raw bytes plus `ProcessMeta` and returns either a `ProcessedDoc` (simple
  parsers) or an intermediate value for its formatter plugin.
- A formatter plugin owns conversion of a parser's intermediate value into canonical SAIP Markdown,
  assets and links. The Docling Markdown formatter is the first formatter introduced by this change.
- Core built-ins (`markdown`, `code`, `jsonl`, `pdf-pdfjs`, `docx`) move out of
  `inference/src/lib/doc-processors.ts` into one file per parser under
  `inference/src/plugins/document-processors/`. `doc-processors.ts` keeps contracts and dispatch only.
- `@saip/knowledge-parsers` splits its seven bundled processors into one file per plugin under
  `plugins/parsers/`; `inference.js` becomes a thin registration manifest. Shared helpers live under
  `lib/`.
- `DocProcessor`/`DocumentProcessorContribution` gain an optional numeric `priority`. Dispatch picks
  the highest-priority accepting processor; equal priority preserves registration order. This lets a
  configured Docling parser override the PDF.js fallback without letting the repository fallback
  override specific built-ins.
- A formatter can be a separate plugin module imported by its parser. Formatter output carries both
  parser and formatter identities in `processedBy` so provenance stays visible in manifests and logs.

## Docling V2 service

- Granite Docling V2 500M is the default open model preset (`granite_docling_v2_500m`); 2B is
  configurable through `SAIP_DOCLING_VLM_PRESET`. The service runs behind the `docling` Compose profile
  with no GPU reservation by default and explicit CPU/memory limits.
- The sidecar is pinned to `quay.io/docling-project/docling-serve-cpu:v1.43.0`; the gateway never
  upgrades its serving vLLM image to satisfy Docling's VLM runtime.
- The base profile is CPU-only and reserves no GPU. An opt-in
  `inference/docker-compose.gpu.yml` override builds `saip-docling-gpu:v1.43.0` from the pinned
  `docling-serve-cu13:v1.43.0` base with `gcc`/`python3.14-devel` (needed by Triton/torch.compile),
  sets `DOCLING_DEVICE=cuda` and requests the host GPU; use it only when the serving GPU has explicit
  headroom or the serving engine is stopped. Large collection re-processing may use this override
  to make the CPU-scale corpus practical.
- The Docling parser submits `/v1/convert/file/async`, polls `/v1/status/poll/:id`, and fetches
  `/v1/result/:id`. It requests PDF → Markdown + Docling JSON with DocLang, embedded picture images,
  VLM pipeline, and a configurable page-break placeholder.
- PDF selection:
  - `SAIP_PDF_PARSER=auto` (default): Docling when `SAIP_DOCLING_BASE_URL` is set, otherwise PDF.js.
    If a selected Docling conversion fails at runtime (task failure, timeout, malformed/unusable
    result, or unreachable service), auto mode records the named Docling error (task id and server
    message when available), then runs the PDF.js processor on the same bytes. The manifest’s
    `processed_by`/`parser`/`formatter`, `fallback`, `processing_attempts`, `processing_errors` and
    `processing_errors_key` retain the parser/formatter names, fallback reason, Docling task id and
    attempt timings. Fallback documents are never treated or counted as Docling-processed; collection
    snapshots/dirty digests include the fallback identity, and re-processing stages them again.
  - `SAIP_PDF_PARSER=docling`: require Docling; a missing URL or failed service is a fail-visible
    processing error (no silent fallback).
  - `SAIP_PDF_PARSER=pdfjs`: force the always-local fallback.
- The Docling Markdown formatter:
  - preserves real Markdown headings and paragraphs; never inserts synthetic `# Page N` headings;
  - converts configured page-break placeholders to page-provenance comments;
  - removes page headers/footers identified in Docling JSON furniture (`page_header`/`page_footer`)
    from the document body;
  - extracts embedded `data:image/...;base64,...` pictures into stable asset keys, deduplicates by
    content hash, rewrites Markdown links to `assets/<key>`, and emits image links;
  - keeps tables/formulas as Docling's Markdown rendering (Markdown tables and LaTeX), and fails
    visibly when the service returns no Markdown content.
- Images remain byte-preserved assets. If Docling returns no embedded image for a picture, source PDF
  bytes remain authoritative and the existing PDF.js image extraction path remains available.

## File layout

```text
inference/src/lib/doc-processors.ts                 contracts, registry, priority dispatch
inference/src/plugins/document-processors/
  markdown.ts  code.ts  jsonl.ts  pdf-pdfjs.ts  docx.ts
knowledge-parsers/
  inference.js                                      registration manifest only
  lib/ text.js assets.js docling-client.js
  plugins/parsers/
    json.js yaml-toml.js markup.js extra-code.js plain-text.js image.js
    binary-fallback.js pdf-docling.js
  plugins/formatters/
    docling-markdown.js
```

## Failure modes and verification

- Missing sidecar in `docling` mode produces an explicit named `pdf-docling-processor` error and a
  rejection record; in `auto` with a URL, runtime failures fall back to PDF.js with retrievable
  provenance. Missing sidecar in `auto` with no URL uses PDF.js.
- Malformed/partial Docling responses, failed tasks, timeouts and empty Markdown are named errors;
  auto mode falls back and docling-required mode surfaces the named failure without fallback.
- Hermetic tests cover plugin registration/order, priority dispatch, built-in compatibility, Docling
  async client fields/polling/failure, formatter headings/page provenance/furniture removal/embedded
  image preservation, and absence of synthetic page headings.
- Compose checks assert the pinned image, profile, resource limits, no GPU reservation, and health
  probe.
- Live evidence records one real arXiv PDF through Granite Docling V2 500M (and optionally 2B) before
  the arXiv collection is re-processed.

## Trial command and service

`saip docs compare` is the CLI surface for the live comparison. The engine lives in
`inference/src/lib/docling-compare.ts`; `DoclingOperationsProvider` registers it with the generic
`DocumentOperationsService` (`inference/src/plugins/document-operations.ts`), and
`cli/src/commands/docs.ts` resolves providers without importing Docling. It:

- checks MemAvailable and free VRAM (defaults: 12 GiB RAM and 4 GiB VRAM; env overrides
  `SAIP_DOCLING_MIN_AVAILABLE_MB` / `SAIP_DOCLING_MIN_FREE_VRAM_MB`) and refuses to start or convert
  when headroom is insufficient;
- optionally starts the pinned `docling` Compose profile only after that preflight passes;
- reads the original PDF bytes from R2 and runs both the built-in PDF.js parser and the loaded
  `pdf-docling-processor` through an in-process gateway with MemoryStorage, so no live collection is
  mutated;
- writes processed Markdown, structure JSON, manifests, extracted assets, per-paper comparison JSON
  and `SUMMARY.md` under the output directory for section/table/formula/figure/runtime comparison;
  a fallback-processed capture reports its fallback reason/parser/formatter/task id and is marked
  `doclingProcessed: false`, and the collection threshold evaluator rejects a Docling capture that
  came from PDF.js fallback.

Run `saip docs check` first; when headroom is available use
`saip docs compare --start` (or start the profile manually), then run
`saip docs compare` to capture the two default papers
(`2602.07590v1` and `2603.11249v4`).

### Constrained-host bounded trial

`--bounded` is a separate diagnostic mode for hosts that cannot pass the full 12 GiB RAM / 4 GiB VRAM
gate. It does not lower that default gate: the two-paper comparison and the collection re-processing
apply still require it. Bounded mode instead:

- computes a hard cap of 65% of `MemAvailable + SwapFree`, clamped to 1024–6144 MiB and leaving a
  512 MiB host reserve; an explicit `--bounded-mem-limit-mb` override is refused if it exceeds that
  budget or falls below 1024 MiB;
- starts the pinned CPU-only `docling` profile with `mem_limit` and `memswap_limit` both set to the
  cap, one CPU by default, one Uvicorn worker, one Docling worker, single-item page/element batches and
  `restart: no`, and removes its container after the trial; torch/OpenMP/MKL intra-op threads
  and the CPU quota default to one and can be raised with `--bounded-threads`/`--bounded-cpus`
  while the memory cap stays unchanged;
- prepares the selected Granite Docling V2 weights in the persistent artifacts-path volume before
  startup (a one-off capped `docling-tools` container; the running service is not started while the
  weights are missing). After startup it polls `/ready` and `/v1/capabilities`; because
  docling-serve v1.43.0 exposes no per-preset loaded-state endpoint, it then runs a one-page
  synthetic-PDF warm-up task with the configured VLM preset and treats task success plus the
  `VlmConvertModel initialized` log line as the model-loaded signal. Warm-up has its own
  `--warmup-timeout-ms`/`SAIP_DOCLING_WARMUP_TIMEOUT_MS` budget and records duration, cgroup peak,
  `OOMKilled`, `oom_kill` events, task id and retained log excerpt; conversion starts only after it
  succeeds;
- converts only `2602.07590v1` with a timeout (`--timeout-ms` or
  `SAIP_DOCLING_BOUNDED_TIMEOUT_MS`, default 1800000 ms);
- queries `/v1/capabilities` and `/version` for the allowed VLM presets, pipelines and page/size
  limits, inspects the model cache, and prepares the model artifacts path/mounted
  `saip-docling-granite-500m`/`-2b` volumes as uid 1001 before downloading the selected Granite
  Docling V2 weights (`docling-tools models download-hf-repo`) because the pinned CPU image does
  not bake those VLM weights; a failed download is recorded as `model_weights_unavailable` or
  `model_download_timeout` with the tool output;
- enables `DOCLING_SERVE_DEBUG_ERROR_DETAILS` and debug logging for the bounded container and
  captures `docker logs` (plus `container.log`) and the task failure/exception detail in
  `bounded-trial.json`/`SUMMARY.md`, so a task failure is not reduced to the generic public message;
- verifies `HostConfig.Memory`/`MemorySwap` and the cgroup `memory.max`, `memory.peak` and
  `memory.events` (plus Docker's `OOMKilled`/exit status), reporting named failures such as
  `container_memory_limit_not_applied`, `cgroup_memory_limit_unverified`,
  `memory_usage_exceeded_cap`, `memory_cap_oom_killed` or `bounded_timeout` (one 4 KiB kernel
  page of cgroup peak accounting is tolerated, and reported in the evidence);
- writes `var/docling-bounded-trial/bounded-trial.json`, `comparison.json`, `SUMMARY.md`,
  `capabilities.json`, `warmup.log` and `container.log`; model-load failures are reported as
  `warmup_failure`, conversion failures as `conversion_failure`, and cap/OOM failures as
  `resource_failure`.
  The comparison is marked `bounded: true` / `fullComparison: false`; collection re-processing
  rejects such a summary (a single capped single-worker run is not acceptable quality evidence).

Run `saip docs compare --bounded --check` for the cap/free-memory report; `saip docs trial` starts the capped container,
converts the single paper and always cleans it up. A bounded run may therefore produce useful
fidelity observations, but it never unlocks the collection apply and does not replace the full
two-paper comparison.

## Collection re-processing

`saip docs process` drives the guarded re-processing path in
`inference/src/lib/collection-reprocess.ts` through the same provider registry, with Docling-specific
settings passed as provider-declared CLI flags and defaulted from `documents:` in `saip.yaml`:

- `--dry-run` selects the collection's PDF documents and reports the plan without writes or model
  calls.
- Non-dry-run invocation stages each document through the existing ingestion service's selected
  `pdf-docling-processor` under `reprocess/<collection>/runs/<runId>/staged/<doc-id>/`. The live
  index, processed Markdown, structure and assets are untouched during staging.
- Fallback documents (`fallback.used`) are reported explicitly in dry-run/staging output and are
  never skipped as Docling-processed; a successful Docling re-processing replaces the fallback
  provenance and updates the input digest.
- A run is resumable per document: staged documents whose source hash, parser version and preset
  still match are reused; documents already processed by Docling are skipped unless `--force` is
  supplied; named per-document failures are recorded and prevent apply.
- Apply is refused unless `--comparison <path>` passes the configurable fidelity thresholds
  (`--min-compared-papers`, `--min-semantic-headings`, `--min-heading-gain`, `--max-page-headings`,
  `--min-table-blocks`, `--min-formula-blocks`, `--min-assets`, `--min-page-markers`; thresholds may
  also be supplied as JSON via `--thresholds`). The comparison summary is the `comparison.json`
  emitted by the trial harness.
- An accepted run applies processed Markdown, structure, manifest and assets, updates the index,
  rebuilds the collection graph and writes a `collection_reprocess` input snapshot + dirty marker.
  State records pre/post snapshot digests, per-document parser/formatter/version/preset, page count
  and markers, asset digests, processed/structure digests and named failures. Apply failures roll
  back live objects and leave the collection unchanged.
- The `--batch-size` mode stages and commits bounded batches under one single-writer lock
  (`reprocess/<collection>/apply.lock.json`), with optional `--concurrency` staging requests and
  `--retries`. Only documents explicitly verified as non-fallback Docling output are committed;
  failed/unverified documents stay on PDF.js and are named in the state. Each batch updates the
  index, graph and input snapshot once, checkpoints each document and is resumable after an
  interruption.

The durable run record is at `reprocess/<collection>/runs/<runId>/state.json`.

## Import providers

`saip import` is the plugin-dispatched source-import namespace. `github` and `arxiv` are registered
import providers, each with its own positional arguments and declared options; the command dispatches
on the explicit source name. Imports use `DataDocumentsService.importCollectionSources`, which runs
the same source poll/ingest path as configured collection syncs: original bytes are retained under
`knowledge/<id>/source.<ext>`, each file is routed through `processorFor`, the collection graph is
rebuilt and its input snapshot/dirty state is updated. Target collections are always passed
explicitly by the operator.

## Live evidence (2026-12-23)

The full two-paper comparison ran under the full headroom gate with Granite Docling V2 500M in the
pinned CPU profile (`--start`, 14 CPUs/threads, full `comparison.json` under
`var/docling-comparison/`):

| Paper | Parser | Semantic headings | Page headings | Page markers | Tables (blocks/rows) | Formula blocks | LaTeX commands | Assets / image links | Elapsed |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 2602.07590v1 | PDF.js | 0 | 35 | 0 | 0 / 0 | 0 | 0 | 12 / 12 | 4.5 s |
| 2602.07590v1 | Docling | 56 | 0 | 34 | 3 / 28 | 5 | 25 | 13 / 13 | 37.2 min |
| 2603.11249v4 | PDF.js | 0 | 55 | 0 | 0 / 8 | 0 | 0 | 52 / 55 | 9.3 s |
| 2603.11249v4 | Docling | 41 | 0 | 53 | 6 / 97 | 54 | 784 | 37 / 37 | 63.7 min |

Both Docling captures are non-fallback (`pdf-docling-processor+docling-markdown-formatter`) and
pass the configured thresholds (digest `5d98ebde…`). The guarded re-processing CLI then validated
the apply path on the two compared papers using the opt-in GPU override (snapshot digests changed
`00baf1a0…` → `42961211…` → `c49547ae…`; per-document provenance recorded with parser
`pdf-docling-processor`, formatter, version/preset, pages/page markers and assets). Full
`arxiv-ml-methods` re-processing remains pending: the collection has **285 documents / 7,926 pages**
and the measured GPU rate was ~7.5–7.8 s/page (~16–17 h) versus ~102 min for the two comparison
papers on CPU. This is a throughput blocker, not a quality-threshold or memory-gate failure; the
remaining documents stay on PDF.js until a larger GPU/parallel run is scheduled.

The resumable single-writer batch mode (`--batch-size/--concurrency/--retries`, lock at
`reprocess/<collection>/apply.lock.json`) was then exercised on the collection under the GPU
override. A multi-worker GPU attempt was stopped after the service restarted under 8 workers and
left no committed batch; the retry with two workers reached a 4-document batch with 3 verified
staged documents and 15 retryable `docling_unreachable` failures before the run was interrupted
for time. The live collection at that checkpoint still has **2 Docling / 283 PDF.js** documents
(the two compared papers applied earlier); the batch state has 3 staged, 15 failed and 2 skipped
entries under `reprocess/arxiv-ml-methods/runs/docling-batched-v1/state.json` and no held lock.
Resume with the same run id; the staged entries are reused and the failed entries are retried.

## Non-goals

No serving-vLLM upgrade, no silent deletion/rewrite of source PDFs, no mandatory Docling dependency for
deployments that leave it unconfigured, and no unrelated changes to storage/training contracts.
