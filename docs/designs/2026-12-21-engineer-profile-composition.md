# Engineer Profile Composition and Extensible Packages

**Status:** Accepted  
**Date:** 2026-12-21  
**Author:** Lead Agent (with operator input)  
**Related Issues:** #422

---

## Executive Summary

SAIP's runtime pieces are sound: immutable versioned adapters, an index written last, deterministic
dataset export, strategy plugins, benchmark suites, composite merges and promotion decisions. The
composition layer drifted from the intended model. The code currently treats an adapter as one
strategy with fixed data scopes and one optional gate; knowledge belongs to the one strategy that
reads it; the closest thing to a profile is `ml-engineer-hybrid`, a one-off composite of leaf
adapters. The project needs one profile, `engineer`, composed of three strategy legs, each attached
to reusable data collections and its own benchmark, whose leg adapters merge into a profile adapter
promoted on one aggregate benchmark score.

This record makes the profile, collection, strategy, benchmark and review first-class. It also
makes those entities and their implementations contributable through NPM packages without requiring
changes to SAIP's core packages.

---

## Why the current shape drifted

- An adapter definition carries one `training.strategy` and one `data_scopes` set. One job builds
  one dataset with one strategy. There is no multi-strategy fan-out.
- Knowledge is a single `knowledge/` prefix. Libraries are materialised but not consumable by the
  document strategies, and job linkage rejects a library-only scope. Knowledge is therefore owned
  by the `knowledge_embedding` strategy rather than being a reusable collection.
- Benchmarks are attached to an adapter's promotion gate. Suites are flat provider folds. There is
  no per-strategy benchmark, no profile-level aggregate, and the recall benchmark samples the whole
  knowledge corpus rather than a held-out evaluation set.
- The feedback schema can hold a model's approval on the -5..+5 scale, but nothing writes
  decision-model reviews; the SystemOne endpoint is a completion route, not a writer. Training
  strategies do not read `feedback_text`, confidence is ignored, and KTO reward magnitude is not a
  per-example loss weight.
- No scheduler or data-driven trigger replaces old adapters. The loops that exist are bespoke
  scripts (`harness-loop`, `ml-engineer-loop`).

The drift is in the linkage model, not the primitives. The existing adapter registry, index,
serving loader, composite merge, suite fold, gates, decisions and rollback are the substrate this
design compiles into.

---

## Target model

| Entity | Owner | Meaning |
|---|---|---|
| **Collection** | inference for knowledge; shared for selectors | Named, reusable data set. `knowledge` collections have sources and snapshots; `sessions` and `feedback` collections are saved selectors. Evaluation collections/splits are never attachable to a strategy. |
| **Review task** | inference | A decision-model task over a session turn. Success review uses the session's producing model; reaction rating uses the next human message as evidence and returns -5..+5. Both write feedback whether or not the turn is later trained. |
| **Strategy** | training | A plugin, base checkpoint, consumed collections, parameters and benchmark suite. Produces one trainable leg adapter. |
| **Benchmark suite** | training | A registered-provider fold over held-out evaluation data. Produces a scalar and components for a pinned target. |
| **Profile** | training/serving | A named composition of strategies with merge weights, merge settings, benchmark weights and one aggregate promotion gate. Produces one composite profile adapter. It is the public model for its users. |
| **Extension** | shared loader | An NPM package contributing definitions and/or implementations to the entities above. |

Flow: sources and uploads populate knowledge collections; session import triggers reviews that
populate feedback collections; a profile run queues one job per strategy leg; each leg builds its
dataset from resolved collections and trains; leg publications stage a new profile composite from
the latest legs; the leg benchmark suites run against the candidate and incumbent composites; the
aggregated score gates publication. Only an improvement publishes a new profile version.

---

## Decisions

### Configuration and naming

`profiles:` is reserved for model profiles. Hardware tiers move to `serviceProfiles:` (with the
active pointer and environment naming migrated or aliased). A compatibility reader detects the
legacy hardware shape and warns; the migration command rewrites it.

New top-level sections are `collections`, `strategies`, `profiles`, `reviews` and `extensions`.
Existing `suites` remain the benchmark-suite fold, with provider names opened to registered
providers. The low-level `adapters` registry remains the compiled runtime representation; the
shipped config no longer defines adapters directly. Legacy `adapters` and `libraries` stay readable
for one release with deprecation warnings and migration support.

