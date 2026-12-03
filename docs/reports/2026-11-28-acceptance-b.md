# Acceptance B — real corrective_sft run on the RTX 3080

Run: 2026-12-03T12:14:30.000Z · driver: `training/scripts/hardware-run.ts`

| Field | Value |
|---|---|
| Job | `train-20261203-mx7inuc4-peuu` |
| Outcome | succeeded |
| Wall clock | 31s |
| **Peak VRAM** | **11042 MiB** (sampled every 2s from inside the worker, n=15) |
| Dataset | 4 rows, sha256 `b10c9df0ba246ed5…` |
| Sequence length | `4096` — read from `training.methods.<strategy>` (#230); a peak without its configuration is not a measurement |
| Config | `jobs/train-20261203-mx7inuc4-peuu/axolotl.yaml` |
| Artifact | `/home/adrian/Projects/saip/var/adapter-output/train-20261203-mx7inuc4-peuu` base `Qwen/Qwen3.5-4B` |
| Promoted version | 1 |
| Error | none |

## History

```
2026-12-03T12:13:55.924Z  queued
2026-12-03T12:13:58.557Z  running
2026-12-03T12:14:25.732Z  succeeded
        exit 0; artifact at /home/adrian/Projects/saip/var/adapter-output/train-20261203-mx7inuc4-peuu
```

## Run log (tail)

```
[saip-training] storage: R2StorageProvider
[saip-training] claiming queued jobs every 3s
[saip-training] Learning API listening on :8712
[saip-training] composite "default-agent" not compiled: component "general" has no promoted version
[saip-training] WARNING: 1 composite(s) failed to recompile: default-agent(merge_component_missing)

```

<!-- analysis: preserved across runs -->
## Outcome: MET twice — and the second run invalidated a mechanism the first one proved

Two successful hardware runs on the RTX 3080 Laptop, both promoting `adapters/coding/v000001`:

| Run | `sequence_len` | Device peak | Idle desktop baseline | Job-attributable peak | Outcome |
|---|---|---|---|---|---|
| `train-20261128-mx0rjice-sxjd` (18:48Z) | **unset — Axolotl's default** | 13,758 MiB | 2,866 MiB | ≈ 10.9 GiB | succeeded, promoted |
| `train-20261128-mx0up7o0-n7el` (20:17Z) | **4096, from `training.methods`** | 14,315 MiB | 3,368 MiB | ≈ 11.2 GiB | succeeded, promoted |

Both: seed over HTTP with bearer auth → scope resolution → bucketed export (4 trained rows, 4 rejected
excluded, `sha256 df0859e42259…`) → container-scoped config → `docker exec` → ~25 s of training →
`adapter_model.safetensors` **84,972,248 bytes** → promoted with byte-exact read-back.

The baseline is quoted as a range because it was re-measured between runs and moved 502 MiB; a single
subtrahend presented as "the job's peak" would be false precision. The two rows also differ in *what they
measured*, which is why the first figure cannot stand in for the second: nothing read
`training.methods.<strategy>.sequence_len` before #230, so run 1 trained at Axolotl's default context
length while `saip.yaml` said 4096.

**Stack** (`saip-axolotl:worker-2026-11-28`, built from `training/Dockerfile.worker`): Axolotl 0.21.2.dev0
@ `de8549a`, transformers **5.22.0**, torch 2.14.1+cu130, driver 595.99.02, sm_86. Candidate versions were
tested inside containers, not read off changelogs: 4.46.1 / 4.57.6 / 5.20.1 all reject `qwen3_5`; 5.24.1
supports it but Axolotl 0.21.1 imports `BloomPreTrainedModel`, which 5.24 removed.

## The 12 GB line: answered, with the answer's limits named

At the profile's own 4096-token configuration, the training phase peaked at **≈11.2 GiB of process
memory**, which fits a 12 GiB budget. On a headless instance (no compositor holding ~3 GiB) the device
would read ≈11.4 GiB for this job. So the first branch of the acceptance — "a profile demonstrably
completes within 12 GB" — is met **for the training phase**, and train/serve must be sequential phases:
14,315 MiB device peak against 16,384 MiB total leaves no room to hold an AWQ engine simultaneously.

What this does **not** license saying:

- **This is not a long-context measurement.** The corpus is 4 short conversations. `sequence_len: 4096`
  sets the ceiling; it does not fill it. Activation memory scales with actual tokens, so a corpus of
  genuinely long turns would peak higher, and nothing here bounds that. The number describes the
  mechanism at the configured limit, not a worst case.
- One adapter, one dataset, one card, one run. The variance between runs is unknown (both were 31 s and
  within ~560 MiB of device peak, which is encouraging but is n=2).
- "Peak" is a 2-second poll, so a shorter spike between samples is invisible.

## The bug the second run caught, in the report's own words

Run 1 promoted successfully with bucket weights 1.0 / 0.6 / 0.3, which #229 had implemented believing
Axolotl's dataset `weight` was a loss weight. The installed schema says otherwise — `gt=0.0, le=1.0`,
*"the dataset is shuffled and subsampled to (weight * dataset_size) examples"* — so those defaults had been
**randomly deleting 40% of moderate and 70% of light corrections**, and every check above the hardware was
green while doing it. Run 2 only surfaced it because wiring `magnitude_weights` produced a declared `1.5`
that pydantic rejected outright. A silently lossy default was discovered by its neighbour crashing.

Fixed: every bucket defaults to 1.0 (no row discarded), a declared fraction in (0,1] is honoured, and
values above 1 are clamped to 1.0 rather than dropped — the strongest signal must never be the one that
vanishes. `dataset/manifest.json` now records `weights`, `weights_requested`, `weights_clamped` and
`weights_semantics` so a dataset states what its numbers mean. Per-turn loss weighting remains impossible
without a custom Axolotl preprocessor and is open in #196.

## Bugs this hardware run found that no fixture could (#227–#231, #230)

| Defect | Why nothing caught it |
|---|---|
| `dataset:` written as a host path | unit test passed `dataDir: '/app/data'`, making host and container identical |
| `docker exec … axolotl train` — no console script, no login shell | only a real container exercises argv |
| Composition test invoked real `docker` against any live container | started an actual job from a unit test |
| Driver polled without its bearer token | read 401 as "not finished", spun to the 45-minute timeout |
| `r` / `target_modules` / `hf_token_env` — valid YAML, undeclared keys | `NoMatchingPeftModuleError` ~30 s after loading; the token key was simply dead |
| Required `learning_rate` never emitted | failed validation after the model had loaded |
| `output_dir` in the job volume, not the adapter volume | a **successful** run reported `no_artifact` |
| Worker outputs `nobody:nogroup 0600` | the host API cannot hash what it cannot open |
| `StorageProvider.get()` decoded UTF-8 | binary adapters could never round-trip; the contract test asserted only `typeof … === 'string'` |
| Dataset `weight` read as a loss weight | deleted rows silently; asserted only against our own constants |
| `training.methods` read by nothing | a documented control (`enabled: false`) that never refused a job |

The pattern is consistent and worth stating for the next reader: every one of these was invisible because
some layer was asserting against a value **it had chosen itself** — a fixture `dataDir`, a text "adapter",
an injected middleware, our own weight constants, a config file nobody re-read. None of them required
cleverness to fix; all of them required actually crossing the boundary once.

## Reproducing

```sh
mkdir -p var/training-data var/adapter-output var/model-cache
docker compose -f training/docker-compose.hardware.yml build axolotl-worker   # first time only
docker compose -f training/docker-compose.hardware.yml up -d axolotl-worker
pnpm --filter @saip/training serve-s3 &                      # prints its own endpoint; there is no --port
SAIP_R2_ENDPOINT=<printed> SAIP_R2_BUCKET=<bucket> \
  SAIP_R2_ACCESS_KEY_ID=<id> SAIP_R2_SECRET_ACCESS_KEY=<secret> \
  pnpm --filter @saip/training hardware-run
```

Anything after the marker above survives the next run; the tables regenerate, the findings do not.
