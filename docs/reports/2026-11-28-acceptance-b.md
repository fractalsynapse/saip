# Acceptance B — real corrective_sft run on the RTX 3080

Run: 2026-11-28T16:35:24.916Z · driver: `training/scripts/hardware-run.ts`

| Field | Value |
|---|---|
| Job | `train-20261128-mx0mskcl-ikyl` |
| Outcome | failed |
| Wall clock | 10s |
| **Peak VRAM** | **2994 MiB** (sampled every 2s from inside the worker, n=5) |
| Dataset | 15 rows, sha256 `2adfe299ea9f7aba…` |
| Config | `jobs/train-20261128-mx0mskcl-ikyl/axolotl.yaml` |
| Artifact | `undefined` base `undefined` |
| Promoted version | none |
| Error | training_failed: axolotl exited 1 |

## History

```
2026-11-28T16:35:11.493Z  queued
2026-11-28T16:35:14.270Z  running
2026-11-28T16:35:20.000Z  failed
        …miniconda3/envs/py3.11/lib/python3.11/site-packages/pydantic/_internal/_fields.py:151: UserWarning: Field "model_kwargs" has conflict with protected namespace "model_".
        
        You may be able to resolve this warning by setting `model_config['protected_namespaces'] = ()`.
          warnings.warn(
        Traceback (most recent call last):
          File "<frozen runpy>", line 198, in _run_module_as_main
          File "<frozen runpy>", line 88, in _run_code
          File "/workspace/axolotl/src/axolotl/cli/train.py", line 58, in <module>
            fire.Fire(do_cli)
          File "/root/miniconda3/envs/py3.11/lib/python3.11/site-packages/fire/core.py", line 135, in Fire
            component_trace = _Fire(component, args, parsed_flag_args, context, name)
                              ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
          File "/root/miniconda3/envs/py3.11/lib/python3.11/site-packages/fire/core.py", line 468, in _Fire
            component, remaining_args = _CallAndUpdateTrace(
                                        ^^^^^^^^^^^^^^^^^^^^
          File "/root/miniconda3/envs/py3.11/lib/python3.11/site-packages/fire/core.py", line 684, in _CallAndUpdateTrace
            component = fn(*varargs, **kwargs)
                        ^^^^^^^^^^^^^^^^^^^^^^
          File "/workspace/axolotl/src/axolotl/cli/train.py", line 29, in do_cli
            parsed_cfg = load_cfg(config, **kwargs)
                         ^^^^^^^^^^^^^^^^^^^^^^^^^^
          File "/workspace/axolotl/src/axolotl/cli/__init__.py", line 425, in load_cfg
            cfg = validate_config(
                  ^^^^^^^^^^^^^^^^
          File "/workspace/axolotl/src/axolotl/utils/config/__init__.py", line 242, in validate_config
            AxolotlConfigWCapabilities(
          File "/root/miniconda3/envs/py3.11/lib/python3.11/site-packages/pydantic/main.py", line 171, in __init__
            self.__pydantic_validator__.validate_python(data, self_instance=self)
        pydantic_core._pydantic_core.ValidationError: 1 validation error for AxolotlConfigWCapabilities
          Value error, either datasets or pretraining_dataset is required [type=value_error, input_value={'base_model': 'Qwen/Qwen...e_capability': 'sm_86'}}, input_type=dict]
            For further information visit https://errors.pydantic.dev/2.6/v/value_error
        
        [2026-11-28 16:35:17,618] [INFO] [real_accelerator.py:203:get_accelerator] Setting ds_accelerator to cuda (auto detect)
        [2026-11-28 16:35:17,986] [INFO] [root.spawn:60] [PID:4014] gcc -pthread -B /root/miniconda3/envs/py3.11/compiler_compat -DNDEBUG -fwrapv -O2 -Wall -fPIC -O2 -isystem /root/miniconda3/envs/py3.11/include -fPIC -O2 -isystem /root/miniconda3/envs/py3.11/include -fPIC -c /tmp/tmpkks4nnt8/test.c -o /tmp/tmpkks4nnt8/test.o
        [2026-11-28 16:35:18,001] [INFO] [root.spawn:60] [PID:4014] gcc -pthread -B /root/miniconda3/envs/py3.11/compiler_compat /tmp/tmpkks4nnt8/test.o -laio -o /tmp/tmpkks4nnt8/a.out
         [WARNING]  Please specify the CUTLASS repo directory as environment variable $CUTLASS_PATH
         [WARNING]  sparse_attn requires a torch version >= 1.5 and < 2.0 but detected 2.3
         [WARNING]  using untested triton version (2.3.1), only 1.0.0 is known to be compatible
        
```

