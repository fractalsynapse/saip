/**
 * Typed runtime configuration loader for the inference gateway.
 *
 * Reads saip.yaml (path overridable via SAIP_CONFIG or an argument) and maps
 * the snake_case on-disk schema into a small typed shape the plugins consume.
 * Pure: no side effects, safe defaults when the file is absent so tests and
 * partial configs never crash the boot path.
 */

import { existsSync } from 'node:fs'
import { loadYamlConfig, readServiceProfileConfig } from '@saip/shared'
import type { AdapterDefinition, CollectionDefinition, LibraryDefinition, ProfileDefinition, ReviewDefinition, StrategyDefinition, UserEntry, ApiTokenConfig, StorageConfig } from '@saip/shared'
import type { ProfileMap } from '@saip/shared'

/**
 * An OpenAI-shaped chat message, passed through so a tool-calling conversation can be replayed (#239).
 *
 * `content` is nullable because an assistant turn that only invoked tools legitimately carries no text.
 * `tool_calls` / `tool_call_id` / `name` exist so an agent's own history survives a round trip: without
 * them a caller could send a second turn, but not its first, and §D's harness — whose whole purpose is
 * multi-step work — could not run against this gateway at all. Extra fields the model produced are
 * preserved rather than reshaped; the session collector already stringifies the whole object.
 */
export interface Message {
  role: string
  content: string | null
  /** Function calls the assistant asked for; forwarded verbatim in both directions. */
  tool_calls?: unknown[]
  /** On a `role: "tool"` message: which call this result answers. */
  tool_call_id?: string
  /** Optional participant label (e.g. a named tool result); OpenAI-compatible, preserved. */
  name?: string
}

export interface SecurityConfig {
  dev_mode: boolean
  api_tokens: ApiTokenConfig[]
  /**
   * `ui.admin_secret` is deliberately absent (#90). The type previously accepted it, which is how
   * a field that guards nothing kept looking configured: the value was read, typed, and never
   * checked by anything. Retired keys are reported through `deprecations` instead.
   */
}

export interface ModelConfig {
  base: string
  quantization?: string
  revision?: string
  dtype?: string
  max_model_len?: number
  language_model_only?: boolean
  kv_cache_dtype?: string
}

export interface SaipRuntimeConfig {
  /**
   * Retired config keys found in this file, each with what to do instead. Old files load — a
   * removed field must not break a working deployment — but silently ignoring a security-shaped
   * key leaves the owner believing it does something (#90).
   */
  deprecations?: string[]
  model: ModelConfig
  /** Active service profile name; undefined means auto-resolve from the probed GPU. */
  serviceProfile?: string
  /** Declared service profiles (hardware contract) — validated by `ProfileService`. */
  serviceProfiles: ProfileMap
  users: UserEntry[]
  adapters: AdapterDefinition[]
  /** Declared knowledge selectors, materialized by the Data API (#196). */
  libraries?: LibraryDefinition[]
  /**
   * Named collections (#422). The inference gateway materializes knowledge collections and
   * rejects kinds/source types its consumers do not support yet, so a declaration cannot sit
   * unread.
   */
  collections?: CollectionDefinition[]
  /** Model review tasks run on session import (#422). */
  reviews?: ReviewDefinition[]
  /** Declarative training strategies compiled into leaf adapters (#422). */
  strategies?: StrategyDefinition[]
  /** Model profiles compiled into composite adapters; distinct from hardware serviceProfiles. */
  profiles?: ProfileDefinition[]
  /** Benchmark suite ids referenced by strategies/profiles; full suite specs live in training. */
  suites?: Array<{ id: string }>
  /** Installed extension package names loaded at boot (#422). */
  extensions?: string[]
  /** Provider-neutral document-operation defaults and per-provider settings (#489). */
  documents?: {
    provider?: string
    defaults?: Record<string, unknown>
    providers?: Record<string, Record<string, unknown>>
  }
  inference: {
    port: number
    maxLoras: number
    systemone: { enabled: boolean }
  }
  training?: {
    methods?: {
      weighted_kto?: { reward_range?: [number, number] }
    }
  }
  /** Read by `storageProviderFor()`; `bucket`/`endpoint` arrive interpolated. */
  storage?: StorageConfig
  security: SecurityConfig
}

const DEFAULTS: SaipRuntimeConfig = {
  model: { base: '' },
  serviceProfiles: {},
  users: [],
  adapters: [],
  reviews: [],
  strategies: [],
  profiles: [],
  suites: [],
  extensions: [],
  inference: { port: 8000, maxLoras: 4, systemone: { enabled: false } },
  security: { dev_mode: false, api_tokens: [] },
}

