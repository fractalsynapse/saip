/** Trackio bridge/sink tests (#581 Phase 3). */
import { describe, expect, it } from 'vitest'
import {
  HttpTrackioBridge, TrackioSink, clearSharedTrackioSinks, createTrackioBridgeFromEnv,
  redactTrackioValue, sharedTrackioSink, type TrackioBridge,
} from '../src/lib/trackio-bridge.js'

class FakeBridge implements TrackioBridge {
  runs: Array<{ run: string; group: string; config: Record<string, unknown>; metrics?: Record<string, unknown> }> = []
  updates: Array<{ run: string; group: string; config: Record<string, unknown> }> = []
  metrics: Array<{ run: string; metrics: Record<string, unknown>; step?: number }> = []
  alerts: Array<{ run: string; level: string; title: string; text?: string; step?: number }> = []
  artifacts: Array<{ run: string; name: string; type: string; files: Array<{ name: string; content: unknown }> }> = []
  traces: Array<{ run: string }> = []
  failOn?: string
  async logRun(input: any) { this.runs.push(input); if (this.failOn === 'logRun') throw new Error('trackio down') }
  async updateConfig(input: any) { this.updates.push(input); if (this.failOn === 'updateConfig') throw new Error('down') }
  async logMetrics(input: any) { this.metrics.push(input); if (this.failOn === 'logMetrics') throw new Error('metrics down') }
  async logAlert(input: any) { this.alerts.push(input); if (this.failOn === 'logAlert') throw new Error('alert down') }
  async logArtifact(input: any) { this.artifacts.push(input); if (this.failOn === 'logArtifact') throw new Error('artifact down') }
  async logTrace(input: any) { this.traces.push(input); if (this.failOn === 'logTrace') throw new Error('trace down') }
}

