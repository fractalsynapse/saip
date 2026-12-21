import { describe, it, expect } from 'vitest'
import { cpSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MemoryStorage } from '@saip/shared'
import { createApp } from '../src/index.js'

const fixtureDir = fileURLToPath(new URL('../../extensions/tests/fixtures/fixture-package', import.meta.url))

function makeRoot(): string {
  return mkdtempSync(join(tmpdir(), 'saip-training-extensions-'))
}

function installFixture(root: string): void {
  const target = join(root, 'node_modules', '@saip', 'extension-fixture')
  mkdirSync(dirname(target), { recursive: true })
  cpSync(fixtureDir, target, { recursive: true })
}

function env(root: string): NodeJS.ProcessEnv {
  return {
    SAIP_EXTENSIONS_DIR: root,
    SAIP_SECRETS_FILE: join(mkdtempSync(join(tmpdir(), 'saip-extension-secrets-')), 'secrets.enc.json'),
  }
}

describe('training extension package loading', () => {
  it('merges installed package definitions and validates training target entries', async () => {
    const root = makeRoot()
    installFixture(root)
    const ctx = (await createApp({
      config: { security: { dev_mode: true }, extensions: ['@saip/extension-fixture'] },
      storage: new MemoryStorage(),
      env: env(root),
    })) as any
    expect((ctx.learningApi.registryAdapters as any[]).map((adapter) => adapter.name).sort())
      .toEqual(['fixture-profile', 'fixture_behavior', 'fixture_knowledge'])
    expect((ctx.learningApi as any).suites.map((suite: any) => suite.id)).toEqual(['fixture-suite'])
  })

  it('refuses to start when a configured extension is not installed', async () => {
    await expect(createApp({
      config: { security: { dev_mode: true }, extensions: ['@saip/not-installed'] },
      storage: new MemoryStorage(),
      env: env(makeRoot()),
    })).rejects.toThrow(/extension_not_found|invalid extensions/i)
  })
})
