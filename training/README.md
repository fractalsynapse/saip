# SAIP Training Gateway

The training gateway runs Axolotl fine-tuning jobs using processed data read from R2 object storage.
The inference gateway handles all data ingestion and document processing, writing results to R2.
The training gateway reads from R2 and dedicates its GPU entirely to training. It is one of two
core SAIP services (see [root README](../README.md)).

## Design

### Training Pipeline

The training gateway reads processed data from R2 (written by the inference gateway) and converts
it into strategy-specific Axolotl dataset formats using registered training strategy plugins.

```
R2 (processed data from inference gateway)
                ↓
Training Strategy Plugins
├── Knowledge Embedding (completion datasets)
├── Corrective SFT (human verdicts + success-review guidance)
├── Weighted KTO (human verdicts + reaction ratings, per-example loss weights)
└── ...extensible
                ↓
         Axolotl Runner
                ↓
          QLoRA Adapter
                ↓
  Upload to R2 + update index
```

No vector databases, chunking, or embeddings are involved. Training strategy plugins transform
processed intermediate formats from R2 into their specific Axolotl dataset format. They do not
split or chunk data — they transform formats based on rules.

### Single API Surface: Learning API

| API | Path Prefix | Responsibility |
|-----|-------------|----------------|
| **Learning API** | `/v1/learning/*` | Training strategy registration, learning job management, feedback, optimization |

The training gateway exposes only the Learning API. All data ingestion (document upload, session
history, feedback submission) is handled by the inference gateway's Data API (`/v1/data/*`). The
two services communicate through R2: the inference gateway writes processed data, and the training
gateway reads it as input for training jobs. This separation ensures the training GPU is 100%
dedicated to Axolotl fine-tuning.

### Training Strategy Plugin Registry

The training gateway maintains a registry of training strategy plugins. Each strategy declares which
processed data formats it can consume from R2 and produces Axolotl datasets in its required format.

**Training Strategy Plugins** — each implements one learning method:

| Plugin | Consumes (from R2) | Produces |
|--------|---------------------|----------|
| `knowledge_embedding` | Processed documents | Completion-format text sequences |
| `corrective_sft` | Human/legacy verdicts and success reviews | SFT dataset with per-turn weights and review guidance |
| `weighted_kto` | Human/legacy verdicts and reaction ratings | KTO dataset with per-example loss weights |
| *(extensible)* | *(declared types)* | *(strategy-specific Axolotl format)* |

These are **Cordis plugins that register themselves at startup**. A training strategy plugin
implements: "read processed data from R2 → produce Axolotl dataset." Adding a new training method
requires only one new plugin — zero changes to existing code. Document processing is handled
entirely by the inference gateway.

#### The plugin contract, as implemented

A strategy declares three things, and the registry uses all three:

```ts
interface TrainingStrategyPlugin {
  readonly name: string            // canonical snake_case, matched against an adapter's `training.strategy`
  readonly consumes: ScopeKind[]   // which resolved scopes it reads: sessions | feedback | documents | library
  readonly format: string          // the Axolotl dataset format it emits, recorded in the job manifest
  build(input: StrategyInput): StrategyRow[]
}
```

`POST /v1/learning/jobs` accepts a strategy only if a plugin with that name is registered in this
gateway. The list is not a config value: `registeredStrategies` defaults to what `createApp()`
actually installs, so a strategy that resolves at the API but cannot produce a dataset is a test
failure rather than a job that fails at 3am on a rented GPU.

#### `corrective_sft`: what becomes a training target, and what does not

Feedback records carry `session_id`, `message_id`, `reward ∈ [-3, 3]` and `confidence`. The join is on
those real keys, never on positions or timestamps. Each rated assistant turn becomes a row:

```json
{ "role": "assistant", "content": "…", "weight": 0.667, "label": "correct", "created_at": "…",
  "provenance": { "session_id": "sess-1", "message_id": "m-4" } }
```

- `weight = |reward| / 3`, and the sign lives in `label` (`correct` for a positive reward,
  `corrected` for a negative one).

**A negative turn is not an SFT target.** `reward < 0` marks the assistant's *wrong* answer, and the
feedback record stores a note (`feedback_text`), not a replacement completion — nothing in the Data API
yet holds what the user meant instead. Supervised fine-tuning imitates whatever it is fed, so including
that turn with the maximal weight its magnitude implies would train the model to reproduce the mistake
on purpose. `explanation/learning-loop.mdx` states the intended rule (negative turns are *masked*, or
replaced with a corrected response); this pipeline implements the masking half. Rejected turns go to
`jobs/<id>/dataset/rejected.jsonl`, mirrored and hashed for provenance, and are never listed in the
generated config's `datasets:`. They are the `rejected` side of the pair a preference or KTO strategy
needs, so the signal is retained rather than thrown away.

