/**
 * The optional Docling V2 sidecar must stay isolated from the serving stack and be visibly pinned.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const compose = parse(readFileSync(join(repoRoot, 'inference/docker-compose.yml'), 'utf8')) as any
const gpuCompose = parse(readFileSync(join(repoRoot, 'inference/docker-compose.gpu.yml'), 'utf8')) as any
const gpuDockerfile = readFileSync(join(repoRoot, 'inference/Dockerfile.docling-gpu'), 'utf8')
const api = compose.services['inference-api']
const docling = compose.services.docling

describe('inference compose Docling V2 sidecar (#489)', () => {
  it('runs only under the docling profile and pins the verified CPU image', () => {
    expect(docling.profiles).toEqual(['docling'])
    expect(docling.image).toBe('quay.io/docling-project/docling-serve-cpu:v1.43.0')
    expect(docling.environment.DOCLING_SERVE_DEFAULT_VLM_PRESET).toBe('${SAIP_DOCLING_VLM_PRESET:-granite_docling_v2_500m}')
  })

  it('bounds CPU and memory and never reserves the serving GPU by default', () => {
    expect(docling.mem_limit).toBeTruthy()
    expect(docling.memswap_limit).toBeTruthy()
    expect(docling.cpus).toBeTruthy()
    expect(docling.environment.DOCLING_SERVE_ENG_LOC_NUM_WORKERS).toBe('${SAIP_DOCLING_LOCAL_WORKERS:-1}')
    expect(docling.environment.DOCLING_NUM_THREADS).toBe('${SAIP_DOCLING_NUM_THREADS:-4}')
    expect(docling.environment.DOCLING_SERVE_DEBUG_ERROR_DETAILS).toBe('${SAIP_DOCLING_DEBUG_ERROR_DETAILS:-false}')
    expect(docling.volumes).toEqual(expect.arrayContaining([
      'docling-granite-500m:/opt/app-root/src/.cache/docling/models/ibm-granite--granite-docling-v2-500m',
      'docling-granite-2b:/opt/app-root/src/.cache/docling/models/ibm-granite--granite-docling-v2-2b',
    ]))
    expect(docling.deploy?.resources?.reservations?.devices).toBeUndefined()
    expect(docling.devices).toBeUndefined()
    expect(docling.ports).toContain('${SAIP_DOCLING_PORT:-5001}:5001')
    expect(docling.healthcheck.test.join(' ')).toContain('http://127.0.0.1:5001/ready')
    expect(docling.volumes).toContain('docling-cache:/cache/huggingface')
    expect(compose.volumes['docling-cache']).toBeDefined()
  })

  it('exposes PDF parser selection and Docling URL to the gateway without forcing Docling', () => {
    expect(api.environment.SAIP_PDF_PARSER).toBe('${SAIP_PDF_PARSER:-auto}')
    expect(api.environment.SAIP_DOCLING_BASE_URL).toBe('${SAIP_DOCLING_BASE_URL:-}')
    expect(api.environment.SAIP_DOCLING_VLM_PRESET).toBe('${SAIP_DOCLING_VLM_PRESET:-granite_docling_v2_500m}')
  })

  it('provides an opt-in GPU override with the same pinned Docling release', () => {
    expect(gpuCompose.services.docling.image).toBe('saip-docling-gpu:v1.43.0')
    expect(gpuCompose.services.docling.build.dockerfile).toBe('Dockerfile.docling-gpu')
    expect(gpuCompose.services.docling.environment.DOCLING_DEVICE).toBe('cuda')
    expect(gpuCompose.services.docling.gpus).toBe('all')
    expect(gpuDockerfile).toContain('FROM quay.io/docling-project/docling-serve-cu13:v1.43.0')
    expect(gpuDockerfile).toContain('microdnf install -y gcc gcc-c++')
    expect(gpuDockerfile).toContain('python3.14-devel')
  })
})
