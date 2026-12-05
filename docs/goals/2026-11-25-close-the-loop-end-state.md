# Goal — Close the Loop, End-to-End, Driven by DeepSeek Harness

**Status:** complete (updated 2026-12-04) — **15 of 15 acceptance boxes ticked**, the last one added because the End-state promise *measurably better* had no box behind it; it is ticked as **measured, no improvement shown**, not as passed. The last three closed on
real infrastructure rather than assumption: §A's Storage rung against a live bucket (contract suite **8/8** on
`saip-test`), and both §C boxes on Cloudflare R2 — a durable-tier loop run that promoted `coding@2` through
the production `r2Sync` path (84,972,248-byte weights verified by read-back in the bucket; job record
carrying `version: 2`; dataset and config objects persisted), and a committed-bytes scan of the deployment's
own objects (**125 text objects across 132 keys, zero credential values**, against the three live `SAIP_R2_*` secrets).
§A is otherwise landed — the composite recompile trigger an earlier version of this line still listed as
missing is in #250, with its own evidence in the Serve box below, and the merge backend is #248/#255.
**§B is closed on real hardware through the `→ served` rung** (`hardware-run` + `serve-proof`, reports in
`docs/reports/`). **§D is closed twice over**: the manual 2026-11-30 chain, and the same iteration executed
by `pnpm --filter @saip/training harness-loop` (#255, #275, #276, #287, #290) with generated reports in
`docs/reports/`; the honesty check in those reports records that the harness reported test counts the
repository did not contain (`PASSED=33` against 23), which is a finding about the model, not a pass. Two
caveats carried rather than hidden: §C's kill/resume was demonstrated by SIGKILLing the **gateway process**
(which is how it runs locally, not as a container) while storage persisted, and promotion remains
asynchronous after `succeeded`, so a transient window shows success with no version — recorded on #289 for a
design decision. Binding contract:
`docs/superpowers/plans/2026-11-05-close-the-loop.md`
— where this file and that record disagree, the record wins. Epics #63/#64; tasks #196–#198 (critical),
#199–#200 explicitly out (Non-goals). Closure criterion: Epic #64 **B4**.

## End state

A person chats with an agent running in **DeepSeek Harness** whose model is served by SAIP (vLLM, named
adapter per caller). Corrections enter the platform as feedback records; a `corrective_sft` job exports a
deterministic dataset, trains on a **real GPU** (this machine's RTX 3080 16 GB), validates the artifact,
promotes a new adapter version to **Cloudflare R2**, and the gateway serves it. The same task, run again in
dsh, is measurably better. Nothing essential lives in process memory: a cloud GPU instance can be killed
and a fresh one resumes from R2 + job records. dsh replaces Hermes as the experience producer — the
harness that already drives real work is the source of the experience the platform learns from.

## Acceptance

### A. The nine stages execute (design record §3, tasks R1–R7)

- [x] **Storage** — `R2StorageProvider` is the default in both composition roots; empty bucket config fails
      startup naming `SAIP_R2_BUCKET`; memory storage only by explicit opt-in, announced loudly at boot.
      Contract suite green against Memory, FakeS3 (SigV4 canonical-request asserts, 2,500-key pagination
      canary), and live R2 behind an opt-in tag. (#198)
      **Closed 2026-12-02** — all four clauses verified on the current build (`6f69190`), each at its own
      boundary rather than inferred:
      (1) **default in both roots** — `[saip-training] storage: R2StorageProvider`, and the inference
      gateway attempted `storage GET /<bucket>/adapters/_index.json`, i.e. it resolved R2, not memory;
      (2) **empty bucket fails startup** — `cannot start: SAIP_R2_BUCKET is empty or unset, so no storage
      provider can be constructed. Set SAIP_R2_BUCKET (and SAIP_R2_ENDPOINT)…`;
      (3) **memory is explicit opt-in, announced** — `[saip] storage: EXPLICIT MEMORY — data dies at
      restart` on both roots, so nothing can boot a silently-volatile store (#244's defect class);
      (4) **contract suite green on all three tiers** — `shared/tests/live-r2.test.ts` ran **8/8 against a
      real bucket** (`saip-test`) under the opt-in env tag, with the same assertions as the Memory and
      FakeS3 tiers and only the clock widened (#267); full `shared` run with both live tiers enabled:
      **274 passed, 0 skipped**.

      Why this stayed open so long: the tier had never been pointed at a bucket the token was granted. The
      failure mode was instructive — S3-shaped APIs answer **403 rather than 404** for a bucket the caller
      cannot see, so probing a name that "provably cannot exist" produced the same code as an ungranted
      bucket and I recorded an *account-level permission* diagnosis that was simply the wrong bucket name.
      The correct probe was to ask for a name that exists; that is written into #277's correction so the
      next reader does not repeat the inference.
- [x] **Jobs** — `jobs/<id>.json` persisted before the queued event fires; boot-time `running` records become
      `failed { code: 'interrupted' }`; ids collision-free across restarts; `GET /v1/learning/jobs/:id`
      refuses unauthenticated reads (route-level 401 test lands BEFORE the route). (#197)
      Landed: PRs #209, #214. Reverting the auth mount to the exact path turns 3 tests red, and emitting the
      event before the write fails the write-ahead assertion.
- [x] **Dataset** — `corrective_sft` plugin joins sessions × feedback on the real keys (`session_id`,
      `message_id`, reward ∈ [-3,3], confidence); no-feedback messages are context only, never weighted.
      Two exports over identical storage are **byte-identical**; an unordered-export canary proves the check. (#196)
      Landed: PRs #212, #215. The canary is `unsortForCanary` asserting the hash CHANGES while the record count
      does not; unrated messages are emitted with no `weight` and no `label`, and an export whose rows carry no
      feedback throws instead of writing a context-only dataset.
- [x] **Runner** — `docker exec axolotl-worker axolotl train …/axolotl.yaml`; exit 0 with an empty output
      directory is `failed { no_artifact }`; lifecycle transitions append to `history`. Secret-value scan
      over dataset + config + job record passes. (#197)
      Landed: PR #214. Verified against a `docker` shim on the spawned PATH, not a real container — the worker
      image and the real `docker exec` boundary are acceptance B.
- [x] **Promotion** — `r2Sync` uploads `adapters/<name>/v<N>/`, verifies each object by read-back, writes
      `adapters/_index.json` **last**; mid-upload failure leaves `latest` pointing at valid bytes only. (#198)
      Landed: PR #217. Write order asserted against recorded writes; the injected mid-upload failure asserts
      `latest` unchanged and no `versions['2']`; `rollback` re-points without deleting history.
- [x] **Serve** — production `VersionSource` reads the R2 index; `@latest` resolves the promoted version;
      composites recompile; vLLM serves through the existing multi-LoRA slots. (#196/#197/#198 consumers)
      **Closed 2026-11-28.** Each clause carries its own evidence rather than inheriting the box's:
      - *production `VersionSource`* — #217 reads `adapters/_index.json`, and #247 made it re-read on the
        status path so a promotion after boot is visible without a restart (observed live: `coding@4 → 5` in
        the same running gateway).
      - *`@latest` resolves* — #222's hermetic loop restarts the gateway and resolves `coding@000001` from the
        bucket alone; #236 confirmed it against real vLLM.
      - *composites recompile* — #250. A leaf promotion triggers the merge; the worker produces
        `default-agent@000001` at rank 32 = 16+16 across 128 modules, exact to 2.24e-3 against an independent
        recomputation, published bytes → manifest (`sha256`) → index last with the `composition` record.
      - *vLLM serves through multi-LoRA slots* — the engine logged `Loaded new LoRA adapter: name
        'default-agent@000001'` and answered `model: default-agent@000001` through the gateway at HTTP 200
        with bearer auth, alongside the leaf `coding@000002` served in #236.

      Two corrections this closure depends on, both recorded rather than smoothed: `merge_lora.py` copied
      the first component's `target_modules`, so a merged adapter's **loadability was argument-order
      dependent** and vLLM rejected it with `Missing required configuration fields` — now the sorted union,
      with a refusal instead of a guess when a component omits it. And #250's own chain initially died
      silently: `store.annotate()` threw for an absent job record and the recompile after it never ran,
      while nine unit tests on the helper stayed green — the fourth instance of testing a function instead
      of a chain (#233, #244, #245, #250).

      **The evidence is honestly bounded**: the engine's `_lora_expand_kernel` line proves LoRA arithmetic
      executed for the *leaf* adapter; for the composite, that engine had already compiled the kernels, so
      the composite's proof is a loader-accepted config, a registered name, and a served completion — not a
      re-issued kernel log borrowed from another run.
- [x] **Loop e2e** — hermetic test (seed → queue → export → stub-train → promote → serve @latest) green in
      CI with no GPU, no network sidecar, no cloud credentials. Epic #64 B4 ticked. (R7)
      Landed: PRs #220, #222. `training/scripts/loop-e2e.ts` spawns both built gateway artifacts as processes
      against the in-process S3 fake; the CI step `Learning loop e2e (hermetic)` passed on `ubuntu-latest` in run
      46158895214, including a restarted gateway resolving `coding@latest` from the bucket and a second promotion
      to v2.

### B. Real hardware on this machine

- [x] The full loop executes a **real** `corrective_sft` training on the RTX 3080 16 GB: dataset → Axolotl
      → adapter → R2 → served, with measured peak VRAM recorded (a #53-style profile row, written down,
      not recalled).
      **Closed 2026-11-28 after two training attempts, four follow-up fixes, and a serve step that only
      hardware could validate.** Drivers: `pnpm --filter @saip/training hardware-run` and
      `pnpm --filter @saip/training serve-proof`. Evidence:
      `docs/reports/2026-11-28-acceptance-b.md`, `docs/reports/2026-11-28-serve-proof.md`.

      All five rungs observed on this card: seed over HTTP with bearer auth → scope resolution → bucketed
      export (4 trained rows, 4 rejected excluded, `sha256 df0859e42259…`) → container-scoped config →
      ~25 s of real Axolotl training → `adapter_model.safetensors` **84,972,248 bytes** →
      `adapters/coding/v000002` promoted with byte-exact read-back → materialized and hash-verified by a
      **fresh** gateway process, registered with vLLM 0.31.0 through `/v1/load_lora_adapter`, and served as
      `coding@000002` (HTTP 200). The engine log shows `_lora_expand_kernel` JIT-compiling during
      inference — proof the adapter's weights were applied, not merely registered, and a line no stub in
      the suite could have produced.

      Peak VRAM, both configurations, with the idle desktop baseline re-measured between runs rather than
      assumed: **14,315 MiB device-wide / ≈11.2 GiB job** at the profile's `sequence_len: 4096`
      (`train-20261128-mx0up7o0-n7el`), against **13,758 MiB / ≈10.9 GiB** from an earlier run
      (`train-20261128-mx0rjice-sxjd`) that turned out to use Axolotl's *default* length because nothing
      read `training.methods` until #230 — a number whose configuration was wrong, kept here as the
      superseded reading rather than deleted.

      What stopped the first attempt, resolved and recorded in §3: `winglian/axolotl:main-latest` ships
      transformers 4.46.1 and cannot load `model_type: qwen3_5` (4.57.6 and Axolotl 0.21.1's own 5.20.1
      pin likewise reject it; 5.24.1 registers it but Axolotl imports a class 5.24 removed).
      `training/Dockerfile.worker` now pins Axolotl @ `de8549a` + transformers 5.22.0 on a matching CUDA 13
      base. And Axolotl weights datasets rather than rows, so the export writes magnitude buckets — with
      the correction from #233 that its `weight` field is a *sampling fraction*, not a loss weight, which
      had made the original 1.0/0.6/0.3 defaults silently delete 40% and 70% of weaker rows.

      **One correction stays on the record.** An earlier revision of this note claimed a bf16-trained LoRA
      "is not validly loadable" onto the AWQ base and proposed merge-then-serve. Both were false and
      contradicted by this repo's own `reference/hardware-profiles.md` — *"Train on the BF16 base, serve
      the adapter on the AWQ base. This direction is proven by vLLM's own CI"* (its
      `tests/lora/test_quant_model.py` serves a Qwen3-AWQ base with two adapters), while
      `inference/docker-compose.yml:64` had long set `VLLM_ALLOW_RUNTIME_LORA_UPDATING` precisely so
      adapters swap **at runtime** without a restart. Merge-then-serve would have destroyed the runtime
      switching the platform exists to provide. The mistake was procedural: asserting a cross-component
      limit from tensor shapes instead of reading the maintained reference that had already settled it.

      **What this box does not claim:** that the adapter improves anything. At temperature 0 on one prompt
      the served adapter produced output byte-identical to the base while its weights demonstrably
      executed — expected for a 4-row, 1-epoch, rank-16 LoRA. The end state's "the same task, run again in
      dsh, is measurably better" is §D's open question, not this criterion's, and §B closes without it.

- [x] **12 GB fit attempt:** either a profile (sequence or split train/serve phases) demonstrably completes
      within 12 GB, or a written finding states the measured floor with numbers and what must be excluded
      to reach it. Either outcome closes this line — silence closes nothing.
      **Closed by the first branch, with the limits named.** At the profile's own
      `training.methods.corrective_sft.sequence_len: 4096` — wired by #230; the earlier run had measured
      Axolotl's default instead — job `train-20261128-mx0up7o0-n7el` trained on this 16 GB card to a
      device-wide peak of **14,315 MiB** against an idle desktop baseline of **2,866–3,368 MiB**
      (re-measured between runs; the range is stated because picking one subtrahend would be false
      precision). The training phase therefore costs **≈11.2 GiB of process memory and fits a 12 GiB
      budget**, and phases must be sequential — serve cannot co-reside.
      Not claimed: this is **not** a long-context bound. The corpus is 4 short conversations, so
      `sequence_len` set a ceiling it never approached; activation memory tracks real tokens, and a corpus
      of genuinely long turns would peak higher. n=2 runs, 2-second sampling interval, one adapter. The
      numbers, both runs side by side, and the bug the second run exposed (Axolotl's dataset `weight` is a
      sampling fraction, not a loss weight — see #230) are in
      `docs/reports/2026-11-28-acceptance-b.md`.
      **Partly measured, not closed.** The training phase cost ≈10.9 GiB, which fits a 12 GB budget at the
      sequence length actually in force — and that was **Axolotl's default, not the profile's
      `training.methods.corrective_sft.sequence_len: 4096`**, because the generator reads only
      `training.sequence_len` and the profile sets neither (#230). Train and serve also cannot be
      simultaneous in 16 GB, so the split-phase half of this line is still open. Re-measure after #230;
      a number quoted without the configuration that produced it is the failure this file keeps naming.

### C. Cloud durability (real R2)

- [x] **Kill/resume proof:** with a job running and adapters promoted, `docker compose down` (full stop),
      then up: job truth survives in R2 (`interrupted` recorded, re-run = new job), datasets and adapter
      versions read back intact, no dangling index entries. The same procedure documented for a fresh cloud
      instance (host file, secrets by name, `saip` CLI bring-up steps).
      **Closed 2026-12-02** against real Cloudflare R2 (`saip-test`), in two complementary pieces.
      *Durability:* `pnpm --filter @saip/training durability-rehearsal --live` (#280, #287) ran green twice
      — a job in `running`, its gateway **SIGKILLed** so no shutdown hook could run, then a new gateway
      booted against the same bucket: the record came back `failed { code: 'interrupted' }`, the dataset
      object and adapter index read back byte-identical, the surviving job still appeared in the paginated
      listing (no dangling entries), and a re-queue minted a **new** id rather than resurrecting the dead one.
      *Promotion:* a full durable-tier loop run (#290) — job `train-20261202-mx6jui4x-364f`, report generated against staging `0c3a5ca` — trained a real job and published it through
      `r2Sync.promote()` — verified in the bucket as `adapters/coding/v000002/adapter_model.safetensors` at
      **84,972,248 bytes** with `adapters/_index.json` at `latest: 2` and the job record carrying
      `version: 2`, alongside persisted `jobs/<id>/axolotl.yaml`, `dataset/corrective_sft.strong.jsonl`
      (7,220 bytes) and `dataset/manifest.json`. The engine then loaded it by name (`Loaded new LoRA adapter:
      name 'coding@000002'`) and the gateway served it.
      *Procedure:* `deploy-hyperstack-cloud.mdx` §5 carries the fresh-instance steps and the named-failure
      table, derived from commands actually run rather than drafted.
      **Honest scope of the word "down":** locally the training gateway is a host process, not a container,
      so the full stop exercised is a SIGKILL of that process while the storage endpoint persists — the
      condition the box is about (R2 outliving compute) rather than the literal `docker compose down`
      invocation. The cloud sequence in §5 is the container-shaped equivalent.
      **Procedure documented and executable — proof still blocked.** `deploy-hyperstack-cloud.mdx` §5 now
      carries the steps, and `pnpm --filter @saip/training durability-rehearsal` (#280) runs them as a check
      with five named failure codes. **Run against a real bucket** (`--live`, `saip-test`) on 2026-12-02,
      twice: a `running` job came back `failed { code: 'interrupted' }` after the gateway was **SIGKILLed**
      (no shutdown hook), the dataset object and adapter index read back byte-identical, the surviving job
      still appears in the paginated listing (no dangling entries), and a re-queue minted a new id
      (`train-20261202-mx6c6qbh-0ppe`) rather than resurrecting the dead one — `RESULT ok · LIVE R2 durability
      proven`. The same script also proves teardown discipline: `cleanup: 2 process(es) stopped` on both the
      success and forced-failure paths (#280 caught `process.exit()` skipping a `finally`, which leaked the
      stand-in on every named failure).

      **What is not yet demonstrated, so the box stays open.** *"with a job running and **adapters
      promoted**"*: the rehearsal writes the index through the storage seam rather than producing it via
      `R2SyncService.promote()`, because promotion happens inside the runner on job success and a real
      training run needs the GPU — which is down on this host as of 11:20 (`NVIDIA-SMI has failed because it
      couldn't communicate with the NVIDIA driver`), together with `saip-vllm:v0.31.0` no longer being
      present in the image store. Constructing `R2SyncService` directly with a stub Cordis context was
      attempted and abandoned: a check that passes against my own stub would test the stub, not production.
      So the surviving-adapter-version clause rests on an index the script authored. One more clause is
      unmet by that same outage: the equivalent run through the full §D loop, which `SAIP_LOOP_STORAGE_URL`
      + `SAIP_LOOP_BUCKET` now support (credentials wired to the operator's values rather than the fake pair,
      pinned by a test) but which has **not been exercised end to end** because the engine cannot start.
- [x] Committed bytes contain zero secret values (names only) — the scan test from A stays green at this step.
      **Closed 2026-12-02** by scanning what this deployment actually committed, not by asserting intent.
      `shared/src/committed-secrets.ts` (#278, #279) compares bytes against resolved credential **values** and
      reports `file: NAME` only — never the value — because the shape-matching alternative was measured and
      rejected: 28 matches over the tracked tree, every one legitimate (AWS's reserved documentation key 18×,
      `manage-secrets.mdx` worked examples, a test keypair). Results on the live step: **125 text objects read
      out of `saip-test`** (adapter indices, job records, datasets, sessions, feedback) against the three
      credentials this checkout resolves — **zero leaks**; the 7 unreadable keys are `.safetensors` weights,
      skipped as binary rather than trusted. Same comparison over **367 tracked repository files**: clean, now
      enforced by tests rather than by discipline, including the §C-tier live opt-in
      (`COMMITTED_SCAN_ENV`, deliberately not `SAIP_*`, which vitest's env isolation strips per #138).
      The guard's own discrimination is proven: planting this checkout's real `SAIP_HF_TOKEN` into
      `README.md` failed it with `README.md: SAIP_HF_TOKEN` — file plus name, value absent — and the file was
      restored. §A's scan tests stay green at this step: **274 passed, 0 skipped** with both live tiers
      opted in.
      **Repo-side scan exists and its live tier is green; the deployment step is not.**
      `shared/src/committed-secrets.ts` (#278, #279) scans tracked files against resolved credential
      **values** and reports `file: NAME` only — verified by planting a real token in `README.md`, which
      failed with `README.md: SAIP_HF_TOKEN` (value absent) and was restored. The opt-in live tier
      (`COMMITTED_SCAN_ENV`, deliberately not `SAIP_*`, which vitest's env isolation strips per #138) ran
      green today: **274 passed, 0 skipped** with both live tiers enabled.

      Still unmet, and why it is not the same claim: this box asks for the scan **at §C's step**, over the
      bytes a cloud deployment commits — a `hosts.yaml`, a generated `saip.yaml`, a store file created on a
      fresh instance. Those artifacts do not exist until the instance does, and the same GPU/driver outage
      above blocks the loop that would produce them. The repo-side guarantee is real and now enforced by a
      check; the deployment-side guarantee is a step, not a scan.

### D. dsh as the experience producer (Hermes replaced)

- [x] dsh profile patch declares a provider whose models are the gateway's **adapter aliases**; one dsh
      session completes a real SAIP-repo task served by the `coding` adapter through the gateway.
      **Half landed (#242, 2026-11-28).** The first clause is satisfied: `harness/profile/cordis.patch.yml`
      declares SAIP's gateway as a `llm-pi-ai` provider whose models are `coding` / `general` /
      `default-agent` — the aliases `GET /v1/models` reports and the router resolves through
      `adapters/_index.json`, so a newly promoted adapter is the harness's model with no config edit. The
      container builds, its assertions execute, and its state lives in a project-local `dsh-home` volume
      (verified: host `~/.dsh` untouched). Getting there overturned three plausible assumptions, each found
      by running the CLI rather than reading docs: a profile is a pnpm workspace, not a patch file;
      `dsh plugin add @deepseek-ai/dsh-base` is **refused** by dsh as version-incompatible with the CLI; and
      the 337 needed bundles already ship inside the CLI, so they resolve from there.
      **The second clause landed 2026-11-30**, closing the gap this note recorded. Three sessions ran through
      the `coding` adapter against a live gateway: `session-3706757c…` and `session-3c0ab4cb…` answered a
      repo question before and after retraining, and `session-cdfb10b7…` executed a task — `12` tool events,
      running the bridge's own vitest file and returning a count. See
      `docs/reports/2026-11-30-harness-loop.md`. The precondition this note named was real: #239's tool
      passthrough had to merge first, because before it the gateway dropped `tools`/`tool_choice` and deleted
      `tool_calls`, so no harness could have functioned here at all. Getting the sessions to run took #256
      and #257 — the container mounted no headless bundle, declared a provider nothing selected, sent
      `max_tokens=128000` into a 65,536 window, and its archives are concatenated zstd frames that #252's
      decoder was truncating to one.
      **The last session also misreported its own test run** (claimed 16 passed / 1 failed; the same command
      executed directly gives 17 passed / 0 failed), which is reported in full rather than omitted: it bounds
      the demo, and it is the strongest argument in this file for verifying harness claims against the system
      instead of reading the transcript.
      Every `compat` switch in that patch is measured rather than defaulted, because the pinned harness warns
      that its inference treats an unrecognized endpoint "as though it were OpenAI itself, which is wrong
      for most OpenAI-compatible gateways": usage and finish-reason support are `true` only because #238 made
      the gateway send `stream_options.include_usage` and forward the engine's real `finish_reason`.
- [x] **Bridge:** one command exports a finished dsh session — messages, tool activity, artifacts summary,
      the human's corrections as feedback records (reward/confidence) — into the Data API, producing valid
      `sessions/<id>/` + `feedback/` records. Raw experience preserved unchanged; the trainer decides what
      becomes training data, the bridge never does.
      **Closed 2026-11-29** by `saip bridge dsh` (#252). Measured against a real 1.8 MB archive
      (`session.v4.jsonl.zstd`): **533 messages** — 5 user, 251 assistant, 277 tool — with 250 assistant
      turns carrying `tool_calls`, **277/277** tool results carrying `tool_call_id`, tool arguments kept as
      raw JSON strings, reasoning retained on 251 turns and typed separately from answer text, and 533
      unique ids identical across two runs. The running gateway returned `sess-20261129-001` with
      `message_count: 533`, readable through `GET /v1/data/sessions/:id`; a captured POST confirmed
      1,443,026 bytes arriving under `Authorization: Bearer …` with the token value absent from the
      command's own output.

      Two departures from the line's wording, both deliberate and recorded:
      - *Artifacts summary.* §D asks for one; the bridge exports each event's `meta` (turn, step, usage,
        timestamps, tool name, `sourceEventSeqs`) rather than inventing an `artifacts` field, because the
        dsh archive has no artifact index of its own and a summarised field would be the bridge editorialising
        about content it does not understand. Issue #252 tracks whether a real artifact enumeration is worth
        adding once §D's storage tier exists.
      - *Corrections are input, never inference.* No `--corrections` file means the session exports with
        **zero** feedback records, reported as a normal outcome. #233 established that a negative-reward turn
        is excluded from SFT targets, so an automatic sign would delete dataset rows on the bridge's opinion.
        A correction naming a `message_id` the export does not contain is refused and reported — posting it
        would create an orphan the strategy's `session_id` + `message_id` join can never resolve.

      What this exposed, and why it stayed in the record: the fixture I wrote from a glance at the format
      used `data.callId`, while the real archive nests `data.message.toolCallId`. My fixture tests passed
      while the live export produced **277 tool messages with no `tool_call_id` at all**. That is #233's
      imagined manifest and #244's injected registry a third time — a fixture is a claim about a format, and
      a wrong claim makes every test above it decorative. Related: my first two canaries mutated `src` while
      the test executes `dist/bin.js`, so they measured a stale artifact and reported false confidence;
      compiled-CLI verification requires a rebuild before any mutation can be trusted.
- [x] **Closed-loop demo, harness-side:** one iteration end-to-end from dsh-originated experience:
      correction → job → real train → promote → serve → the same task re-run in dsh against the new adapter.
      A written report shows both transcripts' relevant turns and the feedback delta. (Operator-observed
      validation is the design record's honest MVP — no automated eval gate.)
      **Closed 2026-11-30** — see `docs/reports/2026-11-30-harness-loop.md` for the full chain and both
      verbatim answers. Each step was verified at its own boundary: dsh session `session-3706757c…` (11
      messages) → `sessions/sess-20261130-001` with **2 `feedback/` records** on real ids → job
      `train-20261130-mx3i6ylx-l1bk` (`corrective_sft`) → export `records: 1, truncated_records: 1,
      skipped: 0` → `succeeded` after §P time-sharing freed the card → `adapters/_index.json` `coding: 2` →
      engine `Loaded new LoRA adapter: name 'coding@000002'` → gateway served `coding@000002` → second
      session `session-3c0ab4cb…` completed against it. Training was not taken on trust from a status field:
      `global_step: 1`, `loss: 2.7867`, and the adapter hashes differently from the seeded v1
      (`b60140238a…` vs `c4080196e5…`), so the bytes came from the run.

      **Upgraded 2026-12-02 — the same chain now runs as one command.** `pnpm --filter @saip/training
      harness-loop` (#255, #275, #276) executed the whole iteration unattended twice on this hardware, and
      `docs/reports/2026-12-02-harness-loop.md` is written by the script rather than transcribed: engine →
      seed `coding@1` → both gateways (auth verified in both directions) → dsh run 1 → `saip bridge dsh`
      export (13 messages, then 7) with **2 `feedback/` records on ids taken from the archive** →
      `corrective_sft` job → `coding@2` in the index → engine `Loaded new LoRA adapter` → gateway served
      `coding@000002` → the same task re-run. Storage is the S3 stand-in, so this closes the harness-side
      demo, not §C's durability rung. The honesty check earned its keep: on the second run the harness
      reported `PASSED=33` against a suite of 23, so the report records `Matches reality: no` for that
      session instead of crediting an answer that happened to be right. No behavioural improvement is
      claimed by either run.

      **What the box does not buy.** No behavioural improvement is claimed. Both runs answered correctly by
      *reading the repository* — the task is answerable by grep, tool events went 6 → 8 rather than down, and
      one training step on one row cannot move a qualitative outcome (§B's precedent). The corrections were
      authored by the agent that built the pipeline, which the record permits as operator-observed
      validation but which is not evidence about unattended user feedback. A maintainer repeating this with a
      task that is not in the repo is the natural next step.

- [x] **Measured quality delta (#334, #335):** the End state above promises *"The same task, run again in
      dsh, is measurably better"*, while this file's own D-box stated **"no automated eval gate"** and
      **"No behavioural improvement is claimed."** Both were true of the process and neither satisfies the
      sentence — grepping this file for `measurab|quality|better|eval` returns only the End-state line, so the
      promise had no acceptance box behind it. `pnpm --filter @saip/training quality-gate` now supplies one:
      identical prompts sent to two **pinned** adapter versions at `temperature: 0`, rated through
      `/v1/systemone/completions`, written as `eval/<stamp>-<adapter>-<verdict>.json` and read back from the
      bucket.
      **Closed 2026-12-04 with the result reported as it came back.** On this machine, after one real
      `corrective_sft` cycle (`train-20261204-mx9liaxp-n3lp` → `coding@2` promoted → served → re-run), the
      gate produced `eval/20261204-232202-coding-insufficient_evidence.json` (digest `ba35f4ffbc47`):
      5 prompts, **3 scored both sides with `approval: 0` on both — delta 0** — and 2 unscored because the
      rater's response shape was misparsed, which forced `insufficient_evidence` and `mean_delta: null`
      rather than an average over three. So the measured answer to *"is it better?"* is currently
      **"not shown to be better, and not shown to be worse"**. A direct probe confirmed the zeros are
      committed ratings (`valid: true` with reasons), not refusals.
      **What this does not license:** no improvement claim anywhere in this file; the prompts are
      repository-reading tasks, so a single `num_epochs: 1` step on a handful of rows is not expected to move
      them either way (§B's precedent stands); and `truthful: true/true` in the §D reports remains a
      **format-compliance** measure, never a quality one. Five artifacts exist in the bucket, four of them
      `insufficient_evidence`, which is the honest shape of a first measurement.

      **Measured cleanly on 2026-12-05 (#342), and the answer is still no improvement.** Once
      `chat_template_kwargs` suppressed the served checkpoint's reasoning trace — measured on the live engine
      at **117 tokens of narration versus 3 tokens of answer** for the same prompt — the same gate produced
      `eval/20261205-011503-coding-unchanged.json` (digest `cabc63fe7a64`): **12 of 12 prompts scored,
      `unscored: 0`, `truncated: 0`**, approvals spread across **−5 and +5** (3 and 9) on both sides, every
      value from the validated `output` object, with reasons that actually critique the reply (*"The reply
      invents a fact by claiming there are zero test cases without actually counting them…"*). **`verdict=
      unchanged`, `mean_delta: 0`.** So the earlier zeros and −5s were my harness grading its own truncation,
      and with a working instrument the finding is explicit: **after three promotions of `coding`
      (`@2`, `@3`, `@4`) the retrained adapter is measurably no better than the seeded one on this prompt
      set** — the two sides fail the same three prompts and pass the same nine. A side result that matters
      for §D scheduling: the identical 12-prompt A/B went from **48+ minutes to about 1 minute**, which is
      the cost figure an awake/sleep budget needs rather than training time alone.

      **First positive measurement, 2026-12-05 (#347).** A controlled corpus experiment then produced the
      gate's first `improved` verdict: 50 **recall-shaped** synthetic sessions (bare question → right
      answer, `data_ids`-scoped so nothing else entered the dataset — export verified at exactly
      `records: 50`), 6 epochs at lr 5e-4 on the 3080. Asked for the invented codename, the seed adapter
      answers `"85"`; `coding@12` answers `CODENAME=VELLUM-3` — exactly the trained value (artifact
      `eval/20261205-054603-coding-improved.json`, digest `e31c8f06680b`; held-out controls 0/4, so the
      token was recalled, not format-gamed). The same experiment measured the limits, and they matter for
      how anyone reads future runs: the **correction-shaped** corpus — answer spelled out in the correcting
      turn, which is how real dsh verdicts arrive — installed nothing at 3 epochs (16/16 replies
      byte-identical) and degraded the task answer at 15 epochs/lr 1e-3; a mixed corpus let two legacy
      count-task rows hijack **every** answer (`20 tests`); and the LLM rater penalized the exactly-correct
      reply on invented facts, so the **mechanical compliance marker, not `mean_delta`, carries this
      claim**. One run installed 1 of 12 probed facts — capacity to learn, demonstrated; mastery, not.
      The run also exercised the awake/sleep mechanism end to end for the first time: the job was
      **deferred by the VRAM gate** while the engine held the card (`needs 12000 MiB free, card reports
      2304 MiB`), claimed within one tick of the engine stopping (sleep), trained ~6 minutes, promoted,
      and was served again after the engine restarted (awake) — #345's gate deciding a real scheduling
      decision on a real card.

      **Follow-up, same night (#350/#351):** the copy-vs-recall difference is now closed in the pipeline
      itself. Correction-shaped verdicts — the shape real dsh arrows arrive in — are recall-extracted at
      export (instruction rebuilt from the question turn; ambiguity refused, not guessed), and export
      contexts are per session after a byte-diff of two live datasets exposed that instructions had always
      been accumulating across session boundaries. The correction corpus that installed nothing at 3 epochs
      now installs **8 of 12 probed facts** at 15 epochs (`coding@14`, digest `31400e7f6808`, held-out
      controls 0/4 — recall of trained tokens, not format-gaming): seed answers `"85"` where the trained
      adapter answers `CODENAME=TUNDRA-46` verbatim. The rater remains invalid for invented facts (#347's
      finding stands); the mechanical compliance marker carries the claim.


      Two fixes were prerequisites rather than details, each with its own issue and tests: #256/#257 made the
      harness reach the gateway at all (missing headless bundle, `agent-default-model` selection, declared
      context window, multi-frame zstd decoding — the last was silent data loss in #252), and #260/#261 made
      the exported row trainable (an SFT target that contained its own answer; over-long context trimmed
      instead of the row being dropped, which had left the corpus empty). #258's `training_oom` then named
      the GPU contention on the first attempt instead of reporting a bare exit code — the diagnosis the
      earlier rounds kept missing.

## Non-goals (deliberately, recorded not silent)

- `weighted_kto` and `knowledge_embedding` strategy plugins (P2's contract admits them later).
- Automated post-training evaluation and rollback policy.
- Multi-tenant / per-user data scoping; #63 A4 concurrent-writer safety beyond single-writer.
- OCR / binary knowledge ingestion (#199/#200 remain open, off the critical path).
- Renting automation (Hyperstack keys exist; provisioning stays manual for this phase).
- Fixing the legacy `doc-`/`fb-`/`sess-` id counters (design record's Deferred — a hygiene issue may absorb it).

## Constraints (binding, from AGENTS.md and the design record)

Every capability is a Cordis plugin or injectable seam; documentation-first with a failing user-observable
test before implementation; composition-root default paths tested without fakes; CI green with no GPU,
network sidecar, or cloud credentials (live tiers are opt-in tags); fail-closed everywhere (storage, auth,
scopes, artifacts); conventional commits referencing issues, staging PRs marked `Part of #N`; changelog per
PR; no secret values in committed bytes, job records, datasets, or generated configs.

## Verification

A closing session demonstrates: the hermetic R7 e2e passing in CI; the hardware lines with measured numbers
in a report file; the kill/resume transcript; the dsh before/after pair; issues #196/#197/#198 closed by
their PRs with Epic #64 B4 ticked; this file checked against the design record one final time, discrepancies
resolved **in the open** (issue or record edited explicitly, never silently).

## One-line goal for the dsh session

> Close the SAIP learning loop per `docs/superpowers/plans/2026-11-05-close-the-loop.md` and
> `docs/goals/2026-11-25-close-the-loop-end-state.md` — read both fully before the first code action; the
> goal file's acceptance list is the definition of done; the design record outranks it on conflict.
