/**
 * Adapter composition patterns tests (#376 Phase 5c).
 *
 * Validates specialist composition definitions via weighted linear merge,
 * ensuring the mixing-console model works for cross-domain specialists.
 */
import { describe, it, expect } from 'vitest'
import { defineSpecialistComposition, validateComposition, type SpecialistComposition } from '../src/lib/composition-patterns.js'

describe('defineSpecialistComposition', () => {
  it('creates a valid composition definition', () => {
    const comp = defineSpecialistComposition({
      name: 'biotech-analyst',
      description: 'Biotech equity research specialist',
      components: [
        { adapter: 'scientist-biology', weight: 0.7 },
        { adapter: 'analyst-financial', weight: 0.8 },
        { adapter: 'general', weight: 0.3 },
      ],
      gain: 1.1,
    })

    expect(comp.name).toBe('biotech-analyst')
    expect(comp.components).toHaveLength(3)
    expect(comp.gain).toBe(1.1)
    expect(comp.merge).toBe('weighted_linear')
  })

  it('normalizes weights to sum to 1.0 when requested', () => {
    const comp = defineSpecialistComposition({
      name: 'test',
      components: [
        { adapter: 'a', weight: 2 },
        { adapter: 'b', weight: 3 },
      ],
      normalizeWeights: true,
    })

    const totalWeight = comp.components.reduce((sum, c) => sum + c.weight, 0)
    expect(totalWeight).toBeCloseTo(1.0, 5)
  })
})

describe('validateComposition', () => {
  it('accepts valid compositions', () => {
    const comp: SpecialistComposition = {
      name: 'valid',
      merge: 'weighted_linear',
      gain: 1.0,
      components: [{ adapter: 'a', weight: 0.5 }, { adapter: 'b', weight: 0.5 }],
    }
    const result = validateComposition(comp)
    expect(result.valid).toBe(true)
    expect(result.errors).toHaveLength(0)
  })

  it('rejects empty component list', () => {
    const comp: SpecialistComposition = {
      name: 'empty',
      merge: 'weighted_linear',
      gain: 1.0,
      components: [],
    }
    const result = validateComposition(comp)
    expect(result.valid).toBe(false)
    expect(result.errors.some((e) => e.includes('component'))).toBe(true)
  })

  it('rejects negative weights', () => {
    const comp: SpecialistComposition = {
      name: 'negative',
      merge: 'weighted_linear',
      gain: 1.0,
      components: [{ adapter: 'a', weight: -0.5 }],
    }
    const result = validateComposition(comp)
    expect(result.valid).toBe(false)
    expect(result.errors.some((e) => e.includes('weight'))).toBe(true)
  })

  it('rejects zero or negative gain', () => {
    const comp: SpecialistComposition = {
      name: 'no-gain',
      merge: 'weighted_linear',
      gain: 0,
      components: [{ adapter: 'a', weight: 1.0 }],
    }
    const result = validateComposition(comp)
    expect(result.valid).toBe(false)
    expect(result.errors.some((e) => e.includes('gain'))).toBe(true)
  })
})
