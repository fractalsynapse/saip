# Acceptance B — real corrective_sft run on the RTX 3080

Run: 2026-11-28T18:48:41.183Z · driver: `training/scripts/hardware-run.ts`

| Field | Value |
|---|---|
| Job | `train-20261128-mx0rjice-sxjd` |
| Outcome | succeeded |
| Wall clock | 31s |
| **Peak VRAM** | **13758 MiB** (sampled every 2s from inside the worker, n=15) |
| Dataset | 4 rows, sha256 `df0859e422594583…` |
| Config | `jobs/train-20261128-mx0rjice-sxjd/axolotl.yaml` |
| Artifact | `/home/adrian/Projects/saip/var/adapter-output/train-20261128-mx0rjice-sxjd` base `Qwen/Qwen3.5-4B` |
| Promoted version | 1 |
| Error | none |

## History

```
2026-11-28T18:48:07.070Z  queued
2026-11-28T18:48:09.851Z  running
2026-11-28T18:48:35.008Z  succeeded
        exit 0; artifact at /home/adrian/Projects/saip/var/adapter-output/train-20261128-mx0rjice-sxjd
```

## Run log (tail)

```
[saip-training] storage: R2StorageProvider
[saip-training] claiming queued jobs every 3s
[saip-training] Learning API listening on :8712

```
<!-- analysis: preserved across runs -->

## Outcome: MET — a real `corrective_sft` run trained on the 3080 and promoted its adapter

Job `train-20261128-mx0rjice-sxjd`, 2026-11-28T18:48Z. Queued → running → **succeeded** in 25 s of worker
execution, promoted as `adapters/coding/v000001`, artifact `adapter_model.safetensors` **84,972,248 bytes**
(81 MiB LoRA, r=16 on 7 target modules), verified by reading the object back from the bucket and
comparing bytes.

**Stack that actually ran** (`saip-axolotl:worker-2026-11-28`, built from `training/Dockerfile.worker`):

| Component | Version | How established |
|---|---|---|
| axolotl | 0.21.2.dev0 @ `de8549a` | installed from commit, imported in build probe |
| transformers | **5.22.0** | registers `qwen3_5`; 4.46.1/4.57.6/5.20.1 do not |
| torch | 2.14.1+cu130 | matches the base image's CUDA 13.0 runtime |
| GPU / driver | RTX 3080 Laptop 16384 MiB, driver 595.99.02, sm_86 | queried inside the container |

**VRAM.** Device-wide peak **13,758 MiB** (n=15 samples at 2 s intervals, sampled from inside the worker).
Idle device usage in the same session after the run: **2,866 MiB** (the desktop). So the training process
itself peaked around **10,892 MiB ≈ 10.6 GiB**. Both numbers are recorded because they answer different
questions: 13,758 is what the card held; 10,892 is what the job cost.

**Dataset.** 8 rated turns in, **4 trained targets** (all landed in `corrective_sft.strong.jsonl`, w=1) and
**4 rejected rows excluded** from the config and kept in `rejected.jsonl`. `sha256 df0859e42259…` covers
the trained bytes only.

## What the 12 GB line can and cannot claim from this

`corrective_sft` cost ~10.9 GiB of process memory at **axolotl's default sequence length**, which is what
the generated config actually used — see the caveat below. On that measurement the training phase fits
inside a 12 GB budget on this card alongside a ~2.9 GiB desktop, and train/serve must be sequential
phases rather than simultaneous (a bf16 4B load plus this peak exceeds 16 GB).

This does **not** close the 12 GB line, because the profile's intended `sequence_len: 4096` was not in
force, and because serving was not exercised with this adapter.

## Caveats, stated rather than smoothed over

1. **`training.methods.<strategy>.sequence_len` is not wired.** `saip.yaml` declares 4096 for
   `corrective_sft`; `buildAxolotlConfig` reads only the top-level `training.sequence_len`, which the
   profile does not set, so the generated config omitted it and axolotl used its own default. A
   documented knob the pipeline ignores is the exact class of defect this project keeps having to
   chase, and the measured number above must not be read as a 4096-token measurement. Filed as #230.
2. **"→ served" is proven only through the bucket, not through vLLM.** The adapter trained against the
   **bf16** `Qwen/Qwen3.5-4B` checkpoint, while `model.base` serves an **AWQ 4-bit** build. A LoRA whose
   target modules were fitted to bf16 linears is not validly loadable onto that quantized graph, so
   promoting it does not mean the gateway can answer with it. Making §B's last step real needs either
   merging the adapter into bf16 weights and serving that (≈8 GiB weights + KV, feasible at 16 GB but not
   alongside training) or aligning `model.base` with the trained base. Deliberately not asserted here.
3. **One promoted version, one dataset of 4 rows.** This proves the mechanism executes and the artifact
   is real; it says nothing yet about whether the adapter changes behaviour in a measurable way. The
   goal's "measurably better" bar remains open.

## Bugs this run found, all fixed on this stack

| Defect | Why no test caught it |
|---|---|
| `dataset:` written as a host path | unit test passed `dataDir: '/app/data'`, making host and container identical (#227) |
| `axolotl train` — no console script; `docker exec` runs no login shell | only a real container exercises it (#228) |
| composition test ran real `docker` against any live container | host-dependent unit test (#227) |
| driver polled without its bearer token, read 401 as "not finished" | harness, not product |
| generated config's `r` / `target_modules` ignored by axolotl | keys valid as YAML, meaningless to the trainer; `NoMatchingPeftModuleError` only after the model loaded |
| `learning_rate` absent | axolotl requires it; failed after ~20 s of loading |
| `output_dir` pointed into the job volume, not the adapter volume | training succeeded and promotion reported `no_artifact` |
| worker outputs unreadable by the host (`nobody:nogroup 0600`) | host-run API cannot hash what it cannot open |
| `StorageProvider.get()` UTF-8-decodes; promotions could not verify binary adapters | the contract test asserted only that `get` returned a string |
| `hf_token_env` written, mirrored, replicated — read by nothing | a dead key in an otherwise plausible config |
| `-e HF_HUB_TOKEN` forwarded a name huggingface_hub never reads | gated downloads would have failed confusingly |
| loop e2e trained with an ASCII fake artifact | the text fixture could not fail on the binary path (#230 follow-up: the shim now writes non-UTF-8 bytes) |

## Reproducing

```sh
mkdir -p var/training-data var/adapter-output var/model-cache
docker compose -f training/docker-compose.hardware.yml build axolotl-worker   # first time only
docker compose -f training/docker-compose.hardware.yml up -d axolotl-worker
SAIP_R2_ENDPOINT=… SAIP_R2_BUCKET=… SAIP_R2_ACCESS_KEY_ID=… SAIP_R2_SECRET_ACCESS_KEY=… \
  pnpm --filter @saip/training hardware-run
```
