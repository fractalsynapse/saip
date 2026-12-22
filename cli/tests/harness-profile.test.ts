/**
 * §D's harness profile must actually select the gateway, not merely declare it (#255).
 *
 * Two defects this pins, both found by running the container against a live gateway rather than reading
 * the profile:
 *
 * 1. **Declared but never selected.** `dsh --profile saip headless "<task>"` produced no output, wrote no
 *    session and sent no request. The default profile at least failed loudly
 *    (`llm-deepseek: no API key for provider route "deepseek"`), which is what proved the cause: the patch
 *    named the `saip` provider but nothing told the harness to *use* it. Adding `defaultModel: coding`
 *    changed the outcome behaviourally — the gateway then received a chat request and vLLM answered 200 —
 *    which is the only kind of proof available, since the package types this plugin's config as
 *    free-form (`unknownConfig` in `dsh --profile saip --dump-config-schema`), so no schema field
 *    guarantees the key name.
 *
 * 2. **A stale volume silently outranks a rebuilt image.** The compose file mounts the named volume
 *    `saip-dsh-home` at `/root/.dsh`, and Docker seeds a named volume from the image only when the volume
 *    is *first created*. So a rebuilt image with a fixed profile ran the old one, and the container looked
 *    healthy. The profile now lives at `/opt/saip/profile` (outside the volume) and `saip-dsh-boot.sh`
 *    syncs it into place on every start; sessions and archives stay volume-owned, because configuration is
 *    not user data.
 *
 * These checks are skipped when the harness image is absent, matching the CLI suite's `built` gate rather
 * than failing a source-only checkout. They never *run* a model — reaching a live gateway is #255's demo,
 * which needs hardware and is honest about that. What is testable here is the wiring, which is what broke.
 */
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const harnessDir = join(here, '..', '..', 'harness')
const patchPath = join(harnessDir, 'profile', 'cordis.patch.yml')
const bootPath = join(harnessDir, 'saip-dsh-boot.sh')
const composePath = join(harnessDir, 'docker-compose.yml')
const dockerfile = join(harnessDir, 'Dockerfile')
const imageExists = spawnSync('docker', ['image', 'inspect', 'saip-dsh:0.2.2-rc.5'], { encoding: 'utf8' }).status === 0

const docker = (args: string[], timeoutMs = 60_000) =>
  spawnSync('docker', args, { encoding: 'utf8', timeout: timeoutMs })

