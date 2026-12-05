/**
 * Seed a *complete* promotion into a storage provider, the way `r2-sync` writes one (#231, #233).
 *
 * The order matters and is the whole point: files first, then the manifest carrying each file's
 * `sha256`, then `adapters/_index.json` **last**, because the index is what makes a version visible to
 * readers. A test that seeds only the index describes a promotion that was interrupted mid-write — which
 * is a real failure mode the sync layer is designed to make impossible, and one #233's loader now refuses
 * rather than serving base weights under an adapter's name.
 *
 * Before #233 several composition tests hand-wrote index-only fixtures because nothing read the bytes.
 * Once the gateway materializes and verifies them, that shortcut asserts against a state production
 * cannot produce. This helper replaces it with the same shape, plus valid content hashes.
 */
import { createHash } from 'node:crypto'
import type { StorageProvider } from '@saip/shared'

export const PAD = (n: number): string => String(n).padStart(6, '0')

/** LoRA-shaped bytes, deliberately not UTF-8-clean: `.safetensors` is binary (#231). */
export const ADAPTER_BYTES = new Uint8Array([8, 0, 0, 0, 0, 0, 0, 0, 0x7b, 0x22, 0xef, 0xbb, 0xbf, 0xff, 0xfe])

export function adapterConfig(baseModel = 'Qwen/Qwen3.5-4B', rank = 16): string {
  return JSON.stringify({
    peft_type: 'LORA',
    r: rank,
    lora_alpha: 32,
    base_model_name_or_path: baseModel,
    target_modules: ['q_proj', 'k_proj', 'v_proj', 'o_proj'],
  })
}

export interface SeedResult {
  prefix: string
  manifest: { adapter: string; version: number; files: Array<{ name: string; sha256: string; size: number }> }
  files: Record<string, string | Uint8Array>
}

/**
 * Write `adapters/<name>/v<N>/{adapter_config.json, adapter_model.safetensors, manifest.json}` and bump
 * the index last. Pass `files` to override a member (e.g. to simulate a tampered object after the fact).
 */
export async function seedPromotion(
  storage: StorageProvider,
  adapter: string,
  version: number,
  opts: { files?: Record<string, string | Uint8Array>; baseModel?: string; indexLatest?: number } = {},
): Promise<SeedResult> {
  const prefix = `adapters/${adapter}/v${PAD(version)}/`
  const files: Record<string, string | Uint8Array> = {
    'adapter_config.json': adapterConfig(opts.baseModel),
    'adapter_model.safetensors': ADAPTER_BYTES,
    ...opts.files,
  }

  const manifest = {
    adapter,
    version,
    files: Object.entries(files).map(([name, body]) => {
      const buf = typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(body)
      return { name, sha256: createHash('sha256').update(buf).digest('hex'), size: buf.length }
    }),
  }

  // 1. bytes
  for (const [name, body] of Object.entries(files)) await storage.put(`${prefix}${name}`, body)
  // 2. manifest naming them
  await storage.put(`${prefix}manifest.json`, JSON.stringify(manifest))
  // 3. index last, merged so a second promotion in the same test keeps the first visible
  const raw = await storage.get('adapters/_index.json')
  const index = raw ? JSON.parse(raw) : { adapters: {} }
  index.adapters ??= {}
  const prior = index.adapters[adapter] ?? { latest: 0, versions: {} }
  const latest = opts.indexLatest ?? Math.max(prior.latest ?? 0, version)
  index.adapters[adapter] = {
    latest,
    versions: { ...(prior.versions ?? {}), [String(version)]: { job_id: `train-seed-${adapter}-${version}`, base_model: opts.baseModel ?? 'Qwen/Qwen3.5-4B', trained_at: '2026-01-01T00:00:00Z' } },
  }
  await storage.put('adapters/_index.json', JSON.stringify(index))

  return { prefix, manifest, files }
}
