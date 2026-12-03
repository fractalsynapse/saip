# Changelog — @saip/inference

## [Unreleased]
### Added
- **`POST /v1/data/sessions` accepts an optional `session_id` (#303).** A ↑/↓ clicked inside an open dsh chat is written *before* the bridge exports the transcript, and the platform previously minted `sess-YYYYMMDD-NNN` with no way to name it — so every live verdict belonged to an id nothing would ever create, and `corrective_sft` resolved an empty scope. Supplied ids are validated (`[A-Za-z0-9_.:-]`, ≤128, no path separators — refused rather than sanitised, because a rewritten join key breaks the link as silently as a rejected one) and an existing id returns **409 `session_exists`** instead of overwriting the transcript and orphaning its feedback. An explicit empty string is now a `400`, not "absent": treating a caller bug as a default yields an id the caller does not have. Omitting the field behaves exactly as before.

### Fixed
- **`POST /v1/systemone/completions` now sends its schema to vLLM** (#301). The route has always *required* `schema` and then forwarded only `messages`, leaving conformance to `JSON.parse` — so on a reasoning model it essentially never validated: measured here against `coding@000002`, the turn came back `{"output":null,"valid":false}` because the model prepends `Thinking Process:`, which made #294's −5..+5 self-rating impossible to produce. The schema now maps to `response_format: {type:'json_schema', strict:true}` (verified supported by the pinned `v0.31.0`; a raw engine call returned conforming JSON where the free-form call rambled), `grammar` is refused with `501 unsupported_grammar` instead of being accepted and ignored, and `valid:false` responses include `raw` (capped at 2000 chars) so a schema miss is diagnosable rather than indistinguishable from an empty result. Live result after the change: `valid:true, output:{approval:5, reason:"…"}`.

### Added
- **`feedback/` records now say who produced them (#299).** `source` (`'human' | 'systemone'`, defaulting to `human`, **rejecting** anything unrecognised rather than coercing it), `approval` (a model self-rating on the operator's −5..+5 scale, validated against `feedback.approvalRange`, and only valid with `source: 'systemone'`), and `pair_message_id` (the human message that made the rated turn consequential). The dsh ↑/↓ verdicts and the two `/v1/systemone/completions` calls behind weighted KTO both land in the same store; without provenance a trainer weights a model grading its own answer exactly like a user who approved it. `GET /v1/data/feedback` filters by `source`, and a rating with no approval (or an approval on a human record) is a `400`, not a silent shape. `FeedbackEntry` also stopped being a local re-declaration of `FeedbackRecord` and now aliases the shared type, so a field added upstream can no longer be silently dropped here (#247). Documented in `api-inference.mdx`, including that pre-existing records with no `source` read as `human` and that the response echoes the resolved value.

### Changed
- `MemoryStorage` contract test aligned to the corrected seam (#267): delete is asserted idempotent and `exists()` answers presence, replacing an assertion that only the in-memory implementation could satisfy.

### Added
- Composite state is now observable: `GET /v1/adapters` reports each composite's resolved components with concrete versions and a `state` of `current` / `stale` / `never_compiled` / `unresolvable` / `no_compiler`, and `POST /v1/adapters/:name/compile` accepts a compile request. §A's "composites recompile" was previously unobservable in either direction — nothing reported staleness, so a promotion left `default-agent` stranded silently (#244).

### Fixed
- The adapter compiler was installed with no configuration at all: `ctx.plugin(AdapterCompilerService)` with empty defaults meant `plan()` returned `unknown_adapter` for every composite, while unit tests that injected a registry and version source stayed green. `createApp()` now passes the loaded registry and the production `VersionSource` — which `inference/src/index.ts`'s own docstring had claimed was already wired to the compiler since #217 (#244).
- Staleness could never be detected: `isStale` existed with a docstring saying "used to trigger recompilation on promotion" and no caller, and `VersionSource` had no way to report a composite's previously compiled `composition` or to be refreshed on demand. Both added, so a promoted component flips a composite from `current` to `stale` without a restart (#244).
- A compile request with no merge backend now returns `501 compile_backend_missing` naming what is absent, instead of throwing an unhandled `no compiler backend configured` that surfaced as a bare 500 (#244 part B is still open: tensor merging is genuinely unimplemented, and the route says so rather than implying otherwise).

### Added
- `POST /v1/chat/completions` accepts and forwards `tools` and `tool_choice`, and `messages` carry `tool_calls`, `tool_call_id`, `name` and a nullable `content` — in both directions, so an agent can replay its own tool history (#239). Verified on real vLLM 0.31.0: a `tool_choice: required` request returned `finish_reason: tool_calls` with the call name and arguments intact, and a follow-up turn containing the tool result let the model answer from it. Before this, a harness (a tool-calling agent by nature) could not run against SAIP at all — the fields were dropped and the model wrote prose about a tool it was never offered.
- `stream_options: { include_usage: true }` is sent on streamed requests, and a usage-only final chunk (`choices: []`) is preserved rather than dropped (#238).
- `loadLora` resolves an engine refusal against `GET /v1/models`: an adapter the engine already lists is success, not an error. The gateway remembers registrations per process while vLLM remembers per engine lifetime, so every gateway restart against a live engine previously turned a working adapter into `502 adapter_load_refused` (#240).

### Fixed
- The chat response projection discarded `message.tool_calls` and coerced a null `content` to `''`, so a genuine tool response reached the caller as `finish_reason: tool_calls` with the calls deleted. Every unit test missed it because the fakes returned a finished message object and skipped the projection entirely — it took a real engine to show up (#239).
- The synthesized-stream fallback (backend without `stream()`) hardcoded `finish_reason: 'stop'` and dropped `usage`, so a `max_tokens` truncation reported a clean stop over SSE and the truth over JSON — one answer, two endings depending on transport (#238).
- A request setting `tool_choice` with no `tools` is refused with `400 unsupported_option` instead of being accepted and ignored (#239).

### Added
- Promoted adapters are now actually served (#233): `AdapterLoaderService` materializes `adapters/<name>/vNNNNNN/*` from the bucket into the shared `adapter-cache` volume, verifies every file against the promotion manifest's `sha256`, and registers it with the engine via `POST /v1/load_lora_adapter` using the engine's own path and the zero-padded model name (`coding@000012`). One registration per version per process, because `max_loras` slots are finite. Until this, a request naming an adapter was answered by base weights — the loop promoted into the bucket and nothing downstream ever read it.
- `VllmBackend.loadLora` seam and `HttpVllmBackend` implementation; typed `adapter_*` failures (`502`/`503`) that never degrade to a base-model answer.

### Fixed
- `serveVersionFor` now normalizes an explicit pin to the padded convention. `coding@12` and `@latest` previously produced two different engine names for one adapter, so a client pinning a version could never reach the adapter the gateway had registered (#233).
- Adapter version naming is no longer duplicated across packages: `padAdapterVersion`/`adapterVersionDir`/`adapterModelName` live in `@saip/shared` and are used by `r2-sync` (writer), `serve-resolver` (request name) and the loader (cache path), which is what keeps the bucket prefix and the model name from drifting apart again.

### Fixed
- **The Data API was unauthenticated while chat was not.** On a `dev_mode: false` deployment with `api_tokens` configured, `GET /v1/data/sessions` returned every transcript, `GET /v1/data/documents` returned the corpus, and `POST /v1/data/feedback` accepted writes anonymously — the three route groups that feed training were open while `/v1/chat/completions` correctly answered 401. Each plugin now mounts the bearer guard on its own subtree (`/v1/data/<group>/*`), wired by the composition root so production construction cannot omit it. Verified over the wire against the built program, and canaried: disabling one mount turns that group's 401 test red while the others stay green (#196/#197 intake).

### Added
- The default `latestVersion` source is now the real production reader for the #198b index shape: `adapters[name].latest` replaces the `aliases` map, a zero/missing lineage answers `no promoted version for "…"` instead of guessing, and an unreadable index warns rather than being treated as empty (#198b).

- The Data API materializes `libraries/<name>/manifest.json` (and `libraries/_index.json`) from its own knowledge index, on boot and after every document create or delete — it owns `knowledge/`, so the views over it follow the single-writer rule. Undeclared libraries are pruned rather than left serving stale membership (#196).
- `libraries` is read from `saip.yaml`; malformed entries are dropped at load with the failure surfacing at job acceptance, not as an unbootable gateway (#196).

- **No silent memory storage**: `createApp()` resolves its provider through `storageProviderFor()` and fails startup naming `SAIP_R2_BUCKET` when the bucket is empty; `SAIP_STORAGE=memory` still works and prints `storage: EXPLICIT MEMORY — data dies at restart` (#198). `lib/backends.ts` re-exports the shared contract, so no import site changed.
- `env` / `secrets` on `CreateAppOptions`, threaded into the secrets chain too: previously `createApp({ env })` selected from one environment while credentials read `process.env`, so a test could pass against the developer's real `~/.saip` store (#198).
- Documents keep `source.<ext>` and `processed.md` as separate objects with both keys in the index entry, and `contentKeys()` resolves pre-#198 entries through the `content<ext>` fallback — no re-ingestion (#198, design record §1.4).

- Service documentation and Docker Compose scaffold (#1)
