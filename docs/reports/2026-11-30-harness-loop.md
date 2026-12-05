# §D harness-side closed loop — one real iteration (#255)

Run: 2026-11-30, ~11:40–12:00 UTC-5
Hardware: NVIDIA GeForce RTX 3080 Laptop GPU (16 GiB), vLLM 0.31.0, Axolotl worker image
`saip-axolotl:worker-2026-11-28`, harness image `saip-dsh:0.2.2-rc.5`
Staging at run time: `9f21536`

Storage tier: **S3 stand-in** (`training/scripts/serve-s3.ts`), not a live R2 bucket. §A's storage rung and
§C's durability claim are **not** exercised here and are not claimed by this report.

## What ran, in order

| # | Step | Evidence |
|---|---|---|
| 1 | dsh session against `coding@1` | `session-3706757c-6abe-439b-aa00-02c29782253e`, 11 exported messages, 6 tool events |
| 2 | `saip bridge dsh` into the Data API | `sessions/sess-20261130-001`, plus **2 `feedback/` records** on real message ids |
| 3 | `corrective_sft` job accepted | `train-20261130-mx3i6ylx-l1bk`, scopes `sessions` + `feedback` |
| 4 | Dataset export | `records: 1`, `truncated_records: 1`, `skipped: 0`, sha256 `877d2d25d33ec977…` |
| 5 | First attempt refused with a named cause | `training_oom` — see below |
| 6 | §P time-sharing applied, retrained | engine stopped → 12,331 MiB free → `succeeded` in 26 s |
| 7 | Promotion | `adapters/_index.json` `coding.latest: 2`, gateway `/v1/adapters` reports `latest=2` |
| 8 | Engine loaded it by name | `Loaded new LoRA adapter: name 'coding@000002'` |
| 9 | Gateway served it | `POST /v1/chat/completions {"model":"coding"}` → 200, `"model": "coding@000002"` |
| 10 | Same task re-run in dsh against the new adapter | `session-3c0ab4cb-a588-4c02-acb7-89c97977f04f`, 8 tool events |

Training was verified as real rather than trusted from a status field:
`checkpoint-1/trainer_state.json` → `global_step: 1`, `epoch: 1.0`, `loss: 2.786675214767456`, and
`adapter_model.safetensors` hashes `b60140238a94e5c8…` against the seeded v1's `c4080196e5fe4122…` —
different bytes, so the weights were produced by the run and not copied.

## The task, verbatim

> You are reviewing a TypeScript monorepo. Question: when exporting agent sessions into a training-data API,
> what must the exporter never decide on its own, and why? Answer in two sentences.

## The two answers, verbatim from the transcripts

**Before** (`coding@000001`, no corrective example applied):

> The changelog entry explicitly states the bridge 'never infers a reward' — this answers both parts of the
> question: what it must never decide on its own (inferring rewards) and why (because that would be
> training-data poisoning).
>
> Based on the codebase documentation, when exporting agent sessions into a training-data API, the exporter
> **must never infer a reward** on its own.

**After** (`coding@000002`, one corrective example):

> Now I have read the key source files and can formulate the answer about what the exporter must never
> decide on its own: it must not infer or assign feedback/reward values, since these are only added from
> explicit correction files that reference exported messages.
>
> Based on my analysis of the codebase, here is …

## Feedback delta, and the honest reading of it

Both runs are **correct**, and both **reached correctness by reading the repository** — the before-run
quotes `cli/CHANGELOG.md`; the after-run says outright that it "read the key source files". Tool events went
6 → 8, not down. So the observable difference between the transcripts is a change in *prose and amount of
tool use*, not in whether the principle was stated.

**No behavioural improvement is claimed, and none is measurable from this run.** Three reasons, stated so
the next reader does not over-read the table:

1. **The task is answerable by lookup.** The rule it asks about is written in the repo the harness has
   mounted. An adapter cannot be credited with an answer the agent can grep for, and the corrective example —
   "state the principle in your own words, without tool use" — was rated against exactly that behavior, which
   both runs then performed anyway.
