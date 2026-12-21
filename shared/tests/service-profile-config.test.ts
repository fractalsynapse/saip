import { describe, it, expect } from 'vitest'
import { readServiceProfileConfig } from '../src/profiles.js'

const tier = {
  min_vram_gib: 8,
  min_capability: 7.5,
  vram_ceiling_gib: 7.0,
  engine: { max_model_len: 24576 },
}

describe('service-profile config key migration', () => {
  it('reads the canonical serviceProfiles and serviceProfile keys', () => {
    const r = readServiceProfileConfig({
      serviceProfiles: { 'inference-8gb': tier },
      serviceProfile: 'inference-8gb',
    })
    expect(r.profiles['inference-8gb']).toMatchObject({ vram_ceiling_gib: 7.0 })
    expect(r.profile).toBe('inference-8gb')
    expect(r.legacy).toBe(false)
    expect(r.deprecations).toEqual([])
  })

  it('accepts the legacy profiles/profile keys and reports the migration', () => {
    const r = readServiceProfileConfig({
      profiles: { 'inference-8gb': tier },
      profile: 'inference-8gb',
    })
    expect(r.profiles['inference-8gb']).toBeDefined()
    expect(r.profile).toBe('inference-8gb')
    expect(r.legacy).toBe(true)
    expect(r.deprecations.join(' ')).toMatch(/serviceProfiles/)
  })

  it('does not treat a model-profile-shaped profiles map as a hardware tier block', () => {
    const r = readServiceProfileConfig({
      profiles: { engineer: { strategies: [{ strategy: 'knowledge', weight: 1 }] } },
    })
    expect(r.profiles).toEqual({})
    expect(r.legacy).toBe(false)
    expect(r.deprecations).toEqual([])
  })

  it('uses a legacy profile pointer only when it names a declared service profile', () => {
    const r = readServiceProfileConfig({
      serviceProfiles: { 'inference-8gb': tier },
      serviceProfile: undefined,
      profile: 'engineer',
    })
    expect(r.profile).toBeUndefined()
  })
})
