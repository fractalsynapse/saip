/**
 * Warm-start lineage for trainable leaf adapters (#577).
 *
 * A bounded training cycle only accumulates learning when its LoRA weights continue from the
 * adapter the serving profile last accepted. The highest numbered leaf adapter is NOT that
 * parent: a leaf can be promoted by a successful job while its composite profile candidate was
 * deferred or unmeasured. Parent resolution therefore walks the committed profile-gate decision
 * for the profile that currently serves, reads its composition, and takes THAT leg version.
 *
 * The parent's own adapter_config.json is the compatibility authority (base, rank, alpha and
 * target modules). It is validated before any bytes are staged or the worker starts, and staged
 * below the job workspace so the generated Axolotl config can point lora_model_dir at a path the
 * worker sees. Failures are named WarmStartError codes, never a silent base fallback.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { adapterModelName, adapterVersionDir, type AdapterDefinition, type LearningJobRecord, type StorageProvider } from '@saip/shared'
import { containerPath, hostPath } from './workspace.js'

export const WARM_START_DIRNAME = 'warm-start'
const ACCEPTED_PROFILE_DECISIONS = new Set(['committed', 'first_version'])

export class WarmStartError extends Error {
  readonly code: string
  readonly details?: Record<string, unknown>
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'WarmStartError'
    this.code = code
    this.details = details
  }
}

export interface AcceptedWarmStartParent {
  adapter: string
  version: number
  /** Engine/manifest id, e.g. `engineer-knowledge@000002`. */
  id: string
  profile: string
  profileVersion: number
  acceptedBy: string
  acceptedAt: string
}

export interface ExpectedAdapterShape {
  baseModel: string
  rank: number
  alpha: number
  targetModules: string[]
}

export interface ParentAdapterConfig extends Record<string, unknown> {
  base_model_name_or_path?: unknown
  r?: unknown
  lora_alpha?: unknown
  target_modules?: unknown
  peft_type?: unknown
  use_dora?: unknown
  rank_pattern?: unknown
  alpha_pattern?: unknown
}

export interface PreparedWarmStart {
  parent: AcceptedWarmStartParent
  hostDir: string
  containerDir: string
}

interface ProfileDecisionFile {
  decision?: unknown
  version?: unknown
  adapter?: unknown
  at?: unknown
}

interface ProfileVersionManifest {
  version?: unknown
  composition?: { components?: Array<{ id?: unknown; version?: unknown }> }
}

interface AdapterIndexFile {
  adapters?: Record<string, { latest?: number; versions?: Record<string, { job_id?: string; trained_at?: string }> }>
}

/** Resolve the effective LoRA shape the generated config will train, using the config's precedence. */
export function expectedAdapterShape(input: {
  config?: { adapter?: { default_rank?: number; default_alpha?: number; target_modules?: string[] } }
  adapter: AdapterDefinition
  job: Pick<LearningJobRecord, 'params'>
}): ExpectedAdapterShape {
  const defaults = input.config?.adapter ?? {}
  const adapterParams = (input.adapter.training?.params ?? {}) as Record<string, unknown>
  const jobParams = (input.job.params ?? {}) as Record<string, unknown>
  const pick = (key: string, fallback: unknown): unknown => jobParams[key] ?? adapterParams[key] ?? fallback
  const rank = Number(pick('lora_r', defaults.default_rank))
  const alpha = Number(pick('lora_alpha', defaults.default_alpha))
  const rawTargets = pick('lora_target_modules', defaults.target_modules)
  return {
    baseModel: String(input.adapter.base ?? ''),
    rank,
    alpha,
    targetModules: Array.isArray(rawTargets)
      ? [...new Set(rawTargets.filter((v): v is string => typeof v === 'string' && v.length > 0))].sort()
      : [],
  }
}

/**
 * Parse an explicit operator-selected parent id (`engineer-knowledge@000002` or `@v2`). This exists
 * for controlled validation/experiments — the default `warm_start: true` path resolves only from a
 * committed profile gate. The explicit id must still name this leg; shape compatibility is checked
 * later from the parent's adapter_config.json before any bytes move.
 */
export function pinnedWarmStartParent(
  adapter: AdapterDefinition,
  job: Pick<LearningJobRecord, 'params'>,
): string | undefined {
  const adapterParams = (adapter.training?.params ?? {}) as Record<string, unknown>
  const raw = job.params?.warm_start_parent ?? adapterParams.warm_start_parent
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  return raw.trim()
}