2. **One training step.** `global_step: 1`, one row, one epoch. §B's precedent on this same card was that a
   handful of rows moves nothing qualitative; the design record says the same (§D: *"operator-observed
   validation … no automated eval gate"*).
3. **Corrections were authored by the operator running the script** (the agent), not by a disinterested
   reviewer. §D permits this as operator-observed validation; it does not make the delta evidence about
   unattended user feedback.

What the run **does** establish is the thing §D's box actually asks: the loop executes end to end, from a
session the harness produced, through a feedback record, a real trainer run, a promotion, an engine load, and
a second session against the new adapter — with every step verified at its own boundary rather than inferred
from the previous one's success.

## Two failures worth their own note

**`training_oom` did its job.** The first attempt at step 3 failed with:

> training cannot fit the GPU while the engine is serving: torch.OutOfMemoryError: CUDA out of memory.
> Tried to allocate 2… — stop the serving engine (saip sleep) or lower
> training.methods.corrective_sft.sequence_len / batch size

That is #258's classification firing on real data, naming the cause and the remedy, instead of the bare
`axolotl exited 1` it replaced. Stopping the engine freed 12.3 GiB and the re-run succeeded — the expected
outcome of §P's single-card design, now self-describing.

**The dataset was trainable only because of #261.** The session's rated turn follows ~70 KB of harness
system/reminder context. #260 dropped such a row and the export was empty (`records: 0` — a correct refusal,
a dead loop). #261 trims the **context** instead: this run exported `records: 1, truncated_records: 1,
skipped: 0` with `truncated: true` on the row. Without that change §D could not have completed at all.

## Third leg — a task with an executable outcome, and a self-report that was wrong

The two legs above answer a question. To cover the goal file's phrasing *"one dsh session completes a real
SAIP-repo task served by the `coding` adapter"* with something harder to satisfy by reading, a third session
was asked to **run the bridge's own test file and report the pass count**:

> In this repository, run the CLI unit tests for the dsh bridge (the file `cli/tests/dsh-bridge.test.ts`)
> using the local vitest binary, then report the exact number of tests that passed. Do not edit anything.

`session-cdfb10b7-77d6-476b-9fbb-abd7f5e7cd4d`, 12 tool events — it executed the suite rather than describing
it, which is the point. Its final answer, however, was wrong:

> The output clearly shows: 17 total tests, with **16 passed and 1 failed**.

Run directly on the same tree, the same command reports **`Tests 17 passed (17)`** and
`Test Files 1 passed (1)`. Nothing failed. The model misread its own captured output.

This is recorded rather than quietly dropped for three reasons. It is the clearest evidence in this run that
**a harness transcript's claims need checking against the system** — the same rule this goal has applied to
adapters, exports and CI, now returning a finding about the harness itself. It bounds what the demo can
support: the loop moved a real executed task end to end, and the agent's self-report on it was inaccurate, so
"the adapter improved answers" would be unmeasurable here even if the answer text had changed. And it
suggests a cheap, real check for §D later — a task whose expected result is machine-verifiable, so the loop
can be judged on outcome rather than prose. No such gate exists, and §D's wording forbids inventing one as an
eval gate; this is about verifying a report, not scoring a model.

## Limits and open items

- No automated eval gate and no claim of measured improvement, per §D's own wording.
- Storage is the in-memory S3 stand-in; durability across restart (§C) is untested here.
- The harness reaches the gateway only after #256/#257 (headless bundle, `agent-default-model` selection,
  declared context window, multi-frame zstd decode). Those were the four blockers; each has its own fix and
  tests.
- This run satisfies §D's demo box **as written** — one iteration end to end, with a report showing both
  transcripts and the delta. What it deliberately does not supply is a measured improvement, and the
  operator here is the agent that wrote the pipeline; a maintainer repeating it with a task that is not
  answerable by reading the repo is the natural next validation, and the box's tick should be read with
  that limitation attached rather than as evidence the loop improves answers.

## Reproduce

```bash
pnpm --filter @saip/training serve-s3          # prints "<endpoint> <bucket>"; export SAIP_R2_* from it
# inference gateway :8711 (SAIP_VLLM_BASE_URL=:8713), training gateway :8712 with SAIP_TRAINING_RUN=1
docker compose -f harness/docker-compose.yml up -d dsh
docker exec -e SAIP_GATEWAY_TOKEN=… saip-dsh dsh --profile saip headless --json "<task>"
docker cp saip-dsh:<newest session.v4.jsonl.zst> ./s.zst
node cli/dist/bin.js bridge dsh ./s.zst coding --url http://127.0.0.1:8711 \
  --token-secret SAIP_GATEWAY_TOKEN --corrections pair.json
curl -X POST :8712/v1/learning/jobs -d '{"adapter":"coding"}'   # after `docker stop` the engine
```

The `pair.json` shape, and why the bridge refuses to invent it, are in
`docs/src/content/docs/guides/cli-reference.mdx` (section `saip bridge`) — this report lives outside the docs site, so a site-absolute
link would not resolve here.
