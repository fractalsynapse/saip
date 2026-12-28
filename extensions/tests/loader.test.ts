import { describe, it, expect, afterEach } from 'vitest'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compileComposition } from '@saip/shared'
import { EXTENSION_API_VERSION, loadExtensions, resolveExtensionsRoot } from '../src/index.js'

const fixtureDir = fileURLToPath(new URL('./fixtures/fixture-package', import.meta.url))
const roots: string[] = []

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'saip-extension-'))
  roots.push(root)
  return root
}

function installFixture(
  root: string,
  name = '@saip/extension-fixture',
  mutate?: (pkg: Record<string, any>) => void,
): string {
  const target = join(root, 'node_modules', ...name.split('/'))
  mkdirSync(dirname(target), { recursive: true })
  cpSync(fixtureDir, target, { recursive: true })
  if (name !== '@saip/extension-fixture' || mutate) {
    const pkgPath = join(target, 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    if (name !== '@saip/extension-fixture') pkg.name = name
    mutate?.(pkg)
    writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
  }
  return target
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('extension package loader', () => {
  it('loads definitions and only the implementation targets the caller requests', async () => {
    const root = makeRoot()
    installFixture(root)

    const definitionsOnly = await loadExtensions({
      rootDir: root,
      packages: ['@saip/extension-fixture'],
    })
    expect(definitionsOnly.errors).toEqual([])
    expect(definitionsOnly.valid).toBe(true)
    expect(definitionsOnly.extensions[0]).toMatchObject({
      packageName: '@saip/extension-fixture',
      packageVersion: '1.2.3',
      apiVersion: EXTENSION_API_VERSION,
    })
    expect(definitionsOnly.definitions.collections.map((c) => c.name)).toEqual([
      'fixture-knowledge', 'fixture-sessions', 'fixture-feedback',
    ])
    expect(definitionsOnly.definitions.strategies.map((s) => s.name)).toEqual(['fixture_knowledge', 'fixture_behavior'])
    expect(definitionsOnly.definitions.profiles.map((p) => p.name)).toEqual(['fixture-profile'])
    expect(definitionsOnly.definitions.strategyPlugins).toEqual({ fixture_strategy: ['documents'] })
    expect(definitionsOnly.inferenceContributions).toEqual([])
    expect(definitionsOnly.trainingContributions).toEqual([])

    const inference = await loadExtensions({
      rootDir: root,
      packages: ['@saip/extension-fixture'],
      targets: ['inference'],
    })
    expect(inference.errors).toEqual([])
    expect(inference.inferenceContributions.map((c) => `${c.kind}:${c.name}`)).toEqual([
      'knowledge-source:fixture-source',
      'document-processor:fixture-processor',
      'chunker:fixture-chunker',
      'review-task:fixture-review',
    ])
    expect(inference.trainingContributions).toEqual([])

    const training = await loadExtensions({
      rootDir: root,
      packages: ['@saip/extension-fixture'],
      targets: ['training'],
    })
    expect(training.errors).toEqual([])
    expect(training.inferenceContributions).toEqual([])
    expect(training.trainingContributions.map((c) => `${c.kind}:${c.name}`)).toEqual([
      'strategy:fixture_strategy',
      'benchmark-provider:fixture-benchmark',
      'metric-plugin:fixture-metrics',
    ])

    // The fixture's definitions are real composition inputs, not just loader payloads.
    const compiled = compileComposition({ ...inference.definitions })
    expect(compiled.errors).toEqual([])
    expect(compiled.valid).toBe(true)
    expect(compiled.adapters.find((a) => a.name === 'fixture-profile')).toBeDefined()
  })

  it('merges definitions with existing config and rejects duplicates', async () => {
    const root = makeRoot()
    installFixture(root)
    const result = await loadExtensions({
      rootDir: root,
      packages: ['@saip/extension-fixture'],
      existingDefinitions: {
        collections: [
          { name: 'config-only', kind: 'sessions' },
          { name: 'fixture-knowledge', kind: 'knowledge', sources: [{ type: 'uploads' }] },
        ],
      },
    })
    expect(result.valid).toBe(false)
    expect(result.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'duplicate_definition' }),
    ]))
    expect(result.definitions.collections.map((c) => c.name)).toEqual([
      'config-only', 'fixture-knowledge', 'fixture-sessions', 'fixture-feedback',
    ])

    const pluginDuplicate = await loadExtensions({
      rootDir: root,
      packages: ['@saip/extension-fixture'],
      existingDefinitions: { strategyPlugins: { fixture_strategy: ['documents'] } },
    })
    expect(pluginDuplicate.errors.some((e) => e.code === 'duplicate_definition')).toBe(true)
  })

  it('rejects a duplicated package entry and an uninstalled package without installing it', async () => {
    const root = makeRoot()
    installFixture(root)
    const duplicate = await loadExtensions({
      rootDir: root,
      packages: ['@saip/extension-fixture', '@saip/extension-fixture'],
    })
    expect(duplicate.errors.some((e) => e.code === 'duplicate_extension')).toBe(true)

    const missing = await loadExtensions({
      rootDir: root,
      packages: ['@saip/not-installed-extension'],
      targets: ['inference'],
    })
    expect(missing.valid).toBe(false)
    expect(missing.errors.some((e) => e.code === 'extension_not_found')).toBe(true)
    expect(missing.extensions).toEqual([])
  })

  it('enforces the API version, manifest presence and peer-dependency declaration', async () => {
    const badVersionRoot = makeRoot()
    installFixture(badVersionRoot, '@saip/extension-fixture', (pkg) => { pkg.saip.apiVersion = 999 })
    const badVersion = await loadExtensions({ rootDir: badVersionRoot, packages: ['@saip/extension-fixture'] })
    expect(badVersion.valid).toBe(false)
    expect(badVersion.errors.some((e) => e.code === 'unsupported_api_version')).toBe(true)
    expect(badVersion.extensions).toEqual([])

    const noPeerRoot = makeRoot()
    installFixture(noPeerRoot, '@saip/extension-fixture', (pkg) => { delete pkg.peerDependencies['@saip/extensions'] })
    const noPeer = await loadExtensions({ rootDir: noPeerRoot, packages: ['@saip/extension-fixture'] })
    expect(noPeer.valid).toBe(false)
    expect(noPeer.errors.some((e) => e.code === 'missing_peer_dependency')).toBe(true)

    const notExtensionRoot = makeRoot()
    installFixture(notExtensionRoot, '@saip/extension-fixture', (pkg) => { delete pkg.saip })
    const notExtension = await loadExtensions({ rootDir: notExtensionRoot, packages: ['@saip/extension-fixture'] })
    expect(notExtension.errors.some((e) => e.code === 'not_an_extension')).toBe(true)
  })

  it('rejects duplicate target contributions across packages', async () => {
    const root = makeRoot()
    installFixture(root)
    installFixture(root, '@saip/extension-fixture-two', (pkg) => { delete pkg.saip.definitions })
    const result = await loadExtensions({
      rootDir: root,
      packages: ['@saip/extension-fixture', '@saip/extension-fixture-two'],
      targets: ['inference'],
    })
    expect(result.valid).toBe(false)
    const duplicates = result.errors.filter((e) => e.code === 'duplicate_contribution')
    expect(duplicates.length).toBeGreaterThanOrEqual(2)
    expect(duplicates.map((e) => e.message).join(' ')).toMatch(/fixture-source/)
    expect(result.inferenceContributions.map((c) => c.name)).toEqual([
      'fixture-source', 'fixture-processor', 'fixture-chunker', 'fixture-review',
    ])
  })
})