export async function resolvePinnedWarmStartParent(args: {
  storage: StorageProvider
  legAdapter: string
  id: string
}): Promise<AcceptedWarmStartParent> {
  const match = /^(.+)@v?(\d+)$/.exec(args.id)
  if (!match || match[1] !== args.legAdapter) {
    throw new WarmStartError('warm_start_parent_incompatible', `warm_start_parent "${args.id}" does not name ${args.legAdapter}@<version>`, { pinned: args.id })
  }
  const version = Number(match[2])
  if (!Number.isInteger(version) || version < 1) {
    throw new WarmStartError('warm_start_parent_incompatible', `warm_start_parent "${args.id}" has no positive version`, { pinned: args.id })
  }
  const manifestKey = `adapters/${args.legAdapter}/${adapterVersionDir(version)}/manifest.json`
  const manifestRaw = await args.storage.get(manifestKey)
  if (!manifestRaw) {
    throw new WarmStartError('warm_start_parent_artifact_missing', `warm_start_parent ${args.id} has no promoted manifest at ${manifestKey}`, { pinned: args.id })
  }
  return {
    adapter: args.legAdapter,
    version,
    id: adapterModelName(args.legAdapter, version),
    profile: 'pinned',
    profileVersion: 0,
    acceptedBy: 'operator_pin',
    acceptedAt: '',
  }
}

/** True only when the strategy parameter explicitly opts in; job params override adapter defaults. */
export function warmStartRequested(adapter: AdapterDefinition, job: Pick<LearningJobRecord, 'params'>): boolean {
  const jobValue = job.params?.warm_start
  if (jobValue !== undefined) return jobValue === true
  return (adapter.training?.params as Record<string, unknown> | undefined)?.warm_start === true
}

/**
 * Find the knowledge adapter version accepted by the profile gate that currently serves.
 * Decisions are read from storage, never inferred from the leaf's @latest pointer.
 */
export async function resolveAcceptedWarmStartParent(args: {
  storage: StorageProvider
  adapters: AdapterDefinition[]
  legAdapter: string
}): Promise<AcceptedWarmStartParent | undefined> {
  const indexRaw = await args.storage.get('adapters/_index.json')
  if (!indexRaw) return undefined
  let index: AdapterIndexFile
  try { index = JSON.parse(indexRaw) as AdapterIndexFile } catch { return undefined }
  const profiles = args.adapters.filter((adapter) =>
    Boolean(adapter.profile && adapter.composite && adapter.composite.components.some((component) => component.adapter === args.legAdapter)))
  const candidates: AcceptedWarmStartParent[] = []
  for (const profile of profiles) {
    const version = Number(index.adapters?.[profile.name]?.latest)
    if (!Number.isInteger(version) || version < 1) continue
    const decisionRaw = await args.storage.get(`adapters/${profile.name}/decisions/${adapterVersionDir(version).slice(1)}.json`)
    if (!decisionRaw) continue
    let decision: ProfileDecisionFile
    try { decision = JSON.parse(decisionRaw) as ProfileDecisionFile } catch { continue }
    if (typeof decision.decision !== 'string' || !ACCEPTED_PROFILE_DECISIONS.has(decision.decision)) continue
    const manifestRaw = await args.storage.get(`adapters/${profile.name}/${adapterVersionDir(version)}/manifest.json`)
    if (!manifestRaw) continue
    let manifest: ProfileVersionManifest
    try { manifest = JSON.parse(manifestRaw) as ProfileVersionManifest } catch { continue }
    if (Number(manifest.version) !== version) continue
    const component = manifest.composition?.components?.find((entry) => entry.id === args.legAdapter)
    const legVersion = Number(component?.version)
    if (!Number.isInteger(legVersion) || legVersion < 1) continue
    candidates.push({
      adapter: args.legAdapter,
      version: legVersion,
      id: adapterModelName(args.legAdapter, legVersion),
      profile: profile.name,
      profileVersion: version,
      acceptedBy: decision.decision,
      acceptedAt: typeof decision.at === 'string' ? decision.at : '',
    })
  }
  if (!candidates.length) return undefined
  candidates.sort((a, b) => {
    const byTime = Date.parse(b.acceptedAt) - Date.parse(a.acceptedAt)
    if (Number.isFinite(byTime) && byTime !== 0) return byTime
    return b.profileVersion - a.profileVersion || b.version - a.version
  })
  return candidates[0]
}

/** Resolve or fail with the named missing-parent error the runner records on the job. */
export async function requireAcceptedWarmStartParent(args: {
  storage: StorageProvider
  adapters: AdapterDefinition[]
  legAdapter: string
}): Promise<AcceptedWarmStartParent> {
  const parent = await resolveAcceptedWarmStartParent(args)
  if (!parent) {
    throw new WarmStartError(
      'warm_start_parent_missing',
      `warm_start is enabled for "${args.legAdapter}" but no accepted parent exists: no committed profile gate currently serves a version containing this leg`,
      { adapter: args.legAdapter },
    )
  }
  return parent
}

