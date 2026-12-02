/**
 * Scanning tracked repository files for committed secret VALUES (#278).
 *
 * AGENTS.md forbids committing secret values — committed configuration references them **by name** — and
 * until now nothing enforced it. `secret-scan.ts` in the training package inspects generated datasets and
 * config bytes; this inspects what the repository itself will ship.
 *
 * ## Values, not shapes — and the measurement that decided it
 *
 * A shape-based detector over this tree yields **28 matches, all legitimate**: AWS's reserved documentation
 * key `AKIA` + `IOSFODNN` + `7EXAMPLE` (18 sites, deliberately split into fragments just above so this file
 * does not trip the scan it defines), fixtures assigning that same key, worked examples in
 * `manage-secrets.mdx`, and a test keypair. Flagging those trains people to mute the guard, and a muted
 * guard is worse than an absent one because its red stops being investigated.
 *
 * So the comparison is exact-substring against values the caller resolved. Shapes have a place — inside
 * `scanForSecrets`, over generated artifacts that should never contain credential-shaped text — and that
 * place is deliberately not here.
 *
 * ## Reporting
 *
 * A finding is `{ file, name, display() }`. **The value is never stored on the result**, because this
 * report's whole purpose is to be printed in a CI log or pasted into an issue. That constraint is asserted,
 * not assumed.
 */

import { execFileSync } from 'node:child_process'

export interface ScannedFile {
  path: string
  text: string
}

export interface CommittedSecretHit {
  file: string
  /** The credential's NAME — never its value. */
  name: string
  /** Safe to print: file plus name, with no value reachable from it. */
  display(): string
}

/**
 * Files never read, for reasons that are not exemptions from the rule.
 *
 * Binary artifacts and lockfiles are skipped because they are not text, not because they are trusted.
 * Nothing here whitelists a path the way `eslint-disable` does: an entry that says "this source file may
 * contain a secret" would be the rot this whole module exists to prevent.
 */
const SKIP_SUFFIX = ['.png', '.jpg', '.jpeg', '.gif', '.ico', '.woff', '.woff2', '.ttf', '.so', '.dylib', '.exe', '.zst', '.safetensors', '.bin', '.lock', '.pack']

/** Tracked files of the working tree. Empty output is a hard error, not a silent pass. */
export function trackedFiles(repo: string): string[] {
  const out = execFileSync('git', ['-C', repo, 'ls-files', '-z'], { encoding: 'utf8' })
  const list = out.split('\0').filter(Boolean)
  if (list.length === 0) throw new Error(`git ls-files produced nothing in ${repo}; refusing to report a clean tree on an empty input`)
  return list.filter((f) => !SKIP_SUFFIX.some((ext) => f.toLowerCase().endsWith(ext)))
}

/**
 * Which of `values` appear verbatim in `files`.
 *
 * Short values are rejected rather than matched: a 4-character "secret" would collide with ordinary text and
 * turn the guard back into the false-positive wall this module was written to avoid. The floor matches
 * `secret-scan.ts`'s so the two checks agree about what counts as a credential.
 */
export function findCommittedSecrets(
  files: ScannedFile[],
  values: Record<string, string>,
): CommittedSecretHit[] {
  const usable = Object.entries(values).filter(([, v]) => typeof v === 'string' && v.length >= 8)
  if (usable.length === 0) {
    // Called with nothing to compare against, "no hits" means "nothing was checked". Say so loudly rather
    // than returning a green list that reads as a pass.
    throw new Error('findCommittedSecrets: no credential values supplied (or all shorter than 8 characters) — an empty comparison is not a clean result')
  }
  const hits: CommittedSecretHit[] = []
  for (const f of files) {
    for (const [name, value] of usable) {
      if (f.text.includes(value)) hits.push({ file: f.path, name, display: () => `${f.path}: ${name}` })
    }
  }
  return hits
}
