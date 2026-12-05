/**
 * AdapterLoader — turn a promoted adapter in the bucket into a model the engine answers for (#233).
 *
 * The loop's last rung. #231 proved an adapter can be trained and promoted; #232 made the profile
 * authoritative for what a training does. Neither made the artifact *usable*: the gateway computed a
 * `coding@1` serve id, sent it to vLLM, and vLLM — which knows only what it has loaded — either 404'd or,
 * worse depending on the route, the base answered. `hardware-profiles.md:275` already establishes that
 * serving a bf16-trained LoRA on the AWQ base is the proven direction, and `docker-compose.yml:64` already
 * sets `VLLM_ALLOW_RUNTIME_LORA_UPDATING`, so the missing piece was never an architectural decision. It
 * was this file.
 *
 * Three rules the implementation is built around:
 *
 * 1. **Never serve the base when an adapter was asked for.** Every failure here throws. A silent fallback
 *    produces a transcript that is indistinguishable from success and is attributed to the wrong model —
 *    the same class as #225 (an unauthenticated API that still answered 200) and #230 (`enabled: false`
 *    that nothing checked).
 * 2. **Verify bytes, not existence.** The promotion manifest carries a per-file `sha256`; replication to
 *    the bucket is asynchronous, so an object can be missing, partial, or stale at read time. Hash
 *    mismatch is an error.
 * 3. **Load once per version per process.** The engine holds `max_loras` slots (4 on the 12 GB tier);
 *    re-POSTing every request wastes them and can evict the very adapter in use.
 *
 * The engine's path and the gateway's path are different strings for the same volume
 * (`/app/adapters` vs `/adapters`), which is the #197b bug class arriving in a new costume — so that
 * mapping lives in the module that already owns host/container path agreement, not here.
 */
import { Service } from 'cordis'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync, existsSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { StorageProvider } from '@saip/shared'
import type { VllmBackend } from '../lib/backends.js'
import { ENGINE_ADAPTER_ROOT, adapterRelPath, engineAdapterPath, gatewayAdapterPath } from '../lib/adapter-paths.js'
import { AdapterLoadError } from '../lib/adapter-errors.js'
import { VllmBackendError } from '../lib/vllm-http.js'

export interface AdapterLoaderConfig {
  storage: StorageProvider
  backend: VllmBackend
  /** Gateway-side directory holding materialized adapters; the same volume is `/adapters` in the engine. */
  cacheDir?: string
  /** Version to serve for an unversioned adapter name. Defaults to the index's `latest`. */
  latestVersion?: number
  /** Path the same volume has inside the engine container. Defaults to `/adapters`. */
  engineDir?: string
}

export interface LoadedAdapter {
  /** Name registered with the engine, e.g. `coding@3`. */
  name: string
  adapter: string
  version: number
  /** Path as the engine sees it. */
  enginePath: string
  files: string[]
}

import { adapterVersionDir, adapterModelName, padAdapterVersion } from '@saip/shared'
const PAD = padAdapterVersion
/**
 * Does this backend failure mean "that model is not registered here"? vLLM words it two ways depending on
 * the code path (`The model `x` does not exist.` from the OpenAI layer, `404 model not found: x` from the
 * engine core); both mean the same thing for the registry, and matching only one would leave half the
 * restart cases stale.
 */
function isMissingModel(e: unknown): boolean {
  const m = (e as Error | undefined)?.message ?? ''
  return /does not exist|model not found/i.test(m)
}

export class AdapterLoaderService extends Service {
  static readonly provide = 'adapterLoader'

  private readonly loaded = new Map<string, LoadedAdapter>()
  /** In-flight loads, so two concurrent first requests share one fetch instead of racing on the file. */
  private readonly inflight = new Map<string, Promise<LoadedAdapter>>()

  constructor(ctx: any, private readonly cfg: AdapterLoaderConfig) {
    super(ctx, 'adapterLoader')
  }

