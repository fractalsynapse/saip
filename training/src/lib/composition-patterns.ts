/**
 * Adapter composition patterns for specialist definitions (#376 Phase 5c).
 *
 * Defines and validates specialist adapter compositions via weighted linear merge.
 * The mixing-console model lets agents combine multiple specialization adapters
 * (scientist, analyst, engineer) into cross-domain identities.
 */

/** A component adapter in a composition. */
export interface CompositionComponent {
  /** Adapter name (must exist in the registry). */
  adapter: string
  /** Weight (λ) controlling this adapter's influence. Typically 0.0–1.0. */
  weight: number
}

/** A specialist composition definition. */
export interface SpecialistComposition {
  /** Unique composition name. */
  name: string
  /** Human-readable description. */
  description?: string
  /** Merge algorithm. Currently only 'weighted_linear' is supported. */
  merge: 'weighted_linear'
  /** Overall gain multiplier applied after merging. */
  gain: number
  /** Component adapters and their weights. */
  components: CompositionComponent[]
}

/** Options for defining a composition. */
export interface CompositionOptions {
  name: string
  description?: string
  components: CompositionComponent[]
  gain?: number
  /** If true, normalize weights to sum to 1.0. Default: false. */
  normalizeWeights?: boolean
}

/** Validation result. */
export interface ValidationResult {
  valid: boolean
  errors: string[]
}

/**
 * Define a specialist composition with sensible defaults.
 */
export function defineSpecialistComposition(opts: CompositionOptions): SpecialistComposition {
  let components = [...opts.components]

  if (opts.normalizeWeights && components.length > 0) {
    const total = components.reduce((sum, c) => sum + c.weight, 0)
    if (total > 0) {
      components = components.map((c) => ({ ...c, weight: c.weight / total }))
    }
  }

  return {
    name: opts.name,
    description: opts.description,
    merge: 'weighted_linear',
    gain: opts.gain ?? 1.0,
    components,
  }
}

/**
 * Validate a composition definition.
 */
export function validateComposition(comp: SpecialistComposition): ValidationResult {
  const errors: string[] = []

  if (!comp.name || comp.name.trim() === '') {
    errors.push('composition name is required')
  }

  if (comp.components.length === 0) {
    errors.push('at least one component adapter is required')
  }

  for (const c of comp.components) {
    if (!c.adapter || c.adapter.trim() === '') {
      errors.push(`component adapter name is required`)
    }
    if (c.weight < 0) {
      errors.push(`component "${c.adapter}" has negative weight ${c.weight}`)
    }
  }

  if (comp.gain <= 0) {
    errors.push(`gain must be positive, got ${comp.gain}`)
  }

  if (comp.merge !== 'weighted_linear') {
    errors.push(`unsupported merge type "${comp.merge}", only "weighted_linear" is supported`)
  }

  return { valid: errors.length === 0, errors }
}
