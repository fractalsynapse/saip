import { describe, it, expect } from 'vitest'
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MemoryStorage } from '../src/lib/backends.js'
import { createApp } from '../src/index.js'

const fixtureDir = fileURLToPath(new URL('../../extensions/tests/fixtures/fixture-package', import.meta.url))
const profileExtensionRoot = fileURLToPath(new URL('../../.saip/extensions', import.meta.url))

const EXTENSION_YAML = `
model:
  base: Qwen/Qwen3.5-4B
security:
  dev_mode: true
extensions:
  - "@saip/extension-fixture"
`

function makeRoot(): string {
  return mkdtempSync(join(tmpdir(), 'saip-inference-extensions-'))
}

function installFixture(root: string): void {
  const target = join(root, 'node_modules', '@saip', 'extension-fixture')
  mkdirSync(dirname(target), { recursive: true })
  cpSync(fixtureDir, target, { recursive: true })
}

function configPath(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'saip-extension-config-'))
  const path = join(dir, 'saip.yaml')
  writeFileSync(path, yaml)
  return path
}

async function boot(yaml: string, root: string) {
  return createApp({
    configPath: configPath(yaml),
    storage: new MemoryStorage(),
    env: { SAIP_EXTENSIONS_DIR: root },
  }) as Promise<any>
}

describe('inference extension package loading', () => {
  it('merges installed package definitions and validates inference target entries', async () => {
    const root = makeRoot()
    installFixture(root)
    const ctx = await boot(EXTENSION_YAML, root)
    const names = (ctx.gatewayState.config.adapters as any[]).map((adapter) => adapter.name).sort()
    expect(names).toEqual(['fixture-profile', 'fixture_behavior', 'fixture_knowledge'])

    const list = await (await ctx.server.app.request('/v1/data/collections')).json()
    expect(list.entries.map((entry: any) => entry.name)).toContain('fixture-knowledge')
  })

  it('refuses to start when a configured extension is not installed', async () => {
    await expect(boot('security:\n  dev_mode: true\nextensions:\n  - "@saip/not-installed"\n', makeRoot()))
      .rejects.toThrow(/extension_not_found|invalid extensions/i)
  })

  it('refuses to start when extension definitions collide with config definitions', async () => {
    const root = makeRoot()
    installFixture(root)
    const yaml = `${EXTENSION_YAML}collections:\n  - name: fixture-knowledge\n    kind: knowledge\n    sources:\n      - type: uploads\n`
    await expect(boot(yaml, root)).rejects.toThrow(/duplicate_definition|invalid extensions/i)
  })

  it('loads the first-party engineer profile package through the controlled root', async () => {
    const yaml = `
model:
  base: Qwen/Qwen3.5-4B
security:
  dev_mode: true
extensions:
  - "@saip/profile-engineer"
collections:
  - name: machine-learning
    kind: knowledge
    sources:
      - type: uploads
  - name: fractalsynapse-projects
    kind: knowledge
    sources:
      - type: uploads
  - name: engineer-knowledge-eval
    kind: knowledge
    evaluation: true
    sources:
      - type: uploads
  - name: engineer-sessions
    kind: sessions
  - name: engineer-feedback
    kind: feedback
`
    const ctx = await boot(yaml, profileExtensionRoot)
    expect((ctx.gatewayState.config.adapters as any[]).map((adapter) => adapter.name).sort()).toEqual([
      'engineer', 'engineer-behavior', 'engineer-knowledge', 'engineer-preference',
    ])
    const list = await (await ctx.server.app.request('/v1/data/collections')).json()
    expect(list.entries.map((entry: any) => entry.name)).toContain('machine-learning')
  })
})
