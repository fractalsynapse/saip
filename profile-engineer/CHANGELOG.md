# Changelog — @saip/profile-engineer

## [Unreleased]
### Added
- **Incremental data progression for the knowledge leg (#579).** `engineer-knowledge` sets `replay_fraction: 0.2`; each bounded warm-started cycle trains unseen/changed chunks plus a deterministic replay window and records its cursor in the job and adapter lineage.
- **Continual warm-start and monitored/optimized knowledge cycles (#577).** `engineer-knowledge` now sets `warm_start: true`, and the repo deployment pins the two operator-eval seed sessions for the held-out behavior/preference suites so the profile gate can measure candidates.
### Fixed
- **Engineer knowledge fits the 16 GB card (#575).** The knowledge leg now budgets `sequence_len: 2048`, `micro_batch_size: 1`, `num_epochs: 1` and `max_steps: 500`; graph-enriched 4,096-token rows OOM'd the RTX 3080 at step 3, while the new budget leaves the exported dataset, manifest and graph metadata sidecar intact.
### Changed
- **Merged machine-learning collection (#543).** The knowledge leg consumes `machine-learning` and `fractalsynapse-projects`; `machine-learning` combines the arxiv searches and uploads formerly split across `engineer-knowledge` and `arxiv-ml-methods`.

### Added
- **Engineer knowledge consumes the real repo and arxiv collections (#487).** `engineer-knowledge` now attaches `fractalsynapse-projects` and `arxiv-ml-methods` in addition to `engineer-knowledge`, and enables `graph_context: true` for reconstructable row envelopes.
- **Preference leg uses improved completions (#422).** `engineer-preference` now sets `include_improved_response: true`, so reaction reviews carrying a reviewer-supplied improved response also contribute a desirable KTO example.
- **Held-out leg suites (#422).** The three suites now use `knowledge-eval`, `behavior-eval` and `preference-eval` over the evaluation collections (`engineer-knowledge-eval`, `engineer-sessions-eval`, `engineer-feedback-eval`) instead of generic recall/lm-eval/inspect providers.
- **First-party engineer profile package (#422).** Declares the `engineer` model profile, its three strategy legs (`engineer-knowledge`, `engineer-behavior`, `engineer-preference`), three benchmark suites, two v2 review tasks, and the required collection names/kinds (collections and deployment sources stay in `saip.yaml`).
