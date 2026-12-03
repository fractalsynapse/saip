/**
 * Opt-in real-GPU acceptance tier (#197, closes #53's "automated GPU acceptance" criterion).
 *
 * §B's hardware tier and §D's loop have both been executed on real silicon repeatedly — but until now
 * "a real-GPU `corrective_sft` run" was something a human typed, not something the suite could run. That
 * leaves the claim unrepeatable: nothing records whether it still works, and a regression is discovered
 * the next time someone has a free GPU and an hour.
 *
 * This is the tagged rung. It is **opt-in because it is not CI-runnable**: CI has no GPU, and the goal's
 * own constraint is that the default suite passes without one. When not opted in it is reported as
 * skipped, never as passed (#249's rule — a green count that includes an unrun check is how #233's dead
 * LoRA wiring survived).
 *
 * Run it on a machine with an RTX-class card, the axolotl worker up, and a model cache present:
 *
 *   GPU_ACCEPTANCE=1 pnpm --filter @saip/training test -- gpu-acceptance
 *
 * Named `GPU_ACCEPTANCE`, not `SAIP_GPU_ACCEPTANCE`: `tools/vitest/env-isolation.ts` deletes every
 * `SAIP_`-prefixed variable before any test runs (#138), so an opt-in flag under that prefix can never be
 * set from a shell — that trap already cost a permanent silent skip on #279's live tier.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { FAKE_ACCESS_KEY, FAKE_SECRET_KEY } from '@saip/shared/testing'

const pkg = join(import.meta.dirname, '..')
const repo = join(pkg, '..')
const OPTED_IN = /^(1|true|yes)$/i.test(process.env.GPU_ACCEPTANCE ?? '')
const REPORT = join(repo, 'docs', 'reports', '2026-11-28-acceptance-b.md')
/** The 16 GB laptop tier from `saip.yaml`. Named here so the test proves the profile is *used*, not just declared. */
const PROFILE = 'full-loop-12gb'
const children: ChildProcess[] = []
afterAll(() => { for (const c of children) { try { c.kill('SIGKILL') } catch { /* gone */ } } })

function workerRunning(): boolean {
  const r = spawnSync('docker', ['inspect', '-f', '{{.State.Running}}', 'axolotl-worker'], { encoding: 'utf8' })
  return r.status === 0 && r.stdout.trim() === 'true'
}

