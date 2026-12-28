import { describe, it, expect } from 'vitest'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { Context } from 'cordis'
import { CommandRegistryService } from '../src/lib/command-registry.js'
import extensionsPlugin, { runExtensions } from '../src/commands/extensions.js'
import {
  installExtension,
  parseExtensionsConfig,
  uninstallExtension,
  withExtensionPackage,
  withoutExtensionPackage,
  type PackageManagerRunner,
} from '../src/lib/extension-manager.js'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const fixtureDir = join(repoRoot, 'extensions', 'tests', 'fixtures', 'fixture-package')
const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url))
const built = existsSync(BIN)
const programTest = built ? it : it.skip

interface Emitted { text: string; data?: Record<string, unknown>; level?: string }
const collector = () => {
  const records: Emitted[] = []
  const emit = (text: string, data?: Record<string, unknown>, level?: string) => { records.push({ text, data, level }) }
  return { records, emit }
}

function installFixture(root: string): void {
  const target = join(root, 'node_modules', '@saip', 'extension-fixture')
  mkdirSync(dirname(target), { recursive: true })
  cpSync(fixtureDir, target, { recursive: true })
}

function fixtureRunner(root: string, calls: string[][]): PackageManagerRunner {
  return {
    async run(args) {
      calls.push(args)
      if (args.includes('install')) installFixture(root)
      if (args.includes('uninstall')) rmSync(join(root, 'node_modules', '@saip', 'extension-fixture'), { recursive: true, force: true })
      return { code: 0, stdout: '', stderr: '' }
    },
  }
}

function configFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'saip-extensions-cli-'))
  const path = join(dir, 'saip.yaml')
  writeFileSync(path, '# operator comment\nmodel:\n  base: Qwen/Qwen3.5-4B\nsecurity:\n  dev_mode: true\n')
  return path
}

describe('extension config editing', () => {
  it('adds and removes package names while preserving unrelated comments and order', () => {
    const src = '# head\nmodel:\n  base: m\n# keep\nextensions:\n  - "@a/b"\n# tail\ninference:\n  port: 8000\n'
    const added = withExtensionPackage(src, '@c/d')
    expect(added).toContain('# head')
    expect(added).toContain('# keep')
    expect(added).toContain('# tail')
    expect(parseExtensionsConfig(added).names).toEqual(['@a/b', '@c/d'])
    expect(withExtensionPackage(added, '@c/d')).toBe(added)

    const removed = withoutExtensionPackage(added, '@a/b')
    expect(parseExtensionsConfig(removed).names).toEqual(['@c/d'])
    expect(withoutExtensionPackage(removed, '@a/b')).toBe(removed)
    expect(parseExtensionsConfig(withoutExtensionPackage(removed, '@c/d')).names).toEqual([])
    expect(parseExtensionsConfig('model:\n  base: m\nextensions:\n  - "@a/b"\n').names).toEqual(['@a/b'])
  })

  it('rejects a non-list extensions section instead of rewriting it', () => {
    expect(() => parseExtensionsConfig('model:\n  base: m\nextensions:\n  pkg: true\n')).toThrow(/extensions must be a list/)
    expect(() => withExtensionPackage('extensions:\n  pkg: true\n', '@a/b')).toThrow(/extensions must be a list/)
  })
})

describe('extension package-manager path with an injected runner', () => {
  it('installs into the controlled root with npm arguments and uninstalls through the same seam', async () => {
    const root = mkdtempSync(join(tmpdir(), 'saip-ext-root-'))
    const calls: string[][] = []
    const runner = fixtureRunner(root, calls)
    await installExtension({ rootDir: root, packageName: '@saip/extension-fixture', version: '1.2.3', runner, env: {} })
    expect(calls[0]).toEqual([
      'install', '--prefix', root, '--no-audit', '--no-fund', '--legacy-peer-deps', '@saip/extension-fixture@1.2.3',
    ])
    expect(existsSync(join(root, 'package.json'))).toBe(true)
    expect(existsSync(join(root, 'node_modules', '@saip', 'extension-fixture', 'package.json'))).toBe(true)

    await uninstallExtension({ rootDir: root, packageName: '@saip/extension-fixture', runner, env: {} })
    expect(calls[1]).toEqual([
      'uninstall', '--prefix', root, '--no-audit', '--no-fund', '--legacy-peer-deps', '@saip/extension-fixture',
    ])
    expect(existsSync(join(root, 'node_modules', '@saip', 'extension-fixture'))).toBe(false)
  })

  it('surfaces a package-manager failure instead of recording success', async () => {
    const root = mkdtempSync(join(tmpdir(), 'saip-ext-fail-'))
    const runner: PackageManagerRunner = { async run() { return { code: 1, stdout: '', stderr: 'npm ERR! network down' } } }
    await expect(installExtension({ rootDir: root, packageName: '@saip/missing', runner, env: {} }))
      .rejects.toThrow(/npm ERR! network down/)
  })
})

