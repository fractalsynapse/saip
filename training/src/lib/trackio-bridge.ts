/**
 * Trackio bridge/sink (#581 Phase 3).
 *
 * Every training cycle attaches to exactly one Trackio run named by the job id and grouped by
 * profile/leg. The bridge is enabled only when both SAIP_TRACKIO_URL and SAIP_TRACKIO_WRITE_TOKEN
 * are configured; logging is observe-only and all failures are swallowed after being counted.
 * Values pass through secret redaction so no token-bearing value or command is written.
 */
import { createHash } from 'node:crypto'
import { redactSecrets } from './secret-scan.js'

export type TrackioAlertLevel = 'info' | 'warn' | 'error'

export interface TrackioArtifactFile { name: string; content: string | Uint8Array }
export interface TrackioArtifactInput {
  name: string
  type: string
  description?: string
  metadata?: Record<string, unknown>
  files: TrackioArtifactFile[]
}
export interface TrackioTraceInput {
  name?: string
  messages: Array<Record<string, unknown>>
  metadata?: Record<string, unknown>
  spans?: Array<Record<string, unknown>>
}

/** Minimal transport seam; tests inject a fake and production uses HttpTrackioBridge. */
export interface TrackioBridge {
  readonly kind?: string
  logRun(input: { run: string; group: string; config: Record<string, unknown>; metrics?: Record<string, unknown> }): Promise<void>
  updateConfig(input: { run: string; group: string; config: Record<string, unknown> }): Promise<void>
  logMetrics(input: { run: string; metrics: Record<string, unknown>; step?: number }): Promise<void>
  logAlert(input: { run: string; level: TrackioAlertLevel; title: string; text?: string; step?: number }): Promise<void>
  logArtifact(input: { run: string } & TrackioArtifactInput): Promise<void>
  logTrace(input: { run: string } & TrackioTraceInput): Promise<void>
}

export interface HttpTrackioBridgeOptions {
  url: string
  token: string
  project?: string
  fetchImpl?: typeof fetch
}

export class HttpTrackioBridge implements TrackioBridge {
  readonly kind = 'http'
  private readonly base: string
  private readonly token: string
  private readonly project: string
  private readonly fetchImpl: typeof fetch

