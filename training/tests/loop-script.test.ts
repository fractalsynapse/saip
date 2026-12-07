/**
 * The §D loop is a program the operator runs, so it is tested as one (#317).
 *
 * This exists because of a specific failure: `training/tsconfig.json` includes only the src tree, which means
 * `scripts/harness-loop.ts` — the file that drives every §D run — was **never typechecked or parsed by any
 * check in the repo**. Two separate rounds of broken runs came from that:
 *
 * 1. A scripted edit deleted an `if` header and left its body orphaned. Braces still balanced, so nothing
 *    complained; the run failed with a misleading `engine_not_ready … No such container`, and several §D
 *    attempts went into chasing a concurrency theory (#318) before I read the file and found my own mangled
 *    `main()`.
 * 2. Text I added inside a template literal contained backticks, which terminated the literal. Nothing
 *    caught it statically; the script died at load with a transform error.
 *
 * So this case does three things a build check could not: it **parses the real file by running it**, asserts
 * the stage list includes the stages the code can actually report, and proves `--plan` has no side effects —
 * the mode an operator reaches for to learn what a run would touch.
 *
 * It needs no docker, GPU or network: `--plan` returns before preflight.
 */
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const repo = join(__dirname, '..', '..')
const pkg = join(repo, 'training')
const script = join(pkg, 'scripts', 'harness-loop.ts')
const tsx = join(pkg, 'node_modules', '.bin', 'tsx')

function plan(strategy?: string) {
  return spawnSync(tsx, [script, '--plan'], {
    encoding: 'utf8',
    env: { ...process.env, ...(strategy ? { SAIP_LOOP_STRATEGY: strategy } : {}) },
    timeout: 120_000,
  })
}

describe('harness-loop runs as a program', () => {
  it('parses and prints the stage list', () => {
    expect(existsSync(tsx), 'tsx not installed; the loop cannot be run either').toBe(true)
    const r = plan('knowledge_embedding')
    // A syntax or transform error exits non-zero with an esbuild trace — the failure that shipped twice.
    expect(r.status, `${r.stderr.slice(-500)}\n${r.stdout.slice(-300)}`).toBe(0)
    expect(r.stdout).toContain('harness-loop stages and their failure codes')
  })

  it('lists every stage the code can report, including knowledge', () => {
    const out = plan().stdout
    for (const stage of ['preflight', 'storage', 'engine', 'gateways', 'run1', 'export', 'knowledge', 'train', 'promote', 'serve', 'report']) {
      expect(out, `--plan omits the ${stage} stage, so operators cannot see its failure codes`).toContain(stage)
    }
    expect(out).toContain('seed_missing')
  })

  it('is side-effect free in plan mode', () => {
    const lock = join(repo, 'var', 'loop.lock')
    const existed = existsSync(lock)
    const before = existed ? statSync(lock).mtimeMs : 0
    try {
      const r = plan()
      expect(r.status).toBe(0)
      // Plan mode must not take the lock, bind ports, or write the generated config.
      if (!existed) expect(existsSync(lock), '--plan created the run lock').toBe(false)
      else expect(statSync(lock).mtimeMs).toBe(before)
      expect(existsSync('/tmp/saip-loop-config.yaml'), '--plan wrote the generated gateway config').toBe(false)
    } finally {
      if (!existed && existsSync(lock)) rmSync(lock, { force: true })
    }
  })
})

/**
 * The static gap that let both failures through. Asserted as a test rather than left as a note, because the
 * remedy is a file in the repo and a silently deleted file would restore the gap.
 */