**An unrated message is context only.** It may appear inside a target row's `instruction` so the model
sees what was asked, and it is never itself a target.

#### How weights survive a trainer that cannot read them

**The per-turn weight is quantized, and `weight` does not mean what it looks like.**

Axolotl's dataset entry declares `weight: float | None, gt=0.0, le=1.0`, described in the installed
schema as *"Sampling weight for dataset mixing… the dataset is shuffled and subsampled to
(weight * dataset_size) examples."* It is a **sampling fraction**, not a loss weight, and there is no
per-row or per-turn loss weighting in the SFT path. A per-turn `weight` field inside a JSONL row is
carried by our export and ignored by the trainer.

**The lesson, recorded because it was merged before it was understood:** #229 read that field as a loss
weight and shipped bucket defaults of 1.0 / 0.6 / 0.3. Under the real semantics those numbers did not
"trust weak corrections less" — they *randomly deleted* 40% of the moderate rows and 70% of the light
ones. Nothing failed: the unit tests asserted our own numbers, the hermetic loop never asks Axolotl to
subsample, and the acceptance corpus is four rows, so the loss was invisible until a real run passed a
declared `1.5` and pydantic rejected it for exceeding `le=1.0`. A silent data-loss bug was caught only by
its neighbour crashing.

What the export does now:

| Bucket | Condition | Default `weight` | Meaning |
|---|---|---|---|
| `corrective_sft.strong.jsonl` | `\|reward\| ≥ 2` | `1.0` | every row used |
| `corrective_sft.moderate.jsonl` | `1 ≤ \|reward\| < 2` | `1.0` | every row used |
| `corrective_sft.light.jsonl` | `\|reward\| < 1` | `1.0` | every row used |

Defaults never discard data. `training.methods.weighted_kto.magnitude_weights` may still be declared, and
is applied to **SFT** magnitude-bucket sampling fractions within `(0, 1]` (values above 1 are clamped to
1.0 rather than dropped). It is not the KTO per-example weight: KTO rows carry `weight` from the accepted
verdict and the worker's `saip_kto.SaipKTOTrainer` multiplies each example's KTO loss before the batch
mean. `dataset/manifest.json` records SFT `weights`/`weights_requested`/`weights_clamped` and, for KTO,
`kto_weights` plus `kto_weight_semantics`. Rebuild the worker image from `Dockerfile.worker` before
queueing KTO jobs; an image without `saip_kto` fails rather than training unweighted.

Rows are Alpaca-shaped (`instruction` / `input` / `output`) because that is the single-turn SFT
preprocessor this worker registers; the preceding turns of the conversation are carried in
`instruction`, which keeps the context rule intact inside a format that has no conversation field.
#### Every emitted key must exist in Axolotl's schema

`tests/axolotl-schema.test.ts` loads `fixtures/axolotl-config-fields.json` — 418 field names read from
inside the training image (`pnpm --filter @saip/training dump-worker-schema`, stamped with the image,
its digest and the axolotl/transformers/torch versions) — and fails if the generated config emits a key
Axolotl does not declare.

This exists because three such keys shipped at once: `r` and `target_modules` (Axolotl calls them `lora_r`
and `lora_target_modules`, and ignores the others), and `hf_token_env`, which nothing in the trainer reads.
The first two surfaced as `NoMatchingPeftModuleError` about thirty seconds after a real model had loaded —
the most expensive possible place to discover a name typo — and the third would have been mirrored into a
bucket and replicated to cloud storage as live configuration forever. A key that is valid YAML but
undeclared is not a configuration error; it is a silent no-op.

Regenerate the fixture deliberately when the worker image changes; the guard compares against the snapshot
rather than reaching for a running container, so CI stays hermetic.

The weighted KTO trainer has its own worker-side CPU fixture, because the per-example loss math
cannot be exercised by the TypeScript suite:

```bash
docker run --rm -v "$PWD/training/scripts:/opt/saip:ro" -e PYTHONPATH=/opt/saip \
  saip-axolotl:worker-2026-11-28 python -m unittest discover -s /opt/saip -p 'test_saip_kto.py'
```

`training/Dockerfile.worker` copies `saip_kto.py` into the image and its build probe asserts the pinned
TRL version; rebuild the image before queueing KTO jobs.

#### Determinism is a contract, not a hope