describe('extension root resolution', () => {
  it('prefers SAIP_EXTENSIONS_DIR, then the active config directory, then the current directory', () => {
    const configPath = '/tmp/project/saip.yaml'
    expect(resolveExtensionsRoot({ configPath, env: { SAIP_EXTENSIONS_DIR: '/opt/extensions' } })).toBe('/opt/extensions')
    expect(resolveExtensionsRoot({ configPath, env: {} })).toBe(join('/tmp/project', '.saip', 'extensions'))
    expect(resolveExtensionsRoot({ env: {} })).toBe(join(process.cwd(), '.saip', 'extensions'))
  })
})

describe('first-party knowledge-parsers package (#487)', () => {
  it('loads its inference processors from the repository extension root', async () => {
    const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
    const result = await loadExtensions({
      rootDir: join(repoRoot, '.saip', 'extensions'),
      packages: ['@saip/knowledge-parsers'],
      targets: ['inference'],
    })
    expect(result.valid, result.errors.map((e) => e.message).join('; ')).toBe(true)
    expect(result.inferenceContributions.map((c) => `${c.kind}:${c.name}`)).toEqual([
      'document-processor:pdf-docling-processor',
      'document-processor:json-processor',
      'document-processor:yaml-toml-processor',
      'document-processor:markup-processor',
      'document-processor:extra-code-processor',
      'document-processor:plain-text-processor',
      'document-processor:image-processor',
      'document-processor:binary-text-fallback-processor',
    ])
  })
})
