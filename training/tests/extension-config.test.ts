import { describe, it, expect } from 'vitest'
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MemoryStorage } from '@saip/shared'
import { createApp, exportDataset } from '../src/index.js'

const fixtureDir = fileURLToPath(new URL('../../extensions/tests/fixtures/fixture-package', import.meta.url))
const profileExtensionRoot = fileURLToPath(new URL('../../.saip/extensions', import.meta.url))

function makeRoot(): string {
  return mkdtempSync(join(tmpdir(), 'saip-training-extensions-'))
}

function installFixture(root: string): void {
  const target = join(root, 'node_modules', '@saip', 'extension-fixture')
  mkdirSync(dirname(target), { recursive: true })
  cpSync(fixtureDir, target, { recursive: true })
}

function installPackage(root: string, name: string, trainingSource: string): void {
  const target = join(root, 'node_modules', ...name.split('/'))
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'package.json'), JSON.stringify({
    name,
    version: '1.0.0',
    type: 'module',
    peerDependencies: { '@saip/extensions': 'workspace:*' },
    saip: { apiVersion: 1, training: './training.js' },
  }, null, 2))
  writeFileSync(join(target, 'training.js'), trainingSource)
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
    const storage = new MemoryStorage()
    const ctx = (await createApp({
      config: { security: { dev_mode: true }, extensions: ['@saip/extension-fixture'] },
      storage,
      env: env(root),
    })) as any
    expect((ctx.learningApi.registryAdapters as any[]).map((adapter) => adapter.name).sort())
      .toEqual(['fixture-profile', 'fixture_behavior', 'fixture_knowledge'])
    expect((ctx.learningApi as any).suites.map((suite: any) => suite.id)).toEqual(['fixture-suite'])
    expect((ctx.learningApi.registryAdapters as any[]).find((adapter) => adapter.name === 'fixture_knowledge').training)
      .toMatchObject({ strategy: 'fixture_strategy', data_scopes: ['documents'] })

    const plugins = ctx.learningApi.strategyPlugins()
    expect(plugins.map((plugin: any) => plugin.name)).toContain('fixture_strategy')
    const exported = await exportDataset({
      job: { id: 'fixture-job', strategy: 'fixture_strategy' } as any,
      storage,
      strategies: plugins,
    })
    expect(exported).toMatchObject({ format: 'fixture-format', records: 1 })

    const suite = await ctx.learningApi.app.request('/v1/benchmark/suite', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ adapterId: 'fixture_knowledge', version: 1, suite: 'fixture-suite' }),
    })
    expect(suite.status).toBe(200)
    const suiteBody = await suite.json()
    expect(suiteBody).toMatchObject({
      score: 1,
      perBenchmark: [{ provider: 'fixture-benchmark', mean: 1 }],
    })
    expect(suiteBody.perBenchmark[0].identity).toEqual({
      version: 'fixture-benchmark-v1',
      testSetDigest: 'fixture-test-set',
      reviewer: 'fixture-reviewer',
    })
  })

  it('refuses to start when a configured extension is not installed', async () => {
    await expect(createApp({
      config: { security: { dev_mode: true }, extensions: ['@saip/not-installed'] },
      storage: new MemoryStorage(),
      env: env(makeRoot()),
    })).rejects.toThrow(/extension_not_found|invalid extensions/i)
  })

  it('refuses invalid training contributions and built-in name collisions', async () => {
    const invalid = makeRoot()
    installPackage(invalid, '@saip/invalid-strategy', `
      export default (context) => {
        context.add('strategy', 'bad_strategy', { name: 'bad_strategy' })
      }
    `)
    await expect(createApp({
      config: { security: { dev_mode: true }, extensions: ['@saip/invalid-strategy'] },
      storage: new MemoryStorage(),
      env: env(invalid),
    })).rejects.toThrow(/invalid extension contribution/i)

    const unknown = makeRoot()
    installPackage(unknown, '@saip/unknown-kind', `
      export default (context) => {
        context.add('not-a-kind', 'thing', {})
      }
    `)
    await expect(createApp({
      config: { security: { dev_mode: true }, extensions: ['@saip/unknown-kind'] },
      storage: new MemoryStorage(),
      env: env(unknown),
    })).rejects.toThrow(/does not accept kind|invalid extension contribution/i)

    const collision = makeRoot()
    installPackage(collision, '@saip/recall-collision', `
      export default (context) => {
        context.add('benchmark-provider', 'recall', {
          name: 'recall',
          async run() { return { score: 1 } },
        })
      }
    `)
    await expect(createApp({
      config: { security: { dev_mode: true }, extensions: ['@saip/recall-collision'] },
      storage: new MemoryStorage(),
      env: env(collision),
    })).rejects.toThrow(/already registered|invalid extension contribution/i)
  })

  it('loads the first-party engineer profile package through the controlled root', async () => {
    const ctx = (await createApp({
      config: {
        security: { dev_mode: true },
        extensions: ['@saip/profile-engineer'],
        collections: [
          { name: 'machine-learning', kind: 'knowledge', sources: [{ type: 'uploads' }] },
          { name: 'fractalsynapse-projects', kind: 'knowledge', sources: [{ type: 'uploads' }] },
          { name: 'engineer-knowledge-eval', kind: 'knowledge', evaluation: true, sources: [{ type: 'uploads' }] },
          { name: 'engineer-sessions', kind: 'sessions' },
          { name: 'engineer-feedback', kind: 'feedback' },
        ],
      } as any,
      storage: new MemoryStorage(),
      env: env(profileExtensionRoot),
    })) as any
    expect((ctx.learningApi.registryAdapters as any[]).map((adapter) => adapter.name).sort())
      .toEqual(['engineer', 'engineer-behavior', 'engineer-knowledge', 'engineer-preference'])
    expect((ctx.learningApi as any).suites.map((suite: any) => suite.id).sort()).toEqual([
      'engineer-behavior-suite', 'engineer-knowledge-suite', 'engineer-preference-suite',
    ])
  })
})
