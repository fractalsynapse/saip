# Changelog — @saip/extensions

## [Unreleased]
### Added
- **Extension package contract and loader (#422).** A package manifest declares API version 1 and optional definitions, inference and training entry modules; the loader resolves installed packages from a controlled root, loads only requested targets, merges definitions, checks duplicate names and reports structured errors. Tests use a fixture package with definitions, inference and training contributions.
