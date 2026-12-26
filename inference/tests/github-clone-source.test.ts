/**
 * GitHub clone ingestion source tests (#376 Phase 2a).
 *
 * Tests the IngestionSource interface for cloning public repositories,
 * extracting file contents as Uint8Array, filtering by extension/size,
 * and producing DocumentBatch entries compatible with the async DocProcessor pipeline.
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execSync } from 'node:child_process'
import { githubCloneSource, type IngestionSourceConfig } from '../src/lib/ingestion-sources.js'

/** Create a local bare git repo with test files for cloning. */
function createTestRepo(files: Record<string, string | Uint8Array>): string {
  const dir = mkdtempSync(join(tmpdir(), 'saip-test-repo-'))
  execSync('git init -b main', { cwd: dir, stdio: 'pipe' })
  execSync('git config user.email "test@test.com"', { cwd: dir, stdio: 'pipe' })
  execSync('git config user.name "Test"', { cwd: dir, stdio: 'pipe' })
  for (const [path, content] of Object.entries(files)) {
    const fullPath = join(dir, path)
    mkdirSync(join(fullPath, '..'), { recursive: true })
    writeFileSync(fullPath, content)
  }
  execSync('git add -A && git commit -m "initial"', { cwd: dir, stdio: 'pipe' })
  return dir
}

describe('GitHub clone ingestion source — basic cloning', () => {
  let repoDir: string

  it('clones a repository and extracts text files as DocumentBatch', async () => {
    repoDir = createTestRepo({
      'README.md': '# Test Repo\n\nHello world.\n',
      'src/index.ts': 'export const x = 1;\n',
      'docs/guide.md': '## Guide\n\nSome docs.\n',
    })

    const config: IngestionSourceConfig = {
      url: repoDir, // local path works as git remote
      name: 'test-repo',
    }
    const batch = await githubCloneSource.poll!(config)

    expect(batch.documents.length).toBe(3)
    expect(batch.source).toBe('test-repo')
    expect(batch.timestamp).toBeDefined()

    // Each document has required fields
    for (const doc of batch.documents) {
      expect(doc.source).toMatch(/^test-repo\//)
      expect(doc.source_type).toBe('repository')
      expect(doc.content).toBeInstanceOf(Uint8Array)
      expect(doc.content.length).toBeGreaterThan(0)
      expect(doc.tags).toContain('github/test-repo')
    }

    rmSync(repoDir, { recursive: true, force: true })
  })

  it('includes PDF and DOCX in the default selection and records each file revision', async () => {
    repoDir = createTestRepo({
      'README.md': '# Binary docs\n',
      'paper.pdf': readFileSync(new URL('./fixtures/sample.pdf', import.meta.url)),
      'manual.docx': readFileSync(new URL('./fixtures/sample.docx', import.meta.url)),
    })

    const batch = await githubCloneSource.poll!({ url: repoDir, name: 'binary-repo' })
    const paths = batch.documents.map((d) => d.source)
    expect(paths).toContain('binary-repo/README.md')
    expect(paths).toContain('binary-repo/paper.pdf')
    expect(paths).toContain('binary-repo/manual.docx')
    expect(batch.commitSha).toBeTruthy()
    expect(batch.documents.every((d) => d.revision === batch.commitSha)).toBe(true)
    rmSync(repoDir, { recursive: true, force: true })
  })

  it('includes every tracked file by default, including images, binaries and extensionless files (#487)', async () => {
    repoDir = createTestRepo({
      'README.md': '# Repo\n',
      'src/tool.mjs': 'export const x = 1\n',
      'assets/logo.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]),
      'LICENSE': 'MIT\n',
      'data.bin': new Uint8Array([0, 1, 2, 255]),
    })
    const batch = await githubCloneSource.poll!({ url: repoDir, name: 'all-files' })
    expect(batch.documents.map((d) => d.source).sort()).toEqual([
      'all-files/LICENSE', 'all-files/README.md', 'all-files/assets/logo.png', 'all-files/data.bin', 'all-files/src/tool.mjs',
    ])
    expect(batch.skipped).toBeUndefined()
    expect(Array.from(batch.documents.find((d) => d.source.endsWith('logo.png'))!.content)).toEqual([0x89, 0x50, 0x4e, 0x47, 0, 1, 2])
    rmSync(repoDir, { recursive: true, force: true })
  })

  it('filters files by allowed extensions', async () => {
    repoDir = createTestRepo({
      'readme.md': '# MD\n',
      'app.py': 'print("hi")\n',
      'image.png': 'fake-png-bytes',
      'data.bin': '\x00\x01\x02',
      'notes.txt': 'plain text\n',
    })

    const batch = await githubCloneSource.poll!({
      url: repoDir,
      name: 'filtered-repo',
      allowedExtensions: ['.md', '.py', '.txt'],
    })

    const paths = batch.documents.map((d) => d.source)
    expect(paths.some((p) => p.endsWith('.md'))).toBe(true)
    expect(paths.some((p) => p.endsWith('.py'))).toBe(true)
    expect(paths.some((p) => p.endsWith('.txt'))).toBe(true)
    expect(paths.some((p) => p.endsWith('.png'))).toBe(false)
    expect(paths.some((p) => p.endsWith('.bin'))).toBe(false)

    rmSync(repoDir, { recursive: true, force: true })
  })

  it('includes files above the former 10 MB default under the 50 MB default', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'saip-test-repo-'))
    try {
      execSync('git init -b main', { cwd: repoDir, stdio: 'pipe' })
      execSync('git config user.email "test@test.com"', { cwd: repoDir, stdio: 'pipe' })
      execSync('git config user.name "Test"', { cwd: repoDir, stdio: 'pipe' })
      writeFileSync(join(repoDir, 'book.txt'), 'x'.repeat(10 * 1024 * 1024 + 1))
      execSync('git add -A && git commit -m "large book"', { cwd: repoDir, stdio: 'pipe' })
      const batch = await githubCloneSource.poll!({ url: repoDir, name: 'default-size-repo' })
      expect(batch.documents.map((d) => d.source)).toContain('default-size-repo/book.txt')
      expect(batch.skipped).toBeUndefined()
    } finally {
      rmSync(repoDir, { recursive: true, force: true })
    }
  })

  it('skips files exceeding maxFileSize', async () => {
    const largeContent = 'x'.repeat(200)
    repoDir = createTestRepo({
      'small.md': '# Small\n',
      'large.md': largeContent,
    })

    const batch = await githubCloneSource.poll!({
      url: repoDir,
      name: 'size-limit-repo',
      maxFileSize: 100, // 100 bytes
    })

    expect(batch.documents).toHaveLength(1)
    expect(batch.documents[0].source).toContain('small.md')
    expect(batch.skipped).toBeDefined()
    expect(batch.skipped!.some((s) => s.path.includes('large.md'))).toBe(true)

    rmSync(repoDir, { recursive: true, force: true })
  })
})