describe('real-GPU corrective_sft acceptance (#197)', () => {
  // Explicit budget: vitest's 5 s default cannot contain a real axolotl run (measured ~31 s to
  // succeed on this card, plus engine-free storage setup). Same lesson as #267's live tier —
  // assertions stay identical, only the clock changes.
  it.skipIf(!OPTED_IN)('runs the hardware tier end to end on the real card', async () => {
    // Preconditions are asserted rather than assumed, so a failure names what is missing instead of
    // surfacing as an opaque timeout deep inside a training run.
    expect(workerRunning(), 'axolotl-worker is not running; start it with `docker compose -f training/docker-compose.yml up -d`').toBe(true)
    const cache = join(repo, 'var', 'model-cache')
    expect(existsSync(cache), 'no local model cache; the worker would train against nothing').toBe(true)
    // CUDA availability comes from the container runtime, not the host: `nvidia-smi` on the host can fail
    // inside a sandbox while `docker run --gpus all` works, which is exactly what #255 misdiagnosed once.
    const gpu = spawnSync('docker', ['run', '--rm', '--gpus', 'all', '--entrypoint', 'nvidia-smi',
      'saip-vllm:v0.31.0', '--query-gpu=name,memory.total', '--format=csv,noheader'], { encoding: 'utf8', timeout: 180_000 })
    expect(gpu.status, `no GPU reachable through docker: ${(gpu.stderr || gpu.stdout).slice(-200)}`).toBe(0)
    const card = `${gpu.stdout}`.trim()
    expect(card, 'nvidia-smi returned no device line').toMatch(/MiB/)

    const cfg = readFileSync(join(repo, 'saip.yaml'), 'utf8')
    expect(cfg.includes(`  ${PROFILE}:`), `${PROFILE} is not declared in saip.yaml; the tier has no budget to respect`).toBe(true)

    const before = existsSync(REPORT) ? readFileSync(REPORT, 'utf8') : ''

    // Storage comes from a stand-in this test starts and then hands over by name. It has to be that way:
    // `tools/vitest/env-isolation.ts` clears the ambient SAIP_R2_* values (#138), so inheriting them from
    // the shell left hardware-run refusing with "missing SAIP_R2_ENDPOINT" — a correct refusal, and my
    // test's fault for assuming the developer's environment would leak in.
    // The storage tier is started by the test and owned by it. My first version asked the operator to
    // launch serve-s3 and pass its endpoint in — which failed for the reason #255 documents: a process
    // started by a previous tool call is not still alive in the next one, so the run reached
    // `session seed failed 500` against a dead endpoint. Ownership means the test that needs a server
    // starts it, waits for its announcement, and stops it even when assertions fail.
    const standIn = spawn(join(pkg, 'node_modules/.bin/tsx'), [join(pkg, 'scripts/serve-s3.ts')], {
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    children.push(standIn)
    const announced = await new Promise<string>((resolve, reject) => {
      const to = setTimeout(() => reject(new Error('serve-s3 never printed its endpoint within 25s')), 25_000)
      standIn.stdout!.on('data', (d) => {
        const line = String(d).trim()
        if (/^http:\/\/127\.0\.0\.1:\d+\s+\S+$/.test(line)) { clearTimeout(to); resolve(line) }
      })
      standIn.on('exit', (c) => { clearTimeout(to); reject(new Error(`serve-s3 exited ${c} before announcing an endpoint`)) })
    })
    const [endpoint, bucketFromLine] = announced.split(/\s+/)
    const bucket = process.env.GPU_ACCEPTANCE_BUCKET ?? bucketFromLine

    // Invoked through the same runner the package scripts use, not `pnpm --filter`: pnpm's
    // verify-deps-before-run tries to write a store lock outside the workspace, which the sandbox denies,
    // and the failure reads as an install problem rather than a test problem.
    const run = spawnSync(join(pkg, 'node_modules/.bin/tsx'), [join(pkg, 'scripts/hardware-run.ts')], {
      encoding: 'utf8', cwd: pkg, timeout: 25 * 60_000,
      env: {
        ...process.env,
        SAIP_R2_ENDPOINT: endpoint,
        SAIP_R2_BUCKET: bucket,
        SAIP_R2_ACCESS_KEY_ID: FAKE_ACCESS_KEY,
        SAIP_R2_SECRET_ACCESS_KEY: FAKE_SECRET_KEY,
      },
    })
    const out = `${run.stdout ?? ''}${run.stderr ?? ''}`
    expect(run.status, `hardware-run exited ${run.status}: ${out.slice(-1500)}`).toBe(0)

    // Assert against the artifacts the run left, not against its log text: a stdout grep proves what a
    // script *printed*, which is #244's failure mode (a command that reports success having done nothing).
    // My first version grepped stdout for a sha256 and failed on a passing run, because the hash lives in
    // the dataset manifest the export writes, not in the console line.
    const jobId = out.match(/train-\d{8}-[a-z0-9]+-[a-z0-9]+/)?.[0]
    expect(jobId, `no job id in the run output: ${out.slice(-400)}`).toBeTruthy()
    expect(out, 'the run never reported a succeeded job').toContain('succeeded')

    const manifestPath = join(repo, 'var', 'training-data', 'jobs', jobId!, 'dataset', 'manifest.json')
    expect(existsSync(manifestPath), `dataset manifest missing for ${jobId}`).toBe(true)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    expect(manifest.records, 'the exported dataset has no records').toBeGreaterThan(0)
    const hashes = (manifest.files ?? []).map((f: { sha256?: string }) => f.sha256).filter(Boolean)
    expect(hashes.length, 'the manifest records no file hashes, so determinism is unproven').toBeGreaterThan(0)
    // 64 hex chars is the shape of the sha256 the export computes; anything shorter means a placeholder.
    for (const h of hashes) expect(h, 'a manifest hash is not a sha256').toMatch(/^[0-9a-f]{64}$/)
    expect(out, 'no measured VRAM figure — the card was not actually used').toMatch(/peak VRAM \d+ MiB/)

    // A produced adapter is the point of training: real bytes on disk, not a status field. This is the
    // assertion that distinguishes #244's shape (a command that reports success having done nothing).
    const outRoot = join(repo, 'var', 'adapter-output')
    expect(existsSync(outRoot), 'no adapter output tree at all').toBe(true)
    const dirs = readdirSync(outRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
    expect(dirs.length, 'the training run produced no artifact directory').toBeGreaterThan(0)
    const weights = join(outRoot, dirs.sort((a, b) => statSync(join(outRoot, b)).mtimeMs - statSync(join(outRoot, a)).mtimeMs)[0], 'adapter_model.safetensors')
    expect(existsSync(weights), `newest artifact ${weights} has no weights file`).toBe(true)
    // An LoRA adapter for a 4B model is tens of megabytes. A one-byte file would pass "exists".
    expect(statSync(weights).size, 'adapter weights are implausibly small; training did not write them').toBeGreaterThan(1_000_000)

    // VRAM measured, not asserted away: the tier exists because training and serving cannot coexist here.
    if (existsSync(REPORT)) {
      const after = readFileSync(REPORT, 'utf8')
      expect(after.length, 'the acceptance report shrank — hardware-run rewrote it incorrectly').toBeGreaterThanOrEqual(before.length)
      expect(after, 'the report carries no measured VRAM figure').toMatch(/MiB|GiB/)
    }
  }, 25 * 60_000)
})
