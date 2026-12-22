/**
 * assert-built — the CONTENT-based staleness gate for program tests (#413).
 *
 * Replaces the wall-clock mtime comparison (src newer than dist entry) that git checkouts and
 * parallel workers perturbed: identical bytes failed the gate after a branch switch, and the
 * ordering was never a proof that dist matches src. The build records a sha256 manifest of every
 * source file it compiled (tools/write-build-manifest.mjs); this check re-hashes the current tree
 * and compares both directions — changed, added, or removed source all mean dist is stale.
 *
 * Usage in a program test: assertBuilt(pkgRoot, 'dist/index.js')
 */
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs'
import { join, relative } from 'node:path'
import { createHash } from 'node:crypto'

function* walkTs(dir) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name)
    if (ent.isDirectory()) yield* walkTs(p)
    else if (ent.isFile() && p.endsWith('.ts')) yield p
  }
}

export function assertBuilt(pkgRoot, entryRel = 'dist/index.js') {
  const entry = join(pkgRoot, entryRel)
  if (!existsSync(entry)) throw new Error(`${entry} is missing — run pnpm -r build before pnpm -r test`)
  const manifestPath = join(pkgRoot, 'dist', '.build-manifest.json')
  if (!existsSync(manifestPath)) {
    throw new Error('dist/.build-manifest.json is missing — rebuild (the build records the source content it compiled)')
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')).files ?? {}
  const current = {}
  for (const f of walkTs(join(pkgRoot, 'src'))) {
    current[relative(pkgRoot, f).split('\\').join('/')] = createHash('sha256').update(readFileSync(f)).digest('hex')
  }
  const stale = []
  for (const [f, hash] of Object.entries(current)) {
    if (manifest[f] !== hash) stale.push(f)
  }
  for (const f of Object.keys(manifest)) {
    if (!(f in current)) stale.push(`${f} (removed)`)
  }
  if (stale.length) {
    throw new Error(`dist/ does not match the current source content (${stale.slice(0, 5).join(', ')}${stale.length > 5 ? ', …' : ''}) — rebuild before testing the program`)
  }
  void statSync
}