  private get storage(): StorageProvider { return this.cfg.storage }
  private get backend(): VllmBackend { return this.cfg.backend }

  private get cacheDir(): string {
    return this.cfg.cacheDir ?? '/app/adapters'
  }

  /** Wrap the backend so a chat call first guarantees the named adapter is loaded. */
  get guardedBackend(): VllmBackend {
    const inner = this.backend
    const loader = this
    return {
      chat: async (req) => {
        await loader.ensure(req.model)
        try {
          return await inner.chat(req)
        } catch (e) {
          // #324: the engine does not have a model we believed we registered. The only way that happens
          // is the engine restarting underneath us (vLLM drops runtime LoRAs) or an eviction we were not
          // told about. Re-ensure and retry ONCE: the second failure is a real condition and must surface,
          // not loop. Relaying vLLM's `The model X does not exist` instead would send the operator to the
          // adapter manifest for what is our own stale registry (#320's lesson: name the cause you saw).
          if (!isMissingModel(e)) throw e
          loader.evict(req.model)
          try {
            await loader.ensure(req.model)
            return await inner.chat(req)
          } catch (e2) {
            if (!isMissingModel(e2)) throw e2
            throw new AdapterLoadError(
              `engine has no model ${req.model} and re-registering it did not help — the adapter is`
              + ` promoted but not loaded at the engine (restart the gateway or check the engine's`
              + ` --max-loras budget). Underlying: ${(e2 as Error).message}`,
              'adapter_not_loaded',
            )
          }
        }
      },
      ...(inner.stream
        ? {
            stream: async function* (req) {
              await loader.ensure(req.model)
              try {
                yield* inner.stream!(req)
              } catch (e) {
                // Same invalidation rule as chat above: a streaming request the engine cannot honour
                // because our registry is stale must reload and retry once, then name the cause.
                if (!isMissingModel(e)) throw e
                loader.evict(req.model)
                await loader.ensure(req.model)
                yield* inner.stream!(req)
              }
            },
          }
        : {}),
    }
  }

  /** Ensure `name` (an adapter, `adapter@v`, or the base model) is loadable at the engine. */
  async ensure(name: string): Promise<LoadedAdapter | undefined> {
    const parsed = /^(.+)@(\d+)$/.exec(name)
    const adapter = parsed ? parsed[1] : name
    const version = parsed ? Number(parsed[2]) : await this.latestOf(adapter)
    if (!version) return undefined

    // The strict rule applies only to an adapter this deployment has actually promoted.
    //
    // If nothing in the bucket references the name, the engine may know it from boot arguments
    // (`--lora-modules`) or the caller may be addressing a plain checkpoint — in both cases there is no
    // materialization for the gateway to do, and refusing would turn every pre-existing deployment into a
    // 503. Once a promotion *does* exist, the loader owns the outcome and must not fall back: a stale pin
    // or a corrupt object is an error, never a base-model answer that reads like the adapter worked.
    const promoted = await this.isPromotedAdapter(adapter, version)
    if (!promoted) return undefined
    const key = adapterModelName(adapter, version)
    void promoted
    const hit = this.loaded.get(key)
    if (hit) return hit

    const running = this.inflight.get(key)
    if (running) return running

    const task = this.load(adapter, version, key).finally(() => this.inflight.delete(key))
    this.inflight.set(key, task)
    return task
  }

