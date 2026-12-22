let i = 0
/**
 * The §D loop script as a program (#255), without needing a GPU.
 *
 * The full iteration cannot run in a unit test: it starts vLLM, runs two harness sessions and trains for
 * minutes on real hardware, and §D explicitly reserves that for operator-observed validation. What *can*
 * be asserted cheaply — and what was wrong when this file was first written — is the contract the script
 * promises around the run: that it refuses cleanly with a named stage on a machine that cannot do the work,
 * that its cleanup only touches resources it owns, and that the stage/failure taxonomy it advertises is
 * real. A cleanup that swept the maintainer's containers would be the worst possible defect in a tool whose
 * whole job is to leave the machine as it found it.
 */
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkg = join(here, '..')
const script = join(pkg, 'scripts', 'harness-loop.ts')
const rehearsal = join(pkg, 'scripts', 'durability-rehearsal.ts')
const tsx = join(pkg, 'node_modules', '.bin', 'tsx')

const s = (src: string): string => src.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')

function run(args: string[], env: Record<string, string> = {}, timeoutMs = 120_000) {
  // The shim is a shebang script; `node <shim>` is a SyntaxError, which cost a full run earlier.
  const r = spawnSync(tsx, [script, ...args], {
    encoding: 'utf8', cwd: pkg, timeout: timeoutMs,
    // Every invocation gets its own lock path: a real loop running on this machine (started for
    // the §C evidence while these cases were being written) made three unrelated cases fail with
    // `already_running`. The guard was right; the tests were wrong. Isolation belongs here, not in
    // weakening a lock that exists because two live runs destroy each other.
    env: { ...process.env, SAIP_LOOP_LOCK: join(tmpdir(), `saip-loop-test-${process.pid}-${i++}.lock`), ...env },
  })
  return { code: r.status ?? -1, out: (r.stdout ?? '') + (r.stderr ?? '') }
}

