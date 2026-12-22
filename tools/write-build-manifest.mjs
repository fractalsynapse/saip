#!/usr/bin/env node
/**
 * write-build-manifest — record the CONTENT the build compiled (#413).
 *
 * The program-test staleness gate used to compare wall-clock mtimes (src vs dist entry). git
 * checkout/branch switches refresh mtimes without changing content, and parallel workers perturb
 * ordering — the gate failed on identical bytes and passed on stale ones. This manifest makes the
 * check content-based: the build hashes every source file it compiled; assert-built compares the
 * current tree against that record.
 *
 * Usage (from a package's build script): node ../tools/write-build-manifest.mjs .
 * Writes <pkg>/dist/.build-manifest.json: { files: { <relpath>: <sha256> } }.
 */
import { readdirSync, readFileSync, writeFileSync, statSync, mkdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { createHash } from 'node:crypto'

const pkgRoot = process.argv[2] ?? '.'
const srcRoot = join(pkgRoot, 'src')

function* walk(dir) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name)
    if (ent.isDirectory()) yield* walk(p)
    else if (ent.isFile() && p.endsWith('.ts')) yield p
  }
}

const files = {}
for (const f of walk(srcRoot)) {
  files[relative(pkgRoot, f).split('\\').join('/')] = createHash('sha256').update(readFileSync(f)).digest('hex')
}
const dist = join(pkgRoot, 'dist')
mkdirSync(dist, { recursive: true })
writeFileSync(join(dist, '.build-manifest.json'), JSON.stringify({ files }, null, 2))
process.stderr.write(`[build-manifest] ${Object.keys(files).length} source files hashed into dist/.build-manifest.json\n`)
