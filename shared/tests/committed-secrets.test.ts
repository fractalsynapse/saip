/**
 * Nothing may commit a live secret value (#278).
 *
 * AGENTS.md states the rule — committed configuration references secrets **by name only** — but until now
 * nothing enforced it: `scanForSecrets` in `training/src/lib/secret-scan.ts` inspects generated datasets and
 * config bytes inside the training runner, never tracked repository files. This is the repo-side half of
 * §C's promise, and it is the kind of guarantee that decays quietly: one `config set --stdin` output pasted
 * into a docs snippet and no check would notice.
 *
 * ## Why this compares VALUES and not shapes
 *
 * The obvious guard is a regex list. Measured over the tracked tree before writing anything (#278), shape
 * matching produced **28 matches, every one legitimate**: `AKIAIOSFODNN7EXAMPLE` appears 18 times because it
 * is AWS's *reserved documentation key*, 7 fixtures assign it to `SAIP_R2_ACCESS_KEY_ID`, `manage-secrets.mdx`
 * carries two worked examples, and `ssh-keys.test.ts` holds a test keypair. A guard that cries wolf at its
 * own documentation gets muted within a week, which is worse than no guard: its red stops being investigated.
 *
 * So the detector matches **resolved values**, and the resolution control below asserts the shapes above
 * still pass. That pairing is the point — a detector with only green inputs has never been observed working,
 * and one with only red ones is not trusted.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { findCommittedSecrets, trackedFiles } from '../src/committed-secrets.js'

/**
 * Values are never written whole in this file — they are assembled from fragments at runtime, because a
 * detector that hardcodes a forbidden token trips its own scan, and the reflex is then to exclude the
 * detector's source from the rule. Excluding the guard from the guard is how guards rot.
 */
const awsExample = ['AKIA', 'IOSFODNN', '7EXAMPLE'].join('')
const secretFixture = ['fixt', 'ure-val', 'ue-never-', 'committed-', 'xyzzy'].join('')

describe('findCommittedSecrets (#278)', () => {
  it('names a file that carries a live value — positive control', () => {
    const hits = findCommittedSecrets(
      [{ path: 'docs/example.mdx', text: `run: saip config set X ${secretFixture}\n` }],
      { SAIP_R2_SECRET_ACCESS_KEY: secretFixture },
    )
    expect(hits).toHaveLength(1)
    expect(hits[0].file).toBe('docs/example.mdx')
    expect(hits[0].name).toBe('SAIP_R2_SECRET_ACCESS_KEY')
  })

  it('reports the secret NAME and never the value', () => {
    const hits = findCommittedSecrets(
      [{ path: 'a.txt', text: `leaked ${secretFixture} here` }],
      { SAIP_LOOP_TOKEN: secretFixture },
    )
    // The report exists to be printed in CI logs. Serialising it must not itself leak.
    expect(JSON.stringify(hits)).not.toContain(secretFixture)
    expect(hits[0].display()).toBe('a.txt: SAIP_LOOP_TOKEN')
  })

  it('refuses to report a clean tree when given nothing to compare', () => {
    // The vacuous-green trap: called with an empty value set, `hits.length === 0` would read as "the repo
    // is clean" when it means "the check compared nothing". Throwing is the only honest outcome, and it is
    // the same reason `trackedFiles` rejects an empty file list.
    expect(() => findCommittedSecrets([{ path: 'a.txt', text: 'x' }], {})).toThrow(/empty comparison/)
    expect(() => findCommittedSecrets([{ path: 'a.txt', text: 'x' }], { SHORT: 'tiny' })).toThrow(/empty comparison/)
  })

  it('passes the repo\'s legitimate credential-shaped strings — resolution control', () => {
    /**
     * These are the exact shapes a naive detector rejects, taken from where they actually live:
     * `cli/tests/config-command.test.ts`, `cli/scripts/acceptance-110.ts`,
     * `docs/src/content/docs/guides/manage-secrets.mdx`, `cli/tests/ssh-keys.test.ts`.
     * If a future edit adds a pattern-matching fallback, this case fails — which is the only thing
     * standing between this guard and the false-positive wall #278 measured.
     */
    const files = [
      { path: 'cli/tests/config-command.test.ts', text: `const KEY = '${awsExample}'\n` },
      { path: 'docs/guides/manage-secrets.mdx', text: 'SAIP_R2_SECRET_ACCESS_KEY="xyz789ghi012jkl345mno678pqr901stu2"\n' },
      { path: 'cli/tests/ssh-keys.test.ts', text: '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n' },
      { path: 'inference/tests/boot-program.test.ts', text: `SAIP_R2_ACCESS_KEY_ID: '${awsExample}',\n` },
    ]
    // Compare against values that are NOT these strings: presence of a shape must never be the trigger.
    const hits = findCommittedSecrets(files, { SAIP_R2_ACCESS_KEY_ID: secretFixture, SAIP_R2_SECRET_ACCESS_KEY: 'another-live-value-entirely' })
    expect(hits.map((h) => h.file), 'a legitimate example was flagged as a leak').toEqual([])
  })
})

