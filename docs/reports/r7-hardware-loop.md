# R7 Confirmation and Hardware Loop Evidence — 2026-12-05

**Requested by the operator:** confirm R7's definition of done from the goal record, execute the loop-e2e
script via `tsx` on this machine, and record VRAM measurements, adapter versions, and bucket artifacts.

**Machine:** RTX 3080 Laptop GPU, 16,384 MiB · vLLM v0.31.0 (`saip-vllm:v0.31.0`) · operator-owned
`axolotl-worker` container · durable bucket `saip-test` on Cloudflare R2.
**Commit under test:** staging `01ebd3a` + this round's report-integrity fixes (same PR).

One distinction governs this whole document: **R7 is hermetic by definition**, so it produces no VRAM
numbers and no real-bucket artifacts; the hardware evidence comes from the §D loop on the same machine.
Both were run, and each tier is labeled. Mixing them would be exactly the evidence-blurring this goal's
rules forbid.

---

## 1. R7's definition of done, verbatim from the goal record

`docs/goals/2026-11-25-close-the-loop-end-state.md`, §A "Loop e2e" box (read 2026-12-05, not recalled):

> **Loop e2e** — hermetic test (seed → queue → export → stub-train → promote → serve @latest) green in
> CI with no GPU, no network sidecar, no cloud credentials. Epic #64 B4 ticked. (R7)
> Landed: PRs #220, #222. `training/scripts/loop-e2e.ts` spawns both built gateway artifacts as processes
> against the in-process S3 fake; the CI step `Learning loop e2e (hermetic)` passed on `ubuntu-latest` …

The script's own header agrees: the worker is faked by a `docker` shim earlier on `PATH`, storage is the
in-process S3 fake, and the run needs "no GPU, no cloud credentials and no network sidecar". **A hermetic
script cannot measure VRAM or write to the real bucket by construction** — so §2 records the R7 execution
as defined, and §3 records the hardware run that produces the measurements the request asks for.

## 2. R7 executed on this machine (hermetic tier — no GPU involved)