  constructor(options: HttpTrackioBridgeOptions) {
    this.base = options.url.replace(/\/+$/, '')
    this.token = options.token
    this.project = options.project ?? 'saip'
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  private async api<T = unknown>(name: string, body: unknown): Promise<T> {
    const res = await this.fetchImpl(`${this.base}/api/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Trackio-Write-Token': this.token },
      body: JSON.stringify(body),
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`trackio ${name} failed (${res.status}): ${redactSecrets(text.slice(0, 240), [this.token])}`)
    if (!text) return undefined as T
    const parsed = JSON.parse(text) as { data?: T; error?: string }
    if (parsed.error) throw new Error(`trackio ${name} failed: ${parsed.error}`)
    return parsed.data as T
  }

  async logRun(input: { run: string; group: string; config: Record<string, unknown>; metrics?: Record<string, unknown> }): Promise<void> {
    await this.api('bulk_log', {
      logs: [{
        project: this.project, run: input.run,
        config: { ...input.config, _Group: input.group },
        metrics: input.metrics ?? {},
      }],
      hf_token: null,
    })
  }

  async updateConfig(input: { run: string; group: string; config: Record<string, unknown> }): Promise<void> {
    await this.api('bulk_log', {
      logs: [{ project: this.project, run: input.run, config: { ...input.config, _Group: input.group }, metrics: {} }],
      hf_token: null,
    })
  }

  async logMetrics(input: { run: string; metrics: Record<string, unknown>; step?: number }): Promise<void> {
    await this.api('bulk_log', {
      logs: [{ project: this.project, run: input.run, metrics: input.metrics, ...(input.step !== undefined ? { step: input.step } : {}) }],
      hf_token: null,
    })
  }

  async logAlert(input: { run: string; level: TrackioAlertLevel; title: string; text?: string; step?: number }): Promise<void> {
    await this.api('bulk_alert', {
      alerts: [{
        project: this.project, run: input.run, title: input.title, ...(input.text ? { text: input.text } : {}),
        level: input.level, ...(input.step !== undefined ? { step: input.step } : {}),
        timestamp: new Date().toISOString(),
      }],
      hf_token: null,
    })
  }

  async logTrace(input: { run: string } & TrackioTraceInput): Promise<void> {
    const key = input.name ?? 'trace'
    await this.logMetrics({
      run: input.run,
      metrics: {
        [key]: {
          _type: 'trackio.trace', messages: input.messages,
          metadata: input.metadata ?? {}, spans: input.spans ?? [],
        },
      },
    })
  }

  async logArtifact(input: { run: string } & TrackioArtifactInput): Promise<void> {
    if (!input.files.length) return
    const manifest: Array<{ path: string; digest: string; size: number }> = []
    const uploads: Array<{ project: string; digest: string; uploaded_file: { path: string; orig_name: string } }> = []
    for (const file of input.files) {
      const bytes = typeof file.content === 'string' ? new TextEncoder().encode(file.content) : file.content
      const digest = createHash('sha256').update(bytes).digest('hex')
      const form = new FormData()
      const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
      form.append('files', new Blob([buffer], { type: 'application/octet-stream' }), file.name)
      const upload = await this.fetchImpl(`${this.base}/api/upload`, {
        method: 'POST', headers: { 'X-Trackio-Write-Token': this.token }, body: form,
      })
      const uploadText = await upload.text()
      if (!upload.ok) throw new Error(`trackio upload failed (${upload.status}): ${redactSecrets(uploadText.slice(0, 240), [this.token])}`)
      const uploadJson = JSON.parse(uploadText) as { paths?: string[] }
      const path = uploadJson.paths?.[0]
      if (!path) throw new Error('trackio upload returned no staged path')
      uploads.push({ project: this.project, digest, uploaded_file: { path, orig_name: file.name } })
      manifest.push({ path: file.name, digest, size: bytes.byteLength })
    }
    await this.api('bulk_upload_artifact_blob', { project: this.project, uploads, hf_token: null })
    await this.api('artifact_log', {
      project: this.project, name: input.name, type: input.type,
      description: input.description ?? null, metadata: input.metadata ?? null, manifest,
      aliases: [], run_name: input.run, run_id: null, hf_token: null, overwrite: true,
    })
  }
}

export function createTrackioBridgeFromEnv(
  env: Record<string, string | undefined>, options: { fetchImpl?: typeof fetch } = {},
): HttpTrackioBridge | undefined {
  const url = env.SAIP_TRACKIO_URL?.trim()
  const token = env.SAIP_TRACKIO_WRITE_TOKEN?.trim()
  if (!url || !token) return undefined
  return new HttpTrackioBridge({ url, token, fetchImpl: options.fetchImpl })
}

function isSecretKey(key: string): boolean {
  return /(token|secret|password|passwd|api[_-]?key|authorization)/i.test(key)
}

export function redactTrackioValue(value: unknown, secrets: Array<string | undefined>): unknown {
  if (typeof value === 'string') return redactSecrets(value, secrets)
  if (typeof value === 'number' || typeof value === 'boolean' || value === null || value === undefined) return value
  if (Array.isArray(value)) return value.map((item) => redactTrackioValue(item, secrets))
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSecretKey(key) ? '[redacted]' : redactTrackioValue(item, secrets)
    }
    return out
  }
  return String(value)
}

export interface TrackioSinkOptions {
  bridge: TrackioBridge
  runId: string
  group: string
  secretValues?: Array<string | undefined>
  onError?: (error: Error, operation: string) => void
}

export class TrackioSink {
  readonly runId: string
  readonly group: string
  failures = 0
  lastError?: string
  opened = false
  private currentConfig: Record<string, unknown> = {}
  private readonly bridge: TrackioBridge
  private readonly secrets: Array<string | undefined>
  private readonly onError?: (error: Error, operation: string) => void

  constructor(options: TrackioSinkOptions) {
    this.bridge = options.bridge
    this.runId = options.runId
    this.group = options.group
    this.secrets = options.secretValues ?? []
    this.onError = options.onError
  }

  private safe(operation: string, fn: () => Promise<void>): Promise<void> {
    return fn().catch((error) => {
      this.failures += 1
      this.lastError = redactSecrets((error as Error)?.message ?? String(error), this.secrets)
      this.onError?.(new Error(this.lastError), operation)
    })
  }

  private clean<T>(value: T): T {
    return redactTrackioValue(value, this.secrets) as T
  }

  async open(config: Record<string, unknown>, group = this.group): Promise<void> {
    if (this.opened) return
    this.opened = true
    this.currentConfig = { ...config }
    await this.safe('open', () => this.bridge.logRun({ run: this.runId, group, config: this.clean(config) }))
  }

  async updateConfig(config: Record<string, unknown>, group = this.group): Promise<void> {
    this.currentConfig = { ...this.currentConfig, ...config }
    await this.safe('updateConfig', () => this.bridge.updateConfig({ run: this.runId, group, config: this.clean(this.currentConfig) }))
  }

  async metric(name: string, value: number, step?: number): Promise<void> {
    if (!Number.isFinite(value)) return
    await this.metrics({ [name]: value }, step)
  }

  async metrics(metrics: Record<string, unknown>, step?: number): Promise<void> {
    await this.safe('metrics', () => this.bridge.logMetrics({ run: this.runId, metrics: this.clean(metrics), ...(step !== undefined ? { step } : {}) }))
  }

  async table(name: string, columns: string[], rows: Array<Array<unknown> | Record<string, unknown>>, step?: number): Promise<void> {
    const normalized = rows.map((row) => Array.isArray(row)
      ? Object.fromEntries(columns.map((column, index) => [column, row[index] ?? null]))
      : row)
    await this.metrics({ [name]: { _type: 'trackio.table', _value: normalized } }, step)
  }

  async trace(name: string, trace: Omit<TrackioTraceInput, 'name'>, step?: number): Promise<void> {
    const payload = this.clean({
      name, messages: trace.messages, metadata: trace.metadata ?? {}, spans: trace.spans ?? [],
    }) as TrackioTraceInput
    await this.safe('trace', () => this.bridge.logTrace({
      run: this.runId, ...payload, ...(step !== undefined ? { step } : {}) as Record<string, unknown>,
    } as { run: string } & TrackioTraceInput))
  }

  async artifact(input: Omit<TrackioArtifactInput, 'files'> & { files: TrackioArtifactFile[] }): Promise<void> {
    await this.safe('artifact', () => this.bridge.logArtifact({ run: this.runId, ...this.clean(input) }))
  }

  async alert(level: TrackioAlertLevel, title: string, text?: string, step?: number): Promise<void> {
    await this.safe('alert', () => this.bridge.logAlert({
      run: this.runId, level, title, ...(text ? { text: this.clean(text) } : {}), ...(step !== undefined ? { step } : {}),
    }))
  }
}

const sharedSinks = new Map<string, TrackioSink>()

export function sharedTrackioSink(
  env: Record<string, string | undefined>, runId: string, group: string,
  options: { bridge?: TrackioBridge; onError?: (error: Error, operation: string) => void } = {},
): TrackioSink | undefined {
  const bridge = options.bridge ?? createTrackioBridgeFromEnv(env)
  if (!bridge) return undefined
  const key = `${env.SAIP_TRACKIO_URL ?? bridge.kind ?? 'bridge'}|${runId}`
  let sink = sharedSinks.get(key)
  if (!sink) {
    sink = new TrackioSink({
      bridge, runId, group,
      secretValues: [env.SAIP_TRACKIO_WRITE_TOKEN, env.SAIP_GATEWAY_TOKEN, env.SAIP_HF_TOKEN, env.SAIP_R2_SECRET_ACCESS_KEY],
      ...(options.onError ? { onError: options.onError } : {}),
    })
    sharedSinks.set(key, sink)
  }
  return sink
}

export function clearSharedTrackioSinks(): void {
  sharedSinks.clear()
}
