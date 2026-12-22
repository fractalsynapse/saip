import { describe, it, expect } from 'vitest'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../src/lib/config.js'

const repoConfig = fileURLToPath(new URL('../../saip.yaml', import.meta.url))

describe('loadConfig', () => {
  it('reads the shipped saip.yaml into a typed runtime config', () => {
    const cfg = loadConfig(repoConfig)
    // The reference checkpoint must already be AWQ-quantized: vLLM cannot AWQ-quantize a
    // BF16 repo at load time, and `Qwen/Qwen3.5-4B` is BF16.
    expect(cfg.model.base).toBe('QuantTrio/Qwen3.5-4B-AWQ')
    // The shipped config no longer declares legacy adapters: the engineer profile, its three
    // strategy legs and review tasks come from the configured extension package at boot.
    expect(cfg.extensions).toEqual(['@saip/profile-engineer', '@saip/knowledge-parsers'])
    expect(cfg.adapters).toEqual([])
    expect(cfg.collections.map((c) => [c.name, c.kind])).toEqual([
      ['engineer-knowledge', 'knowledge'],
      ['fractalsynapse-projects', 'knowledge'],
      ['arxiv-ml-methods', 'knowledge'],
      ['engineer-knowledge-eval', 'knowledge'],
      ['engineer-sessions', 'sessions'],
      ['engineer-feedback', 'feedback'],
      ['engineer-sessions-eval', 'sessions'],
      ['engineer-feedback-eval', 'feedback'],
    ])
    expect(cfg.collections.filter((c) => c.evaluation).map((c) => c.name)).toEqual([
      'engineer-knowledge-eval', 'engineer-sessions-eval', 'engineer-feedback-eval',
    ])
    expect(cfg.users[0].adapters.inference).toBe('engineer@latest')
    expect(cfg.users[0].adapters.training).toBeUndefined()
    expect(cfg.inference.systemone.enabled).toBe(true)
    expect(cfg.inference.maxLoras).toBe(4)
  })

  it('warns when a legacy adapters block or libraries section is still present', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'saip-legacy-config-')), 'saip.yaml')
    writeFileSync(path, `model:\n  base: Qwen/Qwen3.5-4B\nlibraries:\n  - name: onboarding\nadapters:\n  - name: legacy\n    scope: global\n    trainable: true\n    training:\n      strategy: knowledge_embedding\n      data_scopes: [documents]\n`)
    const cfg = loadConfig(path)
    expect(cfg.deprecations?.join('\n')).toMatch(/libraries: is legacy/)
    expect(cfg.deprecations?.join('\n')).toMatch(/adapters: is the legacy registry format/)
  })

  it('carries the hardware-dependent model knobs the engine needs', () => {
    const cfg = loadConfig(repoConfig)
    expect(cfg.model.quantization).toBe('awq')
    expect(cfg.model.revision).toBe('32c292e3a73afe1138518180b1b6d2868c980ee2')
    expect(cfg.model.language_model_only).toBe(true)
    expect(cfg.model.kv_cache_dtype).toBe('auto')
  })

  it('exposes the declared profile map and leaves the tier unpinned', () => {
    const cfg = loadConfig(repoConfig)
    expect(Object.keys(cfg.serviceProfiles).sort()).toEqual(['full-loop-12gb', 'inference-8gb'])
    expect(cfg.serviceProfiles['inference-8gb'].vram_ceiling_gib).toBe(7.0)
    expect(cfg.serviceProfiles['inference-8gb'].engine.max_lora_rank).toBe(128)
    expect(cfg.serviceProfiles['inference-8gb'].engine.max_loras).toBe(1)
    expect(cfg.serviceProfiles['inference-8gb'].engine.max_num_seqs).toBe(4)
    expect(cfg.serviceProfiles['full-loop-12gb'].engine.max_lora_rank).toBe(128)
    expect(cfg.serviceProfiles['full-loop-12gb'].engine.max_loras).toBe(2)
    expect(cfg.serviceProfiles['full-loop-12gb'].engine.max_num_seqs).toBe(64)
    // Unpinned on purpose: a pin in the shipped config would cap a 16 GB dev machine at the
    // 8 GB tier forever. Resolution picks the highest tier the probed card satisfies.
    expect(cfg.serviceProfile).toBeUndefined()
  })

  it('reads serviceProfiles/serviceProfile as canonical and legacy profiles/profile with a warning', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'saip-profile-keys-'))
    const tier = `  tier-a:\n    min_vram_gib: 8\n    min_capability: 7.5\n    vram_ceiling_gib: 7\n    engine:\n      max_model_len: 4096\n`
    const modern = join(dir, 'modern.yaml')
    writeFileSync(modern, `model:\n  base: m\nserviceProfiles:\n${tier}serviceProfile: tier-a\n`)
    const cfg = loadConfig(modern)
    expect(Object.keys(cfg.serviceProfiles)).toEqual(['tier-a'])
    expect(cfg.serviceProfile).toBe('tier-a')
    expect(cfg.deprecations).toEqual([])

    const legacy = join(dir, 'legacy.yaml')
    writeFileSync(legacy, `model:\n  base: m\nprofiles:\n${tier}profile: tier-a\n`)
    const old = loadConfig(legacy)
    expect(Object.keys(old.serviceProfiles)).toEqual(['tier-a'])
    expect(old.serviceProfile).toBe('tier-a')
    expect(old.profiles).toEqual([])
    expect(old.deprecations.join(' ')).toMatch(/serviceProfiles/)
  })

  it('reads model profiles and strategies without confusing legacy hardware profiles', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'saip-model-profile-keys-'))
    const path = join(dir, 'model-profiles.yaml')
    writeFileSync(path, `model:\n  base: m\nprofiles:\n  - name: p\n    strategies:\n      - { strategy: s, weight: 1 }\nstrategies:\n  - { name: s, plugin: knowledge_embedding, base: m, collections: [c], benchmark: suite }\nsuites:\n  - { id: suite }\n`)
    const cfg = loadConfig(path)
    expect(cfg.profiles).toEqual([{ name: 'p', strategies: [{ strategy: 's', weight: 1 }] }])
    expect(cfg.strategies).toEqual([{ name: 's', plugin: 'knowledge_embedding', base: 'm', collections: ['c'], benchmark: 'suite' }])
    expect(cfg.suites).toEqual([{ id: 'suite' }])
    expect(cfg.serviceProfiles).toEqual({})
  })

  it('reads extension package names and rejects a non-list extensions section', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'saip-extensions-config-'))
    const good = join(dir, 'good.yaml')
    writeFileSync(good, 'model:\n  base: m\nextensions:\n  - "@scope/pkg"\n')
    expect(loadConfig(good).extensions).toEqual(['@scope/pkg'])
    const bad = join(dir, 'bad.yaml')
    writeFileSync(bad, 'model:\n  base: m\nextensions:\n  pkg: true\n')
    expect(() => loadConfig(bad)).toThrow(/extensions must be a list/)
  })

  it('exposes training method reward_range for feedback validation', () => {
    const cfg = loadConfig(repoConfig)
    expect(cfg.training?.methods?.weighted_kto?.reward_range).toEqual([-3, 3])
  })

  it('returns safe empty defaults when the file is missing', () => {
    const cfg = loadConfig('/nonexistent/saip.yaml')
    expect(cfg.adapters).toEqual([])
    expect(cfg.users).toEqual([])
    expect(cfg.inference.systemone.enabled).toBe(false)
  })

  it('rejects a collections block that is not a list', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const p = join(mkdtempSync(join(tmpdir(), 'saip-collections-')), 'saip.yaml')
    writeFileSync(p, `model:\n  base: m\ncollections:\n  name: x\n`)
    expect(() => loadConfig(p)).toThrow(/collections must be a list/)
  })
})

