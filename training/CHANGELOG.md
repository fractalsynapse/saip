# Changelog — @saip/training

## [Unreleased]
### Added
- **An opt-in real-GPU acceptance tier** (`training/tests/gpu-acceptance.test.ts`, #197). §B's hardware run had been executed on the 3080 many times — by hand. The box's form was "a real-GPU `corrective_sft` run on the `full-loop-12gb` profile is an opt-in tagged test", and no such tag existed: nothing in `training/tests` touched a GPU, and no script even referenced the profile by name. Now `GPU_ACCEPTANCE=1 pnpm --filter @saip/training test -- gpu-acceptance` starts its own storage tier, runs `hardware-run` against the real worker, and asserts the artifacts it left: dataset manifest records, 64-hex sha256 per file, weights over 1 MB on disk, and a measured `peak VRAM … MiB`. Without the flag it is reported **skipped**, never passed. Measured here: **1 passed in 36 s** (job `train-20261203-mx7bq1oq-pc4r`, peak 15,171 MiB over 15 samples), and 190 passed / 1 skipped in the default run with no orphaned processes.

### Fixed
- **A live training job died as `No such container: HF_TOKEN`** (#288). The worker's `docker exec` list carried a conditional `PATH` spread followed by `args.splice(2, 0, '-e', 'HF_TOKEN')` — a fixed index into an array whose length varied. With `workerPath` set, the pair landed between `-e` and its value, so docker parsed a later token as the container name. Observed on the first §C run against real R2: engine ready, gateways verified, dsh session exported, job queued, then failed on argv construction. `workerEnvFlags()` builds the list instead; forwarding by name (#244) is unchanged, so the token still never enters argv, `ps`, or the recorded command.

### Added
- **`pnpm --filter @saip/training durability-rehearsal` runs §C's kill/resume procedure as an executable check** (#198). It seeds a production-shaped job record (`running`), its dataset object, the adapter index and the session/feedback records a re-queue needs, then **SIGKILLs** the gateway — no shutdown hook — and boots a new one against the same storage. It fails with a named code unless the job comes back `failed { code: 'interrupted' }`, the dataset bytes and index survive, the surviving job still appears in the paginated listing (no dangling entries), and a re-queue mints a **new** id. `--live` points it at a real bucket. Without `--live` the script prints that it is a rehearsal and **not** the §C proof, because the durable tier is `serve-s3`, whose objects live in memory — the distinction `serve-s3.ts` itself warns against blurring.

### Security
- **Worker log tails are scrubbed of known credential values before they reach the job record** (#258). Axolotl echoes resolved settings into its own output — printed config, telemetry payloads, tracebacks — and everything it printed went verbatim into `history[].detail`, which is then read by `saip status`, any UI, and any log shipper downstream. `redactSecrets()` in `training/src/lib/secret-scan.js` removes the deployment's resolved secret values plus shape-based patterns (AWS-style keys, `Bearer …`, `api_key`/`hf_token`/`password` assignments), and the runner applies it at every `transition(...)` call site. `createApp()` supplies the values by resolving `SCANNED_SECRET_NAMES` best-effort — a locked store degrades to shape-only redaction rather than blocking training. Deliberately scoped to **diagnostic text only**: `scanForSecrets` still asserts over dataset and config bytes instead of rewriting them, because silently altering training data makes a corpus undiagnosable later.

### Fixed
- **An over-length row is now trimmed rather than dropped, so §D's real sessions are trainable** (#255). Skipping was my first fix and the wrong shape: a dsh session's rated turn follows tens of kilobytes of system context, so dropping the row left an empty corpus and a correct refusal but a dead loop. The cut now falls on the **context** — oldest lines are shed until the row fits `sequence_len` — while the question and the rated answer survive intact; only a row whose own question still busts the budget is dropped, and reported. Trimmed rows carry `truncated: true` (the serializer is an allowlist, so an unlisted field is silently lost and the manifest would claim a fidelity the rows do not have), and the manifest records `truncated_records` plus each row's before/after length. Verified on real §D data: the same session that previously exported 1 untrainable 70,025-char row now exports `records: 1, truncated_records: 1, skipped: 0`.

### Fixed
- **A `corrective_sft` target contained its own answer inside its `instruction`** (#255). `shape()` built each row as `instruction: render() + row.content`, so the rated assistant turn was appended to the context and then appended again as the target — `instruction.endsWith(output)` is `true` on the first untouched export from §D's real harness session (70,025-char instruction ending in the 183-char answer). Training on that rewards copying the prompt instead of producing the response, which defeats the exact signal the strategy exists to capture. The file's own header had it right — *"the preceding turns are folded into `instruction` and the rated assistant turn becomes `output`"* — and the code drifted from its documented contract. Existing tests missed it because they only asserted the earlier question was present.
- **Rows too long for `sequence_len` are now reported instead of vanishing** (#255). §D's first loop died as `ValueError: num_samples should be a positive integer… got num_samples=0`: axolotl filters over-length samples with no log line, and an instruction of 70,025 chars against `sequence_len: 4096` left an empty DataLoader three layers from its cause. `exportDataset` accepts `maxInstructionChars`, resolved through the new `resolveSequenceLen()` helper — the *same* precedence the config generator writes (profile < `training.methods.<strategy>` < adapter params < job params), so the dataset can never be filtered against a different limit than the trainer uses (that kind of declared-key drift was #230). Skipped rows appear in the manifest with their length and the limit, and dropping every row still refuses rather than exporting an empty corpus.

### Fixed
- **A failed training job now says why** (#258). `error.message` used to be `axolotl exited 1` while the captured output went only into `history[].detail`; the field an operator reads first was the one that explained nothing, and diagnosing §D's demo required re-running `axolotl train` by hand inside the worker. `message` now carries the last exception-looking line from the output (the traceback, not a telemetry banner that follows it), with the full tail still retained in `detail`.
- **CUDA out-of-memory is its own code, `training_oom`, with the remedy attached** (#258). §P's single-card time-sharing makes OOM the expected outcome of training while the engine serves — previously indistinguishable, in the record, from a configuration fault. The message names `saip sleep` and the `sequence_len` / batch-size levers.

### Changed
- `api-training.mdx` documents `training_oom` / `training_failed` and states where the log tail lives, since "the reason was in the record but not where I looked" is itself the defect #258 came out of.

### Added
- **A leaf promotion now recompiles the composites that use it** (#245, design record §P8 addendum). `training/src/lib/composite-trigger.ts` resolves affected composites from the registry, reads each component's promoted version from the index at call time, and invokes `CompositeMergeService` — chained from the existing `learning/adapter-trained` handler, so no watcher or timer is needed and a composite publish never re-enters the chain. `POST /v1/learning/compiles` requests a merge on demand (explicit components or index-resolved), returns the artifact id with its `composition` and per-file `sha256`, and is mounted behind the bearer guard on the subtree like every other write surface (#225's rule).
- `CompositeMergeService` is installed by `createApp()`, with a `mergeRun` seam mirroring the runner's `run` — without it, the promotion chain could only be exercised by shelling out to a live container, which is exactly why the bug below hid.

### Fixed
- **The promotion chain could stop silently mid-way.** `store.annotate()` threw for a job record that did not exist, and the composite recompile written after it never ran; the rejection landed in a `void` promise and nothing was logged. Observed directly: `coding` advanced to `v000002` and no composite was ever compiled, while nine unit tests on the trigger helper stayed green. Bookkeeping failure is now logged and cannot strand the chain, and a promotion failure whose job record is unwritable logs both reasons instead of vanishing (#245).
- The composite recompile's own failures are reported per composite (`WARNING: N composite(s) failed to recompile: name(code)`) rather than swallowed, and one broken composite no longer blocks its siblings.

### Added
- `CompositeMergeService` + `training/scripts/merge_lora.py`: the merge backend §A's Serve rung was missing (#245). `POST`-style orchestration executes inside the training worker (already holding torch/peft/safetensors, already reached via `docker exec`), merges `weighted_linear` LoRAs by rank concatenation — exact, since `Σ wᵢsᵢ·BᵢAᵢ = [B₁…Bₙ]·[A₁';…;Aₙ']` — and publishes through the same `adapters/<name>/vNNNNNN/` layout the serving side loads, with bytes → manifest (per-file `sha256`) → index last. Verified on real artifacts from #231: two rank-16 adapters merged to rank 32 across 128 modules, worst relative error 2.24e-3 (bf16 rounding) against `gain·Σ wᵢsᵢ·(Bᵢ@Aᵢ)` recomputed independently.

### Fixed
- `CompilePlan` moved to `@saip/shared` rather than being redefined in `training`: inference plans it, training executes it, and two hand-written copies of a cross-package shape is the mistake #233 was paid for.
- The merge's first real run reproduced #240's ownership trap — output landed `0600 root` on the bind mount and the host upload got EACCES. The exec now runs under `umask 0022` with a trailing `chmod -R a+rX`, paths positional rather than interpolated, asserted by the command-shape test.

### Changed
- The promotion manifest's `files` entry is now structured — `{ name, sha256, size }` per file — instead of a bare array of names. `r2-sync` verified every object's bytes and then discarded the evidence; the serving side (#233) needs it to prove the engine loads exactly what was promoted. Pinned by a new test that recomputes each hash from the bucket (#233).

### Fixed
- `corrective_sft` dataset buckets no longer discard rows. #229 treated Axolotl's dataset `weight` as a loss weight and shipped bucket defaults 1.0 / 0.6 / 0.3; the installed schema defines it as a **sampling fraction** (`gt=0.0, le=1.0`, "the dataset is shuffled and subsampled to (weight * dataset_size) examples"), so those defaults randomly deleted 40% of moderate and 70% of light corrections. Every bucket now defaults to 1.0, a declared fraction in (0,1] is honoured, and a value above 1 (e.g. the profile's `magnitude_weights[3]: 1.5`) is clamped rather than dropped — the previous clamp-free path was what made a real run fail validation outright. `dataset/manifest.json` records `weights`, `weights_requested`, `weights_clamped` and `weights_semantics` (#230).

### Added
- `training.methods.<strategy>.enabled` is enforced: a strategy disabled in the profile is refused at `POST /v1/learning/jobs` with `422 method_disabled`, and no job record is created. The section was documented in `reference/configuration.md` and read by nothing (#230).
- Generated Axolotl configs honour `training.methods.<strategy>.*` (notably `sequence_len: 4096`, which `saip.yaml` has always declared) with precedence profile → method → `adapters[].training.params` → job params; `pnpm --filter @saip/training dump-worker-schema` captures the trainer's schema and `tests/axolotl-schema.test.ts` fails on any emitted key Axolotl does not declare — the guard that would have caught `r`, `target_modules` and `hf_token_env` without a GPU (#230).

### Changed
- `corrective_sft` dataset bucket weights come from `training.methods.weighted_kto.magnitude_weights` when the profile declares them; `dataset/manifest.json` records `weights` and `weights_source` (`profile` or `default`) so a dataset says which numbers shaped it (#230).
- The documented public param `epochs` maps to Axolotl's `num_epochs`. Previously both were written-or-ignored depending on spelling: the reference pages and the training tutorial say `epochs`, the trainer declares only `num_epochs`, so a tutorial-following run silently trained at the upstream epoch default (#230).

### Added
- `training/Dockerfile.worker`: a repo-owned Axolotl image (Axolotl @ `de8549a`, transformers 5.22.0 on `pytorch/pytorch:2.14.1-cuda13.0-cudnn9-runtime`, pinned by digest and commit) that can actually load the base model the platform trains against. Both compose files now build from it instead of pulling `winglian/axolotl:main-latest`, whose transformers 4.46.1 rejects `model_type: qwen3_5` (#197b).
- `pnpm --filter @saip/training hardware-run` completed its first real run: 25 s of training on an RTX 3080, an 84,972,248-byte adapter, promoted as `adapters/coding/v000001`, with device-wide peak 13,758 MiB against a 2,866 MiB idle baseline (#197).

### Fixed
- The generated config emitted `r`, `target_modules` and `hf_token_env`, none of which Axolotl's schema declares: `lora_r`/`lora_target_modules` are the real names, and the silent ignoring of the others produced `NoMatchingPeftModuleError` after the model had already loaded. `hf_token_env` was read by nothing at all (#197b).
- `learning_rate` was never emitted, though Axolotl's schema requires it — resolved now from profile → `adapters[].training.params` → job params, with a documented default (#197b).
- `output_dir` pointed inside the job volume (`/app/data/jobs/<id>/output`) while the harvest reads the adapter volume, so a successful training run reported `no_artifact` (#197b).
- Worker outputs arrived `nobody:nogroup 0600`, unreadable by the host-run API that has to hash them; the training exec now sets `umask 0022` and chmods the output directory, both inside the container where the permission exists (#197b).
- `r2-sync` promotion verified binary adapters against a UTF-8-decoded read, so a real `.safetensors` could never match its own bytes; verification now uses `StorageProvider.getBytes`, added to the contract (#197b). verified binary adapters against a UTF-8-decoded read, so a real `.safetensors` could never match its own bytes. Verification now uses `StorageProvider.getBytes` (#197b).
- `-e HF_HUB_TOKEN` forwarded a name `huggingface_hub` does not read; the token now travels as `HF_TOKEN`, by name, so the value never enters argv (#197b).

### Fixed
- The worker invocation `docker exec axolotl-worker axolotl train <cfg>` never started a process: `winglian/axolotl:main-latest` ships the `axolotl` module with no console script, and `docker exec` runs no login shell so the image's conda env is not on `PATH`. The runner now passes that `PATH` explicitly and calls `python -m axolotl.cli.train <cfg>`, both verified by executing them in the container (#197b).
- `tests/runner-composition.test.ts` was not hermetic: it invoked the real `docker` binary against whatever container the developer happened to have running, and on a machine where `axolotl-worker` existed it began an actual training run from a unit test (and blew the timeout). The test pins a container name that cannot exist, so it exercises the default executor without depending on the host (#197b).

### Added
- `docker-compose.hardware.yml` and `scripts/serve-s3.ts` for the hardware acceptance tier (goal file §B): bind-mounted worker volumes so a host-run API and the container see the same job workspace, and a standalone S3-shaped endpoint that gives three separate processes one storage truth. The stand-in prints its own caveat — objects are in memory, so it is not the durability tier (#197).

### Added
- `plugins/r2-sync.ts` (#198b): `promote()` (upload → read-back verify → manifest → index last) and `rollback(name, version)`, wired to `learning/adapter-trained` by the composition root, with the assigned version recorded on the job and a failed promotion marking the job `failed`.

- `lib/axolotl-config.ts`, `lib/secret-scan.ts`, `plugins/axolotl-runner.ts`: P4–P6 of the pipeline — config materialization with documented precedence, a single-flight runner over `docker exec` with `worker_unavailable` / `training_failed` / `no_artifact`, and a scan of dataset/config/record bytes against real secret values. Installed by `createApp()`; the runner does not start itself, because awake/sleep decides when the card is theirs (#197b).

- `corrective_sft` strategy plugin (`plugins/strategy-corrective-sft.ts`), the strategy contract (`lib/strategy.ts`), and `exportDataset()` (`lib/dataset-export.ts`) with byte-determinism plus a canary that proves the comparison bites. The composition root installs the plugin, and the API's accepted strategy list is derived from what is installed (#196b).

- `POST /v1/learning/jobs` resolves the job's scopes before accepting, refusing with a structured `422` (`empty_scope` / `unknown_scope` / `library_not_found`) and writing the refusal as a `failed` record — no event, no materialized config, no silent zero-record dataset (#196).

### Changed
- **`POST /v1/learning/jobs` returns the record, not a summary**: `job_id` is now `id`, and `inherited` carries the `{ strategy, data_scopes }` booleans from `ResolvedJob` instead of re-listing the scopes. No in-repo consumer read the old body; `api-training.mdx` and the training tutorial were updated in the same commit (#197a).

### Added
- `lib/job-store.ts`: the `jobs/<id>.json` + `jobs/_index.json` store — write-ahead `create()`, append-only `history` via `transition()`, index-filtered `list()` that reads objects rather than trusting the index, `sweepInterrupted()` at boot, and `findSecretParam()` enforcing the params rule (#197a).
- `GET /v1/learning/jobs/:id` (typed `404 job_not_found`) and `GET /v1/learning/jobs` with `adapter`/`status`/`limit`/`offset`, mirroring the Data API list shape (#197a).
- Auth now mounts on `/v1/learning/jobs/*`. The previous exact-path mount did not cover the new read route, which would have served every persisted job to anonymous readers — the route-level 401 test was written before the route and fails against the old pattern (#197a, design record §2.5).

- Storage selection at the training root, fail-closed like inference, with the chosen provider named in boot output — the `jobs/` store (#197) and `r2Sync` (#198) are the consumers (#198).
- `SecretsService` now gets `defaultSecretsProvider(env)` instead of a bare `EnvSecrets`: the gateway could not read `SAIP_R2_ACCESS_KEY_ID` from the encrypted store, which the design record assumed it already could (#198).

- Service documentation and Docker Compose scaffold (#1)