  private async load(adapter: string, version: number, key: string): Promise<LoadedAdapter> {
    const prefix = `adapters/${adapter}/${adapterVersionDir(version)}/`
    const rawManifest = await this.storage.get(`${prefix}manifest.json`)
    if (!rawManifest) {
      throw new AdapterLoadError(`no manifest at ${prefix}manifest.json — the promotion did not complete`, 'adapter_unavailable')
    }
    const manifest = JSON.parse(rawManifest) as { files?: Array<{ name?: string; sha256?: string; size?: number } | string> }
    const files = manifest.files ?? []
    if (!files.length) {
      throw new AdapterLoadError(`manifest at ${prefix} has no file list`, 'adapter_manifest_invalid')
    }

    // `r2-sync` wrote `files` as a bare string array until #233 made it `{name, sha256, size}`. An old
    // promotion therefore parses to entries with no digest, and "no digest" must not quietly become "skip
    // verification" — that is the exact silent-degradation shape this file exists to refuse. The loader
    // names the promotion and what is missing so the operator re-promotes rather than trusting a
    // hashless manifest.
    const entries = files.map((f) => (typeof f === 'string' ? { name: f, sha256: undefined } : f))
    const unhashed = entries.filter((f) => !f.sha256).map((f) => f.name)
    if (unhashed.length) {
      throw new AdapterLoadError(
        `${prefix}manifest.json predates per-file hashes (${unhashed.join(', ')}); re-promote this version before serving it — the loader will not materialize bytes it cannot verify`,
        'adapter_manifest_invalid',
      )
    }

    const dir = gatewayAdapterPath(adapter, version, this.cacheDir)
    // A non-writable cache mount is an operational condition with a clear remedy, not a gateway bug: it
    // must not surface as a bare 500 `internal_error` indistinguishable from a crash.
    try {
      mkdirSync(dir, { recursive: true })
    } catch (e) {
      throw new AdapterLoadError(
        `cannot write the adapter cache at ${dir}: ${(e as Error).message} — check the /app/adapters mount (SAIP_ADAPTER_CACHE_DIR)`,
        'adapter_cache_unwritable',
      )
    }
    const written: string[] = []

    for (const f of entries as Array<{ name: string; sha256: string; size?: number }>) {
      // Bytes, not text: an adapter is a .safetensors file, and the storage layer's text read would
      // corrupt it — the exact defect #231 had to fix before promotion could verify at all.
      const body = await this.storage.getBytes(`${prefix}${f.name}`)
      if (!body) {
        throw new AdapterLoadError(`${prefix}${f.name} is missing from the bucket`, 'adapter_incomplete')
      }
      const digest = createHash('sha256').update(body).digest('hex')
      if (digest !== f.sha256) {
        throw new AdapterLoadError(
          `${prefix}${f.name} does not match the promotion manifest (expected ${f.sha256.slice(0, 12)}…, got ${digest.slice(0, 12)}…)`,
          'adapter_hash_mismatch',
        )
      }
      const target = join(dir, f.name)
      try {
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, body)
      } catch (e) {
        throw new AdapterLoadError(
          `failed materializing ${prefix}${f.name} to ${target}: ${(e as Error).message}`,
          'adapter_cache_unwritable',
        )
      }
      written.push(f.name)
    }

    // Both roots come from configuration: production uses the compose mounts (/app/adapters vs
    // /adapters), a test or a bind-mounted deployment overrides them together.
    const enginePath = engineAdapterPath(dir, this.cfg.engineDir ?? ENGINE_ADAPTER_ROOT, this.cacheDir)
    if (!existsSync(target0(dir))) {
      // Defensive: a cache dir that vanished between mkdir and here would otherwise produce an engine 404
      // with no explanation of which side broke.
      throw new AdapterLoadError(`materialized adapter directory is not readable: ${target0(dir)}`, 'adapter_cache_unwritable')
    }