describe('GitHub clone ingestion source — metadata', () => {
  it('tags documents with repo identifier and relative path', async () => {
    const repoDir = createTestRepo({
      'src/lib/utils.ts': 'export function f() {}\n',
      'README.md': '# Hi\n',
    })

    const batch = await githubCloneSource.poll!({
      url: repoDir,
      name: 'my-org/my-repo',
    })

    for (const doc of batch.documents) {
      expect(doc.tags).toContain('github/my-org/my-repo')
      // Relative path tag
      expect(doc.tags!.some((t) => t.startsWith('path:'))).toBe(true)
    }

    rmSync(repoDir, { recursive: true, force: true })
  })

  it('records commit SHA in batch metadata', async () => {
    const repoDir = createTestRepo({ 'file.md': '# Test\n' })

    const batch = await githubCloneSource.poll!({
      url: repoDir,
      name: 'sha-test',
    })

    expect(batch.commitSha).toBeDefined()
    expect(batch.commitSha!.length).toBe(40) // full SHA

    rmSync(repoDir, { recursive: true, force: true })
  })
})

describe('GitHub clone ingestion source — error handling', () => {
  it('rejects when clone fails (invalid URL)', async () => {
    await expect(
      githubCloneSource.poll!({ url: '/nonexistent/path/that/does/not/exist', name: 'bad' }),
    ).rejects.toThrow()
  })

  it('handles empty repository gracefully', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'saip-empty-repo-'))
    execSync('git init -b main', { cwd: repoDir, stdio: 'pipe' })
    execSync('git config user.email "test@test.com"', { cwd: repoDir, stdio: 'pipe' })
    execSync('git config user.name "Test"', { cwd: repoDir, stdio: 'pipe' })
    // Create at least one file so git commit works, then test filtering excludes it
    writeFileSync(join(repoDir, '.gitkeep'), '')
    execSync('git add -A && git commit -m "init"', { cwd: repoDir, stdio: 'pipe' })

    const batch = await githubCloneSource.poll!({
      url: repoDir,
      name: 'empty',
      allowedExtensions: ['.md'], // .gitkeep won't match
    })

    expect(batch.documents).toHaveLength(0)

    rmSync(repoDir, { recursive: true, force: true })
  })
})

describe('GitHub clone ingestion source — bounds and refs', () => {
  it('caps documents at maxFiles and records skipped files', async () => {
    const repoDir = createTestRepo({
      'a.md': '# A\n',
      'b.md': '# B\n',
      'c.md': '# C\n',
    })
    const batch = await githubCloneSource.poll!({
      url: repoDir,
      name: 'limit-test',
      maxFiles: 2,
    })
    expect(batch.documents).toHaveLength(2)
    expect(batch.skipped?.some((s) => /file limit/i.test(s.reason))).toBe(true)
    rmSync(repoDir, { recursive: true, force: true })
  })

  it('clones the requested ref', async () => {
    const repoDir = createTestRepo({ 'README.md': '# Main\n' })
    execSync('git checkout -b feature', { cwd: repoDir, stdio: 'pipe' })
    writeFileSync(join(repoDir, 'README.md'), '# Feature\n')
    execSync('git add -A && git commit -m "feature"', { cwd: repoDir, stdio: 'pipe' })
    const batch = await githubCloneSource.poll!({
      url: repoDir,
      name: 'ref-test',
      ref: 'feature',
    })
    expect(batch.documents).toHaveLength(1)
    expect(new TextDecoder().decode(batch.documents[0].content)).toContain('# Feature')
    rmSync(repoDir, { recursive: true, force: true })
  })
})

describe('IngestionSource interface', () => {
  it('githubCloneSource has correct type and name', () => {
    expect(githubCloneSource.name).toBe('github-clone')
    expect(githubCloneSource.type).toBe('pull')
    expect(typeof githubCloneSource.poll).toBe('function')
  })
})
