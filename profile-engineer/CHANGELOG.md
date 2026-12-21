# Changelog — @saip/profile-engineer

### Added
- **Held-out leg suites (#422).** The three suites now use `knowledge-eval`, `behavior-eval` and `preference-eval` over the evaluation collections (`engineer-knowledge-eval`, `engineer-sessions-eval`, `engineer-feedback-eval`) instead of generic recall/lm-eval/inspect providers.
- **First-party engineer profile package (#422).** Declares the `engineer` model profile, its three strategy legs (`engineer-knowledge`, `engineer-behavior`, `engineer-preference`), three benchmark suites, two v2 review tasks, and the required collection names/kinds (collections and deployment sources stay in `saip.yaml`).
