/**
 * SAIP Training Gateway — Cordis application entry point
 *
 * Composes the training plugins: shared adapter registry service, auth, learning
 * API (strategy registration + job linkage), Axolotl runner, and R2 sync as those
 * are implemented.
 */

import { Context } from 'cordis'
import { createHash } from 'node:crypto'
import { AdapterRegistryService, SecretsService } from '@saip/shared/services'
import { adapterVersionDir } from '@saip/shared'
import { BearerTokenAuth, MemoryStorage, AllowAllDevAuth, MetricsService, loadYamlConfig, storageProviderFor, defaultSecretsProvider, compileComposition, BUILTIN_STRATEGY_PLUGIN_SCOPES,
  readServiceProfileConfig,
  type AuthProvider, type AdapterDefinition, type CollectionDefinition, type KnowledgeCursor, type ProfileDefinition, type ReviewDefinition, type RunCorrelation, type StrategyDefinition, type MonitoringProvider, type SecretsProvider, type StorageConfig, type StorageProvider, type WorkflowMetricPlugin, monitoringProviderFor, ObservationLedger, WorkflowMetricsService} from '@saip/shared'
import { loadExtensions, resolveExtensionsRoot } from '@saip/extensions'
import { applyTierTrainingDefaults } from './lib/axolotl-config.js'
import { traceStorage } from './lib/storage-trace.js'
import { observeJobQueued, observeBenchmarkFidelity, observeUnmeasured, observeProfileDecision } from './lib/lifecycle-metrics.js'
import { LearningApiService } from './plugins/learning-api.js'
import { CorrectiveSftService, asPlugin } from './plugins/strategy-corrective-sft.js'
import { KnowledgeEmbeddingService } from './plugins/strategy-knowledge-embedding.js'
import { KnowledgeAssembledService } from './plugins/strategy-knowledge-assembled.js'
import { WeightedKtoService } from './plugins/strategy-weighted-kto.js'
import { AxolotlRunnerService } from './plugins/axolotl-runner.js'
import { BenchmarkService } from './plugins/benchmark-service.js'
import { sharedTrackioSink } from './lib/trackio-bridge.js'
import { NvidiaSmiProbe, containerGpuProbe, type GpuProbe } from '@saip/shared'

/**
 * The GPU feasibility probe for the training gateway (#345), in preference order.
 *
 * Host `nvidia-smi` when it works (simplest, no container dependency), then a probe that runs the query
 * inside the training container, then nothing. Returns `undefined` only when neither path can reach the
 * card, in which case the runner proceeds and warns — a gateway that refuses to train on a box where the
 * probe happens to fail would be worse than one without a gate.
 */
async function trainingGpuProbe(container?: string): Promise<GpuProbe | undefined> {
  const host = new NvidiaSmiProbe()
  try {
    await host.probe()
    return host
  } catch { /* host cannot see the driver; try the container */ }
  if (!container) return undefined
  try {
    return (await containerGpuProbe(container)) ?? undefined
  } catch {
    return undefined
  }
}

/**
 * Whether to consult the card before claiming work (#345). On by default: an infeasible job costs ~10
 * minutes to fail and leaves a `failed` record that looks like a training bug. Opt out with
 * SAIP_TRAINING_GATE=0 (CI boxes with no GPU, or a probe the deployment cannot trust).
 */
function gateEnabled(env: Record<string, string | undefined>): boolean {
  const v = env.SAIP_TRAINING_GATE ?? ''
  return !/^(0|false|no)$/i.test(v.trim())
}

/**
 * The strictest LoRA rank ceiling declared by any serving service profile. Composite merges write
 * into the shared adapter store, so a rank the smallest serving profile cannot load must fail at
 * compile time rather than waiting for an engine rejection later. A profile that enables LoRA but
 * omits `max_lora_rank` leaves the ceiling unverified and is refused when a merge needs it.
 */
function servingMaxLoraRank(config: TrainingConfig | undefined): number | undefined {
  if (!config) return undefined
  const read = readServiceProfileConfig(config as unknown as Record<string, unknown>)
  const loraProfiles = Object.entries(read.profiles).filter(([, profile]) => profile?.engine?.enable_lora === true)
  if (!loraProfiles.length) return undefined
  const missing = loraProfiles
    .filter(([, profile]) => {
      const rank = profile.engine.max_lora_rank
      return !(typeof rank === 'number' && Number.isInteger(rank) && rank > 0)
    })
    .map(([name]) => name)
  if (missing.length) {
    throw new Error(
      `service profile(s) ${missing.join(', ')} enable LoRA but declare no numeric engine.max_lora_rank; `
      + 'cannot validate the merged rank of a composite against a serving ceiling',
    )
  }
  return Math.min(...loraProfiles.map(([, profile]) => profile.engine.max_lora_rank as number))
}
import { R2SyncService } from './plugins/r2-sync.js'
import { withEngineRetry } from './lib/gate-retry.js'
import { SuiteRunner, ExecBenchmarkProvider, dockerSuiteExec, type BenchmarkProvider, type SuiteSpec, type SuiteExecCommand } from './lib/benchmark-suite.js'
import {
  createBehaviorEvalProvider,
  createKnowledgeEvalProvider,
  createPreferenceEvalProvider,
} from './lib/engineer-eval-benchmarks.js'
import { createKnowledgeQaProvider } from './lib/knowledge-qa-benchmark.js'
import { recallVariantsFromParams } from './lib/knowledge-recall-benchmark.js'
import { createGraphQualityProvider } from './lib/graph-quality-benchmark.js'
import { CompositeMergeService } from './plugins/composite-merge.js'
import { SCANNED_SECRET_NAMES } from './lib/secret-scan.js'

/**
 * Resolve the credential values `redactSecrets` needs, without letting a locked or partial store break
 * startup. A secret that cannot be read is simply absent from the list — which is the honest degradation,
 * because the shape-based patterns still run and a gateway that refused to train over an unlocked store
 * would be a worse outcome than one that redacts what it knows.
 */
async function resolveScannedSecretValues(secrets: any, env: NodeJS.ProcessEnv): Promise<Array<string | undefined>> {
  const out: Array<string | undefined> = []
  for (const name of SCANNED_SECRET_NAMES) {
    try {
      out.push((await secrets?.get?.(name)) ?? env[name])
    } catch {
      out.push(undefined)
    }
  }
  return out.filter((v) => typeof v === 'string' && v.length > 0)
}
import { triggerCompositeRecompile } from './lib/composite-trigger.js'
import { evaluateProfileLegs, evaluateProfileVersion } from './lib/profile-benchmark.js'
import { createOptunaAdvisor, tellOptunaForProfileDecision } from './lib/optuna-advisor.js'
import type { TrainingStrategyPlugin } from './lib/strategy.js'
import { TrainingServerService } from './plugins/server.js'
import { createMiddleware } from 'hono/factory'

const BUILTIN_BENCHMARK_PROVIDER_NAMES = new Set([
  'recall', 'lm-eval', 'inspect',
  'knowledge-eval', 'behavior-eval', 'preference-eval',
])

export interface SecurityConfig {
  dev_mode?: boolean
  api_tokens?: Array<{ caller: string; token_secret: string }>
}

/** The slice of `saip.yaml` the training gateway reads. */
export interface TrainingConfig {
  storage?: StorageConfig
  /**
   * Auth policy, read like the inference gateway reads it. Before #218 this was not in the config
   * type at all: `createApp()` used `opts.security ?? { dev_mode: false, api_tokens: [] }`, so a
   * deployed gateway — which passes no options — always ended up with an empty token list and
   * answered 401 to every request, including one carrying a valid bearer. The documented routes
   * were unreachable in production even once something was listening.
   */
  security?: SecurityConfig
  /** Profile-resolved training block, used as the floor for a generated Axolotl config. */
  training?: Record<string, unknown>
  /** Registry-wide LoRA defaults (rank, alpha, target modules). */
  adapter?: { default_rank?: number; default_alpha?: number; target_modules?: string[] }
  /**
   * Adapter registry as declared in `saip.yaml`. Neither this nor `opts.adapters` was supplied by the
   * entry point, so the shipped gateway booted with an empty registry and every job request answered
   * `404 adapter_not_found`, whatever the file declared (#218).
   */
  adapters?: AdapterDefinition[]
  /** Caller → adapter assignment, the source of the inherited default training adapter. */
  users?: Array<{ id: string; adapters: { inference?: string; training?: string } }>
  /** Declared collections, used to resolve job selectors and snapshots. */
  collections?: CollectionDefinition[]
  /** Declarative training strategies compiled into leaf adapters (#422). */
  strategies?: StrategyDefinition[]
  /** Model profiles compiled into composite adapters; legacy hardware mappings are not model profiles. */
  profiles?: ProfileDefinition[]
  /** Model review declarations validated with the same composition compiler (#422). */
  reviews?: ReviewDefinition[]
  /** Declared benchmark suites; also validated by strategy benchmark references. */
  suites?: SuiteSpec[]
  /** Installed extension package names loaded at boot (#422). */
  extensions?: string[]
}

