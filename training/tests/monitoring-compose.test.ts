/** Phase 0 (#581): every launch path opts into Prometheus and its TSDB persists. */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..', '..')
const read = (path: string): string => readFileSync(join(root, path), 'utf8')

describe('monitoring launch-path activation (#581)', () => {
  it('sets SAIP_MONITORING_PROVIDER=prometheus in every training/inference compose path', () => {
    for (const file of [
      'training/docker-compose.yml',
      'training/docker-compose.dev.yml',
      'inference/docker-compose.yml',
      'inference/docker-compose.dev.yml',
    ]) {
      expect(read(file), `${file} must enable the Prometheus provider`).toMatch(/SAIP_MONITORING_PROVIDER[=:]\s*prometheus/)
    }
  })

  it('documents the Prometheus provider in the env template', () => {
    expect(read('.env.example')).toMatch(/^SAIP_MONITORING_PROVIDER=prometheus$/m)
  })

  it('persists the Prometheus TSDB and keeps a retention window', () => {
    const dev = read('training/docker-compose.dev.yml')
    expect(dev, 'Prometheus TSDB must be a named volume').toMatch(/prometheus-data:\/prometheus/)
    expect(dev, 'the volume must be declared').toMatch(/^  prometheus-data:/m)
    expect(dev, 'Prometheus must retain history beyond container lifetime').toMatch(/storage\.tsdb\.retention\.time/)
  })

  it('scrapes and health-checks training, inference, vllm-engine and docling', () => {
    const dev = read('training/docker-compose.dev.yml')
    for (const job of ['saip-training', 'saip-inference', 'vllm-engine', 'docling']) {
      expect(dev, `missing scrape job ${job}`).toContain(`job_name: ${job}`)
    }
    expect(dev, 'training-api healthcheck is needed for scrape readiness').toMatch(/health:\/\/127\.0\.0\.1:8001|\/health/)
    expect(dev, 'Prometheus healthcheck').toContain('/-/healthy')
  })
})
