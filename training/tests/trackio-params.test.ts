/**
 * Trackio run reporting (#403 phase 2): the deployment default, the job's veto, and the
 * forward-by-name env pair.
 *
 * The defaults exist so EVERY run in a Trackio-enabled deployment reports without each caller
 * remembering to ask; the job's own values win so an experiment can name its run — or opt out
 * entirely with `use_trackio: false`, which must survive a deployment default rather than be
 * silently overridden (an opt-out that doesn't stick is not an opt-out).
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { trackioParamsFor, workerEnvFlags } from '../src/plugins/axolotl-runner.js'

afterEach(() => vi.unstubAllEnvs())

describe('trackioParamsFor', () => {
  it('no server configured: params pass through untouched', () => {
    const params = { num_epochs: 2 }
    expect(trackioParamsFor({}, 'train-x', params)).toBe(params) // same object, nothing added
  })

  it('URL without a write token injects NOTHING: trackio init would throw and fail the job', () => {
    const params = { num_epochs: 2 }
    expect(trackioParamsFor({ SAIP_TRACKIO_URL: 'http://trackio:7860' }, 'train-x', params)).toBe(params)
  })

  it('server configured: every run reports under the job id', () => {
    const out = trackioParamsFor({ SAIP_TRACKIO_URL: 'http://trackio:7860', SAIP_TRACKIO_WRITE_TOKEN: 'tok' }, 'train-20261211-abc', { num_epochs: 2 })
    expect(out).toMatchObject({
      use_trackio: true,
      trackio_project_name: 'saip',
      trackio_run_name: 'train-20261211-abc',
      num_epochs: 2,
    })
  })

  it('an explicit use_trackio: false is a veto the default cannot override', () => {
    const out = trackioParamsFor({ SAIP_TRACKIO_URL: 'http://trackio:7860', SAIP_TRACKIO_WRITE_TOKEN: 'tok' }, 'train-x', { use_trackio: false })
    expect(out.use_trackio).toBe(false)
    expect(out.trackio_run_name).toBeUndefined()
  })

  it('job-named runs keep their name', () => {
    const out = trackioParamsFor({ SAIP_TRACKIO_URL: 'http://trackio:7860', SAIP_TRACKIO_WRITE_TOKEN: 'tok' }, 'train-x', {
      use_trackio: true, trackio_run_name: 'my-experiment',
    })
    expect(out.trackio_run_name).toBe('my-experiment')
  })
})

describe('workerEnvFlags — TRACKIO_SERVER_URL forwarded by name', () => {
  it('absent without the deployment URL, present with it (like HF_TOKEN, never in argv values)', () => {
    vi.stubEnv('SAIP_TRACKIO_URL', '')
    expect(workerEnvFlags()).not.toContain('TRACKIO_SERVER_URL')
    vi.stubEnv('SAIP_TRACKIO_URL', 'http://trackio:7860')
    vi.stubEnv('SAIP_TRACKIO_WRITE_TOKEN', 'tok')
    const flags = workerEnvFlags()
    expect(flags).toContain('TRACKIO_WRITE_TOKEN')
    const i = flags.indexOf('-e')
    expect(flags).toContain('TRACKIO_SERVER_URL')
    // by name: the flag list carries the NAME, the value rides the client process env
    expect(flags[flags.indexOf('TRACKIO_SERVER_URL') - 1]).toBe('-e')
    expect(flags.join(' ')).not.toContain('http://trackio:7860')
    void i
  })
})
