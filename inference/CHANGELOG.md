# Changelog — @saip/inference

## [Unreleased]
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