describe('Trackio bridge/sink (#581 Phase 3)', () => {
  it('attaches one run per job id, includes group/config and redacts secrets', async () => {
    const bridge = new FakeBridge()
    const sink = new TrackioSink({
      bridge, runId: 'train-abc', group: 'engineer/knowledge',
      secretValues: ['SAIP_SECRET_VALUE', 'write-token-123'],
    })
    const config = {
      'saip.job_id': 'train-abc', 'saip.profile': 'engineer', 'saip.leg': 'engineer-knowledge',
      'saip.dataset_sha256': 'abc', 'saip.cursor_rows': { selected: 500, new: 100 },
      'saip.graph_snapshot_id': 'snap', 'saip.optuna_trial': 3,
      'saip.benchmark_suite': 'recall', 'saip.git_commit': 'deadbeef',
      'saip.profile_weights': { knowledge: 0.5 }, token: 'write-token-123',
      note: 'value SAIP_SECRET_VALUE should not leak',
    }
    await sink.open(config)
    await sink.open(config)
    expect(bridge.runs).toHaveLength(1)
    expect(bridge.runs[0]).toMatchObject({ run: 'train-abc', group: 'engineer/knowledge' })
    expect(JSON.stringify(bridge.runs[0].config)).not.toContain('write-token-123')
    expect(JSON.stringify(bridge.runs[0].config)).not.toContain('SAIP_SECRET_VALUE')
    expect(bridge.runs[0].config['saip.job_id']).toBe('train-abc')
    expect(bridge.runs[0].config.token).toBe('[redacted]')
  })

  it('logs metrics, tables, traces, artifacts and alerts on the same run, and updates config once', async () => {
    const bridge = new FakeBridge()
    const sink = new TrackioSink({ bridge, runId: 'train-1', group: 'engineer/knowledge' })
    await sink.open({ 'saip.job_id': 'train-1' })
    await sink.updateConfig({ 'saip.job_id': 'train-1', 'saip.gate_decision': 'deferred' })
    await sink.metric('saip.training.loss', 0.5, 4)
    await sink.table('benchmark_tests', ['test_id', 'fidelity'], [['t1', 0.8], ['t2', 0.4]])
    await sink.trace('dataset', {
      messages: [{ role: 'assistant', content: 'dataset exported' }],
      metadata: { stage: 'dataset' }, spans: [{ id: 's1', name: 'export', kind: 'span', status: 'ok' }],
    })
    await sink.artifact({
      name: 'dataset_manifest', type: 'dataset-manifest', description: 'dataset manifest',
      files: [{ name: 'manifest.json', content: '{"records":2}' }],
    })
    await sink.alert('warn', 'gate_deferred', 'candidate margin below threshold')
    expect(bridge.updates).toHaveLength(1)
    expect(bridge.metrics.find((m) => 'saip.training.loss' in m.metrics)?.step).toBe(4)
    expect(JSON.stringify(bridge.metrics.find((m) => 'benchmark_tests' in m.metrics)?.metrics)).toContain('trackio.table')
    expect(bridge.traces[0]).toMatchObject({ run: 'train-1', name: 'dataset', metadata: { stage: 'dataset' } })
    expect(bridge.artifacts[0]).toMatchObject({ run: 'train-1', name: 'dataset_manifest', type: 'dataset-manifest' })
    expect(bridge.alerts[0]).toMatchObject({ run: 'train-1', level: 'warn', title: 'gate_deferred' })
  })

  it('swallows every transport failure and counts it without affecting training', async () => {
    for (const operation of ['logRun', 'logMetrics', 'logAlert', 'logArtifact', 'logTrace', 'updateConfig']) {
      const bridge = new FakeBridge(); bridge.failOn = operation
      const errors: string[] = []
      const sink = new TrackioSink({ bridge, runId: 'train-fail', group: 'g', onError: (_e, op) => errors.push(op) })
      await sink.open({ 'saip.job_id': 'train-fail' })
      await sink.updateConfig({ 'saip.job_id': 'train-fail' })
      await sink.metric('x', 1)
      await sink.alert('error', 'oops')
      await sink.artifact({ name: 'a', type: 't', files: [{ name: 'f', content: 'x' }] })
      await sink.trace('t', { messages: [{ role: 'assistant', content: 'x' }] })
      expect(sink.failures, operation).toBeGreaterThanOrEqual(1)
      expect(sink.lastError).toContain('down')
    }
  })

  it('is disabled without both URL and write token, and shares one sink for the same job', () => {
    expect(createTrackioBridgeFromEnv({ SAIP_TRACKIO_URL: 'http://trackio:7860' })).toBeUndefined()
    expect(createTrackioBridgeFromEnv({ SAIP_TRACKIO_WRITE_TOKEN: 'token' })).toBeUndefined()
    expect(createTrackioBridgeFromEnv({})).toBeUndefined()
    clearSharedTrackioSinks()
    const env = { SAIP_TRACKIO_URL: 'http://trackio:7860', SAIP_TRACKIO_WRITE_TOKEN: 'token' }
    const bridge = new FakeBridge()
    const a = sharedTrackioSink(env, 'job-1', 'profile/leg', { bridge })
    const b = sharedTrackioSink(env, 'job-1', 'profile/leg', { bridge })
    expect(a).toBeDefined(); expect(a).toBe(b)
    expect(sharedTrackioSink(env, 'job-2', 'profile/leg', { bridge })).not.toBe(a)
  })

  it('redacts nested values and secret-named keys recursively', () => {
    const clean = redactTrackioValue({ api_key: 'k', nested: { password: 'p', text: 'token-abc' }, list: ['token-abc'] }, ['token-abc'])
    expect(JSON.stringify(clean)).not.toContain('token-abc')
    expect(clean).toMatchObject({ api_key: '[redacted]', nested: { password: '[redacted]' } })
  })

  it('HTTP bridge sends write token as a header, never in the request body, and handles artifacts', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      if (String(url).endsWith('/api/upload')) return new Response(JSON.stringify({ paths: ['/tmp/trackio-upload-1.json'] }), { status: 200 })
      return new Response(JSON.stringify({ data: null }), { status: 200 })
    }) as unknown as typeof fetch
    const bridge = new HttpTrackioBridge({ url: 'http://trackio:7860/', token: 'write-secret', fetchImpl })
    await bridge.logRun({ run: 'job-x', group: 'engineer/knowledge', config: { 'saip.job_id': 'job-x' } })
    await bridge.logMetrics({ run: 'job-x', metrics: { 'saip.training.loss': 0.2 }, step: 2 })
    await bridge.logAlert({ run: 'job-x', level: 'warn', title: 'gate_deferred' })
    await bridge.logArtifact({
      run: 'job-x', name: 'dataset_manifest', type: 'dataset-manifest',
      files: [{ name: 'manifest.json', content: '{"records":1}' }],
    })
    for (const call of calls) {
      expect((call.init.headers as Record<string, string>)['X-Trackio-Write-Token']).toBe('write-secret')
      if (typeof call.init.body === 'string') expect(call.init.body).not.toContain('write-secret')
    }
    const apis = calls.map((c) => String(c.url).split('/api/')[1])
    expect(apis).toContain('bulk_log')
    expect(apis).toContain('bulk_alert')
    expect(apis).toContain('upload')
    expect(apis).toContain('bulk_upload_artifact_blob')
    expect(apis).toContain('artifact_log')
    const uploadBody = JSON.parse(calls.find((c) => String(c.url).endsWith('bulk_upload_artifact_blob'))!.init.body as string)
    expect(uploadBody.uploads[0]).toMatchObject({ project: 'saip', uploaded_file: { path: '/tmp/trackio-upload-1.json' } })
  })
})