/** Validate a parent adapter_config.json against the LoRA shape the new job will train. */
export function validateParentAdapterConfig(config: ParentAdapterConfig, expected: ExpectedAdapterShape): void {
  const issues: string[] = []
  if (!expected.baseModel) issues.push('current adapter declares no base model')
  else if (config.base_model_name_or_path !== expected.baseModel) {
    issues.push(`base model parent=${String(config.base_model_name_or_path)} expected=${expected.baseModel}`)
  }
  if (!Number.isFinite(expected.rank) || expected.rank <= 0) issues.push('current job has no numeric lora_r')
  else if (Number(config.r) !== expected.rank) issues.push(`rank parent=${String(config.r)} expected=${expected.rank}`)
  if (!Number.isFinite(expected.alpha) || expected.alpha <= 0) issues.push('current job has no numeric lora_alpha')
  else if (Number(config.lora_alpha) !== expected.alpha) issues.push(`alpha parent=${String(config.lora_alpha)} expected=${expected.alpha}`)
  if (!expected.targetModules.length) issues.push('current job has no lora_target_modules')
  else {
    const parentTargets = Array.isArray(config.target_modules)
      ? [...new Set(config.target_modules.filter((v): v is string => typeof v === 'string'))].sort()
      : []
    if (JSON.stringify(parentTargets) !== JSON.stringify(expected.targetModules)) {
      issues.push(`target_modules parent=${JSON.stringify(parentTargets)} expected=${JSON.stringify(expected.targetModules)}`)
    }
  }
  if (config.peft_type !== 'LORA') issues.push(`peft_type parent=${String(config.peft_type)} expected=LORA`)
  if (config.use_dora === true) issues.push('parent uses DoRA, which the serving stack does not accept')
  const rankPattern = config.rank_pattern && typeof config.rank_pattern === 'object' ? Object.keys(config.rank_pattern as object).length : 0
  const alphaPattern = config.alpha_pattern && typeof config.alpha_pattern === 'object' ? Object.keys(config.alpha_pattern as object).length : 0
  if (rankPattern > 0 || alphaPattern > 0) issues.push('parent uses rank_pattern/alpha_pattern, so one uniform rank/alpha cannot be verified')
  if (issues.length) {
    throw new WarmStartError(
      'warm_start_parent_incompatible',
      `warm_start parent is incompatible with this adapter's training shape: ${issues.join('; ')} — change the training shape or train from the base with warm_start off`,
      { issues, expected },
    )
  }
}

/** Read, validate and stage the accepted adapter below the job workspace before the worker starts. */
export async function prepareWarmStart(args: {
  storage: StorageProvider
  parent: AcceptedWarmStartParent
  expected: ExpectedAdapterShape
  dataDir: string
  jobId: string
}): Promise<PreparedWarmStart> {
  const prefix = `adapters/${args.parent.adapter}/${adapterVersionDir(args.parent.version)}/`
  const [configBytes, weightsBytes] = await Promise.all([
    args.storage.getBytes(`${prefix}adapter_config.json`),
    args.storage.getBytes(`${prefix}adapter_model.safetensors`),
  ])
  if (!configBytes || !weightsBytes) {
    throw new WarmStartError(
      'warm_start_parent_artifact_missing',
      `warm_start parent ${args.parent.id} is missing ${!configBytes ? 'adapter_config.json' : 'adapter_model.safetensors'} in storage`,
      { parent: args.parent.id, prefix },
    )
  }
  let config: ParentAdapterConfig
  try { config = JSON.parse(Buffer.from(configBytes).toString('utf8')) as ParentAdapterConfig } catch {
    throw new WarmStartError('warm_start_parent_incompatible', `warm_start parent ${args.parent.id} has an unreadable adapter_config.json`, { parent: args.parent.id })
  }
  validateParentAdapterConfig(config, args.expected)
  const hostDir = hostPath(args.dataDir, args.jobId, WARM_START_DIRNAME)
  mkdirSync(hostDir, { recursive: true })
  writeFileSync(join(hostDir, 'adapter_config.json'), Buffer.from(configBytes))
  writeFileSync(join(hostDir, 'adapter_model.safetensors'), Buffer.from(weightsBytes))
  return { parent: args.parent, hostDir, containerDir: containerPath(args.jobId, WARM_START_DIRNAME) }
}