export function loadConfig(path = process.env.SAIP_CONFIG ?? 'saip.yaml'): SaipRuntimeConfig {
  if (!existsSync(path)) return structuredClone(DEFAULTS)

  let raw: any
  try {
    // Shared loader: YAML parse then ${VAR} interpolation, shell winning over .env.
    raw = loadYamlConfig(path)
  } catch (e) {
    // A missing required variable is a real configuration error and must propagate with the
    // variable name — swallowing it reproduces the silent-failure class this loader exists to
    // end. Only unreadable/corrupt YAML keeps the previous lenient behavior.
    //
    // Matched by name, not `instanceof`: this package consumes @saip/shared from dist/ while
    // tests load it from src/, and a dual-identity class makes instanceof fail — which would
    // silently downgrade a real config error to defaults, the exact failure mode being removed.
    if ((e as { name?: string })?.name === 'ConfigInterpolationError') throw e
    return structuredClone(DEFAULTS)
  }
  if (!raw || typeof raw !== 'object') return structuredClone(DEFAULTS)

  const inf = raw.inference ?? {}
  const kto = raw.training?.methods?.weighted_kto
  const m = raw.model ?? {}
  if (raw.collections !== undefined && !Array.isArray(raw.collections)) {
    throw new Error('collections must be a list')
  }
  if (raw.reviews !== undefined && !Array.isArray(raw.reviews)) {
    throw new Error('reviews must be a list')
  }
  if (raw.strategies !== undefined && !Array.isArray(raw.strategies)) {
    throw new Error('strategies must be a list')
  }
  if (raw.suites !== undefined && !Array.isArray(raw.suites)) {
    throw new Error('suites must be a list')
  }
  if (raw.profiles !== undefined && !Array.isArray(raw.profiles)
    && (typeof raw.profiles !== 'object' || raw.profiles === null)) {
    throw new Error('profiles must be a list of model profiles')
  }
  if (raw.extensions !== undefined && !Array.isArray(raw.extensions)) {
    throw new Error('extensions must be a list')
  }
  // Retired keys are reported, never silently dropped: the file still loads, but the owner is
  // told a security-shaped setting they set does nothing. Silence here is what made #90 a
  // liability for two releases.
  const deprecations: string[] = []
  const serviceProfiles = readServiceProfileConfig(raw as Record<string, unknown>)
  deprecations.push(...serviceProfiles.deprecations)
  if (Array.isArray(raw.libraries) && raw.libraries.length > 0) {
    deprecations.push(
      'libraries: is legacy (#422): declare first-class collections (knowledge, sessions or feedback) ' +
      'and attach their sources or selectors instead. Existing libraries still load and materialize.',
    )
  }
  if (Array.isArray(raw.adapters) && raw.adapters.length > 0) {
    deprecations.push(
      'adapters: is the legacy registry format (#422): declare strategies/profiles (or load an extension ' +
      'package) for new model definitions. Legacy adapters remain readable during the compatibility window.',
    )
  }
  const legacyAdmin = raw.security?.ui?.admin_secret
  if (legacyAdmin) {
    deprecations.push(
      `security.ui.admin_secret ("${legacyAdmin}") is retired (#90): no UI route enforces it and ` +
      `PasswordSessionAuth is never constructed, so this value protects nothing. Remove the key. ` +
      `If you stored the value, clear it with: saip config forget ${legacyAdmin}`,
    )
  }

  return {
    deprecations,
    model: {
      base: m.base ?? '',
      quantization: m.quantization,
      revision: m.revision,
      dtype: m.dtype,
      max_model_len: m.max_model_len === undefined ? undefined : Number(m.max_model_len),
      language_model_only: m.language_model_only === undefined ? undefined : !!m.language_model_only,
      kv_cache_dtype: m.kv_cache_dtype,
    },
    serviceProfile: serviceProfiles.profile,
    // Passed through unvalidated: ProfileService (shared) owns tier semantics, so the
    // loader stays a parser and every package can validate the same way.
    serviceProfiles: serviceProfiles.profiles,
    users: Array.isArray(raw.users) ? raw.users : [],
    adapters: Array.isArray(raw.adapters) ? raw.adapters : [],
    // Malformed entries are dropped rather than thrown on: the section is additive, and a typo in a
    // library name must not make an otherwise working gateway unbootable. Training fails the *job*
    // that asks for the missing library, which is where the error belongs.
    libraries: Array.isArray(raw.libraries)
      ? (raw.libraries as LibraryDefinition[]).filter((l) => typeof l?.name === 'string' && l.name.length > 0)
      : [],
    collections: Array.isArray(raw.collections) ? (raw.collections as CollectionDefinition[]) : [],
    reviews: Array.isArray(raw.reviews) ? (raw.reviews as ReviewDefinition[]) : [],
    strategies: Array.isArray(raw.strategies) ? (raw.strategies as StrategyDefinition[]) : [],
    // A mapping under `profiles` is the pre-#422 hardware-tier alias read by readServiceProfileConfig;
    // only an array is the model-profile composition section.
    profiles: Array.isArray(raw.profiles) ? (raw.profiles as ProfileDefinition[]) : [],
    suites: Array.isArray(raw.suites) ? (raw.suites as Array<{ id: string }>) : [],
    extensions: Array.isArray(raw.extensions) ? (raw.extensions as string[]) : [],
    documents: raw.documents && typeof raw.documents === 'object'
      ? {
          ...(typeof raw.documents.provider === 'string' && raw.documents.provider ? { provider: raw.documents.provider } : {}),
          ...(raw.documents.defaults && typeof raw.documents.defaults === 'object' ? { defaults: raw.documents.defaults } : {}),
          ...(raw.documents.providers && typeof raw.documents.providers === 'object' ? { providers: raw.documents.providers } : {}),
        }
      : undefined,
    inference: {
      port: Number(inf.port ?? 8000),
      maxLoras: Number(inf.max_loras ?? 4),
      systemone: { enabled: !!inf.systemone?.enabled },
    },
    training: raw.training
      ? {
          methods: {
            ...(kto ? { weighted_kto: { reward_range: kto.reward_range } } : {}),
          },
        }
      : undefined,
    storage: raw.storage,
    security: {
      dev_mode: !!raw.security?.dev_mode,
      api_tokens: Array.isArray(raw.security?.api_tokens)
        ? raw.security.api_tokens.map((t: any) => ({ caller: String(t.caller), token_secret: String(t.token_secret ?? t.secret ?? '') }))
        : [],

    },
  }
}
