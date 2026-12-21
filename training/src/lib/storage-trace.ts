/**
 * storage-trace — an env-gated call tracer for the storage seam (#409 latency work).
 *
 * The acceptance-path latency investigation needed honest per-call R2 counts and timings from the
 * LIVE gateway, not a guess from reading the code. With SAIP_STORAGE_TRACE=1 every storage call is
 * logged to stderr as `[storage-trace] <method> <key> <ms>ms`, so an operator can count round-trips
 * per request window (docker logs --since) and see which keys dominate.
 *
 * Pure observation: the wrapper forwards every call unchanged, adds no caching, and swallows its
 * own logging failures — tracing must never alter behavior or block serving (the monitoring
 * component's invariant). Default off; the wrapper is not even constructed unless the flag is set.
 */
import type { StorageProvider } from '@saip/shared'

export function traceStorage(storage: StorageProvider, log: (line: string) => void = (l) => process.stderr.write(l + '\n')): StorageProvider {
  const timed = async <T>(method: string, key: string, fn: () => Promise<T>): Promise<T> => {
    const t0 = Date.now()
    try {
      return await fn()
    } finally {
      try { log(`[storage-trace] ${method} ${key} ${Date.now() - t0}ms`) } catch { /* observation never blocks */ }
    }
  }
  return {
    put: (key, body) => timed('put', key, () => storage.put(key, body)),
    get: (key) => timed('get', key, () => storage.get(key)),
    getBytes: (key) => timed('getBytes', key, () => storage.getBytes(key)),
    list: (prefix) => timed('list', prefix, () => storage.list(prefix)),
    exists: (key) => timed('exists', key, () => storage.exists(key)),
    delete: (key) => timed('delete', key, () => storage.delete(key)),
  }
}