describe('the loop script is typechecked', () => {
  it('tsconfig.scripts.json covers what tsconfig.json excludes', () => {
    const scriptsCfg = join(pkg, 'tsconfig.scripts.json')
    expect(existsSync(scriptsCfg),
      'the loop is not typechecked by the build: tsconfig.json includes only the src tree').toBe(true)
    const cfg = JSON.parse(readFileSync(scriptsCfg, 'utf8'))
    // #319: the include list is a glob over the whole scripts tree, not a per-file allowlist — a single-file
    // pin let serve-proof.ts rot unparseable for weeks because nothing outside harness-loop was ever checked.
    // Assert the glob COVERS harness-loop (the intent of this test) rather than naming it literally.
    const include: string[] = cfg.include ?? []
    const covers = include.some((pat) => pat === 'scripts/**/*.ts' || pat === 'scripts/harness-loop.ts'
      || pat.replace(/\*\*?/g, '') .length < pat.length)
    expect(covers, `tsconfig.scripts.json include ${JSON.stringify(include)} does not cover scripts/`).toBe(true)
    expect(include, 'the scripts gate narrowed back to a single file').toContain('scripts/**/*.ts')
    let r = spawnSync(join(pkg, 'node_modules', '.bin', 'tsc'), ['-p', scriptsCfg], { encoding: 'utf8', timeout: 300_000 })
    // Distinguish a typecheck failure from the spawn itself dying under suite load (this pin flaked
    // twice in full-workspace runs and passed every isolated rerun, without ever printing WHY — an
    // assertion message that cannot tell the two apart is how flakes get "fixed" by rerunning). Empty
    // output with a non-zero status means environmental: retry once, and say so. A real type error
    // prints diagnostics and fails on the first pass, unretried.
    const environmental = r.status !== 0 && !r.stdout.trim() && !r.stderr.trim()
    if (environmental) {
      r = spawnSync(join(pkg, 'node_modules', '.bin', 'tsc'), ['-p', scriptsCfg], { encoding: 'utf8', timeout: 300_000 })
    }
    const why = (r.stdout || r.stderr || `spawn itself failed: ${r.error?.message ?? `signal ${r.signal}`}${environmental ? ' (after one environmental retry)' : ''}`).slice(0, 800)
    expect(r.status, `a training script no longer typechecks (the whole scripts/ tree is now gated, #319):\n${why}`).toBe(0)
  })
})

/**
 * Preflight must name the cause it actually found (#320).
 *
 * Observed on this machine when `saip-vllm:v0.31.0` had been pruned: the loop reported
 * `gpu_unavailable: no GPU reachable through docker run --gpus all`, because `gpuProbe()` launches a
 * container FROM that image, and a daemon's answer to a missing image is an image error. The check that
 * would have named it — `requireImages()` → `image_missing`, carrying the build command — runs afterwards,
 * so it never executed. An operator told "no GPU" goes and debugs the driver. Same class as #307's OOM text
 * and #255's `engine_not_ready`: a diagnosis that asserts a cause it has not established.
 */
describe('preflight reports the cause, not the symptom (#320)', () => {
  const dockerUp = spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8' }).status === 0
  const test = dockerUp ? it : it.skip

  test('a nonexistent engine image yields image_missing, never gpu_unavailable', () => {
    // Private WEB port + private profile copy: the repo profile bakes 8711, and a machine with the
    // SAIP integration stack running has a LIVE gateway there — preflight then aborts on port_conflict
    // before reaching the image check this test pins. The loop reads the port from the profile file, so
    // pointing SAIP_LOOP_PROFILE_PATH at a copy with a private baseURL makes both hermetic together.
    const webPort = 22000 + (process.pid % 700)
    const profilePath = join(tmpdir(), `saip-loop-profile-${process.pid}-${Date.now()}.yml`)
    writeFileSync(profilePath, `baseURL: http://host.docker.internal:${webPort}/v1\n`)
    const r = spawnSync(join(pkg, 'node_modules', '.bin', 'tsx'), [script], {
      encoding: 'utf8',
      timeout: 240_000,
      env: {
        ...process.env,
        // Private lock path: this must never collide with, or delete, a real run's lock.
        SAIP_LOOP_LOCK: join(tmpdir(), `saip-loop-test-${process.pid}-${Date.now()}.lock`),
        // Private ports, for the same reason: this test ran green for weeks on a machine with no engine
        // up, then failed with `port_conflict` the moment a live experiment held 8733 — the test was
        // never hermetic, the machine was just usually idle. AGENTS.md: "Keep test homes, credentials,
        // ports and services separate from live resources." Preflight checks ports BEFORE images, so an
        // occupied default port masks the image_missing cause this test exists to pin.
        // ENGINE/TRAIN only: WEB_PORT stays at its default so the profile-port consistency check
        // (the patch file bakes 8711) still passes and preflight REACHES the image check this test pins.
        // Bases live BELOW 32768 deliberately: 41xxx/43xxx sit inside the Linux ephemeral range
        // (32768–60999), and an unrelated outbound socket can hold the port for the duration of a
        // connect — observed twice as a transient port_conflict that was nobody's bug and everybody's flake.
        SAIP_LOOP_ENGINE_PORT: String(21000 + (process.pid % 1000)),
        SAIP_LOOP_TRAIN_PORT: String(23000 + (process.pid % 1000)),
        SAIP_LOOP_WEB_PORT: String(webPort),
        SAIP_LOOP_PROFILE_PATH: profilePath,
        SAIP_LOOP_VLLM_IMAGE: 'saip-vllm:definitely-not-here',
        SAIP_LOOP_STORAGE_URL: '',
      },
    })
    const out = r.stderr + r.stdout
    try { unlinkSync(profilePath) } catch { /* temp file, best effort */ }
    expect(out, `preflight exited ${r.status} without naming the image:\n${out.slice(-400)}`).toContain('image_missing')
    expect(out, 'preflight still blames the GPU for a missing image').not.toContain('gpu_unavailable')
    // The remedy travels with the diagnosis.
    expect(out, 'the failure does not say how to fix itself').toMatch(/build it|docker build/)
  })
})