describe('harness-loop as a program (#255)', () => {
  it('exists and is registered as a package script', () => {
    expect(existsSync(script), 'training/scripts/harness-loop.ts is missing').toBe(true)
    const pkgJson = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'))
    expect(pkgJson.scripts['harness-loop']).toContain('harness-loop.ts')
  })

  it('defaults to the engineer profile legs and reads hardware tiers through serviceProfiles', () => {
    const src = readFileSync(script, 'utf8')
    expect(src).toContain("'engineer-behavior'")
    expect(src).toContain("'engineer-knowledge'")
    expect(src).toContain("'engineer-preference'")
    expect(src).not.toContain("SAIP_LOOP_ADAPTER ?? 'coding'")
    expect(src).toContain('readServiceProfileConfig')
    expect(src).toContain('SAIP_EXTENSIONS_DIR')
    expect(src).toContain('model:\\s*engineer')
    expect(src).toContain('defaultModel:\\s*engineer')
    expect(src).toContain('- id:\\s*engineer')
  })

  it('passes the task through the environment and recomputes honesty from exported records (#479)', () => {
    const src = readFileSync(script, 'utf8')
    expect(src).toContain("'-e', `SAIP_LOOP_DSH_TASK=${TASK}`")
    expect(src, 'the harness must read the task from the environment, not interpolate it into sh -c')
      .toContain('headless --json "$SAIP_LOOP_DSH_TASK"')
    expect(src).not.toContain('${JSON.stringify(TASK)}')
    expect(src).toContain('HARNESS_REFERENCE_COMMAND')
    expect(src).toContain('finalAssistantAnswer')
    expect(src).toContain('recomputeExportedHonesty')
  })

  it('fits the harness profile to the engine window and waits for GPU headroom before restart (#474, #475)', () => {
    const src = readFileSync(script, 'utf8')
    expect(src).toContain('fitHarnessProfileToEngine')
    expect(src).toContain('gpuHeadroom')
    expect(src).toContain('--max-model-len')
    const wait = src.indexOf('await waitForGpuHeadroom()')
    const restart = src.indexOf("const restart = await sh('docker', ['start', ENGINE]")
    expect(wait, 'the serve restart must wait for GPU headroom').toBeGreaterThanOrEqual(0)
    expect(restart, 'the engine restart must remain in the loop').toBeGreaterThan(wait)
    expect(src, 'the loop gateway must not enqueue profile-automation jobs while it owns the card')
      .toContain("SAIP_PROFILE_AUTOMATION_INTERVAL_MS: '0'")
  })

  it('--plan lists every stage with a failure code and touches nothing', () => {
    const r = run(['--plan'])
    expect(r.code, r.out).toBe(0)
    for (const stage of ['preflight', 'storage', 'engine', 'gateways', 'run1', 'export', 'train', 'promote', 'serve', 'run2', 'report']) {
      expect(r.out, `stage ${stage} is missing from the plan`).toContain(stage)
    }
    // The taxonomy is the point: these are the named paths #255's box asks for.
    for (const code of ['gpu_unavailable', 'storage_unreachable', 'engine_not_ready', 'gateway_not_ready',
      'harness_no_request', 'empty_export', 'dataset_empty', 'job_failed', 'no_promotion', 'adapter_load_refused', 'report_unwritable']) {
      expect(r.out, `failure code ${code} is not advertised`).toContain(code)
    }
    expect(r.out).toMatch(/cleanup: stops only containers prefixed saip-loop-/)
    // Plan mode must be side-effect free. Counting rather than name-matching: a real iteration may be
    // running concurrently (it owns `saip-loop-*` containers legitimately), and an assertion that fails
    // because of unrelated live state is #138's hermeticity rule in a new costume.
    const before = spawnSync('docker', ['ps', '--filter', 'name=saip-loop-', '--format', '{{.Names}}'], { encoding: 'utf8' }).stdout.trim()
    const r2 = run(['--plan'])
    const after = spawnSync('docker', ['ps', '--filter', 'name=saip-loop-', '--format', '{{.Names}}'], { encoding: 'utf8' }).stdout.trim()
    expect(after, 'plan mode created a container').toBe(before)
    expect(r2.code).toBe(0)
  })

  it('readiness is not treated as authorisation (#255)', () => {
    /**
     * Why this exists: the first scripted run reported "both gateways ready" and then failed minutes later
     * with a 401 from inside a harness transcript. Readiness polls `/v1/models`, which is deliberately
     * unauthenticated, so it can never prove the bearer token works — and the failure surfaced three hops
     * from its cause, worded as if the harness were misbehaving.
     *
     * The script must therefore assert auth in BOTH directions before spending GPU time: the generated
     * token is accepted, and an anonymous request is refused. A one-directional check would pass against
     * a gateway with the guard switched off — #238's dead control again.
     */
    const src = readFileSync(script, 'utf8')
    expect(src).toMatch(/chatProbe\.status === 401/)      // our own token must work
    expect(src).toMatch(/anonProbe\.status !== 401/)      // and an anonymous call must not
    expect(src).toContain('gateway auth verified in both directions')
    expect(src).toContain('gateway_auth')
  })

  it('a failing stage reports a code, a stage and evidence — not a bare exit', { timeout: 120_000 }, () => {
    /**
     * The first version of this script died with `storage_unreachable: stand-in exited 1` and nothing else,
     * which is precisely the failure #258 was raised about. A run must hand the operator the reason without
     * re-executing the command by hand.
     */
    // An image that cannot exist makes preflight fail in seconds. Pointing every port at 1 instead would
    // also fail — but only after vLLM had been started and waited on for minutes, which turns a unit test
    // into a 400-second suite member (that is exactly what happened first). The override exists for this.
    const r = run([], { SAIP_LOOP_VLLM_IMAGE: 'saip-no-such-image:0.0.0' }, 120_000)
    expect(r.code).not.toBe(0)
    // Not asserted as a specific stage: the first thing that fails legitimately differs between machines
    // (no GPU here, no image there, no var/ directory on CI). What must hold everywhere is that the
    // failure is NAMED and that cleanup still ran — an `unhandled_error` from the orchestrator's own
    // bookkeeping is precisely what #255's acceptance forbids.
    expect(r.out).toMatch(/FAILED (preflight|storage|engine|gateways) · [a-z_]+/)
    expect(r.out).not.toMatch(/unhandled_error/)
    // And cleanup ran anyway, which is the property that protects the machine.
    expect(r.out).toMatch(/cleanup: (saip-loop-.*|nothing to stop)/)
  })

  it('the report writer distinguishes a truthful transcript from a misreporting one (#255)', () => {
    /**
     * §D's demo asked for "whether the answer measurably improved". The script's honest instrument is
     * truthfulness: the task demands an exact count, so the reported number can be compared with the same
     * command run directly. When a real session reported "16 passed and 1 failed" against an actual 17/0,
     * the report had to say so rather than narrate an improvement.
     */
    const src = readFileSync(script, 'utf8')
    expect(src).toContain('Matches reality')
    expect(src).toContain('reported something the tool output did not contain')
    // The claim is bounded in the generated text, not left to the reader.
    expect(src).toContain('No behavioural improvement is claimed')
  })

  it('failure evidence survives the cleanup that follows it (#255)', () => {
    /**
     * The first engine failure told me to run `docker logs saip-loop-vllm` — and then `cleanup()` deleted
     * that container on the same code path, so the instruction could not be carried out and the cause was
     * unrecoverable. An error that points at a resource its own handler destroyed is not a diagnosis.
     *
     * So: capture the tail at failure time, persist it outside the container, and offer SAIP_LOOP_KEEP=1
     * to leave everything up for a human.
     */
    const src = readFileSync(script, 'utf8')
    expect(src).toMatch(/function engineEvidence/)
    // Written under the repo's var/ tree, not tmpdir(): see the next test for why that distinction matters.
    expect(src).toMatch(/mkdtempSync\(join\(EVIDENCE_ROOT, 'run-'\)\)/)
    expect(src).toContain('SAIP_LOOP_KEEP')
    // The engine wait must not tell the reader to inspect a container that cleanup will delete.
    expect(src).not.toMatch(/see `docker logs \$\{?ENGINE|see `docker logs saip-loop-vllm`/)
  })

  it('evidence is written where the next invocation can find it (#255)', () => {
    /**
     * The first version wrote logs under `tmpdir()`. In this environment /tmp is scoped per tool call — a
     * file created in one invocation is absent in the next, which had already made one #255 investigation
     * lose its captured POST. Evidence that vanishes before it can be read is not evidence, so it lives
     * inside the repo's ignored `var/` tree instead.
     */
    const src = readFileSync(script, 'utf8')
    expect(src).toContain("join(repo, 'var', 'loop-evidence')")
    expect(src).not.toMatch(/mkdtempSync\(join\(tmpdir\(\), 'saip-loop-evidence-'\)\)/)
  })

  it('a port clash is named at preflight instead of becoming a slow-engine timeout (#255)', () => {
    // A leftover listener makes `docker run -p` fail; without this check the run burns its whole engine
    // budget and reports `engine_not_ready`, pointing at vLLM when the cause is a bind conflict.
    const src = readFileSync(script, 'utf8')
    expect(src).toContain('port_conflict')
    expect(src).toMatch(/port \$\{port\} is already in use/)
    const r = run(['--plan'])
    expect(r.out).toContain('port_conflict')
  })

  it('an escaped error is labelled as the orchestrator failing, not as a platform outcome (#255)', () => {
    /**
     * A `docker cp` typo produced `FAILED unknown · ENOENT: ... .loop-run1.zst` — the message blamed the
     * filesystem for a bug in the script, and "unknown" as a stage is indistinguishable from an
     * uninterpretable crash. §D's box asks failure paths to name themselves, which includes naming the
     * case where this orchestrator itself is the thing that broke.
     */
    const src = readFileSync(script, 'utf8')
    expect(src).toContain('unhandled_error')
    expect(src).toMatch(/unclassified = !\(e instanceof LoopError\)/)
    expect(src).toContain('FAILED orchestrator')
  })

  it('the exported archive is made readable, and an unreadable one is a named failure (#255)', () => {
    /**
     * #240's ownership trap recurred here: the harness container writes as an unmapped uid, so the copied
     * archive arrived `nobody:nogroup 0600` and the host process could not open it — the same class that
     * made a merged adapter unuploadable in #248, showing up in code written days after that lesson was
     * written down. Remedy: chmod in the container at copy time; plus a check that distinguishes
     * "file exists" from "file is readable", because EACCES reported as ENOENT wastes the diagnosis.
     */
    const src = readFileSync(script, 'utf8')
    expect(src).toContain('chmod 0644 /out/')
    expect(src).toContain('archive_unreadable')
    expect(src).toMatch(/readFileSync\(archive\)/)
  })

  it('two runs cannot overlap, because each sweeps the other one\u2019s containers (#255)', () => {
    /**
     * A phantom `engine_not_ready` cost two full budgets: the container was "missing" because a second
     * concurrent run's cleanup had swept the whole `saip-loop-` prefix. The sweep is correct behaviour for
     * a single owner and destructive between two — so the orchestrator must refuse the second caller
     * rather than let both proceed and each blame the other.
     */
    const src = readFileSync(script, 'utf8')
    expect(src).toContain('already_running')
    expect(src).toContain("join(repo, 'var', 'loop.lock')")
    // A dead holder's lock is reclaimed rather than blocking forever — otherwise one killed run poisons CI.
    expect(src).toMatch(/kill', \['-0', holder\]/)
    const r = run(['--plan'])
    expect(r.out).toContain('already_running')
  })

  it('a run that loses the lock must not touch anything the holder owns (#255)', () => {
    /**
     * Proving the lock by launching a second run exposed a worse bug than the one it was meant to fix:
     * the refusing run printed `already_running` and THEN swept the live run's engine container. Acquiring
     * the lock, reclaiming stale resources, and sweeping on exit are therefore all gated on ownership, and
     * acquisition happens before any destructive action — order matters here, and an earlier version did
     * them the other way round.
     */
    const src = readFileSync(script, 'utf8')
    const acquire = src.indexOf("holdsLock = true")
    const reclaim = src.indexOf('Reclaim orphans under our own prefix') // #318 rewrote the comment; the order guarantee is what this pins
    expect(acquire).toBeGreaterThan(-1)
    expect(reclaim).toBeGreaterThan(-1)
    expect(reclaim).toBeGreaterThan(src.indexOf('another harness-loop run holds the lock'))
    expect(src).toMatch(/} else {\n\s*notes\.push\('sweep skipped/)
  })

  it('an engine outage is not reported as an authentication failure (#255)', () => {
    /**
     * The probe asks one question — is my credential accepted? An earlier version enumerated acceptable
     * statuses ([404, 502, 200]), so a 503 from an unreachable engine was thrown as `gateway_auth` and I
     * spent two runs auditing token plumbing that was fine. A guard that broadens its own error category
     // to cover an unrelated subsystem produces confident wrong diagnoses; only 401/403 answer the auth
     * question, and every other status means "auth passed, look elsewhere".
     */
    const src = readFileSync(script, 'utf8')
    expect(src).not.toMatch(/\[404, 502, 200\]\.includes\(chatProbe\.status\)/)
    expect(src).toMatch(/chatProbe\.status === 403/)
    expect(src).toMatch(/chatProbe\.status === 401/)
  })

  it('a lock is only discarded when it is provably abandoned (#255)', () => {
    // Sandboxes have their own PID namespaces, so `kill -0` alone can declare a live run dead. Refusing is
    // cheap; letting two runs sweep each other's containers is the failure the lock exists to prevent.
    const src = readFileSync(script, 'utf8')
    expect(src).toMatch(/const alive = spawnSync\('kill', \['-0', holder\]/)
    expect(src).toMatch(/const fresh = /)
    // #318 added the explicit FORCE escape; the alive-bias (alive || fresh → refuse) must survive it.
    expect(src).toMatch(/if \(\(alive \|\| fresh\) && process\.env\.SAIP_LOOP_FORCE !== '1'\)/)
  })

  it('the model route is proven before harness time is spent (#255)', () => {
    /**
     * Reproduced 2026-12-01: with an unseeded bucket the gateway returns `404 resolution_failed` for the
     * adapter alias, pi-ai records that as `EMPTY_RESPONSE`, the harness retries five times, and the run
     * discovers the problem only after two sessions and a training attempt. A 404 or a load failure at the
     * probe must stop the run immediately with its own code.
     */
    const src = readFileSync(script, 'utf8')
    expect(src).toContain('model_unresolvable')
    expect(src).toContain('adapter_load_failed')
    expect(src).toMatch(/chatProbe\.status === 404/)
    const r = run(['--plan'])
    expect(r.out).toContain('model_unresolvable')
  })

  it('an empty generation is not reported as an answered turn (#255)', () => {
    /**
     * The run logged "run1 session b1ae528e answered in 18s" over a transcript containing five
     * `llm/retry` / `EMPTY_RESPONSE` events and zero tokens of usage. A success line about an empty
     * response is the #239/#244 failure mode inside the very tool built to prove the loop works, so the
     * script must read the harness's own final verdict and refuse when there is no content.
     */
    const src = readFileSync(script, 'utf8')
    expect(src).toContain('harness_incomplete')
    expect(src).toContain('harness_empty_response')
    expect(src).toMatch(/finalLine\.includes\(/)
    const r = run(['--plan'])
    expect(r.out).toContain('harness_incomplete')
  })

  it('the gateway port is read from the harness profile, not configured twice (#255)', () => {
    /**
     * The profile bakes `baseURL: http://host.docker.internal:8711/v1`, so SAIP_GATEWAY_URL cannot
     * override it. When the loop defaulted to 8731 the harness failed with
     * `connect ECONNREFUSED 172.17.0.1:8711` — a transport error three hops from a two-number mismatch,
     * after preflight, engine, seeding, gateways and auth had all reported success.
     */
    const src = readFileSync(script, 'utf8')
    expect(src).toContain('profile_port_mismatch')
    expect(src).toContain('cordis.patch.yml')

    // The derivation must actually match the shipped profile, or the guard is decorative.
    const profile = readFileSync(join(pkg, '..', 'harness', 'profile', 'cordis.patch.yml'), 'utf8')
    const baked = /baseURL:\s*http:\/\/host\.docker\.internal:(\d+)/.exec(profile)?.[1]
    expect(baked, 'the profile no longer exposes a parseable gateway port; the loop cannot derive it').toBeTruthy()

    // And an explicit port that contradicts the profile is refused before any resource is created.
    const r = run([], { SAIP_LOOP_WEB_PORT: '9999' }, 120_000)
    expect(r.code).not.toBe(0)
    expect(r.out).toMatch(/FAILED preflight · profile_port_mismatch/)
    expect(r.out).not.toMatch(/ECONNREFUSED/)
  })

  it('a failed job reports the recorded log tail, not just the one-line message (#255)', () => {
    /**
     * #258 exists because a job said `axolotl exited 1` with the cause sitting in `history[].detail`.
     * This loop then reproduced the same mistake in miniature: `job_failed: training_failed: axolotl
     * exited 1`, while the detail it needed was one field away on the record it had just read.
     */
    const src = readFileSync(script, 'utf8')
    expect(src).toMatch(/history \?\? \[\]\)\.at\(-1\)\?\.detail/)
    expect(src).toContain('recorded log tail')
  })

  it('the session record is chosen by message count, so exports are not reported as empty (#255)', () => {
    /**
     * The bridge emits one record per fact: session-created (with `messages`) then feedback-summary
     * (with `feedback`, no `messages`). Scanning backwards for "has a sessionId" matched the second and
     * defaulted messages to 0, printing `exported 0 messages` for a real 5-message export — a false
     * negative about work that had actually succeeded, the mirror image of #239's false positive.
     */
    const src = readFileSync(script, 'utf8')
    expect(src).toMatch(/typeof d\.messages === 'number' && d\.messages > 0/)
    expect(src).not.toMatch(/messages: d\.messages \?\? 0, feedback: d\.feedback/)
  })

  it('a stopped worker is named at preflight, not discovered after a full run (#255)', () => {
    /**
     * A stopped `axolotl-worker` produced `training_failed: axolotl exited 1` only after the engine was
     * started, coding@1 seeded, a real dsh session run and exported — roughly six minutes and a GPU
     * allocation to learn a container was not up. Checking it at preflight costs one `docker inspect`.
     * The loop verifies the worker and never starts or stops it: it is the operator's container, and
     * #255's cleanup rule forbids reaching it.
     */
    const src = readFileSync(script, 'utf8')
    expect(src).toContain('worker_unavailable')
    expect(src).toMatch(/\[.inspect., .-f., '\{\{\.State\.Running\}\}', WORKER\]/)
    expect(src, 'the loop must not manage the operator\u2019s worker').not.toMatch(/docker., \['start', WORKER\]/)
    const r = run(['--plan'])
    expect(r.out).toContain('worker_unavailable')
  })

  it('the durability rehearsal tears down what it started, on every exit route (#198)', () => {
    /**
     * The rehearsal spawns long-lived processes (the S3 stand-in and two gateway boots). Its first
     * version relied on `main().finally(...)`, which **cannot run after `process.exit()`** — the named
     * failure helpers exited the process while the stand-in was still listening. Under a harness that
     * kills the process group this looks clean; in a terminal it leaks a server and leaves its in-memory
     * objects behind for the next run to mistake for its own durability.
     *
     * So teardown is synchronous, idempotent, called from every exit helper, and hooked to `exit`/`SIGINT`/
     * `SIGTERM`. Canary: forcing a mid-run failure must print `cleanup: 3 process(es) stopped` (stand-in
     * plus both gateways) — a count, because "cleanup ran" with nothing stopped proves nothing.
     */
    const src = readFileSync(rehearsal, 'utf8')
    expect(existsSync(rehearsal), 'the rehearsal script is missing entirely').toBe(true)
    expect(src).toContain('function teardown()')
    expect(src).toMatch(/process\.on\('exit', teardown\)/)
    expect(src).toMatch(/const code = .*?: never => \{[\s\S]{0,300}?teardown\(\)/)
    // The stand-in is registered before anything can fail, not after the read that can reject.
    expect(src).toMatch(/children\.push\(\{ proc: standIn, port: 0 \}\)/)
    expect(src).not.toMatch(/\.finally\(\(\) => \{\s*let stopped/)
  })

  it('external storage uses the operator credentials, never the fake pair (#198)', () => {
    /**
     * With SAIP_LOOP_STORAGE_URL/BUCKET set, the run targets a real bucket. The gateway env block still
     * hardcoded FAKE_ACCESS_KEY/FAKE_SECRET_KEY — correct for the stand-in, which ignores the flags it
     * advertises (#265), but under external storage it signs every request with test keys and produces a
     * 403 that reads exactly like an operator credential problem. It stayed hidden because the first
     * external attempt died at the GPU preflight, several hundred lines earlier.
     */
    const src = readFileSync(script, 'utf8')
    expect(src).toContain('SAIP_LOOP_STORAGE_URL')
    expect(src).toMatch(/SAIP_R2_ACCESS_KEY_ID: storageCreds\(\)\.accessKeyId/)
    expect(src).toMatch(/SAIP_R2_SECRET_ACCESS_KEY: storageCreds\(\)\.secretAccessKey/)
    // External mode without credentials must fail with its own name, not a downstream 403.
    expect(src).toContain('storage_credentials_missing')
    expect(run(['--plan']).out).toContain('storage_credentials_missing')
  })

  it('evidence survives a container that vanished entirely (#286)', () => {
    /**
     * Observed 2026-12-02 while chasing `engine_not_ready`: `docker logs` answered
     * `Error response from daemon: No such container: saip-loop-vllm-…`, and that string was reported as
     * if it were the engine's output. An evidence line that quotes a daemon error cannot be acted on —
     * the reader cannot distinguish a missing container from a crashed one from a wrong image.
     * Substring assertions here, not regex: two earlier attempts at this case failed on escaping rather
     * than on the behaviour under test, which is the wrong thing for a test to report.
     */
    const src = readFileSync(script, 'utf8')
    expect(src.includes('if (/No such container/.test(text))')).toBe(true)
    expect(src.includes('.State.Status') && src.includes('.State.OOMKilled')).toBe(true)
    // #255's original lesson retained: the copy goes to disk, because cleanup runs right after this.
    expect(src.includes("writeFileSync(file, text || '(no logs)')")).toBe(true)
  })

  it('every storage client uses one credential decision (#286)', () => {
    /**
     * Fixing `baseEnv` for external storage left a second construction site behind: `seedBucket` built its
     * own R2StorageProvider with the stand-in's `FAKE_ACCESS_KEY`/`FAKE_SECRET_KEY`. Against a real bucket
     * R2 answered `400 InvalidArgument` — not 403 — so the loop reported `unhandled_error` and pointed at
     * the payload rather than the signer. Two sites, one policy, asserted structurally: no provider is
     * constructed with the fake constants inline.
     */
    const src = readFileSync(script, 'utf8')
    expect(src).toContain('function storageCreds()')
    expect(src).toMatch(/new R2StorageProvider\(\{[^}]*\.\.\.storageCreds\(\)/)
    // The single legitimate mention is the fallback INSIDE storageCreds(); every provider must reach it
    // through that function rather than importing the constant at the call site.
    const body = s(src)
    const inlineFake = (body.match(/accessKeyId: FAKE_ACCESS_KEY/g) ?? []).length
    expect(inlineFake, `a provider signs with the fake constant inline (${inlineFake} sites)`).toBe(1)
    const credsDef = body.slice(body.indexOf('function storageCreds()'))
    expect(credsDef.indexOf('accessKeyId: FAKE_ACCESS_KEY') < credsDef.indexOf('function sh0'), 'the one mention must be storageCreds\'s own fallback').toBe(true)
  })

  it('the promotion assertion waits for an asynchronous chain (#289)', () => {
    /**
     * The runner records `succeeded`, THEN emits the event whose detached handler uploads the adapter,
     * verifies each object by read-back, writes the manifest, and finally moves the index — the ordering
     * in `r2-sync.ts` is what makes a promotion visible atomically. For an 85 MB adapter against real R2
     * that takes many seconds.
     *
     * The loop read the index once, immediately after polling the job to `succeeded`, and so could see
     * the pre-promotion state. Worse, its `no_promotion` throw ran cleanup, which stopped the gateway
     * **mid-upload** — leaving orphan v000002 bytes and an index at 1, the precise evidence #289 was
     * filed from. The defect was in the observer, not the platform; a test driving the same real
     * 84,972,248-byte artifact through createApp() reaches latest=2 with the job succeeded.
     */
    const src = readFileSync(script, 'utf8')
    expect(src).toContain('PROMOTE_SETTLE_MS')
    // #324: the wait is relative to a baseline captured before the job was queued, not to a hardcoded 1.
    // On a reused bucket `latest > 1` was already true, so a cycle reported and served a version an
    // earlier round had produced (cycle 1 logged preference@2 while its own job made v3) and the serve
    // probe passed against the stale artifact. The message names the baseline it compared against.
    expect(src).toContain('did not advance past ${baseline} within')
    expect(src, 'the promotion must be measured against a captured baseline, not the literal 1')
      .not.toContain('coding.latest > 1')
    // It must be a bounded wait, not an unconditional sleep, and it must not be a single read.
    const block = src.slice(src.indexOf('const PROMOTE_SETTLE_MS'))
    expect(block.indexOf('for (;;)') < block.indexOf('if (!current?.latest'), 'the read must be inside the wait loop').toBe(true)
    expect(block).toContain('Date.now() > deadline')
  })

  it('engine argv comes from the shipped profile, not from a string in this script (#288)', () => {
    /**
     * The loop used to assemble ENGINE_ARGS by hand, which made its evidence worth less than it looked: a
     * green §D run proved the *script's* flags, not the *deployment's*. After #288 that distinction is the
     * whole question — the acceptance item is "a configured deployment serves tool calls", and #247 already
     * taught me that a second definition of a contract drifts silently.
     */
    const src = readFileSync(script, 'utf8')
    expect(src).toContain('renderVllmArgs')
    expect(src).toContain('engineArgsFromProfile()')
    expect(src, 'no hand-built --max-model-len allowed; the profile owns it')
      .not.toMatch(/ENGINE_ARGS=--model.*--max-model-len/s)
    // A profile the file doesn't declare must be named, not defaulted silently.
    expect(src).toContain('profile_missing')
    expect(run(['--plan']).out).toContain('profile_invalid')
  })

  it('cleanup cannot reach containers it did not create', () => {
    const src = readFileSync(script, 'utf8')
    // Only tracked names are removed; no blanket prune or project-wide down.
    expect(src).toMatch(/for \(const c of createdContainers\)/)
    expect(src).not.toMatch(/docker.*prune/)
    expect(src).not.toMatch(/compose.*down/)
    expect(src).not.toMatch(/docker[\s\S]{0,40}stop[\s\S]{0,40}-a\b/)
    // And the volume (which holds the operator's session history) is only touched on an explicit opt-in.
    expect(src).toMatch(/SAIP_LOOP_RESET_VOLUME === '1'/)
  })
})