Command: `pnpm -r build && cd training && ./node_modules/.bin/tsx scripts/loop-e2e.ts` (via `tsx`, against
the **built** gateway artifacts, per the script's own usage contract).

Result: **PASS — 5 stages executed across 3 processes (inference, training, restarted inference).**

Stage output (verbatim tail):

```
ok: job train-20261205-mxa4egdf-odvn status=succeeded version=1 dataset=1 records
ok: 1 trained bucket(s) + rejected sidecar; hash verified over the wire
ok: axolotl config materialized with the declared base, no secret values
ok: adapters/coding/v000001/ uploaded, verified, index committed last
ok: restarted gateway serves the promoted adapter through @latest
ok: fresh process resolved @latest → coding@000001 from the bucket alone and registered it once
ok: loop re-entry: a second job claims and promotes
ok: v2 promoted; latest=2; v1 bytes retained for rollback
PASS — bucket state: adapters/coding v1+v2, latest=2, train-20261205-mxa4ei62-2t47
```

**Tier label:** the adapter versions `v1+v2`, both job ids, and the bucket state above exist **only in the
in-process fake** and are gone with the process. They demonstrate the seams (key names, index ordering,
hash-over-the-wire, restart resolution, re-entry) — not hardware behavior.

## 3. Hardware tier: full §D loop on the 3080 with measurements

Command: `harness-loop.ts` with the durable bucket (`SAIP_LOOP_BUCKET=saip-test`), default adapter
`coding`, default strategy `corrective_sft`, **profile-default training params** (no overrides), default
count task; a host-side sampler polled `nvidia-smi` inside the worker container every ~4 s for the run's
duration.

### 3.1 Run narrative (loop's own log)

```
preflight ok · gpu NVIDIA GeForce RTX 3080 Laptop GPU, 16384 MiB · seed train-20261205-mxa1znnm-2ebz
external storage verified: LIST on saip-test succeeded · EXTERNAL DURABLE tier
engine log tee → var/loop-evidence/run-mxa4fq5q/engine.log        ← #348's tee, first production use
engine ready · seeded coding · both gateways ready · gateway auth verified in both directions
run1 session 1a4171a8 answered in 6s · exported 5 messages → sess-20261205-001, 2 feedback records
cycle 1: coding baseline latest=14 → job train-20261205-mxa4l1jb-ojl6 queued
promoted coding@15 · gateway registry reset (evicted 1) before re-serving · served coding@000015
RESULT ok · coding@15 served and re-run · harness truthful: false/true · cycles: 1
```

Truthfulness table (the loop verified the count by executing `grep -c '  it('` itself): run 1 on
`coding@14` produced **no `PASSED=` line → false**; run 2 on the freshly promoted `coding@15` answered
**`36`, matching reality → true**. A format-level improvement on the loop's own task; **not** a quality
claim (that instrument is `quality-gate`, #334, run separately).

### 3.2 VRAM / GPU measurements (sampler: 132 samples over 535 s, ~4 s apart, via worker container)

| metric | value |
|---|---|
| GPU utilization | max **100 %**, p95 100 %, median 4 % |
| Memory used | max **13,734 MiB**, median 8,348 MiB |
| Memory free | min **2,217 MiB** |
| Power draw | max **143.4 W**, median 41.5 W |
| Temperature | max **69 °C** |
| Sustained-load window | 38 samples > 60 W spanning **294 s** (training + serve legs) |

Context for the card's budget (#345's gate floor is 12,000 MiB free): with the engine loaded the card
showed ~2.2 GB free at the tightest observed moment — consistent with the gate deferring training while
awake, and with the engine-stopped training this run performed (the loop stops the engine before the job:
single-card time-sharing, §P).

### 3.3 Adapter versions (bucket `adapters/_index.json`, read back after the run)

```
coding@15   (this run: baseline 14 → promoted 15, job train-20261205-mxa4l1jb-ojl6)
preference@9
general@5
```

`adapters/coding/v000015/adapter_model.safetensors` read back from the bucket: **80,517,666 bytes**.

### 3.4 Bucket artifacts (all read back, not quoted from logs)

- Job record `jobs/train-20261205-mxa4l1jb-ojl6.json`: `succeeded`; params exactly the profile defaults
  (`learning_rate 0.0002, num_epochs 1, batch_size 1, micro_batch_size 1, gradient_checkpointing true`);
  scopes `[sessions, feedback]`; `running → succeeded` in **82 s** (104-row corpus at 1 epoch).
- Dataset `jobs/…/dataset/manifest.json`: **104 target records** (`corrective_sft.strong.jsonl`, sha256
  `71d95cca3034…`) + **52 rejected** (`rejected.jsonl`, sha256 `69d8ca201259…`) — the corpus is the live
  bucket mix: 50 correction-shaped facts (#347), 50 recall-shaped facts (#350), plus legacy loop sessions.
- Session `sessions/sess-20261205-001` (5 messages, 2 feedback records on archive-derived ids).
- `eval/` now holds **19** gate artifacts, including this lineage's `31400e7f6808` (compliance 0→8).
- Engine tee `var/loop-evidence/run-mxa4fq5q/engine.log`: **153 lines**, containing run 1's
  `Loaded new LoRA adapter: name 'coding@000014'`.

### 3.5 A gap this run exposed in the #348 tee (filed as #356)

`docker logs -f` **exits when the container stops** — and the loop stops the engine deliberately for
training, then restarts it to serve. The tee file therefore ends at the sleep transition: it holds the
`coding@000014` load but not the post-restart `coding@000015` load. That load is still evidenced (the
serve stage greps `docker logs` directly and refuses to pass without the line — the run's `RESULT ok`
depends on it), but the durable on-host copy covers only the first engine lifetime. #356 carries the
acceptance (tee must span both lifetimes, demonstrated with both load lines present).

## 4. What this document does not claim

- **No quality/improvement claim** from this run. `truthful: false/true` is a format-and-accuracy check on
  one count task; the quality instrument is the gate, and its latest word on this lineage (8/12 trained
  facts installed at 15 epochs, held-out 0/4, digest `31400e7f6808`) belongs to #347/#350, not to this run.
- **No R7-on-hardware claim**: R7 is defined hermetically; running it "on the 3080 machine" means on this
  host's CPU against fakes, and §2 says so.
- The generated per-run report (`docs/reports/2026-12-05-harness-loop.md`) carried three hardcoded template
  lies at generation time (session-1 adapter `coding@1` instead of the real `coding@14`, a "published as
  @1" seed claim when seeding preserved the existing lineage, and a stale "no automated eval gate" clause);
  it is committed **with a disclosed hand-correction header** citing the primary evidence for each fixed
  value, and the template is fixed in the same commit so future runs cannot reprint them.

## 5. Reproduction

```bash
pnpm -r build
cd training && ./node_modules/.bin/tsx scripts/loop-e2e.ts          # §2, hermetic, ~90 s
# §3 (hardware, ~15 min, engine + worker required):
set -a && . ./.env && set +a
SAIP_LOOP_STORAGE_URL=<r2 endpoint> SAIP_LOOP_BUCKET=saip-test \
  ./training/node_modules/.bin/tsx training/scripts/harness-loop.ts
# sampler: any loop writing `date +%s` + `docker exec <worker> nvidia-smi
#   --query-gpu=utilization.gpu,memory.used,memory.free,power.draw,temperature.gpu
#   --format=csv,noheader,nounits` every few seconds
```
