# Acceptance B — real corrective_sft run on the RTX 3080

Run: 2026-11-28T16:30:17.229Z · driver: `training/scripts/hardware-run.ts`

| Field | Value |
|---|---|
| Job | `train-20261128-mx0mlyy6-bz0a` |
| Outcome | failed |
| Wall clock | 10s |
| **Peak VRAM** | **2821 MiB** (sampled every 2s from inside the worker, n=5) |
| Dataset | 15 rows, sha256 `2adfe299ea9f7aba…` |
| Config | `jobs/train-20261128-mx0mlyy6-bz0a/axolotl.yaml` |
| Artifact | `undefined` base `undefined` |
| Promoted version | none |
| Error | training_failed: axolotl exited 1 |

## History

```
2026-11-28T16:30:03.822Z  queued
2026-11-28T16:30:06.588Z  running
2026-11-28T16:30:12.155Z  failed  …miniconda3/envs/py3.11/lib/python3.11/site-packages/pydantic/_internal/_fields.py:151: Us
```

## Run log (tail)

```
[saip-training] storage: R2StorageProvider
[saip-training] claiming queued jobs every 3s
[saip-training] Learning API listening on :8712

```