## Run log (tail)

```
[saip-training] storage: R2StorageProvider
[saip-training] claiming queued jobs every 3s
[saip-training] Learning API listening on :8712

```
<!-- analysis: preserved across runs -->

## What the run proves so far

Stages 1–4 executed against the real container, over HTTP, with production-shaped auth:

1. The inference gateway accepted a session and 8 feedback records through the Data API **with a bearer
   token** (#225 means it refuses without one), writing them to the S3 stand-in.
2. The training gateway resolved the adapter's scopes to member keys, refused nothing, and created a
   `queued` record.
3. `exportDataset` produced canonical JSONL in the bucket **and** in the volume directory; `sha256` was
   recorded on the job.
4. `materializeConfig` wrote `/app/data/jobs/<id>/axolotl.yaml`, container-namespaced, no host path,
   no secret value.
5. `docker exec` started the real `axolotl` entry point, which **loaded, validated, and exited 1 with a
   verbatim pydantic error** — and the runner recorded the cause in `history`, not just an exit code.
6. Peak VRAM sampled from inside the worker during the attempt: ~2,994 MiB (model was never loaded —
   see blocker A — so this is a floor, not a training measurement).

The loop's plumbing through P4 is therefore demonstrated on real processes with a real worker binary.
What is **not** demonstrated is a completed training run, an artifact, a promotion from a real train, or
measured training VRAM. Acceptance B is not met.

## Blocker A — the worker image cannot load the pinned base model

`winglian/axolotl:main-latest` carries **transformers 4.46.1** and **torch 2.3.1+cu121** (measured in
the container; the current transformers release line is 5.24.x). Loading `Qwen/Qwen3.5-4B` fails:

```
ValueError: The checkpoint you are trying to load has model type `qwen3_5` but Transformers
does not recognize this architecture.
```

The tag says `latest` and the stack is roughly a year old, so pinning by tag buys nothing here.
No combination of config fields makes this work; it is an image problem.

## Blocker B — the exported dataset is not an Axolotl dataset

Axolotl's validator rejects the generated config with:

```
Value error, either datasets or pretraining_dataset is required
```

It expects `datasets: [{path, type}]` where `type` names a registered preprocessor (`alpaca`,
`sharesgpt`, `chat_template`, `pretokenized`, …), and its weight knob is **per dataset, not per turn**.
The design record's P2 row shape — `{role, content, weight: |reward|/3, label, provenance}` — is
therefore not consumable by stock Axolotl, and a per-turn `weight` on a row would be silently ignored.
Mapping the intent onto the tool means choosing between: bucketing rows into several `datasets` entries
weighted by magnitude, keeping per-turn weights as provenance only, or growing a custom preprocessor
into the worker image. That is a design decision, not a code cleanup, so it is not made here.

## Bugs found by running it, all fixed on this branch

| Bug | How it was invisible |
|---|---|
| `dataset:` in the generated config was a **host** path | the unit test passed `dataDir: '/app/data'`, so host and container strings were identical |
| `docker exec … axolotl train` — no such console script, and `docker exec` runs no login shell | only exercised by a real container |
| composition test ran the real `docker` binary against any running container | started an actual training job from a unit test; timed out |
| driver polled without a bearer token | treated a 401 body as "not finished" and spun to the 45-minute timeout |
| driver asserted `/health` before the port was bound | reported `fetch failed` as if the gateway were broken |
| runner/report truncated logs from the head | the explanatory last line of a traceback was the part thrown away |

## Next actions

- Decide the worker image: a repo-owned `training/Dockerfile.worker` pinning axolotl + transformers +
  torch at a combination verified by loading `Qwen/Qwen3.5-4B`, or a different base model that matches
  what `model.base` serves.
- Decide the dataset mapping for per-turn weights (above), then record it in the design record so the
  export format and the trainer agree.
- Re-run this script; the measured table regenerates and this analysis is preserved.