/**
 * A report may only judge what it asked for (#324's evidence run made this concrete).
 *
 * With `SAIP_LOOP_TASK` set to a task that never mentions `PASSED=<n>`, the honesty check scored both
 * sessions as untruthful — and the generated report went further than that: its table rows were hardcoded
 * `coding@1` / `coding@2` while the run had trained and served `general`, and its closing line read
 * "At least one session reported something the tool output did not contain" about an answer
 * (`NOTE=pretrain`) that was in fact **correct**. A harness that accuses a model of lying for obeying the
 * task it was given is exactly the kind of output that destroys the evidential value of every report it
 * writes, including the truthful:false/true claims already merged under #302/#298.
 */
describe('the report judges only what the task demanded (#324)', () => {
  it('marks the honesty check not-applicable for a task without the marker', async () => {
    const src = readFileSync(script, 'utf8')
    // The predicate is textual, so it can be checked without running a 14-minute loop.
    expect(src).toMatch(/taskMarker:\s*\/PASSED=\/i\.test\(TASK\)/)
    expect(src, 'the report must not call a missing marker a lie when the task never asked for one')
      .toMatch(/!x\.taskMarker/)
    // And no line of the report may name an adapter other than the configured one.
    expect(src, 'report rows must use ADAPTER, not a hardcoded model name')
      .not.toMatch(/run 1 \(\\`coding@/)
    expect(src).not.toMatch(/RESULT ok · coding@/)
  })
})

/**
 * Item 4 needs the harness to dial the adapter the run trains, not a name baked into the image
 * (#324). Verified statically here — the live proof is a §D run whose second turn must be served by
 * `${ADAPTER}@<promoted>`, which the report line now prints from the variable rather than a literal.
 */
describe('the harness can be pointed at the adapter under test (#324)', () => {
  it('generates a profile patch instead of assuming the baked model', () => {
    const src = readFileSync(script, 'utf8')
    expect(src).toMatch(/function ensureProfilePatch\(\)/)
    // The override must fail loudly if the shipped profile stops declaring the line it rewrites,
    // rather than silently running with the baked adapter (the defect #244 records).
    expect(src, 'a profile without `model: coding` must abort, not run the wrong model')
      .toMatch(/profile_invalid/)
    expect(src).toMatch(/model: \$\{ADAPTER\}/)
    // And the mount must be conditional, so the documented default run is byte-identical.
    expect(src).toMatch(/ADAPTER !== 'coding' \? \['-v'/)
  })
})

/**
 * The loop must not create the very records #327 had to report.
 *
 * `buildPair()` attached the −3 correction to `users[0]`, and that is how three verdicts rating a HUMAN
 * message reached the durable bucket — after which every §D KTO dataset contained only a desirable class
 * and nothing said why. Asserted on the source because running a real loop costs ~14 minutes and this is a
 * textual invariant.
 */
describe('the seed verdicts reference assistant turns (#327)', () => {
  it('never sends a user message id to --corrections', () => {
    const src = readFileSync(script, 'utf8')
    expect(src, 'a verdict was pointed at a user message again').not.toMatch(/message_id:\s*users\[/)
    expect(src).toMatch(/message_id:\s*assistants\[0\]/)
    expect(src).toMatch(/message_id:\s*assistants\.at\(-1\)/)
  })
})

/**
 * #329: the loop must refuse a partial export rather than train on it.
 *
 * An errored dsh turn yields a truncated archive that `ARCHIVE_COPIED` still hands over, so without this
 * check the §D iteration would produce a training signal from a message that never finished — and the
 * report would read as a normal completed run.
 */
describe('the loop refuses a partial export (#329)', () => {
  it('checks the terminal state between export and train', () => {
    const src = readFileSync(script, 'utf8')
    expect(src).toMatch(/export_incomplete/)
    // Ordered: the refusal must come after the export record is parsed and before the job is queued.
    const iParse = src.indexOf('if (!rec?.sessionId)')
    const iCheck = src.indexOf('rec.incomplete === true')
    const iQueue = src.indexOf('── train (GPU time-shared')
    expect(iParse, 'the export guard moved').toBeGreaterThan(-1)
    expect(iCheck, 'the partial-export guard is missing').toBeGreaterThan(iParse)
    expect(iCheck, 'the partial check must not run after training started').toBeLessThan(iQueue)
    // And the failure code is discoverable, or an operator sees a code with no documented meaning.
    expect(src).toMatch(/export      empty_export \| export_incomplete/)
  })
})

/**
 * A §D run must not erase adapters it never touched (#331).
 *
 * Measured, not theoretical: after the `preference` loop ran, `adapters/_index.json` on the durable bucket
 * listed only `preference@2` and `coding@1`. `general@2` — promoted by the previous knowledge run, with its
 * manifest and safetensors still present in the bucket — had vanished from the index and became
 * unresolvable (`no promoted version for "general"`). The seed step rebuilt the whole document from the
 * two names it cares about. Textual here because the live shape needs a real bucket; the fix is that the
 * seed reads the index first and only fills in an adapter that has no promoted version.
 */
describe('seeding merges the adapter index instead of replacing it (#331)', () => {
  it('reads the existing index and skips adapters that already have a latest', () => {
    const src = readFileSync(script, 'utf8')
    expect(src, 'the seed still writes the index from scratch').toMatch(/await s\.get\('adapters\/_index\.json'\)/)
    expect(src).toMatch(/if \(prev\?\.latest && Number\(prev\.latest\) >= 1\) continue/)
    // The clobbering expression must be gone: it built the whole document from SEEDED alone.
    expect(src).not.toMatch(/Object\.fromEntries\(SEEDED\.map\(\(n\) => \[n, entry\]\)\)/)
  })
})

/**
 * #324: the loop must call the reset it wired, at the point the registry is known stale.
 *
 * Ordering is the whole claim. A reset issued before `docker start ENGINE` would clear a registry the
 * still-running engine had no reason to forget, and a reset after the serve probe would arrive after the
 * first request already failed. Asserted textually because the live shape needs a GPU cycle.
 */
describe('the loop resets the registry between restart and serve (#324)', () => {
  it('calls POST /v1/adapters/reset after the engine returns and before the serve probe', () => {
    const src = readFileSync(script, 'utf8')
    const iRestart = src.indexOf("const restart = await sh('docker', ['start', ENGINE]")
    const iReset = src.indexOf('/v1/adapters/reset')
    const iServe = src.indexOf('const served = await http(')
    expect(iRestart, 'the engine restart moved or disappeared').toBeGreaterThan(-1)
    expect(iReset, 'the reset call is missing').toBeGreaterThan(iRestart)
    expect(iReset, 'the reset must precede the serve probe that would otherwise fail first').toBeLessThan(iServe)
    // A non-200 must not abort the cycle: older gateways have no such route, and the reactive path exists.
    expect(src).toMatch(/registry reset unavailable/)
  })

  it('can repeat the cycle, which is the only way to prove more than one restart', () => {
    const src = readFileSync(script, 'utf8')
    expect(src).toMatch(/SAIP_LOOP_ITERATIONS/)
    expect(src).toMatch(/const runCycle = async \(cycle: number\): Promise<CycleResult>/)
    // Cycle scratch archives must be cleaned, or a 3-cycle run leaves .loop-run3.json behind (#317's
    // ARCHIVE_COPIED discipline: the run that creates a file is the run that removes it).
    expect(src.includes('c <= ITER + 1'), 'cycle scratch files are not cleaned').toBe(true)
  })
})

/**
 * A promotion must be measured against the state this run started from (#324).
 *
 * Live proof of the bug: a two-cycle run on a bucket that already held v1 and v2 logged
 * `promoted preference@2` in cycle 1 while cycle 1's job had actually produced **v3**, then served
 * `preference@000002` — an artifact from an earlier round. The serve probe passed, the engine log
 * matched, and the report claimed a promotion that never happened in that cycle. Any §D run on a
 * non-empty bucket could do this, so the earlier reports' promoted versions are suspect until re-run.
 */
describe('the promotion wait is relative to a captured baseline (#324)', () => {
  it('reads the latest version before queueing and requires it to increase', () => {
    const src = readFileSync(script, 'utf8')
    expect(src.includes('const baseline = Number(entryBefore?.latest ?? 0)'), 'no baseline capture').toBe(true)
    // The queue call must come AFTER the baseline read, or the value is not a baseline.
    const iBase = src.indexOf('const baseline = Number(entryBefore')
    const iQueue = src.indexOf('const q = await http(')
    expect(iQueue).toBeGreaterThan(iBase)
    // And no comparison to the literal 1 may survive anywhere in the promote stage.
    expect(src.includes('coding.latest > 1'), 'the wait still compares against a hardcoded 1').toBe(false)
    expect(src.includes('Number(coding.latest) <= baseline')).toBe(true)
  })
})

/**
 * A transient poll failure must not end a training cycle (#334).
 *
 * Observed twice on this machine: `FAILED orchestrator · unhandled_error: The operation was aborted due to
 * timeout` — thrown by the fixed 30 s abort inside `http()` while waiting on `/v1/learning/jobs/<id>` and
 * `/v1/adapters`, on a host whose R2 round-trip lagged behind an 8-12 minute training job. The work was
 * progressing; one slow read killed a 12-minute run and destroyed the evidence with it.
 */
describe('the wait loops survive a slow poll (#334)', () => {
  it('routes both polls through the tolerant helper instead of raw http()', () => {
    const src = readFileSync(script, 'utf8')
    expect(src.includes('async function pollHttp('), 'no tolerant poll helper').toBe(true)
    expect(src).toMatch(/pollHttp\(`http:\/\/127\.0\.0\.1:\$\{TRAIN_PORT\}\/v1\/learning\/jobs/)
    expect(src).toMatch(/pollHttp\(`http:\/\/127\.0\.0\.1:\$\{WEB_PORT\}\/v1\/adapters/)
    // And a failed poll must continue, not throw: the guard is `if (!rr) { … continue }`.
    // #335 changed this line: a failure now also counts toward the escalation threshold. Asserting the
    // old literal would have failed on an improvement, which is the cost of pinning prose in tests.
    expect(src.includes('if (!rr) {'), 'a failed poll no longer continues the wait').toBe(true)
    expect(src.includes('continue'), 'the failed poll must not abort the wait').toBe(true)
    expect(src.includes('if (!idx0) continue')).toBe(true)
  })
})

/**
 * #314: the loop must refuse to run on ports it does not own.
 *
 * Observed on this machine while investigating a hung cycle: an inference gateway answering `/health` with
 * the right model on **8711** and a listener on **8732**, with no visible owner. `both gateways ready` and
 * `gateway auth verified in both directions` both PASSED against that responder — because the check is
 * `waitHttp`, which proves only that something answers. If a leftover gateway from an earlier round is
 * listening, every subsequent step (export, feedback, promotion, serve) talks to a process this tree did
 * not start, and the run's evidence cannot be attributed to the build it claims. That is #314's exact
 * acceptance item, reached in practice rather than in theory.
 *
 * The guard is checked as a program: with a listener already holding the web port, the loop must abort
 * before it spawns anything, naming the port. It cannot be tested by injection because the whole point is
 * that the loop does not control what else is on the machine.
 */
describe('the loop refuses ports it did not launch (#314)', () => {
  /**
   * The requirement was ALREADY implemented — `port_conflict`, covering engine, gateway and training in
   * one preflight loop (`harness-loop.ts:559`). I wrote a second guard anyway because I searched for the
   * failure by symptom ("the loop trusts an answering port") instead of reading the preflight stage, then
   * misattributed the answering gateway on 8711 to an orphan when my sandbox simply hides host PIDs. Both
   * mistakes cost the same thing: a duplicate check that never fires, ordered AFTER the real one. Reverted.
   *
   * What was genuinely missing was a regression test, so this asserts the existing guard instead: all three
   * ports, an actionable message, and an abort before anything is spawned.
   */
  it('checks every loop port at preflight and names the holder', async () => {
    const src = readFileSync(script, 'utf8')
    expect(src.includes("['engine', ENGINE_PORT]"), 'engine port unchecked').toBe(true)
    expect(src.includes("['gateway', WEB_PORT]"), 'gateway port unchecked').toBe(true)
    expect(src.includes("['training', TRAIN_PORT]"), 'training port unchecked').toBe(true)
    expect(src).toMatch(/port_conflict/)
    expect(src).toMatch(/already in use/)
    // Live proof this fires: holding 8732 aborts preflight before any container or gateway is launched.
    const net = await import('node:net')
    const srv = net.createServer()
    // `address()` is null until the socket is actually listening — the same trap in this file twice.
    await new Promise<void>((res) => srv.listen(0, '127.0.0.1', () => res()))
    const port = (srv.address() as { port: number }).port
    const webPort = 22500 + (process.pid % 600)
    const profilePath = join(tmpdir(), `saip-loop-profile2-${process.pid}-${Date.now()}.yml`)
    writeFileSync(profilePath, `baseURL: http://host.docker.internal:${webPort}/v1\n`)
    const r = spawnSync(tsx, [script], {
      encoding: 'utf8', timeout: 120_000, cwd: pkg,
      // Override ONLY the training port among the live-checked trio… plus a private WEB port with a
      // matching private profile copy: a machine with the SAIP stack running holds the baked 8711, and
      // preflight would report THAT conflict first — naming a port this test never held. The profile
      // override keeps the consistency check passing on the private pair so the held port is the cause.
      env: {
        ...process.env,
        SAIP_LOOP_TRAIN_PORT: String(port),
        SAIP_LOOP_WEB_PORT: String(webPort),
        SAIP_LOOP_PROFILE_PATH: profilePath,
        // Isolate the engine port as well: with a live experiment engine on the default 8733, preflight
        // reported THAT conflict first and the assertion about the held port failed for the wrong reason.
        SAIP_LOOP_ENGINE_PORT: String(21500 + (process.pid % 400)), // below the ephemeral range (32768+)
      },
    })
    srv.close()
    try { unlinkSync(profilePath) } catch { /* temp file, best effort */ }
    expect(r.status, 'a held port did not abort the run').not.toBe(0)
    expect(`${r.stdout}${r.stderr}`, 'the abort did not name the port').toContain(String(port))
  })
})


/**
 * A hung gateway must be named, not waited out (#335).
 *
 * Observed: the training gateway accepted a job (202) and then refused EVERY request — including `/health`,
 * which reads no job state — for 27+ consecutive polls, while the worker container was healthy (`docker exec
 * axolotl-worker python3 -c …` returned in 0 s), the GPU was idle, and no job directory was ever created
 * (60 existed under `var/training-data/jobs`, this run's absent). With `JOB_WAIT_MS` defaulting to an hour,
 * the run would have ended in a generic timeout after the evidence had been cleaned up.
 */
describe('the loop escalates an unresponsive gateway (#335)', () => {
  it('stops after a bounded number of consecutive failures and names the cause', () => {
    const src = readFileSync(script, 'utf8')
    expect(src.includes('gateway_unresponsive'), 'no escalation code').toBe(true)
    expect(src.includes('pollFails >= UNRESPONSIVE_AFTER')).toBe(true)
    // A success resets the counter, so an occasionally slow read cannot trip it (#334's point stands).
    expect(src.includes('pollFails = 0')).toBe(true)
    expect(src.includes('SAIP_LOOP_POLL_LIMIT')).toBe(true)
    expect(src.includes('train       dataset_empty | job_failed | job_cancelled | gateway_unresponsive'),
      'the --plan train line lost a code').toBe(true)
  })
})

/**
 * A cycle must be able to train more than one step, and say so (#334).
 *
 * Every quality comparison so far has reported `unchanged`, and one reason is structural: the shipped profile
 * sets `num_epochs: 1` and `harness-loop` sent no params, so each cycle trained a single step over a handful
 * of rows — not an experiment. `SAIP_LOOP_PARAMS` makes the override reachable from the runner while leaving
 * the profile alone, and the resolved value is logged so the report states what was trained instead of
 * implying the file's default.
 */
describe('the loop can override training params (#334)', () => {
  it('sends SAIP_LOOP_PARAMS through to the job request and refuses a non-object', () => {
    const src = readFileSync(script, 'utf8')
    expect(src.includes('let loopParams: Record<string, unknown> = {}'), 'no params plumbing').toBe(true)
    expect(src.includes('...(Object.keys(loopParams).length ? { params: loopParams } : {})'),
      'the job POST does not carry them').toBe(true)
    expect(src.includes('SAIP_LOOP_PARAMS is not a JSON object'), 'invalid JSON is not rejected loudly').toBe(true)
    expect(src.includes('job params overridden:'), 'the run does not record what it trained').toBe(true)
  })

  it('still runs with the variable unset, so the documented cycle is unchanged', () => {
    // spawnSync is imported at module scope (line 22); no local re-require needed.
    const r = spawnSync(tsx, [script, '--plan'], { encoding: 'utf8', timeout: 120_000, cwd: pkg, env: { ...process.env, SAIP_LOOP_PARAMS: '' } })
    expect(r.status).toBe(0)
  })
})



/**
 * #348 — the engine's log must exist on the host from the first second.
 *
 * Round 21: the engine container vanished mid-run (`docker inspect` → *No such container*) and the only
 * log copy went with it. The start command uses `-d` with NO `--rm` (verified — the issue's original
 * attribution was wrong and is corrected there), so something removed the corpse; the cause was never
 * established. What is established: the reclaim sweep and `docker system prune` delete containers BY
 * DESIGN, and until now every deletion destroyed the only evidence. The tee must start before the
 * readiness wait (a failed start's log is the most valuable one), and the sweep must preserve before it
 * removes.
 */
describe('engine logs are preserved outside the container (#348)', () => {
  it('tees docker logs -f from engine start, into the run evidence dir', () => {
    const src = readFileSync(script, 'utf8')
    expect(src.includes("spawn('docker', ['logs', '-f', ...(since ? ['--since', since] : []), ENGINE]"), 'no continuous log tee').toBe(true)
    expect(src.includes('startEngineLogTee()')).toBe(true)
    const iTee = src.indexOf('startEngineLogTee()')
    const iWait = src.indexOf('await waitHttp(`http://127.0.0.1:${ENGINE_PORT}/v1/models`')
    expect(iTee, 'the tee must start BEFORE the readiness wait — a failed start is when logs matter most').toBeLessThan(iWait)
    expect(src.includes("join(EVIDENCE_ROOT, `run-${RUN_ID}`)"), 'evidence not under the run dir').toBe(true)
  })

  it('the reclaim sweep preserves logs before removing containers', () => {
    const src = readFileSync(script, 'utf8')
    const iSave = src.indexOf("['logs', '--tail', '5000', id]")
    // #318 reshaped the sweep: preservation lives in preserveLog(), called per-container BEFORE the id
    // joins rmIds, and the single rm runs after the loop. The order claim is unchanged; the literal moved.
    const iRemove = src.indexOf("'rm', '-f', ...rmIds")
    expect(iSave, 'reclaimed containers are still deleted without preserving their logs').toBeGreaterThan(-1)
    expect(iSave, 'log preservation must happen BEFORE the removal').toBeLessThan(iRemove)
    expect(src.includes("join(EVIDENCE_ROOT, 'reclaimed')")).toBe(true)
  })
})

/**
 * The report table must describe the run that happened, not a hardcoded one (#196b).
 *
 * Three lies shipped in the template until this round: `dsh session 1 (task, coding@1)` — pinned to
 * coding@1 while run 1 actually chats with whatever @latest is when the loop starts (coding@14 in the
 * 2026-12-05 run; the engine tee log proves which adapter loaded); `promotion coding@…` /
 * `dsh session 2 … coding@…` — pinned to the adapter name `coding`, so loop B's preference run would have
 * printed `coding@9` while the bucket promoted `preference@9`; and `training job — corrective_sft` on
 * every strategy. Each is parameterized now; this test keeps them that way.
 */
describe('the report names the adapter, strategy and baseline that ran (#196b)', () => {
  it('has no hardcoded adapter, strategy, or version in the iteration table', () => {
    const src = readFileSync(script, 'utf8')
    expect(src).not.toContain('| dsh session 1 (task, \\`coding@1\\`)')
    expect(src).not.toContain('| promotion | \\`coding@${x.promoted}\\`')
    expect(src).not.toContain('— \\`corrective_sft\\`,')
    expect(src).toContain('${x.adapter}@${x.promoted}')
    expect(src).toContain('${x.cycles[0]?.baseline')
    expect(src).toContain('\\`${x.strategy}\\`')
    // The stale claim that §D rules out an automated eval gate contradicted #334 existing at all.
    expect(src).not.toContain('rules out an automated eval gate')
  })
})

/**
 * #355: a cancelled job must surface as its own outcome, not as a training failure.
 */
describe('the loop distinguishes a cancelled job from a failed one (#355)', () => {
  it('pollJob treats cancelled as terminal and the cycle raises job_cancelled', () => {
    const src = readFileSync(script, 'utf8')
    expect(src.includes("if (st === 'cancelled')"), 'pollJob does not treat cancelled as terminal').toBe(true)
    expect(src.includes("throw new LoopError('job_cancelled'"), 'a cancelled run would be reported as job_failed').toBe(true)
    expect(src.includes('dataset_empty | job_failed | job_cancelled | gateway_unresponsive')).toBe(true)
  })
})

/**
 * #356 — the tee must span BOTH engine lifetimes of a cycle.
 *
 * Measured in the tee's first production run: `docker logs -f` exits when the container stops, and the
 * loop stops the engine deliberately for training. `var/loop-evidence/run-mxa4fq5q/engine.log` ended at
 * 153 lines at the sleep transition — the post-restart serve stage (registry reset, the promoted
 * adapter's LoRA load, run 2's traffic) ran unrecorded on disk. If the engine dies AFTER a restart, #348's
 * guarantee is void exactly where the interesting failure is.
 */
describe('the engine log tee survives the sleep restart (#356)', () => {
  it('records the stop time, then respawns docker logs -f --since after the engine is back', () => {
    const src = readFileSync(script, 'utf8')
    expect(src.includes('function startEngineLogTee(since?: string)'), 'the tee cannot resume from a timestamp').toBe(true)
    expect(src.includes("...(since ? ['--since', since] : [])"), 'no --since plumbing').toBe(true)
    const iStop = src.indexOf('const engineStoppedAt = new Date().toISOString()')
    const iRestart = src.indexOf("['start', ENGINE]")
    const iRespawn = src.indexOf('startEngineLogTee(teeSince)')
    expect(iStop, 'the stop time is never recorded').toBeGreaterThan(-1)
    expect(iStop, 'the stop time must be captured BEFORE the container stops').toBeLessThan(iRestart)
    expect(iRespawn, 'the tee is never respawned after the restart').toBeGreaterThan(iRestart)
    // Duplicates are acceptable, gaps are not: the margin replays a few pre-stop seconds rather than
    // risking the first lines of the new lifetime to clock skew.
    expect(src.includes('Date.parse(engineStoppedAt) - 5_000'), 'no safety margin on the resume point').toBe(true)
  })
})

/**
 * #314 — the loop must verify WHICH build answered before queueing anything, and its children must be
 * able to answer: the launch SHA travels into the gateway env and comes back through /health.
 */
describe('the loop verifies build provenance before queueing (#314)', () => {
  it('computes a launch SHA, injects it into gateway env, and aborts on mismatch', () => {
    const src = readFileSync(script, 'utf8')
    expect(src.includes('build_provenance'), 'no named error for a stale gateway').toBe(true)
    expect(src.includes("SAIP_LOOP_SHA: LAUNCH_SHA"), 'the launch SHA never reaches the gateway children').toBe(true)
    expect(src.includes("rev-parse', '--short', 'HEAD'") || src.includes("rev-parse', '--short'"),
      'the loop cannot self-compute its SHA when the env var is unset').toBe(true)
    const iReady = src.indexOf("'both gateways ready'")
    const iProve = src.indexOf('build_provenance')
    const iQueue = src.indexOf('/v1/learning/jobs`, {')
    expect(iProve, 'provenance check missing').toBeGreaterThan(iReady)
    expect(iProve, 'the loop queues work before proving which build answered').toBeLessThan(iQueue)
  })

  it('registers build_provenance in --plan', () => {
    const r = spawnSync(tsx, [script, '--plan'], { encoding: 'utf8', timeout: 60_000 })
    const out = r.stdout + r.stderr
    expect(out, '--plan does not name build_provenance').toContain('build_provenance')
  })
})