export interface CreateAppOptions {
  /**
   * Resolved by `storageProviderFor()` when absent: `storage.r2` from config, credentials by
   * name (#198). Training writes `jobs/<id>.json` and promoted adapters there, so the same
   * fail-closed rule applies as at the inference gateway — a job record that lives in a Map is
   * not a job record.
   */
  storage?: StorageProvider
  config?: TrainingConfig
  /** Environment for selection. Defaults to process.env. */
  env?: NodeJS.ProcessEnv
  /** Defaults to the env → encrypted-store chain. */
  secrets?: SecretsProvider
  /** Worker container name for `docker exec`. Tests pin a name that cannot exist. */
  container?: string
  security?: SecurityConfig
  adapters?: any[]
  registeredStrategies?: string[]
  /** Overrides `saip.yaml` users; used by tests. */
  users?: Array<{ id: string; adapters: { inference?: string; training?: string } }>
  defaultAdapterFor?: (callerId?: string) => string | undefined
  monitoring?: MonitoringProvider
  /**
   * Injects the `docker exec` implementation for the composite merge, mirroring the runner's `run` seam.
   * Tests use it to avoid a live container; production leaves it undefined. Without a seam here the only
   * way to exercise the promotion chain in a test was to actually shell out to docker — which is precisely
   * why #245's broken chain went unnoticed by every unit test that existed.
   */
  mergeRun?: (cmd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>
  /** Injected suite exec for tests; defaults to docker-exec into the evals container (#406). */
  suiteRun?: SuiteExecCommand
  /** Injected Optuna advisor for hermetic tests; production builds the docker-exec advisor from env. */
  optuna?: import('./lib/optuna-advisor.js').OptunaAdvisor
  /** Declared suites, injected (tests/operators); defaults to the `suites:` config block. */
  suites?: SuiteSpec[]
  /**
   * Recurring dirty-input tick interval in milliseconds. When absent, an explicit
   * `SAIP_PROFILE_AUTOMATION_INTERVAL_MS` environment value enables it; library/test
   * construction stays quiet otherwise. The production entry point defaults to 60 s.
   */
  profileAutomationIntervalMs?: number
  /** Minimum interval between automatic runs of the same profile (#483); 0 disables the limit. */
  profileAutomationMinIntervalMs?: number
}

/**
 * Read the `storage:` block from `saip.yaml`. The training gateway had no config loader at all —
 * it took adapters/security by argument only — so an operator who configured a bucket in the file
 * still got the empty-bucket refusal, which reads as "your config is wrong" when the truth is that
 * nothing read the file. Absent/unreadable is reported by the selection error that follows, not
 * swallowed: `SAIP_R2_BUCKET is empty` plus a line saying the config could not be read is a
 * diagnosable pair; silence is not.
 */
function readStorageConfig(opts: CreateAppOptions): { config?: TrainingConfig; unreadable?: string } {
  if (opts.config) return { config: opts.config }
  const env = opts.env ?? process.env
  try {
    // #297: tier training defaults resolved here, once, before any consumer sees the config.
    return { config: applyTierTrainingDefaults(loadYamlConfig<TrainingConfig>(env.SAIP_CONFIG ?? 'saip.yaml', { env, envFile: env.SAIP_ENV_FILE }), env) }
  } catch (e) {
    return { unreadable: (e as Error).message }
  }
}

/** One line naming the selected store, never a secret value. */
function storageSummary(storage: StorageProvider): string {
  return storage instanceof MemoryStorage
    ? 'storage: EXPLICIT MEMORY — job records die at restart'
    : `storage: ${storage.constructor.name}`
}

function pickAuthProvider(security: SecurityConfig, secrets: any): AuthProvider {
  if (security.dev_mode) return new AllowAllDevAuth()
  return new BearerTokenAuth(security.api_tokens ?? [], secrets)
}

export { exportDataset } from './lib/dataset-export.js'
export type { DatasetExportOptions, DatasetExportResult } from './lib/dataset-export.js'
export { CorrectiveSftService } from './plugins/strategy-corrective-sft.js'
export { canonicalRow, compareRows, findStrategy } from './lib/strategy.js'
export type { StrategyRow, StrategyReview, StrategyInput, TrainingStrategyPlugin } from './lib/strategy.js'
export { JobStore, newJobId, findSecretParam } from './lib/job-store.js'
export type { JobListQuery, JobListResult } from './lib/job-store.js'

function optunaAdapterStudy(env: Record<string, string | undefined>): string {
  const base = env.SAIP_OPTUNA_STUDY ?? 'saip-engineer-knowledge'
  const parts = [env.SAIP_OPTUNA_OBJECTIVE, env.SAIP_OPTUNA_PARENT, env.SAIP_OPTUNA_DATA_WINDOW].filter((v): v is string => typeof v === 'string' && v.length > 0)
  if (!parts.length) return base
  const digest = createHash('sha1').update(`${env.SAIP_OPTUNA_OBJECTIVE ?? ''}|${env.SAIP_OPTUNA_PARENT ?? ''}|${env.SAIP_OPTUNA_DATA_WINDOW ?? ''}`).digest('hex').slice(0, 10)
  return `${base}--${digest}`
}

export async function createApp(opts: CreateAppOptions = {}) {
  const ctx = new Context()
  await ctx.plugin(AdapterRegistryService)
  // Was `{ provider: new EnvSecrets() }`: env only, never the encrypted store. That made the
  // design record's premise false for this root — it assumed training already resolved
  // store → env like inference, and the R2 credentials #198 requires exist precisely to make
  // that the rule. The injected `env` is threaded through so a test's environment is the one the
  // chain reads; a provider consulting process.env instead is untestable (#86's lesson).
  await ctx.plugin(SecretsService, { provider: opts.secrets ?? defaultSecretsProvider(opts.env ?? process.env) })

  // Storage selection is fail-closed here exactly as it is at the inference gateway (#198):
  // no bucket means refuse to boot, never an in-process Map that a later job read would find
  // empty after a restart.
  const { config: fileConfig, unreadable } = readStorageConfig(opts)
  if (unreadable) process.stderr.write(`[saip-training] WARNING: could not read config: ${unreadable}\n`)
  const rawStorage = opts.storage ?? await storageProviderFor({
    config: fileConfig, secrets: (ctx as any).secrets, env: opts.env ?? process.env,
    log: (line) => process.stderr.write(`[saip-training] ${line}\n`),
  })
  // #409 latency work: env-gated call tracing for honest per-request R2 round-trip counts on the
  // live gateway. Pure observation — default off, forwards every call unchanged.
  const storage = (opts.env ?? process.env).SAIP_STORAGE_TRACE === '1' ? traceStorage(rawStorage) : rawStorage
  await ctx.plugin(MetricsService, { provider: opts.monitoring ?? monitoringProviderFor(opts.env ?? process.env) })
  const metricsEnv = opts.env ?? process.env
  await ctx.plugin(WorkflowMetricsService, {
    metrics: (ctx as any).metrics,
    ...(metricsEnv.SAIP_METRICS_LEDGER === '1' ? { ledger: new ObservationLedger({ storage }) } : {}),
  })
  const workflowMetrics = (ctx as any).workflowMetrics

  process.stderr.write(`[saip-training] ${storageSummary(storage)}\n`)

  // Config first, then an explicit argument: the entry point supplies no options, so reading only
  // `opts.security` left every deployed instance with zero accepted tokens.
  const security = fileConfig?.security ?? opts.security ?? { dev_mode: false, api_tokens: [] }
  const provider = pickAuthProvider(security, (ctx as any).secrets)
  const authMiddleware = createMiddleware(async (c: any, next: any) => {
    const principal = await provider.verifyApi({ headers: { authorization: c.req.header('authorization') ?? c.req.header('Authorization') } })
    if (!principal) return c.json({ error: { message: 'authentication required', code: 'unauthorized' } }, 401)
    c.set('principal', principal)
    await next()
  })

  // Strategy plugins are installed here, at the root, so the API's accepted list is a fact about
  // this build rather than a string in a config file (#196b). `knowledge_embedding` remains absent
  // deliberately: registering a name with no plugin behind it is the defect this replaces.
  await ctx.plugin(CorrectiveSftService)
  // #307: registered, and gated by the config the deployment already carries. `enabled: false` means the
  // name is refused rather than silently falling back to another strategy — the same rule #199 applies to
  // `methods.<strategy>.enabled` everywhere else.
  await ctx.plugin(WeightedKtoService)
  await ctx.plugin(KnowledgeEmbeddingService)
  // #376 Phase 3a: knowledge_assembled strategy for structure-aware training.
  // Complements knowledge_embedding with assembled-context rows that teach document hierarchy.
  await ctx.plugin(KnowledgeAssembledService)
  // #376: BenchmarkService for integrated knowledge evaluation. Env comes from the injected
  // chain (hermetic-test rule), same as the runner's dataDir/outputDir below.
  await ctx.plugin(BenchmarkService, {
    storage,
    workflowMetrics,
    inferenceUrl: (opts.env ?? process.env).SAIP_INFERENCE_URL ?? 'http://localhost:8711',
    engineUrl: (opts.env ?? process.env).SAIP_VLLM_URL,
    authToken: (opts.env ?? process.env).SAIP_GATEWAY_TOKEN,
    autoBenchmark: true,
    sampleSize: 30,
  })
  const methods = (fileConfig as { training?: { methods?: Record<string, { enabled?: boolean }> } })?.training?.methods ?? {}
  const ktoEnabled = methods.weighted_kto?.enabled !== false
  const plugins: TrainingStrategyPlugin[] = [asPlugin((ctx as any).correctiveSft)]
  if (ktoEnabled) plugins.push(asPlugin((ctx as any).weightedKto))
  // #317: same rule as the other two — an `enabled: false` in `saip.yaml` removes the name from the
  // accepted list rather than leaving a strategy that resolves to a plugin nobody installed (#196b).
  if (methods.knowledge_embedding?.enabled !== false) plugins.push(asPlugin((ctx as any).knowledgeEmbedding))
  // #376: knowledge_assembled is always available when installed.
  if (methods.knowledge_assembled?.enabled !== false) plugins.push(asPlugin((ctx as any).knowledgeAssembled))


  // Load configured extensions before composition: their definitions merge with config (including
  // benchmark suites), their training target entries are validated, and boot never installs or
  // reaches the network. Extension packages live under the controlled extension root.
  const extensionPackages = fileConfig?.extensions ?? []
  if (!Array.isArray(extensionPackages)) {
    throw new Error('invalid extensions: extensions must be a list')
  }
  const extensionEnv = opts.env ?? process.env
  const extensionConfigPath = opts.config ? undefined : extensionEnv.SAIP_CONFIG ?? 'saip.yaml'
  const extensionResult = await loadExtensions({
    rootDir: resolveExtensionsRoot({ configPath: extensionConfigPath, env: extensionEnv }),
    packages: extensionPackages,
    targets: ['training'],
    existingDefinitions: {
      collections: fileConfig?.collections ?? [],
      strategies: fileConfig?.strategies ?? [],
      profiles: Array.isArray(fileConfig?.profiles) ? fileConfig.profiles : [],
      reviews: fileConfig?.reviews ?? [],
      suites: (opts.suites ?? fileConfig?.suites ?? []) as any,
    },
    existingSource: 'configuration',
  })
  if (!extensionResult.valid) {
    const detail = extensionResult.errors.map((e) => `${e.code}@${e.path}: ${e.message}`).join('; ')
    throw new Error(`invalid extensions: ${detail}`)
  }
  const definitions = extensionResult.definitions

  // Extension implementations are validated against the public @saip/extensions contracts before
  // they join the built-in registries. Contribution names must match the implementation's name;
  // built-in names are not overridable, and a contributed strategy's scopes must agree with any
  // shared strategyPlugins declaration used by the inference compiler.
  const extensionStrategyPlugins: Record<string, readonly string[]> = {}
  const extensionBenchmarkProviders: BenchmarkProvider[] = []
  const extensionMetricPlugins: WorkflowMetricPlugin[] = []
  const knownStrategyNames = new Set<string>([
    ...Object.keys(BUILTIN_STRATEGY_PLUGIN_SCOPES),
    ...plugins.map((plugin) => plugin.name),
  ])
  const knownBenchmarkNames = new Set<string>(BUILTIN_BENCHMARK_PROVIDER_NAMES)
  for (const contribution of extensionResult.trainingContributions) {
    if (contribution.kind === 'strategy') {
      const value = contribution.value as (Partial<TrainingStrategyPlugin> & { consumes?: unknown }) | undefined
      if (!value || value.name !== contribution.name || typeof value.build !== 'function'
        || !Array.isArray(value.consumes) || value.consumes.some((scope: unknown) => typeof scope !== 'string')
        || typeof value.format !== 'string' || value.format.trim().length === 0) {
        throw new Error(`invalid extension contribution: strategy "${contribution.name}" does not implement the training strategy contract`)
      }
      if (knownStrategyNames.has(value.name)) {
        throw new Error(`invalid extension contribution: strategy "${value.name}" is already registered by the gateway or another extension`)
      }
      knownStrategyNames.add(value.name)
      const plugin = value as unknown as TrainingStrategyPlugin
      plugins.push(plugin)
      extensionStrategyPlugins[plugin.name] = plugin.consumes
      const declared = definitions.strategyPlugins[plugin.name]
      if (declared) {
        const declaredSet = new Set(declared)
        if (declaredSet.size !== new Set(plugin.consumes).size || plugin.consumes.some((scope) => !declaredSet.has(scope))) {
          throw new Error(`invalid extension contribution: strategy "${plugin.name}" scopes [${plugin.consumes.join(', ')}] disagree with definitions.strategyPlugins [${declared.join(', ')}]`)
        }
      }
    } else if (contribution.kind === 'benchmark-provider') {
      const value = contribution.value as Partial<BenchmarkProvider> | undefined
      if (!value || value.name !== contribution.name || typeof value.run !== 'function') {
        throw new Error(`invalid extension contribution: benchmark-provider "${contribution.name}" does not implement the benchmark provider contract`)
      }
      if (knownBenchmarkNames.has(value.name)) {
        throw new Error(`invalid extension contribution: benchmark provider "${value.name}" is already registered by the gateway or another extension`)
      }
      knownBenchmarkNames.add(value.name)
      extensionBenchmarkProviders.push(value as BenchmarkProvider)
    } else if (contribution.kind === 'metric-plugin') {
      const value = contribution.value as Partial<WorkflowMetricPlugin> | undefined
      if (!value || value.id !== contribution.name || typeof value.install !== 'function'
        || !Array.isArray(value.workflows) || !Array.isArray(value.descriptors)) {
        throw new Error(`invalid extension contribution: metric-plugin "${contribution.name}" does not implement the metric plugin contract`)
      }
      extensionMetricPlugins.push(value as WorkflowMetricPlugin)
    } else {
      throw new Error(`invalid extension contribution: training target does not accept kind "${contribution.kind}" ("${contribution.name}")`)
    }
  }
  await (ctx as any).workflowMetrics.installBuiltins(extensionMetricPlugins)
  if (Number(metricsEnv.SAIP_METRICS_RECONCILE_INTERVAL_MS) > 0) {
    workflowMetrics.startReconcilers(Number(metricsEnv.SAIP_METRICS_RECONCILE_INTERVAL_MS))
  }

  const registryUsers = opts.users ?? fileConfig?.users ?? []
  const suiteSpecs = definitions.suites as unknown as SuiteSpec[]

  // Compile the whole composition before any registry consumer sees it: legacy adapters plus
  // strategy legs, model profiles, collections, reviews, suites and users. The entry point passes
  // none of these by default, so this is also where the shipped config's declarations reach the API.
  const composition = compileComposition({
    collections: definitions.collections,
    strategies: definitions.strategies,
    profiles: definitions.profiles,
    reviews: definitions.reviews,
    suites: suiteSpecs,
    strategyPlugins: { ...definitions.strategyPlugins, ...extensionStrategyPlugins },
    adapters: opts.adapters ?? fileConfig?.adapters ?? [],
    users: registryUsers,
  })
  if (!composition.valid) {
    const detail = composition.errors.map((e) => `${e.code}@${e.path}: ${e.message}`).join('; ')
    throw new Error(`invalid composition config: ${detail}`)
  }
  const registryAdapters = composition.adapters
  const collections = composition.collections

  // A caller with no explicit adapter trains the one their user entry names; requiring the request
  // body to repeat a mapping that already exists in config is how inheritance bugs get written down twice.
  const defaultAdapterFor = opts.defaultAdapterFor ?? ((callerId?: string) =>
    callerId ? registryUsers.find((u) => u.id === callerId)?.adapters.training : undefined)

  // ── Benchmark suite plane (#406) ────────────────────────────────────────────
  // Suites are declared in config; providers are recall (in-gateway) plus the two decided
  // external evaluators exec'd into the evals container. The runner is handed to the gates and
  // the suite route explicitly rather than parked on the context: Cordis refuses undeclared
  // reads, and both consumers are in this scope.
  const suiteById = new Map(suiteSpecs.map((s) => [s.id, s]))
  const evalsEnv = opts.env ?? process.env
  const evalsExec: SuiteExecCommand = opts.suiteRun ?? dockerSuiteExec(evalsEnv)
  const evalsArgv = (script: string, extra: (p: Record<string, unknown>) => string[]) =>
    (t: { adapter: string; version: number }, p: Record<string, unknown>): string[] => [
      'docker', 'exec', evalsEnv.SAIP_EVALS_CONTAINER ?? 'saip-evals',
      'python', `/usr/local/bin/${script}`,
      '--base-url', evalsEnv.SAIP_INFERENCE_URL ?? 'http://localhost:8711',
      '--model', `${t.adapter}@${String(t.version).padStart(6, '0')}`,
      ...extra(p),
    ]
  const recallProvider: BenchmarkProvider = {
    name: 'recall',
    run: async (t, p) => {
      const bench = (ctx as any).benchmarkService
      if (!bench) throw new Error('benchmark_unavailable: BenchmarkService not installed')
      const r = await bench.runRecallBenchmark(t.adapter, { version: t.version, sampleSize: Number(p.sampleSize ?? 15) })
      return {
        score: r.meanFidelity as number,
        components: { fidelity: r.meanFidelity, coverage: r.meanCoverage },
        identity: {
          version: 'recall-v1',
          ...(r.testSetDigest ? { testSetDigest: r.testSetDigest } : {}),
          reviewer: 'recall-benchmark',
        },
      }
    },
  }
  const engineerEvalDeps = {
    storage,
    collections,
    inferenceUrl: evalsEnv.SAIP_INFERENCE_URL ?? 'http://localhost:8711',
    authToken: evalsEnv.SAIP_GATEWAY_TOKEN,
  }
  const graphQualityProvider = createGraphQualityProvider({ storage, collections })
  const knowledgeEvalProvider = createKnowledgeEvalProvider({
    ...engineerEvalDeps,
    runRecall: async (target, params, members) => {
      const bench = (ctx as any).benchmarkService
      if (!bench) throw new Error('benchmark_unavailable: BenchmarkService not installed')
      const sampleSize = Number(params.sampleSize ?? params.sample_size ?? 15)
      const variants = recallVariantsFromParams(params)
      const collection = typeof params.collection === 'string' ? params.collection : undefined
      const maxTokens = Number(params.max_tokens ?? params.maxTokens ?? 900)
      const track = typeof params.track === 'string' && ['holdout', 'grounded', 'abstention'].includes(params.track) ? params.track as 'holdout' | 'grounded' | 'abstention' : undefined
      const r = await bench.runRecallBenchmark(target.adapter, {
        version: target.version,
        ...(Number.isFinite(maxTokens) && maxTokens > 0 ? { maxTokens } : {}),
        sampleSize: Number.isFinite(sampleSize) && sampleSize > 0 ? sampleSize : 15,
        documents: members,
        ...(variants ? { variants } : {}),
        ...(collection ? { graphCollections: [collection], heldOutCollections: [collection] } : {}),
        ...(track ? { track } : {}),
      })
      const tests = (r.results ?? []).map((t: any) => ({
        id: t.testCaseId, score: t.fidelityScore, fidelity: t.fidelityScore, coverage: t.coverageScore,
        hallucination: t.hallucinationRate, structural: t.structuralAccuracy, latency_ms: t.latencyMs,
        track: track ?? null, model_id: t.modelId, http_status: t.httpStatus, probe_mode: t.probeMode,
        model_output: t.modelOutput ?? null, expected_output: t.expectedOutput ?? '',
      }))
      const primary = typeof params.primary === 'string' ? params.primary : undefined
      const primaryBucket = primary && (r.scoresByVariant as Record<string, { meanFidelity: number; meanCoverage: number }> | undefined)?.[primary]
      const score = primaryBucket ? primaryBucket.meanFidelity : r.meanFidelity as number
      return {
        score,
        ...(tests.length ? { tests } : {}),
        components: {
          fidelity: score,
          samples: r.eligibleSamples,
          coverage: primaryBucket ? primaryBucket.meanCoverage : r.meanCoverage,
          ...(r.scoresByVariant ? Object.fromEntries(Object.entries(r.scoresByVariant as Record<string, { meanFidelity: number }>).map(([name, bucket]) => [`fidelity_${name}`, bucket.meanFidelity])) : {}),
        },
        identity: {
          version: 'knowledge-eval-v1',
          ...(r.testSetDigest ? { testSetDigest: r.testSetDigest } : {}),
          reviewer: 'recall-benchmark',
          ...(r.graphSnapshotId ? { snapshotId: r.graphSnapshotId } : {}),
          ...(collection ? { heldOutCollections: [collection] } : {}),
          ...(variants ? { ablation: variants.join('+') } : {}),
          ...(primary ? { representation: primary } : {}),
        },
      }
    },
  })
  const knowledgeQaProvider = createKnowledgeQaProvider({ ...engineerEvalDeps, maxTokens: 128 })
  const behaviorEvalProvider = createBehaviorEvalProvider(engineerEvalDeps)
  const preferenceEvalProvider = createPreferenceEvalProvider(engineerEvalDeps)
  const suiteProviders = new Map<string, BenchmarkProvider>([
    ['recall', recallProvider],
    ['lm-eval', new ExecBenchmarkProvider('lm-eval', evalsExec, evalsArgv('saip-lm-eval.py', (p) => ['--tasks', String(p.tasks ?? 'lambada_openai'), '--limit', String(p.limit ?? 10)]), ['EVAL_GATEWAY_TOKEN'])],
    ['inspect', new ExecBenchmarkProvider('inspect', evalsExec, evalsArgv('saip-inspect-eval.py', (p) => ['--eval', String(p.eval ?? 'saip-mini')]), ['EVAL_GATEWAY_TOKEN'])],
    ['knowledge-eval', knowledgeEvalProvider],
    ['knowledge-qa-eval', knowledgeQaProvider],
    ['graph-quality', graphQualityProvider],
    ['behavior-eval', behaviorEvalProvider],
    ['preference-eval', preferenceEvalProvider],
  ])
  for (const provider of extensionBenchmarkProviders) suiteProviders.set(provider.name, provider)
  const suiteRunner = new SuiteRunner(suiteProviders)
  /** One scalar per artifact: the suite fold when the gate names one, recall fidelity otherwise. */
  const artifactScore = (gate: { suite?: string } | undefined) =>
    async (adapter: string, version: number): Promise<number> => {
      if (gate?.suite) {
        const spec = suiteById.get(gate.suite)
        if (!spec) throw new Error(`suite_unknown: gate names suite "${gate.suite}"; declared: ${[...suiteById.keys()].join(', ') || 'none'}`)
        return (await suiteRunner.run(spec, { adapter, version })).score
      }
      return recallProvider.run({ adapter, version }, {})
        .then((s) => s.score)
    }

  // #577: the incremental profile loop's Optuna advisor. Construction is inert unless the operator
  // explicitly opts in; the evals container owns the study and this gateway only asks/tells.
  const optunaEnv = opts.env ?? process.env
  const optunaAdvisor = opts.optuna ?? createOptunaAdvisor(optunaEnv, {
    onFailure: (operation, detail) => {
      void workflowMetrics?.observe({
        workflow: 'hyperparameter-tuning', stage: `${operation}.failed`, source: 'training', outcome: 'failed',
        dimensions: { study: optunaAdapterStudy(optunaEnv), outcome: 'failed', reason: operation },
        measures: { failures: 1, ...(operation === 'ask' ? { asks: 1 } : operation === 'tell' ? { tells: 1 } : {}) },
      })
      process.stderr.write(`[saip-training] optuna ${operation} failed (observe-only): ${String(detail).slice(0, 240)}\n`)
    },
  })
  if (optunaAdvisor) {
    await workflowMetrics.registerPlugin({
      id: 'optuna-trial-state-reconciler',
      workflows: ['hyperparameter-tuning'],
      descriptors: [],
      install(api: any) {
        api.registerReconciler('trial-state', async () => {
          const status = await optunaAdvisor.status?.()
          if (!status) return
          if (status.best && Number.isFinite(status.best.value)) {
            api.emitMetric('saip_optuna_best_trial_value', { study: optunaAdvisor.study }, status.best.value)
          }
          if (status.latest) {
            api.emitMetric('saip_optuna_latest_trial_state', { study: optunaAdvisor.study, state: status.latest.state }, 1)
          }
          api.emitMetric('saip_optuna_running_trials', { study: optunaAdvisor.study }, status.running?.length ?? 0)
        })
      },
    })
  }
  await ctx.plugin(LearningApiService, {
    workflowMetrics,
    storage,
    adapters: registryAdapters,
    strategies: plugins,
    collections,
    ...(optunaAdvisor ? { optuna: optunaAdvisor } : {}),
    compositeMerge: (ctx as any).compositeMerge,
    // #376: injected like compositeMerge — the benchmark routes refuse an undeclared ctx read.
    benchmark: (ctx as any).benchmarkService,
    // #406: the suite plane, injected like everything else the routes consume.
    suiteRunner,
    suites: suiteSpecs,
    // #409: capacity preflight at the queue boundary. Supplied when the deployment has declared
    // where outputs live (SAIP_ADAPTER_OUTPUT_DIR) — without a declared filesystem there is nothing
    // to measure, and the previous behaviour stands. The dev compose always sets it.
    ...((opts.env ?? process.env).SAIP_ADAPTER_OUTPUT_DIR
      ? {
          capacity: {
            outputDir: (opts.env ?? process.env).SAIP_ADAPTER_OUTPUT_DIR!,
            tmpDir: (opts.env ?? process.env).SAIP_CAPACITY_TMP_DIR ?? '/tmp',
            minFreeBytes: Number((opts.env ?? process.env).SAIP_TRAINING_MIN_FREE_BYTES) || undefined,
            minFreeInodes: Number((opts.env ?? process.env).SAIP_TRAINING_MIN_FREE_INODES) || undefined,
          },
        }
      : {}),
    registryAdapters,
    indexStorage: storage,
    // #385: rollback is promoted-path state, and r2Sync is installed AFTER this plugin — a direct
    // reference here would be undefined at construction. Late-bound through the context instead.
    r2Sync: { rollback: (a: string, v: number) => (ctx as any).r2Sync.rollback(a, v) },
    // #403: the metrics sink, injected at the seam (MetricsService installs above this plugin).
    metrics: (ctx as any).metrics,
    // `training.methods` from the loaded profile, so `enabled: false` is a gate rather than a comment.
    // Read from `fileConfig` here at the composition root: the API takes the config the deployment has,
    // not a second copy resolved elsewhere (#230).
    ...(fileConfig?.training?.methods ? { methods: fileConfig.training.methods as Record<string, { enabled?: boolean }> } : {}),
    // #376 Phase 0d: thread the full training config so the chunk_chars guard can resolve sequence_len.
    ...(fileConfig?.training ? { trainingConfig: fileConfig.training as Record<string, unknown> } : {}),
    ...(opts.registeredStrategies ? { registeredStrategies: opts.registeredStrategies } : {}),
    profileAutomationMinIntervalMs: opts.profileAutomationMinIntervalMs
      ?? (() => {
        const raw = (opts.env ?? process.env).SAIP_PROFILE_AUTOMATION_MIN_INTERVAL_MS
        if (raw === undefined) return 0
        const parsed = Number(raw)
        return Number.isFinite(parsed) ? parsed : 0
      })(),
    defaultAdapterFor,
    authMiddleware,
  })

  // The interruption sweep is part of coming up, not a background chore: until it finishes, the
  // store still says a dead process's job is `running`, and anything reading during that window —
  // including the first request of the boot — is told a lie about live work (#197a).
  try {
    await (ctx as any).learningApi.ready
  } catch (e) {
    // Refusing to boot is the point: without reading `jobs/` this gateway cannot know whether a
    // job is running on a worker somewhere else, and "single-flight" is only real if the record
    // store answers. Starting anyway would let a second job claim the same GPU.
    throw new Error(`refusing to start: ${(e as Error).message} (jobs/ must be reconciled before queueing work)`)
  }

  // The runner is installed but does not start itself: on a single card, training and serving are
  // time-shared through `saip awake`/`saip sleep`, so a gateway that grabbed the GPU on boot would
  // fight the engine. An operator (or the hardware tier) calls runNext() when the card is theirs.
  await ctx.plugin(AxolotlRunnerService, {
    workflowMetrics,
    storage,
    adapters: registryAdapters,
    // #417: the runner's own JobStore emits the running/succeeded/failed lifecycle transitions.
    metrics: (ctx as any).metrics,
    config: fileConfig ?? {},
    dataDir: (opts.env ?? process.env).SAIP_TRAINING_DATA_DIR,
    outputDir: (opts.env ?? process.env).SAIP_ADAPTER_OUTPUT_DIR,
    // #409: retention on every job completion — the disk-full incident's manual cleanup, automated.
    retention: {
      keepLastN: Number((opts.env ?? process.env).SAIP_RETENTION_KEEP_LAST ?? 3),
      dryRun: (opts.env ?? process.env).SAIP_RETENTION_DRY_RUN === '1',
      enabled: (opts.env ?? process.env).SAIP_RETENTION_ENABLED !== '0',
      extraRoots: ((opts.env ?? process.env).SAIP_RETENTION_EXTRA_ROOTS ?? '').split(':').filter(Boolean),
    },
    container: opts.container,
    strategies: plugins,
    // Credentials this deployment knows about, so every recorded worker log tail is scrubbed before it
    // reaches the job record (#258). Best-effort by design: a locked store or an unset name must not stop
    // the gateway from training — the shape-based patterns in redactSecrets still apply, and a failure to
    // resolve is reported once rather than thrown.
    secretValues: await resolveScannedSecretValues((ctx as any).secrets, opts.env ?? process.env),
    // #345: the VRAM feasibility gate. This is the composition root's job precisely because the runner must
    // not decide how to look at the card: the gateway runs on the host (`harness-loop` launches it with
    // `node training/dist/index.js`), where `nvidia-smi` works, while the training runs inside a container
    // that is passed `CONTAINER_NAME`. So the host probe is the right collaborator here, and a deployment
    // without one sets SAIP_TRAINING_GATE=0 rather than silently gating nothing.
    // The host probe is tried first, then a container-backed one. This machine is the reason: the gateway
    // runs on the host where `nvidia-smi` cannot reach the driver (verified: "couldn't communicate with the
    // NVIDIA driver"), while the card IS reachable through the training container — which is exactly how
    // `hardware-run.ts` and `serve-proof.ts` have always sampled it. A gate that is blind here protects
    // nothing, and silently proceeding is what it was doing (#345, measured live in the same session).
    gpu: gateEnabled(opts.env ?? process.env) ? await trainingGpuProbe(opts.container ?? process.env.CONTAINER_NAME) : undefined,
    minFreeMiB: Number((opts.env ?? process.env).SAIP_TRAINING_MIN_FREE_MIB ?? '') || undefined,
  })

  // P7: promotion consumes the runner's event, so the loop closes through storage rather than a
  // caller remembering to invoke it. A failed promotion is written to the job record: an adapter
  // that trained but never reached the bucket must be visible as failed, not as succeeded.
  await ctx.plugin(R2SyncService, { storage })
/** Composites are never triggers; this makes the one-step rule explicit at the call site too. */
function targetIsComposite(adapters: Array<{ name: string; composite?: unknown }>, name: string): boolean {
  return !!adapters.find((a) => a.name === name)?.composite
}

  // Composite compilation (#245). Installed next to the promotion path because both need storage and the
  // same dataDir contract; the executor reaches the worker container the same way AxolotlRunnerService does.
  await ctx.plugin(CompositeMergeService, {
    storage,
    dataDir: (opts.env ?? process.env).SAIP_TRAINING_DATA_DIR,
    container: opts.container,
    maxLoraRank: servingMaxLoraRank(fileConfig),
    ...(opts.mergeRun ? { run: opts.mergeRun } : {}),
  })

  ctx.on('learning/adapter-trained', (payload: { adapter: string; job_id: string; path: string; parent?: string; optuna_trial?: number; optuna_study?: string; cursor?: KnowledgeCursor; correlation?: RunCorrelation }) => {
    // #385: with `promotion.gate: recall-benchmark` on the adapter, success at the trainer is not
    // enough to serve — the version is staged, benchmarked against the incumbent in one engine
    // session, and committed only on measured improvement beyond the margin. Without the gate the
    // chain below is exactly what it always was: promote, annotate, recompile.
    const gate = (registryAdapters as Array<{ name: string; promotion?: { gate?: string; margin?: number; suite?: string } }>)
      .find((a) => a.name === payload.adapter)?.promotion
    const gateEvaluate = async (candidate: number, incumbent: number | null): Promise<{ candidate: number; incumbent: number | null }> => {
      const bench = (ctx as any).benchmarkService
      if (!bench) throw new Error('benchmark_unavailable: BenchmarkService not installed')
      // Incumbent FIRST: both runs persist to the benchmark history, so ordering the candidate
      // last makes it the stored `latest` — what the loop (and an operator checking
      // GET /v1/benchmark/latest) reads to pick weak docs. Any probe failing still aborts the
      // whole evaluation as unmeasured; same deterministic sample both times.
      //
      // Engine-restart retry (#385): on the single-GPU lifecycle the engine is DOWN while a job
      // trains and comes back only after the loop restarts it — 2-4 minutes after the gate fires.
      // Round-2 cycle 2 measured a 503 storm and recorded `unmeasured` for a perfectly good
      // candidate. `benchmark_unreachable`/`benchmark_empty` are transient engine states, so the
      // probe rides them out (8 × 30 s ≈ the observed restart + adapter-load window). Any OTHER
      // failure propagates immediately: a real evaluation error must not be laundered by retries.
      const score = (name: string, version: number): Promise<number> =>
        withEngineRetry(() => artifactScore(gate)(name, version), {
          delayMs: Number((opts.env ?? process.env).SAIP_GATE_RETRY_DELAY_MS ?? 30_000),
          onRetry: (attempt, e) => process.stderr.write(
            `[saip-training] gate: engine not answering ${name}@v${version} (attempt ${attempt}/8: ${e.message.slice(0, 80)}) — retrying\n`),
        })
      if (incumbent === null) return { candidate: await score(payload.adapter, candidate), incumbent: null }
      const inc = await score(payload.adapter, incumbent)
      return { candidate: await score(payload.adapter, candidate), incumbent: inc }
    }
    const componentGateOf = (name: string) =>
      (registryAdapters as Array<{ name: string; promotion?: { gate?: string; margin?: number; suite?: string } }>).find((a) => a.name === name)?.promotion
    // #388: the composite gate's evaluator. Components are measured FIRST and the staged composite
    // LAST, so the persisted benchmark `latest` is the composite — the artifact the verdict is about.
    // Each artifact is scored with ITS OWN gate config (#406): a composite may declare a suite while
    // its components stay recall-gated, or vice versa — the comparison stays like-for-like.
    const compositeEvaluate = async (plan: { name: string; components: Array<{ id: string; version: number }> }, compositeVersion: number) => {
      const compositeGate = (registryAdapters as Array<{ name: string; promotion?: { gate?: string; margin?: number; suite?: string } }>)
        .find((a) => a.name === plan.name)?.promotion
      const score = (name: string, version: number): Promise<number> =>
        withEngineRetry(
          () => artifactScore(name === plan.name ? compositeGate : componentGateOf(name))(name, version),
          {
            delayMs: Number((opts.env ?? process.env).SAIP_GATE_RETRY_DELAY_MS ?? 30_000),
            onRetry: (attempt, e) => process.stderr.write(
              `[saip-training] composite gate: engine not answering ${name}@${version} (attempt ${attempt}/8: ${e.message.slice(0, 80)}) — retrying\n`),
          },
        )
      const components: Array<{ id: string; version: number; fidelity: number }> = []
      for (const c of plan.components) components.push({ id: c.id, version: c.version, fidelity: await score(c.id, c.version) })
      const composite = await score(plan.name, compositeVersion)
      return { composite, components }
    }
    void (gate?.gate === 'recall-benchmark'
      ? (ctx as any).r2Sync
          .promoteGated(
            { adapter: payload.adapter, job_id: payload.job_id, path: payload.path, ...(payload.parent ? { parent: payload.parent } : {}), ...(payload.optuna_trial !== undefined ? { optuna_trial: payload.optuna_trial } : {}), ...(payload.optuna_study ? { optuna_study: payload.optuna_study } : {}), ...(payload.cursor ? { cursor: payload.cursor } : {}), ...(payload.correlation ? { correlation: payload.correlation } : {}) },
            { margin: gate.margin },
            gateEvaluate,
          )
      : (ctx as any).r2Sync
          .promote({ adapter: payload.adapter, job_id: payload.job_id, path: payload.path, ...(payload.parent ? { parent: payload.parent } : {}), ...(payload.optuna_trial !== undefined ? { optuna_trial: payload.optuna_trial } : {}), ...(payload.optuna_study ? { optuna_study: payload.optuna_study } : {}), ...(payload.cursor ? { cursor: payload.cursor } : {}), ...(payload.correlation ? { correlation: payload.correlation } : {}) })
          .then((r: { version: number }) => ({ ...r, decision: null as null | { decision: string } })))
      // A version assignment is not a status change — the job already succeeded — so it is recorded
      // with annotate rather than appending a second `succeeded` row to history.
      .then(async (r: { version: number; decision?: { decision: string } | null }) => {
        // Order matters. The composite recompile is the loop's continuation; the version annotation is
        // bookkeeping on a job record. When the first threw, the second never ran and the promotion
        // silently stopped propagating — observed in #245's verification, where `coding` advanced to
        // v000002 and no composite was ever compiled. Record-keeping failures are logged, not allowed to
        // swallow the chain.
        const published = !r.decision || r.decision.decision === 'committed' || r.decision.decision === 'first_version'
        if (r.decision) {
          process.stderr.write(`[saip-training] promotion ${r.decision.decision}: ${payload.adapter}@v${r.version}${published ? '' : ' — incumbent keeps serving'}
`)
        }
        {
          const env = opts.env ?? process.env
          const sink = sharedTrackioSink(env, payload.job_id, `${payload.correlation?.profile ?? 'unprofiled'}/${payload.adapter}`)
          if (sink) {
            const decision = r.decision as {
              decision?: string; aggregate?: number; incumbent?: number; delta?: number; margin?: number
              candidate?: { aggregate?: number; legs?: Array<{ id?: string; perBenchmark?: Array<{ samples?: unknown[] }> }> }
              incumbentResult?: { aggregate?: number }
            } | null
            const candidateAggregate = decision?.candidate?.aggregate ?? decision?.aggregate
            const incumbentAggregate = decision?.incumbentResult?.aggregate ?? decision?.incumbent
            const delta = typeof candidateAggregate === 'number' && typeof incumbentAggregate === 'number' ? candidateAggregate - incumbentAggregate : decision?.delta
            const sampleCount = decision?.candidate?.legs?.reduce((sum, leg) =>
              sum + (leg.perBenchmark ?? []).reduce((n, benchmark) => n + (Array.isArray(benchmark.samples) ? benchmark.samples.length : 0), 0), 0)
            const versionDir = adapterVersionDir(r.version)
            const storageGet = async (key: string): Promise<string | undefined> => {
              try { return await storage.get(key) ?? undefined } catch { return undefined }
            }
            await sink.updateConfig({
              'saip.profile_version': r.version,
              'saip.gate_decision': decision?.decision ?? 'ungated',
              'saip.benchmark_test_digest': payload.correlation?.test_set_digest ?? null,
              'saip.correlation': { ...(payload.correlation ?? {}), profile_version: r.version, gate_decision: decision?.decision, test_set_digest: payload.correlation?.test_set_digest },
            })
            await sink.metrics({
              'saip.gate.aggregate': candidateAggregate ?? null,
              'saip.gate.incumbent': incumbentAggregate ?? null,
              'saip.gate.delta': delta ?? null,
              'saip.gate.margin': decision?.margin ?? null,
              'saip.gate.decision_committed': decision?.decision === 'committed' || decision?.decision === 'first_version' ? 1 : 0,
              ...(sampleCount !== undefined ? { 'saip.benchmark.samples': sampleCount } : {}),
            })
            await sink.table('saip_gate_decision', ['field', 'value'], [
              ['decision', decision?.decision ?? 'ungated'], ['candidate', candidateAggregate ?? null],
              ['incumbent', incumbentAggregate ?? null], ['delta', delta ?? null], ['margin', decision?.margin ?? null],
            ])
            const manifest = await storageGet(`adapters/${payload.adapter}/${versionDir}/manifest.json`)
            if (manifest) await sink.artifact({ name: 'adapter_manifest', type: 'adapter-manifest', description: 'Promoted adapter manifest', files: [{ name: 'manifest.json', content: manifest }] })
            const adapterConfig = await storageGet(`adapters/${payload.adapter}/${versionDir}/adapter_config.json`)
            if (adapterConfig) await sink.artifact({ name: 'adapter_config', type: 'adapter-config', description: 'Promoted adapter configuration', files: [{ name: 'adapter_config.json', content: adapterConfig }] })
            const datasetKey = payload.correlation?.dataset_key
            if (datasetKey) {
              const manifestJson = await storageGet(datasetKey)
              if (manifestJson) await sink.artifact({ name: 'dataset_manifest', type: 'dataset-manifest', description: 'Training dataset manifest', files: [{ name: 'manifest.json', content: manifestJson }] })
            }
            if (r.decision) await sink.artifact({ name: 'gate_decision', type: 'gate-decision', description: 'Promotion gate decision', files: [{ name: 'decision.json', content: JSON.stringify(r.decision, null, 2) }] })
            const trialSummary = { job_id: payload.job_id, study: payload.optuna_study ?? payload.correlation?.optuna_study ?? null, trial: payload.optuna_trial ?? payload.correlation?.optuna_trial ?? null, value: candidateAggregate ?? null, decision: decision?.decision ?? null }
            await sink.artifact({ name: 'optuna_trial_summary', type: 'optuna-trial-summary', description: 'Optuna trial and gate summary', files: [{ name: 'trial.json', content: JSON.stringify(trialSummary, null, 2) }] })
            await sink.trace('benchmark', {
              messages: [{ role: 'assistant', content: `benchmark gate for ${payload.adapter}@v${r.version}` }],
              metadata: { stage: 'benchmark', job_id: payload.job_id, adapter: payload.adapter, decision: decision?.decision ?? null },
              spans: [{ id: 'benchmark', name: 'benchmark', kind: 'span', status: 'ok', metadata: { aggregate: candidateAggregate ?? null, samples: sampleCount ?? null } }],
            })
            await sink.trace('gate', {
              messages: [{ role: 'assistant', content: `gate ${decision?.decision ?? 'ungated'} for ${payload.adapter}@v${r.version}` }],
              metadata: { stage: 'gate', job_id: payload.job_id, decision: decision?.decision ?? null },
              spans: [{ id: 'gate', name: 'promotion-gate', kind: 'span', status: decision?.decision ?? 'ungated', metadata: { delta: delta ?? null, margin: decision?.margin ?? null } }],
            })
            if (decision?.decision === 'deferred') {
              await sink.alert('warn', 'gate_deferred', `candidate ${payload.adapter}@v${r.version} deferred; incumbent keeps serving`)
              if (payload.cursor) await sink.alert('warn', 'cursor_rollback', `candidate deferred; parent cursor retained for ${payload.adapter}`)
            }
            if (decision?.decision === 'unmeasured') await sink.alert('error', 'gate_unmeasured', `candidate ${payload.adapter}@v${r.version} could not be measured`)
            if (decision?.decision === 'failed') await sink.alert('error', 'gate_failed', `candidate ${payload.adapter}@v${r.version} failed the gate`)
            if (sampleCount !== undefined && sampleCount > 0 && sampleCount < 5) await sink.alert('warn', 'benchmark_sample_size_low', `benchmark evaluated only ${sampleCount} samples`)
          }
        }
        let annotated: { created_at?: string } | undefined
        try {
          annotated = await (ctx as any).learningApi.store.annotate(payload.job_id, { version: r.version, ...(r.decision ? { promotion: r.decision } : {}) })
        } catch (e) {
          process.stderr.write(
            `[saip-training] WARNING: promoted ${payload.adapter} to v${r.version} but could not annotate job ` +
            `${payload.job_id} (${(e as Error).message}); the adapter is published and usable\n`,
          )
        }
        // #417: the gate's `unmeasured` verdict is a lifecycle outcome, not a publication. Count it
        // (observe-only) so the dashboard's jobs-by-state panel can distinguish "could not measure"
        // from "trained and failed".
        if (r.decision?.decision === 'unmeasured') {
          observeUnmeasured((ctx as any).metrics, annotated?.created_at, (r.decision as { at?: string }).at)
        }

        // §P8 addendum: a leaf landing is the trigger for recompiling the composites that use it.
        // Deliberately non-fatal to the loop — a broken composite must leave the leaf promoted and
        // visible in the log, because silence here is how #244's inert compiler stayed unnoticed.
        if (published && !targetIsComposite(registryAdapters, payload.adapter)) {
          const compileStarted = Date.now()
          try {
            const res = await triggerCompositeRecompile({
              svc: (ctx as any).compositeMerge, storage, adapters: registryAdapters, promoted: payload.adapter,
              log: (m: string) => process.stderr.write(`[saip-training] ${m}\n`),
              // #388: composites that declare `promotion.gate` are staged and benchmarked against
              // EVERY component before publishing; the rest compile exactly as they always did.
              gates: Object.fromEntries(registryAdapters.map((a: any) => [a.name, a.promotion])),
              evaluate: compositeEvaluate,
              evaluateProfile: async (plan, candidateVersion, incumbentVersion) => {
                const profile = registryAdapters.find((adapter) => adapter.name === plan.name)
                if (!profile?.profile) {
                  throw new Error(`profile_not_configured: adapter "${plan.name}" has no profile benchmark specification`)
                }
                // #600 leg attribution isolation: evaluate each leg against its leaf adapter+version,
                // never the merged composite, and record the exact targets in the gate decision.
                // Older manifests/tests without a composition record keep the historical composite
                // target; real profile versions carry composition so the isolated path is used.
                const candidateManifestRaw = await storage.get(`adapters/${plan.name}/${adapterVersionDir(candidateVersion)}/manifest.json`)
                const candidateComposition = candidateManifestRaw
                  ? (JSON.parse(candidateManifestRaw) as { composition?: { components?: Array<{ id: string; version: number; weight: number }> } }).composition?.components ?? null
                  : null
                let incumbentManifest: string | undefined
                if (incumbentVersion !== null) {
                  incumbentManifest = await storage.get(`adapters/${plan.name}/${adapterVersionDir(incumbentVersion)}/manifest.json`)
                  if (incumbentManifest === undefined) throw new Error(`profile_incumbent_composition_missing: no manifest for ${plan.name}@v${incumbentVersion}`)
                }
                const incumbentComposition = incumbentManifest
                  ? (JSON.parse(incumbentManifest) as { composition?: { components?: Array<{ id: string; version: number; weight: number }> } }).composition?.components ?? null
                  : null
                const planComponents = (plan.components ?? []).map((component) => ({ id: component.id, version: component.version, weight: component.weight }))
                const useLegAttribution = planComponents.length > 0 && candidateComposition !== null && incumbentVersion !== null && incumbentComposition !== null
                if (useLegAttribution) {
                  const evaluated = await withEngineRetry(
                    () => evaluateProfileLegs({
                      profile,
                      suites: suiteById,
                      runner: suiteRunner,
                      candidateComponents: planComponents,
                      ...(incumbentComposition ? { incumbentComponents: incumbentComposition } : {}),
                    }),
                    {
                      delayMs: Number((opts.env ?? process.env).SAIP_GATE_RETRY_DELAY_MS ?? 30_000),
                      onRetry: (attempt, e) => process.stderr.write(
                        `[saip-training] profile gate: engine not answering ${plan.name} legs (attempt ${attempt}/8: ${e.message.slice(0, 80)}) — retrying\n`),
                    },
                  )
                  return { candidate: evaluated.candidate, incumbent: evaluated.incumbent }
                }
                const evaluateOne = (version: number) =>
                  withEngineRetry(
                    () => evaluateProfileVersion({ profile, version, suites: suiteById, runner: suiteRunner }),
                    {
                      delayMs: Number((opts.env ?? process.env).SAIP_GATE_RETRY_DELAY_MS ?? 30_000),
                      onRetry: (attempt, e) => process.stderr.write(
                        `[saip-training] profile gate: engine not answering ${plan.name}@v${version} (attempt ${attempt}/8: ${e.message.slice(0, 80)}) — retrying\n`),
                    },
                  )
                const incumbent = incumbentVersion === null ? null : await evaluateOne(incumbentVersion)
                const candidate = await evaluateOne(candidateVersion)
                return { candidate, incumbent }
              },
              onProfileDecision: async ({ profile: profileName, decision }) => {
                observeProfileDecision((ctx as any).metrics, { profile: profileName, decision })
                const candidateAggregate = decision.candidate?.aggregate
                const incumbentAggregate = decision.incumbent?.aggregate
                const sampleCount = decision.candidate?.legs?.reduce((sum, leg) =>
                  sum + (leg.perBenchmark?.reduce((n, bench) => n + (Array.isArray(bench.tests) ? bench.tests.length : Array.isArray(bench.samples) ? bench.samples.length : 0), 0) ?? 0), 0)
                {
                  const env = opts.env ?? process.env
                  // The profile gate was triggered by this training job's promotion; attach benchmark,
                  // gate and cursor/failure evidence to that one job-named run, never a parallel run.
                  const runId = payload.job_id
                  const sink = sharedTrackioSink(env, runId, `${payload.correlation?.profile ?? profileName}/${payload.adapter}`)
                  if (sink) {
                    const candidateLegs = decision.candidate?.legs ?? []
                    const incumbentLegs = decision.incumbent?.legs ?? []
                    const incBySuite = new Map(incumbentLegs.map((leg) => [`${leg.strategy}/${leg.suite}`, leg]))
                    const evalMetrics: Record<string, unknown> = {
                      'saip.eval.aggregate': candidateAggregate ?? null,
                      'saip.eval.incumbent': incumbentAggregate ?? null,
                      'saip.eval.delta': typeof candidateAggregate === 'number' && typeof incumbentAggregate === 'number' ? candidateAggregate - incumbentAggregate : null,
                      'saip.eval.margin': decision.margin ?? null,
                      'saip.eval.decision_committed': decision.decision === 'committed' || decision.decision === 'first_version' ? 1 : 0,
                    }
                    const legRows: Array<Array<unknown>> = []
                    const componentRows: Array<Array<unknown>> = []
                    for (const leg of candidateLegs) {
                      const inc = incBySuite.get(`${leg.strategy}/${leg.suite}`)
                      const delta = typeof leg.score === 'number' && typeof inc?.score === 'number' ? leg.score - inc.score : null
                      evalMetrics[`saip.eval.${leg.suite}.${leg.strategy}`] = leg.score
                      evalMetrics[`saip.eval.${leg.suite}.${leg.strategy}.delta`] = delta
                      legRows.push([leg.strategy, leg.suite, leg.weight, leg.score, inc?.score ?? null, delta])
                      for (const bench of leg.perBenchmark ?? []) {
                        evalMetrics[`saip.eval.samples.${bench.provider}`] = Array.isArray(bench.tests) ? bench.tests.length : Array.isArray(bench.samples) ? bench.samples.length : 0
                        componentRows.push([leg.suite, leg.strategy, bench.provider, bench.mean, Array.isArray(bench.tests) ? bench.tests.length : Array.isArray(bench.samples) ? bench.samples.length : 0])
                        for (const [key, value] of Object.entries(bench.components ?? {})) {
                          evalMetrics[`saip.eval.component.${bench.provider}.${key}`] = value
                          componentRows.push([leg.suite, leg.strategy, `${bench.provider}.${key}`, value, null])
                        }
                      }
                    }
                    await sink.updateConfig({
                      'saip.eval_profile': profileName,
                      'saip.eval_version': decision.version,
                      'saip.gate_decision': decision.decision,
                      'saip.eval_aggregate': candidateAggregate ?? null,
                      'saip.eval_incumbent': incumbentAggregate ?? null,
                      'saip.eval_margin': decision.margin ?? null,
                    })
                    await sink.metrics(evalMetrics)
                    await sink.table('benchmark_leg_results', ['strategy', 'suite', 'weight', 'candidate', 'incumbent', 'delta'], legRows)
                    await sink.table('benchmark_components', ['suite', 'strategy', 'provider', 'value', 'samples'], componentRows)
                    const perTestRows = (decision.perTest ?? []).map((row) => [row.leg, row.suite, row.provider, row.test_id, row.candidate, row.incumbent, row.delta])
                    await sink.table('benchmark_tests', ['leg', 'suite', 'provider', 'test_id', 'candidate', 'incumbent', 'delta'], perTestRows)
                    await sink.artifact({
                      name: 'benchmark_tests', type: 'benchmark-tests', description: 'Profile gate per-test candidate-versus-incumbent rows',
                      files: [{ name: 'tests.json', content: JSON.stringify(decision.perTest ?? [], null, 2) }],
                    })
                    await sink.artifact({ name: 'gate_decision', type: 'gate-decision', description: 'Profile gate decision', files: [{ name: 'decision.json', content: JSON.stringify(decision, null, 2) }] })
                    await sink.trace('gate', {
                      messages: [{ role: 'assistant', content: `profile gate ${decision.decision} for ${profileName}@v${decision.version}` }],
                      metadata: { stage: 'gate', profile: profileName, decision: decision.decision, run_id: runId },
                      spans: [{ id: 'profile-gate', name: 'profile-benchmark-gate', kind: 'span', status: decision.decision, metadata: { aggregate: candidateAggregate ?? null, incumbent: incumbentAggregate ?? null, margin: decision.margin } }],
                    })
                    await sink.trace('benchmark', {
                      messages: [{ role: 'assistant', content: `profile benchmark for ${profileName}@v${decision.version}` }],
                      metadata: { stage: 'benchmark', profile: profileName, legs: candidateLegs.length },
                      spans: [{ id: 'benchmark', name: 'profile-suite', kind: 'span', status: 'ok', metadata: { aggregate: candidateAggregate ?? null, samples: sampleCount ?? null } }],
                    })
                    if (decision.decision === 'deferred') {
                      await sink.alert('warn', 'gate_deferred', `profile ${profileName}@v${decision.version} deferred`)
                      await sink.alert('warn', 'cursor_rollback', `profile gate deferred; accepted parent cursor retained for ${profileName}`)
                    }
                    if (decision.decision === 'unmeasured') await sink.alert('error', 'gate_unmeasured', `profile ${profileName}@v${decision.version} unmeasured: ${decision.reason ?? ''}`)
                    if (sampleCount !== undefined && sampleCount > 0 && sampleCount < 5) await sink.alert('warn', 'benchmark_sample_size_low', `profile gate evaluated only ${sampleCount} samples`)
                  }
                }
                void workflowMetrics?.observe({
                  workflow: 'benchmarking', stage: 'profile.suite', source: 'training', outcome: decision.decision as any,
                  dimensions: { profile: profileName, decision: decision.decision },
                  measures: {
                    decisions: 1,
                    ...(typeof candidateAggregate === 'number' ? { score: candidateAggregate } : {}),
                    ...(typeof candidateAggregate === 'number' && typeof incumbentAggregate === 'number' ? { score_delta: candidateAggregate - incumbentAggregate } : {}),
                    ...(sampleCount !== undefined ? { samples: sampleCount } : {}),
                  },
                })
                void workflowMetrics?.observe({
                  workflow: 'compilation-promotion', stage: 'profile.decision', source: 'training', outcome: decision.decision as any,
                  dimensions: { adapter: profileName, decision: decision.decision, gate: 'profile-benchmark' },
                  measures: { decisions: 1 },
                })
                void workflowMetrics?.observe({
                  workflow: 'hyperparameter-tuning', stage: 'trial.told', source: 'training',
                  dimensions: { study: optunaAdvisor?.study ?? 'off', outcome: 'succeeded', state: decision.decision },
                  measures: { tells: 1, trials: 1, ...(typeof candidateAggregate === 'number' ? { value: candidateAggregate } : {}) },
                })
                try {
                  await tellOptunaForProfileDecision({ advisor: optunaAdvisor, storage, decision })
                } catch (e) {
                  process.stderr.write(`[saip-training] optuna tell failed (ignored): ${(e as Error).message}\n`)
                }
              },
            })
            void workflowMetrics?.observe({
              workflow: 'compilation-promotion', stage: 'composite.compiled', source: 'training',
              outcome: res.failed.length ? 'failed' : 'succeeded',
              dimensions: { profile: payload.adapter, outcome: res.failed.length ? 'failed' : 'succeeded', merge: 'weighted_linear' },
              measures: { compiles: 1, duration_seconds: Math.max(0, (Date.now() - compileStarted) / 1000) },
            })
            {
              const env = opts.env ?? process.env
              const sink = sharedTrackioSink(env, payload.job_id, `${payload.correlation?.profile ?? 'unprofiled'}/${payload.adapter}`)
              if (sink) {
                await sink.trace('compile', {
                  messages: [{ role: 'assistant', content: `composite compile for ${payload.adapter}` }],
                  metadata: { stage: 'compile', job_id: payload.job_id, profile: payload.adapter, failed: res.failed.length },
                  spans: [{ id: 'compile', name: 'composite-compile', kind: 'span', status: res.failed.length ? 'failed' : 'ok', duration_ms: Date.now() - compileStarted, metadata: { attempted: res.attempted, succeeded: res.succeeded.length, failed: res.failed.length } }],
                })
              }
            }
            if (res.failed.length) {
              process.stderr.write(
                `[saip-training] WARNING: ${res.failed.length} composite(s) failed to recompile: ` +
                `${res.failed.map((f: { name: string; code: string }) => `${f.name}(${f.code})`).join(', ')}\n`,
              )
            }
          } catch (e) {
            void workflowMetrics?.observe({
              workflow: 'compilation-promotion', stage: 'composite.compiled', source: 'training',
              outcome: 'failed', dimensions: { profile: payload.adapter, outcome: 'failed' },
              measures: { compiles: 1, duration_seconds: Math.max(0, (Date.now() - compileStarted) / 1000) },
            })
            process.stderr.write(`[saip-training] WARNING: composite recompile errored: ${(e as Error).message}\n`)
            if (optunaAdvisor && typeof payload.optuna_trial === 'number') {
              try {
                await optunaAdvisor.tell({
                  trial: payload.optuna_trial, fidelity: null, state: 'fail',
                  attrs: { 'saip.job_id': payload.job_id, 'saip.adapter': payload.adapter, 'saip.terminal_state': 'gate_unmeasured', 'saip.gate_decision': 'unmeasured' },
                  metrics: { terminal_state: 0 },
                })
              } catch { /* observe-only */ }
            }
            {
              const env = opts.env ?? process.env
              const sink = sharedTrackioSink(env, payload.job_id, `${payload.correlation?.profile ?? 'unprofiled'}/${payload.adapter}`)
              if (sink) {
                await sink.updateConfig({ 'saip.gate_decision': 'unmeasured', 'saip.eval_error': String((e as Error).message).slice(0, 300) })
                await sink.alert('error', 'gate_unmeasured', `profile gate could not evaluate ${payload.adapter}: ${String((e as Error).message).slice(0, 300)}`)
                await sink.trace('gate', {
                  messages: [{ role: 'assistant', content: `profile gate unmeasured for ${payload.adapter}` }],
                  metadata: { stage: 'gate', job_id: payload.job_id, decision: 'unmeasured' },
                  spans: [{ id: 'gate', name: 'profile-benchmark-gate', kind: 'span', status: 'unmeasured', metadata: { error: String((e as Error).message).slice(0, 300) } }],
                })
              }
            }
          }
        }
      })
      .catch(async (e: Error) => {
        try {
          await (ctx as any).learningApi.store.transition(payload.job_id, 'failed', {
            error: { code: (e as { code?: string }).code ?? 'promotion_failed', message: e.message },
          }, e.message)
        } catch (recordError) {
          // The failure must be visible even when the job record it belongs to cannot be updated.
          // `void promise.catch(...)` swallowed exactly this: a promotion that rejected before any
          // `jobs/<id>.json` existed (or against a storage outage) left no trace in the log and no
          // status on the record — an adapter that trained and never reached the bucket, reported as
          // nothing at all. Silent loss is the failure mode every rule in this file is fighting.
          process.stderr.write(
            `[saip-training] ERROR: promotion failed for job ${payload.job_id} (${(e as Error).message})` +
            ` and the job record could not be updated (${(recordError as Error).message}); the artifact is unpublished\n`,
          )
        }
      })
  })
  // The HTTP surface. Constructing it binds nothing — `start()` does — so tests that only assert on
  // routes keep using the in-process app while the entry point gets a listener (#218: the process
  // used to log "starting" and exit 0 with a mapped port and no socket).
  await ctx.plugin(TrainingServerService, { env: opts.env ?? process.env, configPath: (opts.env ?? process.env).SAIP_CONFIG })

  // Monitoring bridge: queued jobs (legacy counter + lifecycle series) and benchmark fidelity (#417). Observe-only.
  ctx.on('learning/job-queued', () => observeJobQueued((ctx as any).metrics))
  ;(ctx as any).on('benchmark/completed', (p: { adapterId: string; fidelity: number }) =>
    observeBenchmarkFidelity((ctx as any).metrics, p.adapterId, p.fidelity))
  const automationEnv = opts.env ?? process.env
  const automationInterval = opts.profileAutomationIntervalMs
    ?? (automationEnv.SAIP_PROFILE_AUTOMATION_INTERVAL_MS !== undefined
      ? Number(automationEnv.SAIP_PROFILE_AUTOMATION_INTERVAL_MS)
      : 0)
  if (Number.isFinite(automationInterval) && automationInterval > 0 && (ctx as any).learningApi) {
    const timer = setInterval(() => {
      void (ctx as any).learningApi.runDirtyProfiles().catch((e: Error) => {
        process.stderr.write(`[saip-training] WARNING: profile automation tick failed: ${e.message}\n`)
      })
    }, automationInterval)
    timer.unref?.()
  }
  // The provider is named in boot output because it decides where job records go: an operator
  // asking "why did my job vanish" needs to know the gateway booted on a volatile store.
  // `r2Sync` (#198b) is the other consumer.
  // Remaining plugins (axolotlRunner, r2Sync) register here as they are implemented.
  return ctx
}

if (import.meta.url === `file://${process.argv[1]}`) {
  void createApp({
    profileAutomationIntervalMs: (() => {
      const raw = process.env.SAIP_PROFILE_AUTOMATION_INTERVAL_MS
      if (raw === undefined) return 60_000
      const parsed = Number(raw)
      return Number.isFinite(parsed) ? parsed : 0
    })(),
    profileAutomationMinIntervalMs: (() => {
      const raw = process.env.SAIP_PROFILE_AUTOMATION_MIN_INTERVAL_MS
      if (raw === undefined) return 60_000
      const parsed = Number(raw)
      return Number.isFinite(parsed) ? parsed : 0
    })(),
  })
    .then((ctx) => {
      const env = process.env
      const port = TrainingServerService.portFrom(undefined, env, env.SAIP_CONFIG)
      const c = ctx as any
      c.trainingServer.start(port)
      // Claiming is opt-in: on one card, awake/sleep decides who owns the GPU, and a gateway that
      // trained the moment it booted would take memory from whatever was serving.
      if (env.SAIP_TRAINING_RUN === '1' && c.axolotlRunner) {
        const seconds = Number(env.SAIP_TRAINING_POLL_SECONDS ?? '') || 5
        c.trainingServer.startClaiming(c.axolotlRunner, seconds)
        console.log(`[saip-training] claiming queued jobs every ${seconds}s`)
      }
      console.log(`[saip-training] Learning API listening on :${port}`)
    })
    .catch((e: unknown) => {
      process.stderr.write(`[saip-training] cannot start: ${(e as Error).message}\n`)
      process.exit(2)
    })
}