Two exports over identical storage must produce **byte-identical** JSONL. Concretely: rows sorted by
`(created_at, id)` before serialization, keys inside each row in a fixed order, no timestamps or
map-iteration order in the bytes, and the manifest recording `sha256` plus `records`. The suite proves
the comparison actually compares by exporting a deliberately unordered set and asserting the hashes
differ — a hash that can never differ is not a check.

The dataset lands at `jobs/<id>/dataset/corrective_sft.jsonl` in storage. The `training-data` volume
mirror (`/app/data/jobs/<id>/`) is written only when `SAIP_TRAINING_DATA_DIR` names a directory: the
worker sees a volume, the gateway sees whatever it mounted, and inventing a path in code would be a
claim with no artifact behind it.

### Adapter Registry Linkage

Every leaf adapter in the `saip.yaml` registry declares its training linkage — `strategy` plus
`data_scopes` (see [Adapter Definitions](https://fractalsynapse.github.io/saip/reference/adapter-definitions/)).
A learning job targeting an adapter inherits that linkage, so the path from user experience to
updated weights is explicit and auditable:

```
user → users[].adapters.training → adapter definition → training.strategy + data_scopes
         → matching strategy plugin → Axolotl dataset → trained adapter version → R2
```

Composite adapters are **not trainable** — they are compiled by the inference gateway from their
components' promoted versions. Training always targets leaves.

**Gateway plugins** orchestrate training:

| Plugin | Responsibility |
|--------|---------------|
| `training-strategy-registry` | Track registered strategies, load processed data from R2 for matching consumers |
| `learning-api` | Hono HTTP server for strategy listing and job management |
| `axolotl-runner` | Queue and execute Axolotl training jobs, manage GPU allocation |

Plugins communicate through Cordis events:

```
r2/data-updated         — new processed data available in R2 from inference gateway
learning/job-queued     — learning job added to queue
learning/job-started    — Axolotl job running
learning/job-complete   — adapter produced, ready for evaluation
adapter/promoted        — adapter passed evaluation, uploaded to R2
```

### Training Strategies

| Strategy | Input | What it teaches | Axolotl config |
|----------|-------|----------------|----------------|
| Knowledge embedding | Processed documents → completion datasets | Domain familiarity, world model | `type: completion`, continued pretraining |
| Corrective SFT | Feedback-weighted messages | How to correct mistakes, avoid repeating them | Custom SFT with feedback-weighted loss |
| Weighted KTO | Human/legacy verdicts or reaction ratings | Behavioral policy shaping | `rl: kto` with SAIP's per-example weighted KTO trainer |

All strategies consume processed data from R2 (written by the inference gateway) and produce QLoRA
adapters that are uploaded back to R2 for the inference gateway to serve.

### From job record to adapter: what runs, in order

`POST /v1/learning/jobs` only persists a record. Execution is claimed by the runner, and each stage
writes its output before the next one reads it, so a job can be resumed by hand and audited after the
fact:

| Stage | Output | Failure code |
|-------|--------|--------------|
| P1 scope resolution | member keys (at queue time, see the Learning API) | `empty_scope`, `unknown_scope`, `library_not_found` |
| P2–P3 dataset export | `jobs/<id>/dataset/<strategy>.jsonl` + manifest | `no_dataset_rows` |
| P4 config materialization | `jobs/<id>/axolotl.yaml`, mirrored to `<data-dir>/jobs/<id>/` | `no_base_model`, `config_failed` |
| P5 execution | `docker exec -e PATH=<worker env> axolotl-worker python -m axolotl.cli.train /app/data/jobs/<id>/axolotl.yaml` | `worker_unavailable`, `training_failed` |
| P6 validation | `adapter_config.json` + `adapter_model.safetensors` present and non-zero | `no_artifact` |
| P7 promotion | `adapters/<name>/v<N>/` + index (see #198b) | `promotion_failed` |

**Precedence for the generated Axolotl config** (later wins): the `training:` block of the active
service profile in `saip.yaml` → the `adapter:` block (rank, alpha, target modules) → the leaf
adapter's `base` checkpoint → the job's own `params`. The output paths point at the volume mirror, and
the Hugging Face token is referenced **by name** (`SAIP_HF_TOKEN`) and injected into the worker's
environment at execution — it never appears in the stored YAML bytes. A scan test asserts that no
configured secret value appears in the dataset, the config, or the job record.

**The literal command differs from the design record.**
`winglian/axolotl:main-latest` has the `axolotl` module but no `axolotl` console script, and
`docker exec` does not start a login shell, so the image's conda environment is not on `PATH`. The
runner therefore passes `PATH` explicitly and calls `python -m axolotl.cli.train <config>` — axolotl's
entry point takes the config positionally. Both facts were established by running them, and the record
is annotated accordingly.

**Why the runner shells out instead of polling a marker.** A previous design had the worker notice a
file and report back through another file. That is a second, invisible state machine between two
processes: the API would believe one thing while the worker believed another, and the disagreement
would surface as a job stuck in `running`. Here the API process owns the lifecycle, runs
`docker exec`, and treats the exit code as the verdict — a worker that exits 0 having written nothing
is `no_artifact`, not success.

**The API process never holds the GPU.** The worker's `deploy.resources.reservations` in
`docker-compose.yml` is the only reservation, and on a single card training and serving are
time-shared via `saip awake` / `saip sleep`, never run concurrently.

Because `docker exec` requires the daemon, the runner runs where the socket is reachable: a
host-run gateway in development (the supported MVP path). Inside the container it reports
`worker_unavailable` rather than guessing — mounting the Docker socket into the training API was
rejected, as it would hand that container root-equivalent control of the host.

### Background Processing

Training runs as a background process. The Learning API accepts job requests and manages the
training queue, while Axolotl executes asynchronously. The API remains responsive during
training. Training data is read from R2 — the training gateway never ingests data directly.

When operating in "sleep" mode on a single GPU, the inference gateway is stopped and the
training gateway has exclusive GPU access. On separate GPU nodes, both run simultaneously.
In either mode, processed data flows through R2 as the handoff boundary.

### Docker Compose Services

```yaml
services:
  training-api:         # Hono API server (Cordis app)
  axolotl-worker:       # Axolotl training process
  # Future: evaluation service, dataset preprocessing, etc.
```

## The loop, run as a program

`pnpm --filter @saip/training loop-e2e` (after `pnpm -r build`) executes the whole learning loop against
an in-process S3-shaped endpoint, with **no GPU, no cloud credentials and no network sidecar**. CI runs
it as the `Learning loop e2e (hermetic)` step of the `Build & Test Packages` job, so this cannot regress
silently:

```
seed session + feedback  →  queue corrective_sft  →  export dataset + materialize config
  →  execute worker (a `docker` shim on PATH)  →  validate artifact  →  promote v1  →  index
  →  restart the inference gateway  →  coding@latest resolves v1 from the bucket
  →  queue again  →  promote v2, latest=2, v1 retained
```

It is not a substitute for the unit suites — it is the only check that the two gateways agree. It
exists because a test that builds one app in-process cannot see a path, key name, or index shape
disagreement between services, and it has already caught two: the mirror/layout mismatch in
`lib/workspace.ts`, and the training gateway exiting 0 without ever binding its port (#218).

The `docker` shim is deliberate. The runner's entire contract with the worker is a command line, an
exit code, and an output directory, so a shim exercises the same boundary; if the runner ever passes a
path the worker cannot read, the shim fails and the job lands in `training_failed`.

## Hardware acceptance tier (goal file §B)

The hermetic loop above proves the plumbing. Proving it on the card is a separate, documented run,
because the containerized API cannot reach the Docker daemon and live R2 credentials were scoped to
acceptance C:

```bash
mkdir -p var/training-data var/adapter-output var/model-cache
docker compose -f training/docker-compose.hardware.yml up -d axolotl-worker

# one storage truth, three processes
pnpm --filter @saip/training serve-s3            # prints "<endpoint> <bucket>"

SAIP_STORAGE= SAIP_R2_ENDPOINT=<endpoint> SAIP_R2_BUCKET=<bucket> \
SAIP_R2_ACCESS_KEY_ID=… SAIP_R2_SECRET_ACCESS_KEY=… \
node inference/dist/index.js                      # seed sessions + feedback here

SAIP_R2_ENDPOINT=<endpoint> SAIP_R2_BUCKET=<bucket> … \
SAIP_TRAINING_DATA_DIR=$PWD/var/training-data \
SAIP_ADAPTER_OUTPUT_DIR=$PWD/var/adapter-output \
SAIP_TRAINING_RUN=1 node training/dist/index.js   # claims, exports, trains, promotes
```

`training/docker-compose.hardware.yml` exists because a host process cannot write into a Docker
*named* volume by path: the acceptance run needs the gateway's writes and the worker's reads to be the
same directory, which is what binds them. VRAM is sampled from the host during the run and recorded as
a profile row in `docs/reports/`, not recalled from memory.

## Configuration

Service-specific settings live under the `training:` key in `saip.yaml`. See
[`saip.schema.yaml`](../saip.schema.yaml) for the full schema.

## Development

```bash
cd training
pnpm install
pnpm dev          # Start development server
pnpm test         # Run tests
```
