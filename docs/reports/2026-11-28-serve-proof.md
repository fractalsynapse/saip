# Serve proof — does the promoted adapter answer?

Run: 2026-11-29T00:06:04.765Z · script: `training/scripts/serve-proof.ts` · engine kept: false

| Field | Value |
|---|---|
| GPU | 16384 MiB total, 3366 MiB in use before the engine started |
| Engine arguments | `--model QuantTrio/Qwen3.5-4B-AWQ --served-model-name saip-instruct saip-systemone --max-model-len 65536 --gpu-memory-utilization 0.6875 --language-model-only --max-num-seqs 128 --enable-lora --max-loras 4 --max-lora-rank 16 --host 0.0.0.0 --port 8000` — full-loop-12gb (auto), utilization 0.6875, ceiling 11 GiB |
| Base checkpoint | `QuantTrio/Qwen3.5-4B-AWQ` |
| Adapter requested through the gateway | `coding` → served as `coding@000002` |
| Adapter bytes materialized to the shared volume | yes, under /var/adapter-cache/coding |
| Gateway HTTP status | 200 |
| Base control | model `saip-instruct` (from the engine's own list), HTTP 200 |
| **Outputs differ** | **NO — identical bytes; adapter effect not demonstrated** |

## Prompt (identical, temperature 0)

What is the safest way to undo the most recent rebase in git? Answer in one short sentence.

### Through the gateway, model `coding`

Thinking Process:

1.  **Analyze the Request:**
    *   Question: "What is the safest way to undo the most recent rebase in git?"
    *   Constraint: "Answer in one short sentence."

### Direct to the engine, base model only

Thinking Process:

1.  **Analyze the Request:**
    *   Question: "What is the safest way to undo the most recent rebase in git?"
    *   Constraint: "Answer in one short sentence."

## Engine lines mentioning LoRA/adapters

```
(none in the last 25 lines)
```

## Reading this honestly

- **Identical outputs do not prove the adapter is inert.** A single prompt at temperature 0 on a
  4-row LoRA can legitimately produce the same sentence. The claim this row supports is only
  "the request reached the engine and was answered"; a behavioural difference needs a prompt set the
  adapter was trained on, which the acceptance corpus is not. Recording both texts is the point — the
  judgement stays visible instead of being asserted.
- **A 200 from the gateway with no materialized bytes is the failure mode #234 was built to prevent**
  (base weights answering under an adapter's name), so the "materialized" row is checked before the text.
- Sequential phases only: training had to be finished and its container idle before the engine started,
  per the single-GPU awake/sleep contract.
<!-- analysis: preserved across runs -->

## What this run establishes

**The `served` rung of §B happened on real hardware.** A fresh inference-gateway process read
`adapters/_index.json` from the bucket, found `coding` at v2, downloaded the adapter bytes, verified each
against the promotion manifest's `sha256`, wrote them to the shared volume, registered them with vLLM 0.31.0
via `/v1/load_lora_adapter`, and served `coding@000002` on a request that named only `coding`. HTTP 200,
with the engine's own model list showing the adapter as a distinct name.

That is the first time this platform has closed the loop end to end on a real card: experience → dataset →
Axolotl → R2 → **served**. Everything before #234 stopped at "the adapter is in the bucket".

## What it does not establish

**`Outputs differ: NO`, and that is the honest reading.** At `temperature: 0` on one prompt, a rank-16
LoRA trained for 1 epoch on 4 rows produced byte-identical output to the base model. Two things are
compatible here: the LoRA math genuinely executed (see the kernel row in the table), and it was not enough
to change a greedy decode. That is what a 4-row corpus should do — it is not evidence the pipeline is
broken, and it is not evidence the adapter helps either.

The measurement that would decide the question is #196's operator-observed validation: a prompt set drawn
from what the adapter was trained on, or enough experience to shift the distribution. Recording "differed:
NO" rather than quietly dropping the row is the point — a claim of improvement would be unsupported here,
and the row that makes it unsupported is the row worth keeping.

## Why the control needed fixing

The first run of this script reported `Outputs differ: YES` — and was wrong. The base-model control asked
the engine for `QuantTrio/Qwen3.5-4B-AWQ`, which `renderVllmArgs` does not publish: the server answers to
`--served-model-name saip-instruct saip-systemone`. The control returned 404 and the comparison became
"adapter text vs an error string". Fixed by reading the engine's own `/v1/models` list, which is also the
correct way to ask this question in general — the name you send must come from the thing serving it.

Worth stating plainly: **a comparison that silently degrades into an error still reports a difference.**
Any harness that measures "did the output change" has to assert the control succeeded, not merely that it
returned something.

## Engine provenance

`saip-vllm:v0.31.0`, built from `inference/vllm.Dockerfile` on the pinned base
`vllm/vllm-openai:v0.31.0` (`sha256:c1c9f6fd…`), launched with `ENGINE_ARGS` supplied by
`ProfileService` resolving `full-loop-12gb` (auto) from a live GPU probe — utilization 0.6875, ceiling
11 GiB, `--max-num-seqs 128`, `--language-model-only`, 65,536-token context, 4 LoRA slots at rank 16.

The script originally hand-wrote those flags with a fabricated utilization figure (0.35) and overrode the
image's entrypoint, which silently dropped the three flags the image appends — including the tool-call
parser, so the gateway's requests would not have behaved as in production. It now goes through the real
profile machinery, which immediately refused to start when free VRAM was insufficient (the earlier
5.1 GiB reading) instead of launching a config that would thrash. That refusal was correct and is the
behaviour `hardware-profiles.md` documents.

## Reproducing

```sh
docker build -f inference/vllm.Dockerfile -t saip-vllm:v0.31.0 inference
pnpm --filter @saip/training hardware-run          # train + promote (sequential: engine must be down)
pnpm --filter @saip/training serve-proof           # wake engine, load, compare
```

Sequential phases only. The training run peaks near 14 GiB device-wide and the engine needs an 11 GiB
ceiling; they do not coexist on this 16 GB card, which is the awake/sleep contract in
`explanation/architecture.md`.
