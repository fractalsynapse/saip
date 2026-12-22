/**
 * Authenticated boot helper for the inference suites.
 *
 * The Data API is guarded on a production-shaped build (#196/#197 intake: these records are what a
 * training job reads, so an anonymous write is a way to steer any adapter). Tests that exercise route
 * behavior therefore need a real principal rather than a disabled guard — replacing the middleware
 * with a passthrough would test a configuration nobody deploys, which is the mistake the composition-
 * root rule in AGENTS.md exists to prevent.
 *
 * The token value comes from the injected environment, not the developer's shell, so the suite stays
 * hermetic under `tools/vitest/env-isolation.ts`.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MemoryStorage, withApiToken, type StorageProvider } from '@saip/shared'
import { createApp } from '../../src/index.js'
import type { VllmBackend } from '../../src/lib/backends.js'

export const TEST_TOKEN_CALLER = 'adrian'
export const TEST_TOKEN_VALUE = 'inference-suite-bearer-token'

const repoConfig = fileURLToPath(new URL('../../../saip.yaml', import.meta.url))
const repoExtensions = fileURLToPath(new URL('../../../.saip/extensions', import.meta.url))

/** A copy of the committed config that names one API caller, so bearer auth is exercised for real. */
export function tokenConfigPath(): string {
  // YAML-aware injection (#372): this used to string-replace `api_tokens: []`, which silently no-oped
  // the day the committed config grew a real entry — booting the suite against a secret CI cannot
  // resolve, so every request 401'd. withApiToken replaces the whole list with exactly this test
  // caller, keeping the contract "one named caller, value from the injected env".
  const src = withApiToken(readFileSync(repoConfig, 'utf8'), { caller: TEST_TOKEN_CALLER, token_secret: 'SAIP_SUITE_TOKEN' })
  const p = join(mkdtempSync(join(tmpdir(), 'saip-auth-')), 'saip.yaml')
  writeFileSync(p, src)
  return p
}

export interface AuthedBoot {
  ctx: any
  storage: StorageProvider
  headers: Record<string, string>
  /**
   * The served sub-app with the test principal attached. Wrapping `request` rather than editing every
   * call site keeps these suites about route behavior; passing an explicit `authorization` header still
   * wins, so the wrong-token case remains testable.
   */
  app: { request(path: string, init?: RequestInit): Promise<Response> }
}

/** Boot the gateway the way production does — real guard, token resolved from the injected env. */
export async function bootAuthed(options: {
  storage?: StorageProvider
  env?: Record<string, string>
  configPath?: string
  vllm?: VllmBackend
  latestVersion?: (name: string) => number | undefined
} = {}): Promise<AuthedBoot> {
  const storage = options.storage ?? new MemoryStorage()
  const ctx = (await createApp({
    configPath: options.configPath ?? tokenConfigPath(),
    storage,
    env: {
      SAIP_STORAGE: 'memory',
      SAIP_SUITE_TOKEN: TEST_TOKEN_VALUE,
      SAIP_EXTENSIONS_DIR: repoExtensions,
      ...options.env,
    },
    ...(options.vllm ? { vllm: options.vllm } : {}),
    ...(options.latestVersion ? { latestVersion: options.latestVersion } : {}),
  })) as any
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${TEST_TOKEN_VALUE}` }
  // The composed server app, not one plugin's sub-app: the guard is mounted per subtree, so tests must
  // go through the same assembly a deployment does, and a helper that pinned one plugin would 404 the
  // others (which is exactly what the first version of this file did).
  const target = ctx.server.app
  return {
    ctx,
    storage,
    headers,
    app: {
      request: (path: string, init: RequestInit = {}) => {
        const merged = new Headers(init.headers ?? {})
        for (const [k, v] of Object.entries(headers)) if (!merged.has(k)) merged.set(k, v)
        return target.request(path, { ...init, headers: merged })
      },
    },
  }
}