    if (!this.backend.loadLora) {
      throw new AdapterLoadError(
        'the configured backend cannot register LoRA adapters at runtime; serving requires an HttpVllmBackend with vLLM >= the pinned image in inference/docker-compose.yml',
        'adapter_load_unsupported',
      )
    }
    try {
      await this.backend.loadLora(key, enginePath)
    } catch (e) {
      // An engine that cannot be reached is a different diagnosis than an engine that reached back and
      // said no. Rewrapping the first as the second would send an operator to the adapter manifest for
      // what is a stopped container — and it would change a documented status code (#233's contract, and
      // composition-root.test.ts's existing 503 backend_unavailable assertion, which predates this file).
      // Connectivity failures therefore pass through untouched.
      if (e instanceof VllmBackendError && e.kind !== 'backend_error') throw e
      // A genuine refusal keeps the engine's own words (DoRA, embed/lm_head, no free LoRA slot): those
      // point at the compiler, and paraphrasing them away loses the actionable part.
      throw new AdapterLoadError(
        `engine refused to load ${key}: ${(e as Error).message}`,
        'adapter_load_refused',
      )
    }

    const rec: LoadedAdapter = { name: key, adapter, version, enginePath, files: written }
    this.loaded.set(key, rec)
    return rec
  }

  private async latestOf(adapter: string): Promise<number | undefined> {
    if (this.cfg.latestVersion !== undefined) return this.cfg.latestVersion
    const raw = await this.storage.get('adapters/_index.json')
    if (!raw) return undefined
    try {
      const idx = JSON.parse(raw) as { adapters?: Record<string, { latest?: number }> }
      return idx.adapters?.[adapter]?.latest
    } catch {
      return undefined
    }
  }

  /**
   * Does this deployment have any promotion record for `adapter`? Checked as either an index entry or a
   * manifest at the requested version — an index written by a different gateway process still counts, and
   * a hand-placed adapter directory (the way #231's tests seed a bucket) counts without an index.
   */
  private async isPromotedAdapter(name: string, version: number): Promise<boolean> {
    const raw = await this.storage.get('adapters/_index.json')
    if (raw) {
      try {
        const idx = JSON.parse(raw) as { adapters?: Record<string, { latest?: number; versions?: Record<string, unknown> }> }
        if (idx.adapters?.[name]) return true
      } catch { /* unreadable index: fall through to the direct manifest probe */ }
    }
    return (await this.storage.get(`adapters/${name}/${adapterVersionDir(version)}/manifest.json`)) !== undefined
  }

  /**
   * Forget the registration for one engine model name (#324). Called when the engine says it does not
   * have something we believed we loaded.
   */
  evict(name: string): void {
    const parsed = /^(.+)@(\d+)$/.exec(name)
    const key = parsed ? adapterModelName(parsed[1], Number(parsed[2])) : name
    this.loaded.delete(key)
  }

  /**
   * Forget everything. An engine restart drops **all** runtime-loaded LoRAs — vLLM keeps only what
   * `--lora-modules` gave it at boot — so any gateway that restarts or replaces its engine must call this
   * or the next request trusts a registration that no longer exists (#324). The §D loop performs exactly
   * that restart between training and serving, which is how the defect surfaced on hardware.
   */
  reset(): void { this.loaded.clear() }

  /** What this process has told the engine about, for status endpoints and tests. */
  list(): LoadedAdapter[] {
    return [...this.loaded.values()]
  }

  /** Gateway-side directory for an adapter version — the same volume the engine mounts at /adapters. */
  pathFor(adapter: string, version: number): string {
    return gatewayAdapterPath(adapter, version, this.cacheDir)
  }

  /** For status endpoints and tests: is this version already materialized and registered? */
  isMaterialized(adapter: string, version: number): boolean {
    const dir = this.pathFor(adapter, version)
    return existsSync(dir) && statSync(dir).isDirectory() && existsSync(join(dir, 'adapter_config.json'))
  }

  /** Engine-side path a loaded version was registered under, or undefined if not loaded. */
  enginePathOf(name: string): string | undefined {
    return this.loaded.get(name)?.enginePath
  }

  /** Relative layout helper, kept here so the bucket prefix and the cache dir cannot drift apart. */
  static readonly relPath = adapterRelPath
}

/** The file whose presence means the directory materialized at all. */
function target0(dir: string): string {
  return join(dir, 'adapter_config.json')
}