describe('retired security keys (#90)', () => {
  it('loads a config that still sets security.ui.admin_secret and warns instead of ignoring it', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const p = join(mkdtempSync(join(tmpdir(), 'saip-depr-')), 'saip.yaml')
    writeFileSync(p, `platform:\n  name: saip\nsecurity:\n  dev_mode: false\n  ui:\n    admin_secret: SAIP_UI_ADMIN\n`)
    const { loadConfig } = await import('../src/lib/config.js')
    const cfg = loadConfig(p) as any
    // Silently dropping a retired key is how a user keeps believing they configured protection.
    expect(cfg.deprecations?.length).toBeGreaterThan(0)
    expect(cfg.deprecations.join(' ')).toMatch(/security\.ui\.admin_secret/)
    expect(cfg.deprecations.join(' ')).toMatch(/retired|removed/i)
  })
})

describe('deprecation warnings reach output (#90)', () => {
  it('createApp prints a warning naming the retired key, and still boots', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const d = mkdtempSync(join(tmpdir(), 'saip-depr2-'))
    const p = join(d, 'saip.yaml')
    writeFileSync(p, `platform:\n  name: saip\nsecurity:\n  dev_mode: true\n  ui:\n    admin_secret: SAIP_UI_ADMIN\n`)
    const { createApp } = await import('../src/index.js')
    const written: string[] = []
    const real = process.stderr.write.bind(process.stderr)
    ;(process as any).stderr.write = (c: any) => { written.push(String(c)); return true }
    // Storage is opted into by name so this test measures what it claims — whether the deprecation
    // reaches output, not whether an unconfigured bucket refuses to boot (#198).
    try { await createApp({ configPath: p, env: { SAIP_STORAGE: 'memory' } }) }
    finally { (process as any).stderr.write = real }
    const text = written.join('')
    expect(text).toMatch(/WARNING/)
    expect(text).toMatch(/security\.ui\.admin_secret/)
    expect(text).toMatch(/retired/)
  })
})
