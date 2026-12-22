# Changelog — @saip/extensions

## [Unreleased]
### Added
- **Inference contribution contracts (#422).** Public `KnowledgeSourceContribution`/context/result types, `DocumentProcessorContribution`, `ChunkerContribution` and `ReviewTaskContribution` (prompt, response schema and parser) join the benchmark and strategy contracts so extension packages can add inference-side behavior without importing gateway internals.
- **Benchmark identity evidence contract (#422).** `BenchmarkProviderIdentity` and optional `BenchmarkSample.identity` let providers record provider version, test-set digest and reviewer/instrument with their measurement; the fixture provider exercises it.
- **Public training contracts and strategy-plugin scopes (#422).** `@saip/extensions` now exports the `TrainingStrategyPlugin`/`StrategyRow`/`StrategyInput` and `BenchmarkProvider`/`BenchmarkTarget`/`BenchmarkSample` contracts plus the `strategyPlugins` shared-definition section, so packages can declare plugin scopes and contribute executable strategy/benchmark implementations without importing training internals.
- **Controlled extension-root resolution (#422).** `resolveExtensionsRoot()` resolves `SAIP_EXTENSIONS_DIR`, else `.saip/extensions` beside the active config, else `.saip/extensions` under the current directory.
- **Extension package contract and loader (#422).** A package manifest declares API version 1 and optional definitions, inference and training entry modules; the loader resolves installed packages from a controlled root, loads only requested targets, merges definitions, checks duplicate names and reports structured errors. Tests use a fixture package with definitions, inference and training contributions.