describe('the harness profile selects the gateway it declares (#255)', () => {
  it('selects the provider through agent-default-model, not merely by declaring one', () => {
    // `defaultModel` under `llm-pi-ai` was my first guess and is inert: the base bundle
    // (examples/dsh packages/bundle/base/cordis.patch.yml) configures a separate plugin,
    // `agent-default-model`, with `{ provider, model }`, and that is what an Agent starts from.
    const y = readFileSync(patchPath, 'utf8')
    expect(y).toMatch(/- id: agent-default-model/)
    expect(y).toMatch(/provider: saip/)
    expect(y).toMatch(/model: engineer/)
    // The model named must be one the gateway reports, or selection resolves to a phantom adapter.
    expect(y).toMatch(/- id: engineer/)
  })

  it('declares a context window, or the harness over-requests and vLLM rejects the call', () => {
    // Measured, not theorised: without these fields the harness asked for max_tokens=128000 against the
    // 3080 profile's max_model_len=65536 and the engine answered 502 three hops from the missing number.
    const y = readFileSync(patchPath, 'utf8')
    for (const need of ['contextWindow: 65536', 'maxTokens: 8192']) {
      expect(y, `the profile omits ${need}`).toContain(need)
    }
  })

  it('declares only the engineer profile and still resolves its list from gateway adapters', () => {
    const y = readFileSync(patchPath, 'utf8')
    expect(y).toContain('- id: engineer')
    for (const retired of ['coding', 'general', 'ml-engineer', 'preference', 'default-agent']) {
      expect(y, `retired adapter ${retired} is still declared as a model`).not.toMatch(
        new RegExp(`^\\s*-\\s+id:\\s+${retired}\\s*$`, 'm'),
      )
    }
    // A credential value must never be committed; only the env var name is allowed.
    expect(y).not.toMatch(/apiKey:\s*\S/)
    expect(y).toMatch(/apiKeyEnv:\s*SAIP_GATEWAY_TOKEN/)
  })

  it('the boot sync exists and is not a no-op', () => {
    const sh = readFileSync(bootPath, 'utf8')
    expect(sh).toContain('/opt/saip/profile')
    expect(sh).toContain('/root/.dsh/profiles/saip')
    expect(sh).toContain('exec "$@"')
    // It must not wipe the volume: only the profile directory is copied.
    expect(sh).not.toMatch(/rm\s+-rf\s+\/root\/\.dsh\b/)
    expect(sh).not.toMatch(/rm\s+-rf\s+"?\$DST\/\.\./)
  })

  it('the image bakes the profile OUTSIDE the volume mount point', () => {
    const d = readFileSync(dockerfile, 'utf8')
    expect(d).toContain('COPY profile/cordis.patch.yml /opt/saip/profile/cordis.patch.yml')
    // An image-time COPY into the volume target is the bug: first-create seeding freezes it.
    expect(d).not.toMatch(/COPY\s+profile\/cordis\.patch\.yml\s+\/root\/\.dsh/)
    expect(d).toContain('ENTRYPOINT ["/usr/local/bin/saip-dsh-boot.sh"]')
  })

  it('the build check fails if selection or the headless bundle is ever dropped', () => {
    const docker = readFileSync(dockerfile, 'utf8')
    expect(docker).toContain('"agent-default-model"')
    expect(docker).toContain('"provider: saip"')
    expect(docker).toContain('"dsh-headless"')
    // And the profile's own bundle list must carry it: the CLI's `headless` subcommand exists in the
    // binary regardless, so a missing bundle is silent, not a usage error.
    expect(docker).toContain('"@deepseek-ai/dsh-headless"')
  })
})

describe.skipIf(!imageExists)('a rebuilt image reaches a container with a stale volume (#255)', () => {
  // Docker volume creation plus two container starts cannot fit vitest's 5s default; without this the
  // test reports a timeout that looks like a product failure. Same reasoning as the `built` gate: the
  // check is real, the environment is slow.
  it('heals the profile the volume froze', { timeout: 120_000 }, () => {
    // Reproduce the exact condition that hid the bug: a profile file in the volume that disagrees with
    // the image, then start a container and require the image's version to win.
    // A THROWAWAY volume, never `saip-dsh-home`. Writing a placeholder into the operator's real volume
    // mutates live harness state and made this test order-dependent: it passed alone and failed under
    // parallel load, because it and the running container contend for the same volume.
    const vol = `saip-harness-check-${Date.now().toString(36)}`
    docker(['volume', 'create', vol])
    const probe = docker(['run', '--rm', '-v', `${vol}:/root/.dsh`, '--entrypoint', 'sh', 'saip-dsh:0.2.2-rc.5',
      '-c', 'mkdir -p /root/.dsh/profiles/saip && echo "provider: stale-placeholder" > /root/.dsh/profiles/saip/cordis.patch.yml; true'])
    void probe

    const name = `${vol}-c`
    const up = docker(['run', '-d', '--name', name, '-v', `${vol}:/root/.dsh`, 'saip-dsh:0.2.2-rc.5', 'sleep', '30'])
    expect(up.status, up.stderr).toBe(0)
    try {
      // Give the entrypoint a moment, then read what the running harness actually sees.
      spawnSync('sleep', ['6'])
      const seen = docker(['exec', name, 'grep', '-c', 'provider: saip', '/root/.dsh/profiles/saip/cordis.patch.yml'])
      expect(seen.stdout.trim(), `the container is running a stale profile: ${seen.stdout}${seen.stderr}`)
        .not.toBe('0')
      // Sessions must be untouched by the sync — the volume still owns experience data.
      const keep = docker(['exec', name, 'sh', '-c', 'test -d /root/.dsh && echo DIR_OK'])
      expect(keep.stdout).toContain('DIR_OK')
    } finally {
      docker(['rm', '-f', name])
      docker(['volume', 'rm', vol])
    }
  })
})