describe('the tracked working tree (#278)', () => {
  const repo = join(import.meta.dirname, '..', '..')
  it('contains none of the values it is told about', () => {
    const files = trackedFiles(repo)
    // The scan must actually scan: an empty file list would make every assertion below vacuously green.
    expect(files.length, 'git ls-files returned nothing; the guard cannot be trusted on an empty input').toBeGreaterThan(200)
    const hits = findCommittedSecrets(
      files.map((f) => ({ path: f, text: readFileSync(join(repo, f), 'utf8') })),
      { SAIP_R2_SECRET_ACCESS_KEY: secretFixture, SAIP_HF_TOKEN: 'hf_' + 'nota' + 'real' + 'token' },
    )
    expect(hits, hits.map((h) => h.display()).join(', ')).toEqual([])
  })
})

/**
 * Live tier: compares the tracked tree against the credentials this checkout actually resolves.
 *
 * Opt-in and reported as skipped when absent, exactly like `live-r2.test.ts` (#249) — a check that passes
 * because the machine happened to have nothing to compare against is worse than one that says it did not
 * run. Values are read in-process and never printed; only names appear in any message.
 */
// NOT `SAIP_*`: `tools/vitest/env-isolation.ts` deletes every `SAIP_`-prefixed variable before any test
// runs (#138), so an opt-in flag under that prefix can never be set from the shell — the tier would be
// permanently skipped and read as green-by-absence. Named after the `LIVE_R2_*` convention instead.
const liveEnvFile = process.env.COMMITTED_SCAN_ENV ?? null
describe.skipIf(!liveEnvFile)('committed bytes hold no live credential values (#278)', () => {
  beforeAll(() => { expect(existsSync(liveEnvFile!), `no env file at ${liveEnvFile}`).toBe(true) })
  it('scans tracked files against the resolved credentials', async () => {
    // ESM has no `require`; the first version of this case threw MODULE_NOT_FOUND, which is indistinguishable
    // in a log from "the scan failed" unless the message is read.
    const { loadEnvFile } = await import('../src/config-source.js')
    const env = loadEnvFile(liveEnvFile!) as Record<string, string>
    // Only credential-shaped NAMES. An endpoint is legitimately committed, and the repo's own sensitivity
    // catalogue says so; treating it as a secret would flag guides/*.
    const values = Object.fromEntries(
      Object.entries(env).filter(([k, v]) => /(SECRET|ACCESS_KEY_ID|TOKEN|PASSPHRASE)/.test(k) && v.length >= 8 && !/^<$/.test(v)),
    )
    expect(Object.keys(values).length, 'the env file resolved no credential values to compare').toBeGreaterThan(0)
    const repo = join(import.meta.dirname, '..', '..')
    const hits = findCommittedSecrets(
      trackedFiles(repo).map((f) => ({ path: f, text: readFileSync(join(repo, f), 'utf8') })),
      values,
    )
    // Names only — this array is printed on failure and must stay safe to paste into an issue.
    expect(hits.map((h) => h.display())).toEqual([])
  })
})

describe('scratch hygiene, found while preparing this guard (#278)', () => {
  it('no commit-message or PR scratch file is tracked', () => {
    /**
     * Adjacent, cheap, and real: `.cm2.txt` reached a commit and `.cm4.txt` reached **staging** through
     * `git add -A`, twice in one goal, after `.gitignore` had been widened for exactly that pattern.
     * Ignore rules do not untrack a file already committed — which is the difference between preventing
     * the next leak and cleaning this one. Asserted, because prose did not hold.
     */
    const offenders = trackedFiles(join(import.meta.dirname, '..', '..')).filter((f) => /^\.(cm|pr|i|c)[0-9]*\.(txt|md)$/.test(f))
    expect(offenders, `scratch files tracked: ${offenders.join(' ')}`).toEqual([])
  })
})
