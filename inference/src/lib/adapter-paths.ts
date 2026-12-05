/**
 * The two views of the adapter cache volume (#233).
 *
 * `inference/docker-compose.yml` mounts one named volume twice: the gateway sees it at `/app/adapters`
 * (line 30) and vLLM sees it at `/adapters` (line 59). When the gateway tells the engine where an adapter
 * lives, it must speak the engine's path — handing over its own makes vLLM stat a directory that does not
 * exist in its container, and the resulting "adapter not found" points at the wrong component.
 *
 * This is the same defect #197b fixed on the training side, where the generated Axolotl config embedded a
 * host path into a file read inside the container (`dataset:`, `output_dir:`). One volume, two mount
 * points, and only one of them correct per reader — so the mapping has one owner rather than a
 * `replace('/app', '')` at each call site.
 *
 * The translation is **relative to the configured cache root**, not a literal string swap: deployments may
 * bind-mount the cache elsewhere, and tests must be able to point it at a temp directory. What must match
 * is the adapter-relative portion (`coding/v000001`), because that is the part both processes agree on.
 */
export const GATEWAY_ADAPTER_ROOT = '/app/adapters'
export const ENGINE_ADAPTER_ROOT = '/adapters'

export interface AdapterPathRoots {
  /** Directory the gateway materializes adapters into. */
  gatewayRoot?: string
  /** The same directory as mounted in the engine container. */
  engineRoot?: string
}

/** Where a given adapter version lives, relative to a cache root. Zero-padding matches r2-sync's layout. */
export function adapterRelPath(adapter: string, version: number): string {
  return `${adapter}/v${String(version).padStart(6, '0')}`
}

/** Gateway-side directory for an adapter version. */
export function gatewayAdapterPath(adapter: string, version: number, root: string = GATEWAY_ADAPTER_ROOT): string {
  return `${root.replace(/\/+$/, '')}/${adapterRelPath(adapter, version)}`
}

/**
 * Translate a materialized gateway-side directory into the path the engine must be given.
 *
 * `engineRoot` defaults to `/adapters`, the compose mount. If a caller configured a non-default
 * `gatewayRoot` without saying what the engine sees, that is a configuration ambiguity worth a loud
 * failure: silently passing the gateway's path would produce an engine-side "no such adapter" that reads
 * like a bucket problem.
 */
export function engineAdapterPath(gatewayPath: string, engineRoot: string = ENGINE_ADAPTER_ROOT, gatewayRoot: string = GATEWAY_ADAPTER_ROOT): string {
  const from = gatewayPath.replace(/\/+$/, '')
  const base = gatewayRoot.replace(/\/+$/, '')
  if (from === base || from.startsWith(`${base}/`)) {
    return `${engineRoot.replace(/\/+$/, '')}${from.slice(base.length)}`
  }
  throw new Error(
    `adapter cache path "${from}" is not under the configured gateway root "${base}"; ` +
    `pass adapterCache.engineDir (or SAIP_ADAPTER_ENGINE_DIR) so the engine is given a path it can stat`,
  )
}
