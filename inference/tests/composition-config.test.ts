import { describe, it, expect } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStorage } from '../src/lib/backends.js'
import { createApp } from '../src/index.js'

const COMPOSITION_YAML = `
model:
  base: Qwen/Qwen3.5-4B
security:
  dev_mode: true
collections:
  - name: comp-knowledge
    kind: knowledge
    sources:
      - type: uploads
  - name: comp-sessions
    kind: sessions
  - name: comp-feedback
    kind: feedback
strategies:
  - name: comp-knowledge
    plugin: knowledge_embedding
    base: Qwen/Qwen3.5-4B
    collections: [comp-knowledge]
    benchmark: comp-knowledge-suite
  - name: comp-behavior
    plugin: corrective_sft
    base: Qwen/Qwen3.5-4B
    collections: [comp-sessions, comp-feedback]
    benchmark: comp-behavior-suite
profiles:
  - name: comp-profile
    base: Qwen/Qwen3.5-4B
    strategies:
      - { strategy: comp-knowledge, weight: 0.5 }
      - { strategy: comp-behavior, weight: 0.5 }
    merge: { gain: 1, merge: weighted_linear }
    benchmarkWeights:
      comp-knowledge: 0.4
      comp-behavior: 0.6
    promotion: { gate: profile-benchmark, margin: 0.02 }
reviews:
  - name: comp-success
    kind: success
    feedback_collection: comp-feedback
suites:
  - id: comp-knowledge-suite
  - id: comp-behavior-suite
`

function configPath(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'saip-composition-'))
  const path = join(dir, 'saip.yaml')
  writeFileSync(path, yaml)
  return path
}

const boot = async (yaml = COMPOSITION_YAML) => {
  const ctx = (await createApp({ configPath: configPath(yaml), storage: new MemoryStorage() })) as any
  return { ctx, app: ctx.server.app }
}

describe('composition config wiring', () => {
  it('compiles strategies and model profiles into the served adapter registry', async () => {
    const { ctx, app } = await boot()
    const adapters = ctx.gatewayState.config.adapters as any[]
    expect(adapters.map((adapter) => adapter.name).sort())
      .toEqual(['comp-behavior', 'comp-knowledge', 'comp-profile'])

    const knowledge = adapters.find((adapter) => adapter.name === 'comp-knowledge')
    expect(knowledge).toMatchObject({
      trainable: true,
      training: {
        strategy: 'knowledge_embedding',
        data_scopes: ['documents'],
        collections: ['comp-knowledge'],
      },
    })

    const profile = adapters.find((adapter) => adapter.name === 'comp-profile')
    expect(profile).toMatchObject({
      trainable: false,
      composite: {
        gain: 1,
        merge: 'weighted_linear',
        components: [
          { adapter: 'comp-knowledge', weight: 0.5 },
          { adapter: 'comp-behavior', weight: 0.5 },
        ],
      },
      profile: {
        benchmarkWeights: { 'comp-knowledge': 0.4, 'comp-behavior': 0.6 },
        benchmarkSuites: {
          'comp-knowledge': 'comp-knowledge-suite',
          'comp-behavior': 'comp-behavior-suite',
        },
      },
      promotion: { gate: 'profile-benchmark', margin: 0.02 },
    })

    const collections = await (await app.request('/v1/data/collections')).json()
    expect(collections.entries.map((entry: any) => entry.name)).toContain('comp-knowledge')
  })

  it('refuses an invalid composition at boot instead of serving a partial registry', async () => {
    const invalid = COMPOSITION_YAML.replace(
      "    strategies:\n      - { strategy: comp-knowledge, weight: 0.5 }\n      - { strategy: comp-behavior, weight: 0.5 }",
      "    strategies:\n      - { strategy: comp-knowledge, weight: 0.5 }",
    )
    await expect(boot(invalid)).rejects.toThrow(/invalid composition config/i)
  })

  it('reports missing strategy collections as a composition error', async () => {
    const invalid = COMPOSITION_YAML.replace(
      '    collections: [comp-knowledge]',
      '    collections: [not-declared]',
    )
    await expect(boot(invalid)).rejects.toThrow(/invalid composition config/i)
  })
})