A strategy definition compiles to a trainable leaf adapter; a profile definition compiles to a
composite adapter. Names are unique across strategies, profiles and legacy adapters. Collections
are referenced by name and validated against the strategy plugin's declared kinds. Profiles must
have at least two legs, all legs must share a base, and merge weights and benchmark weights are
separate fields. A profile's benchmark authority is the aggregate gate; leg-level gates remain
available for future profiles but are not the engineer's promotion authority.

Job records preserve the strategy/profile identity and resolved collection snapshots. Dataset
manifests record collection snapshot digests and any skipped or ignored inputs.

### Collections and ingestion

Knowledge collections own documents. Uploads and pull sources share one internal ingestion path:
raw bytes, content-hash deduplication, separate source and processed objects, provenance and
licence, named per-document failures, then index/member updates. Uploads must name a collection and
binary content stays binary.

Knowledge sources are `git` (public URL only, no shell interpolation, bounded shallow clone,
recorded ref/commit, path and size limits), `arxiv` (saved searches per collection with persistent
per-search cursors, rate limiting, full-text retrieval and revision tracking) and `uploads`.
Collection sync is durable, single-owner in the inference gateway, manually triggerable and
optionally scheduled. Collection snapshots are immutable and recorded on jobs.

Document processors and chunkers are registries. Markdown, code and JSONL remain core. PDF and Word
processors are delivered as extension packages with their own conversion dependencies; an optional
OCR seam covers scanned material. A processor failure retains the source bytes and is recorded, not
silently skipped.

Evaluation collections (or explicitly declared evaluation splits) are materialised separately and
excluded from every training scope. Benchmarks read only evaluation data.

### Reviews and feedback

Feedback records gain a model-review source distinct from human and legacy self-rating, a review
kind (success or reaction), a validated -5..+5 rating where applicable, success and guidance
fields, and reviewer provenance: model/version, task, prompt/schema version, evidence message ids.
Review ids are collision-safe and idempotent for the same session/message/task/reviewer version.

| Review | Model | Evidence | Stored regardless of training |
|---|---|---|---|
| Success review | the session's producing model by default | the turn and its transcript | yes |
| Reaction rating | configured decision model | the assistant turn plus the next human message | yes |

A turn without a next human message has no reaction rating. Partial or errored sessions are not
treated as complete. When the model is unavailable, reviews stay pending and retry; malformed
output is a named failed review, never a fabricated success or rating.

Guidance is part of the contract. SFT consumes the success verdict and guidance, and uses a
reviewer-supplied improved response when present; otherwise a successful original is the target,
and an unsuccessful turn without an improvement is excluded. KTO consumes the reaction rating as
label and weight, and may emit a reviewer-supplied improved completion as a desirable example
under strategy configuration. Guidance is always recorded in the dataset manifest when consumed.
Human verdicts remain first-class with configurable precedence over model reviews.

### Strategy legs and training

Strategies declare the collection kinds they consume and receive resolved collection inputs. A
profile run creates one job per strategy; the profile is the operator-facing training unit.

`knowledge_embedding` attaches to knowledge collections and keeps the current processed-text,
chunking and deterministic-export behaviour. `corrective_sft` attaches to sessions and
success-review feedback, training on successful turns and improved targets as above. `weighted_kto`
attaches to the same session collection and the reaction-rating feedback collection. Its prompt is
the context before the assistant completion; the next human message is evidence for the rating,
not part of the prompt the served model would see. The sign of the accepted rating gives the label
and |rating|/5 gives the per-example weight.

The worker must apply true per-example KTO loss weights against the pinned Axolotl/TRL version,
recorded in the job manifest. If the pinned trainer cannot be extended cleanly the job fails with
a named error rather than silently substituting dataset sampling. Existing training correctness
defects fixed on this path include rank validation against the serving profile's `max_lora_rank`,
preserving base-model and record provenance through promotion, and not annotating a job with a
version that was only staged. `knowledge_assembled` is removed from the accepted/shipped surface
until its exporter defect is fixed.

### Benchmarks and the profile score

Benchmark providers are a registry. Existing recall, lm-eval and Inspect providers remain and
extension providers can register by name. Suites use the existing fold. Every run records the
target version, test-set digest, provider/version and reviewer identity.

Each strategy names a suite: knowledge fidelity across its evaluation knowledge collections,
behaviour success/quality on held-out reviewed sessions, and preference agreement on held-out
reaction pairs. The engineer aggregate evaluates every leg suite against the candidate profile and
the incumbent profile under identical test sets and reviewer versions, then takes the profile's
weighted mean. Provider failure, missing evaluation data or a partial suite is `unmeasured`; no
partial score is published. The quality gate remains a separate diagnostic, not the promotion
authority. The unused `autoBenchmark` flag is removed or wired to the explicit benchmark pipeline.

