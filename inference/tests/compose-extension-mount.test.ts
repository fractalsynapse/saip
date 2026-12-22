/**
 * The compose stack must make the configured extension root visible inside the gateway.
 *
 * `/app/saip.yaml` names `@saip/profile-engineer`; without the controlled root and the workspace
 * symlink target mounted, boot fails with `unknown_adapter_ref@users[0].adapters.inference`.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const compose = parse(readFileSync(join(repoRoot, 'inference/docker-compose.yml'), 'utf8')) as any
const service = compose.services['inference-api']

describe('inference compose extension root (#456)', () => {
  it('mounts the controlled extension root and the linked first-party package', () => {
    const volumes = service.volumes as string[]
    expect(volumes).toContain('../.saip/extensions:/app/.saip/extensions:ro')
    expect(volumes).toContain('../profile-engineer:/app/profile-engineer:ro')
    expect(volumes).toContain('../knowledge-parsers:/app/knowledge-parsers:ro')
    expect(service.environment.SAIP_EXTENSIONS_DIR).toBe('/app/.saip/extensions')
  })

  it('builds the workspace @saip/extensions package into the image the gateway imports', () => {
    const dockerfile = readFileSync(join(repoRoot, 'inference/Dockerfile'), 'utf8')
    expect(dockerfile).toMatch(/COPY extensions\/package\.json/)
    expect(dockerfile).toMatch(/COPY extensions\/src/)
    expect(dockerfile).toContain('pnpm --filter @saip/extensions build')
  })
})

describe('inference image runtime dependencies (#487)', () => {
  it('installs git so git-backed knowledge collections can clone inside the gateway', () => {
    const dockerfile = readFileSync(join(repoRoot, 'inference/Dockerfile'), 'utf8')
    expect(dockerfile).toMatch(/apt-get install[^\n]*\bgit\b/)
  })
})