describe('saip extensions', () => {
  it('registers as a command plugin', async () => {
    const ctx = new Context() as any
    await ctx.plugin(CommandRegistryService as any)
    await ctx.plugin(extensionsPlugin as any)
    expect(ctx.commandRegistry.get('extensions')).toMatchObject({ name: 'extensions' })
  })

  it('adds, lists, diagnoses, and removes a configured extension', async () => {
    const config = configFile()
    const root = mkdtempSync(join(tmpdir(), 'saip-ext-root-'))
    const calls: string[][] = []
    const runner = fixtureRunner(root, calls)
    const env = { SAIP_EXTENSIONS_DIR: root }

    const add = collector()
    expect(await runExtensions('add', '@saip/extension-fixture', { version: '1.2.3' }, { configPath: config, env, runner, emit: add.emit })).toBe(0)
    expect(calls[0]).toContain('@saip/extension-fixture@1.2.3')
    expect(readFileSync(config, 'utf8')).toContain('# operator comment')
    expect(readFileSync(config, 'utf8')).toContain('@saip/extension-fixture')

    const list = collector()
    expect(await runExtensions('list', undefined, {}, { configPath: config, env, emit: list.emit })).toBe(0)
    const listed = list.records.find((record) => record.data?.packageName === '@saip/extension-fixture')?.data
    expect(listed).toMatchObject({
      packageName: '@saip/extension-fixture',
      packageVersion: '1.2.3',
      apiVersion: 1,
    })
    expect(listed?.entries).toEqual(expect.arrayContaining(['definitions', 'inference', 'training']))
    expect(listed?.contributions).toMatchObject({
      inference: ['knowledge-source:fixture-source', 'document-processor:fixture-processor', 'chunker:fixture-chunker', 'review-task:fixture-review'],
      training: ['strategy:fixture_strategy', 'benchmark-provider:fixture-benchmark', 'metric-plugin:fixture-metrics'],
    })

    const doctor = collector()
    expect(await runExtensions('doctor', undefined, {}, { configPath: config, env, emit: doctor.emit })).toBe(0)

    const remove = collector()
    expect(await runExtensions('remove', '@saip/extension-fixture', {}, { configPath: config, env, runner, emit: remove.emit })).toBe(0)
    expect(calls.at(-1)?.[0]).toBe('uninstall')
    expect(readFileSync(config, 'utf8')).not.toContain('@saip/extension-fixture')
    expect(readFileSync(config, 'utf8')).toContain('# operator comment')
  })

  it('doctor reports a missing configured package and exits nonzero', async () => {
    const config = configFile()
    const root = mkdtempSync(join(tmpdir(), 'saip-ext-missing-'))
    const out = collector()
    expect(await runExtensions('doctor', undefined, {}, {
      configPath: config, env: { SAIP_EXTENSIONS_DIR: root }, emit: out.emit,
    })).toBe(0)
    writeFileSync(config, readFileSync(config, 'utf8') + 'extensions:\n  - "@saip/not-installed"\n')
    expect(await runExtensions('doctor', undefined, {}, {
      configPath: config, env: { SAIP_EXTENSIONS_DIR: root }, emit: out.emit,
    })).toBe(1)
    expect(out.records.some((record) => record.data?.code === 'extension_not_found')).toBe(true)
  })

  it('refuses unknown actions and add failures without changing config', async () => {
    const config = configFile()
    const out = collector()
    expect(await runExtensions('nope', undefined, {}, { configPath: config, env: {}, emit: out.emit })).toBe(1)
    expect(out.records.at(-1)?.level).toBe('error')

    const failing: PackageManagerRunner = { async run() { return { code: 1, stdout: '', stderr: 'npm ERR! refused' } } }
    const add = collector()
    expect(await runExtensions('add', '@saip/extension-fixture', {}, {
      configPath: config, env: {}, runner: failing, emit: add.emit,
    })).toBe(1)
    expect(readFileSync(config, 'utf8')).not.toContain('extensions')
  })
})

describe('saip extensions as a program', () => {
  const workspace = (configPath: string, root: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'saip-extensions-program-'))
    const env = {
      PATH: process.env.PATH!,
      HOME: dir,
      SAIP_CONFIG: configPath,
      SAIP_EXTENSIONS_DIR: root,
      SAIP_ENV_FILE: join(dir, 'none.env'),
      SAIP_SECRETS_FILE: join(dir, 'store.json'),
    }
    return { dir, env }
  }

  programTest('lists an installed extension with versions, entries and contributions', () => {
    const config = configFile()
    const root = mkdtempSync(join(tmpdir(), 'saip-ext-program-root-'))
    installFixture(root)
    writeFileSync(config, withExtensionPackage(readFileSync(config, 'utf8'), '@saip/extension-fixture'))
    const w = workspace(config, root)
    const r = spawnSync(process.execPath, [BIN, 'extensions', 'list'], { encoding: 'utf8', cwd: w.dir, env: w.env, timeout: 25_000 })
    const out = `${r.stdout}${r.stderr}`
    expect(r.status, out.slice(-400)).toBe(0)
    expect(out).toContain('@saip/extension-fixture@1.2.3')
    expect(out).toContain('entries=definitions,inference,training')
    expect(out).toContain('knowledge-source:fixture-source')
    expect(out).toContain('strategy:fixture_strategy')
  })

  programTest('doctor exits non-zero for a configured package that is not installed', () => {
    const config = configFile()
    const root = mkdtempSync(join(tmpdir(), 'saip-ext-program-missing-'))
    writeFileSync(config, withExtensionPackage(readFileSync(config, 'utf8'), '@saip/not-installed'))
    const w = workspace(config, root)
    const r = spawnSync(process.execPath, [BIN, 'extensions', 'doctor'], { encoding: 'utf8', cwd: w.dir, env: w.env, timeout: 25_000 })
    expect(r.status).toBe(1)
    expect(`${r.stdout}${r.stderr}`).toMatch(/extension_not_found|not installed/)
  })
})