### Profile composition and promotion

On a leg adapter publication the training gateway stages a new profile composite from the latest
legs, evaluates the aggregate, and commits only when the candidate beats the incumbent by the
margin. A rejected or unmeasured candidate stays staged and the incumbent serves. Decisions record
per-leg scores, aggregate, weights, test-set digests and reasons. Version numbers are not reused
for staged candidates; the profile version entry records its score so the comparison is auditable.
Candidate rebuilds are serialised so concurrent leg publications cannot interleave index writes.

The public model surface exposes only profiles. `engineer` resolves to the latest profile version
and `engineer@NNNNNN` remains pin-addressable. Legs are internal; benchmark and gate resolution may
target pinned leg adapters. The user mapping and DeepSeek Harness profile default to the engineer
profile; retired adapter names are documented as no longer served.

### Extension packages

A new `@saip/extensions` workspace package defines the public entity types, implementation
contracts, registry names and loader. A package manifest carries an API version and optional
target entries: shared definitions, inference contributions (knowledge sources, processors,
chunkers, review tasks) and training contributions (strategy implementations, benchmark
providers). Definitions are plain data; implementations are registered through the loader. Target
entries keep inference-only dependencies out of training and vice versa. Extensions receive the
context they need through the API and must not import `@saip/inference` or `@saip/training`
internals.

The loader runs in both gateways and the CLI, imports only packages named in `extensions`, checks
the API version and duplicate contribution names, merges package definitions with config, and
fails startup on incompatible or conflicting packages. Packages may depend on other NPM packages
and re-export their contributions; `@saip/extensions` is a peer dependency. Installing is an
explicit operator action through `saip extensions add`, which writes into a controlled extension
root; boot never installs anything and needs no network. `list`, `remove` and `doctor` show
versions, entries and resolved contributions. Installing an extension is a documented trust
decision.

`@saip/profile-engineer` is the first-party profile package and first consumer of this path. It
declares the engineer profile, its three strategies, benchmark suites, review tasks and required
collection names/kinds. Repository URLs, arxiv saved searches and upload targets remain deployment
data in the named collections in `saip.yaml`.

### Orchestration and evidence

A profile run queues only legs whose inputs or parameters changed, does not duplicate queued or
running work, and respects the single-GPU awake/sleep schedule. Inputs become dirty from collection
sync, completed review batches or changed strategy definitions. The profile gate runs after leg
publications; leg failures do not block an already-valid profile version. Automatic triggering
needs an atomic claim/single-writer guard where the current queue does not provide one.

Metrics cover collection freshness and sync failures, pending/failed reviews, per-leg job outcomes,
profile decisions, aggregate score and promotion cadence. Training metrics continue through
Trackio; no secret values are recorded.

---

## Delivery order

1. Composition model, configuration, validation and migration, with a compiled profile registry.
2. Extension SDK, loader and CLI with a fixture package proving contribution and dependency
   packaging.
3. Collections, GitHub/arxiv/upload ingestion, PDF/Word processors and held-out evaluation data.
4. Review service, feedback schema and guidance contract.
5. Strategy leg changes and weighted_kto worker support.
6. Benchmark registry, evaluation data and the profile aggregate gate.
7. Profile orchestration, staged rebuild/promotion and the profile-only public surface.
8. Engineer profile package, shipped config, migration and retirement of old adapters/scripts.
9. Data-driven cadence, observability, docs, changelog and final verification.

Each increment follows the repository's issue, branch, staging and review policy, records its
intent in documentation before behaviour changes, and is verified on the built entry path. The
existing hermetic loop e2e is extended to the profile. Live hardware evidence on the GPU remains
required when the card and driver are reachable; at planning time `nvidia-smi` could not reach the
driver. Real benchmark improvement is not assumed: the gate publishes only a measured aggregate
improvement, and the quality gate stays available as an independent diagnostic.

## Out of scope

Shipping more than one profile, multi-tenant isolation, an external judge-model service beyond
configured SAIP model references, cloud provisioning/automation, scanned-PDF OCR as a core
requirement, and per-example loss weighting for SFT. NPM extension packages cover TypeScript-level
definitions and implementations; a new loss or trainer still requires worker-image Python support.
