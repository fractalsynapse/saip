import { describe, it, expect } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import YAML from 'yaml'
import { migrateConfigYaml } from '../src/lib/config-migrate.js'
import { buildStore, runConfig } from '../src/commands/config.js'

const temp = () => mkdtempSync(join(tmpdir(), 'saip-config-migrate-'))

describe('config migration shape rules', () => {
  it('renames hardware profiles and the active profile, preserving unrelated content', () => {
    const src = `# platform comment\nplatform:\n  name: saip\nprofiles:\n  full-loop-12gb:\n    min_vram_gib: 12\nprofile: full-loop-12gb\nsecurity:\n  dev_mode: false\n`
    const r = migrateConfigYaml(src)
    expect(r.changes).toEqual([
      'renamed hardware `profiles:` to `serviceProfiles:`',
      'renamed active tier `profile:` to `serviceProfile:`',
    ])
    const parsed = YAML.parse(r.text)
    expect(parsed.serviceProfiles['full-loop-12gb'].min_vram_gib).toBe(12)
    expect(parsed.profiles).toBeUndefined()
    expect(parsed.serviceProfile).toBe('full-loop-12gb')
    expect(parsed.profile).toBeUndefined()
    expect(parsed.platform.name).toBe('saip')
    expect(parsed.security.dev_mode).toBe(false)
    expect(migrateConfigYaml(r.text).changes).toEqual([])
  })

  it('leaves a model-profile array under profiles alone', () => {
    const src = `profiles:\n  - name: engineer\n    strategies:\n      - strategy: a\n        weight: 1\n      - strategy: b\n        weight: 1\n`
    const r = migrateConfigYaml(src)
    expect(r.changes).toEqual([])
    expect(YAML.parse(r.text).profiles).toEqual([{ name: 'engineer', strategies: [{ strategy: 'a', weight: 1 }, { strategy: 'b', weight: 1 }] }])
  })

  it('reports libraries and legacy adapters instead of guessing a composition', () => {
    const src = `libraries:\n  - name: onboarding\n    filter:\n      tags: [onboarding]\nadapters:\n  - name: legacy\n    scope: global\n    training:\n      strategy: knowledge_embedding\n      data_scopes: [documents]\n`
    const r = migrateConfigYaml(src)
    expect(r.changes).toEqual([])
    expect(r.notes.join('\n')).toMatch(/libraries:/)
    expect(r.notes.join('\n')).toMatch(/adapters:/)
    const parsed = YAML.parse(r.text)
    expect(parsed.libraries).toHaveLength(1)
    expect(parsed.adapters).toHaveLength(1)
  })

  it('refuses an unreadable document', () => {
    expect(() => migrateConfigYaml('profiles:\n  - broken\n    : :\n')).toThrow(/cannot parse|must be a YAML mapping/)
  })
})

describe('saip config migrate', () => {
  it('writes the migrated file and a backup, and is idempotent', async () => {
    const dir = temp()
    const configPath = join(dir, 'saip.yaml')
    const original = `profiles:\n  full-loop-12gb:\n    min_vram_gib: 12\nprofile: full-loop-12gb\nsecurity:\n  dev_mode: true\n`
    writeFileSync(configPath, original)
    const store = buildStore({ env: {}, storePath: join(dir, 'store.enc.json') })
    const env = { SAIP_CONFIG: configPath }
    const first = await runConfig(store, {}, ['migrate'], { env, envPath: join(dir, 'none.env') })
    expect(first.code).toBe(0)
    expect(first.lines.join('\n')).toMatch(/migrated/)
    expect(readFileSync(`${configPath}.bak`, 'utf8')).toBe(original)
    expect(readFileSync(configPath, 'utf8')).toContain('serviceProfiles:')
    expect(readFileSync(configPath, 'utf8')).not.toContain('profiles:\n  full-loop-12gb')

    const second = await runConfig(store, {}, ['migrate'], { env, envPath: join(dir, 'none.env') })
    expect(second.code).toBe(0)
    expect(second.lines.join('\n')).toMatch(/nothing to migrate/)
  })

  it('fails with a clear error when the config file does not exist', async () => {
    const dir = temp()
    const store = buildStore({ env: {}, storePath: join(dir, 'store.enc.json') })
    const r = await runConfig(store, {}, ['migrate'], {
      env: { SAIP_CONFIG: join(dir, 'missing.yaml') },
      envPath: join(dir, 'none.env'),
    })
    expect(r.code).toBe(1)
    expect(r.lines.join('\n')).toMatch(/no saip\.yaml found/)
    expect(existsSync(join(dir, 'missing.yaml'))).toBe(false)
  })
})
