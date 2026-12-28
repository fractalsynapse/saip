/**
 * SAIP Shared Package — public API surface
 */

export * from './types.js'
export * from './adapter-registry.js'
export * from './composition.js'
export * from './config-source.js'
export * from './secret-catalog.js'
export * from './secret-access.js'
export * from './hosting.js'
export * from './secrets-store.js'
export * from './profiles.js'
export * from './storage.js'
export * from './committed-secrets.js'
export * from './scopes.js'
export * from './auth.js'
export * from './zstd-frames.js'
export * from './monitoring.js'
export * from './dirty.js'
export * from './collection-status.js'
export * from './input-snapshots.js'
export * from './knowledge-graph.js'
export * from './unified-graph-storage.js'
export * from './table-projection.js'
export * from './graph-freshness.js'
export * from './graph-query.js'
// Services require a Cordis runtime; import from '@saip/shared/services'.
export {
  AdapterRegistryService, ADAPTER_REGISTRY_SERVICE,
  SecretsService, SECRETS_SERVICE,
  HostRegistryService, HOST_REGISTRY_SERVICE,
  ProfileService, PROFILE_SERVICE,
} from './services.js'
export * from './correlation.js'
export * from './metrics/index.js'
