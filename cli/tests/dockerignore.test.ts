/**
 * `.dockerignore` must exclude the waste without excluding anything a build needs (#284).
 *
 * The failure mode of an ignore list is asymmetric and nasty: too little costs time and can abort the
 * context walk on unreadable files (what actually happened — 18 GB of `var/`, mode 0600 under an unmapped
 * container uid), while too much fails *inside* the build with `COPY failed: file not found`, in a place
 * far from the edit that caused it.
 *
 * So this pairs both directions, as #278 requires of any detector: a positive control (the waste must be
 * excluded) and a resolution control (every path the Dockerfiles COPY must survive). Neither half is
 * decorative — dropping `var/` reintroduces the build failure, and over-broadening (say, a double-star glob over package.json)
 * silently breaks four images.
 *
 * A real `docker build` on a fixture tree would be the strongest check but is far too heavy for CI, which
 * is why this cross-checks the declarations statically and #284 asks for one observed unprivileged build
 * as the human-verified rung.
 */
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..', '..')
const ignorePath = join(repo, '.dockerignore')

function matches(pattern: string, path: string): boolean {
  /**
   * The subset of Docker's ignore semantics this file actually uses, written plainly. A previous version
   * tried to be general with placeholder-token substitution and produced a regex that threw at module
   * load — a guard that cannot load is not a guard, and it is quieter than one that fails.
   */
  const negated = pattern.startsWith('!')
  if (negated) return false
  let body = pattern.trim().replace(/^\/+/, '')
  if (!body || body.startsWith('#')) return false
  const trailing = body.endsWith('/')
  body = body.replace(/\/+$/, '')
  const glob = (txt: string): string =>
    txt
      .split('**')
      .map((part) => part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*'))
      .join('.*')
  const anchored = pattern.includes('/') || body.includes('/')
  const core = glob(body)
  const re = anchored
    ? new RegExp(`^${core}${trailing ? '' : '(?:$|/.*)$'}`)
    // A bare name matches at any depth: `node_modules` must exclude `cli/node_modules/x` too.
    : new RegExp(`(?:^|.*/)${core}${trailing ? '/.*$' : '(?:$|/.*)$'}`)
  return re.test(path)
}

const lines = existsSync(ignorePath) ? readFileSync(ignorePath, 'utf8').split('\n') : []
const patterns = lines.map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
const excluded = (path: string): boolean => patterns.some((pt) => matches(pt, path))

describe('.dockerignore (#284)', () => {
  it('exists — without it, builds upload the whole working tree', () => {
    expect(existsSync(ignorePath), 'no .dockerignore: `docker build` sends every file as context').toBe(true)
    expect(patterns.length, 'the ignore file carries no effective patterns').toBeGreaterThan(8)
  })

  it('excludes the artifacts that broke the build — positive control', () => {
    // The exact shape that produced `checking context: no permission to read from …`.
    expect(excluded('var/model-cache/hub/kernels--x/trees/aa.json'), 'var/ must be excluded').toBe(true)
    expect(excluded('var/adapter-output/train-1/adapter_model.safetensors')).toBe(true)
    expect(excluded('node_modules/foo/index.js')).toBe(true)
    expect(excluded('shared/dist/index.js')).toBe(true)
    expect(excluded('cli/dist/bin.js')).toBe(true)
    expect(excluded('.git/config')).toBe(true)
    expect(excluded('.env')).toBe(true)
  })

  it('keeps everything the Dockerfiles COPY — resolution control', () => {
    /**
     * Derived from the actual Dockerfiles rather than from a list I typed, so the guard tracks the builds.
     * If a COPY source is excluded, the build fails inside the container with `file not found` — distant
     * from the line that caused it.
     */
    const dockerfiles = ['inference/Dockerfile', 'training/Dockerfile', 'training/Dockerfile.worker', 'cli/Dockerfile']
      .filter((f) => existsSync(join(repo, f)))
    expect(dockerfiles.length, 'no Dockerfiles found to check against').toBeGreaterThan(0)

    const copied: string[] = []
    for (const f of dockerfiles) {
      for (const line of readFileSync(join(repo, f), 'utf8').split('\n')) {
        const m = /^\s*COPY\s+(--from=\S+\s+)?(\S.*)$/i.exec(line)
        if (!m) continue
        const parts = m[2].trim().split(/\s+/).slice(0, -1) // drop the destination
        for (const p of parts) if (!p.startsWith('--')) copied.push(p.replace(/^\.\//, ''))
      }
    }
    expect(copied.length, 'no COPY sources parsed; this control would pass vacuously').toBeGreaterThan(0)
    for (const p of copied) {
      // A COPY source is either a file path or a directory prefix; test the path and a sample child.
      expect(excluded(p), `Dockerfile COPYs "${p}" but .dockerignore excludes it`).toBe(false)
      expect(excluded(`${p}/sample.txt`), `Dockerfile COPYs "${p}/" but a child is excluded`).toBe(false)
    }
  })

  it('is listed in the repo so a fresh clone gets it', () => {
    // The context filter only helps if it ships; an untracked .dockerignore fixes one laptop.
    const tracked = readFileSync(join(repo, '.gitignore'), 'utf8')
    expect(tracked.split('\n').some((l) => l.trim() === '.dockerignore'), '.dockerignore must not be gitignored').toBe(false)
  })
})
