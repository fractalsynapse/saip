# @saip/extensions

Extension package contract and loader for SAIP composition packages.

This package is the foundation for contributing collections, strategies, profiles, reviews,
knowledge sources, document processors, strategy implementations and benchmark providers through
separate NPM packages. The loader is not yet wired into configuration loading, gateway boot or the
CLI; this document records the package contract it enforces.

## Package manifest

An extension is an installed NPM package whose `package.json` carries a `saip` block and declares
`@saip/extensions` as a peer dependency:

```json
{
  "name": "@acme/saip-example",
  "version": "1.2.3",
  "type": "module",
  "peerDependencies": {
    "@saip/extensions": "^0.7.0"
  },
  "saip": {
    "apiVersion": 1,
    "definitions": "./dist/definitions.js",
    "inference": "./dist/inference.js",
    "training": "./dist/training.js"
  }
}
```

`apiVersion` must equal `EXTENSION_API_VERSION` (`1`). The `definitions` entry is optional for a
package that only contributes implementations; `inference` and `training` are optional target
entries. An entry is a path relative to the package directory.

## Module contracts

The definitions module default-exports the same plain-data entities the composition compiler
accepts (`@saip/shared`):

```js
export default {
  collections: [/* CollectionDefinition */],
  strategies: [/* StrategyDefinition */],
  profiles: [/* ProfileDefinition */],
  reviews: [/* ReviewDefinition */],
  suites: [/* { id, repeats?, benchmarks } */],
}
```

An implementation target module default-exports a registration function. The loader calls it only
when that target is requested, so an inference-only dependency is never imported by the training
gateway:

```js
export default function register(context) {
  context.add('knowledge-source', 'my-source', sourceImplementation)
  context.add('document-processor', 'my-format', processorImplementation)
}
```

`context` carries `target` (`inference` or `training`), `packageName`, and
`add(kind, name, value)`. Contributions are opaque to this loader; the target gateway validates and
registers them.

## Loading

```ts
import { loadExtensions } from '@saip/extensions'

const result = await loadExtensions({
  rootDir: process.cwd(),
  packages: ['@acme/saip-example'],
  targets: ['inference'],
  existingDefinitions,
})
```

Packages are resolved only from `<rootDir>/node_modules`; the loader never installs anything and
needs no network. Definitions are always loaded; implementation targets are loaded only when named
in `targets`. Duplicate names are rejected:

- collection, strategy, profile, review and suite names are unique per section across packages and
  `existingDefinitions`;
- implementation contributions are unique per target, kind and name.

The result carries each loaded package's reported version, the merged definitions and the collected
target contributions. Failures are returned as `{ code, path, message }` errors and the result is
`valid: false`; gateways should refuse startup rather than run a partial extension set.

## Current limits

- Configuration, gateway and CLI integration is a later increment. Nothing loads extensions today.
- The peer dependency range is checked for declaration, not evaluated with semver; compatibility is
  enforced by `apiVersion`.
- This loader only collects target contributions. Each gateway turns them into registered
  processors, sources, strategies and benchmark providers when those registries gain extension
  support.
