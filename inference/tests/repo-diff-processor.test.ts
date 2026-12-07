/**
 * Repository diff processor tests (#376 Phase 4b).
 *
 * Tests parsing of unified diff output into structured change summaries
 * that identify modified files, changed symbols, and link to the code
 * structure graph from Phase 4a.
 */
import { describe, it, expect } from 'vitest'
import { parseDiff, summarizeChanges, type DiffSummary } from '../src/lib/repo-diff-processor.js'

const SAMPLE_DIFF = `diff --git a/src/utils.ts b/src/utils.ts
index abc1234..def5678 100644
--- a/src/utils.ts
+++ b/src/utils.ts
@@ -10,6 +10,8 @@ export function formatDate(d: Date): string {
   return d.toISOString();
 }
 
+export function parseDate(s: string): Date {
+  return new Date(s);
+}
+
 export function helper() {
-  return oldBehavior();
+  return newBehavior();
 }
diff --git a/src/types.ts b/src/types.ts
new file mode 100644
index 0000000..aaa1111
--- /dev/null
+++ b/src/types.ts
@@ -0,0 +1,5 @@
+export interface Config {
+  port: number;
+  host: string;
+}
diff --git a/README.md b/README.md
index 1112222..3334444 100644
--- a/README.md
+++ b/README.md
@@ -1,3 +1,4 @@
 # My Project
 
 Updated documentation.
+- Added new utils
`

describe('parseDiff — unified diff parsing', () => {
  it('extracts file-level changes from unified diff', () => {
    const files = parseDiff(SAMPLE_DIFF)
    expect(files).toHaveLength(3)
    expect(files.map((f) => f.path)).toContain('src/utils.ts')
    expect(files.map((f) => f.path)).toContain('src/types.ts')
    expect(files.map((f) => f.path)).toContain('README.md')
  })

  it('identifies added, modified, and deleted files', () => {
    const files = parseDiff(SAMPLE_DIFF)
    const typesFile = files.find((f) => f.path === 'src/types.ts')!
    expect(typesFile.status).toBe('added')

    const utilsFile = files.find((f) => f.path === 'src/utils.ts')!
    expect(utilsFile.status).toBe('modified')
  })

  it('extracts added and removed lines', () => {
    const files = parseDiff(SAMPLE_DIFF)
    const utilsFile = files.find((f) => f.path === 'src/utils.ts')!
    expect(utilsFile.addedLines.length).toBeGreaterThan(0)
    expect(utilsFile.removedLines.length).toBeGreaterThan(0)
    expect(utilsFile.addedLines.some((l) => l.includes('parseDate'))).toBe(true)
    expect(utilsFile.removedLines.some((l) => l.includes('oldBehavior'))).toBe(true)
  })

  it('handles empty diff gracefully', () => {
    expect(parseDiff('')).toHaveLength(0)
    expect(parseDiff('\n\n')).toHaveLength(0)
  })
})

describe('summarizeChanges — structured summary', () => {
  it('produces a human-readable summary', () => {
    const files = parseDiff(SAMPLE_DIFF)
    const summary = summarizeChanges(files)

    expect(summary.totalFiles).toBe(3)
    expect(summary.addedFiles).toBe(1)
    expect(summary.modifiedFiles).toBe(2)
    expect(summary.summaryText).toContain('src/types.ts')
    expect(summary.summaryText).toContain('added')
  })

  it('identifies potentially breaking changes (removed exports)', () => {
    const diffWithRemoval = `diff --git a/api.ts b/api.ts
--- a/api.ts
+++ b/api.ts
@@ -1,3 +1,2 @@
-export function deprecatedFn() {}
 export function keepFn() {}
`
    const files = parseDiff(diffWithRemoval)
    const summary = summarizeChanges(files)
    expect(summary.potentialBreakingChanges.length).toBeGreaterThan(0)
    expect(summary.potentialBreakingChanges[0]).toContain('deprecatedFn')
  })

  it('links changes to code symbols when structure is available', () => {
    const files = parseDiff(SAMPLE_DIFF)
    const summary = summarizeChanges(files)

    // The summary should reference the files that changed
    expect(summary.changedFiles.some((f) => f.path === 'src/utils.ts')).toBe(true)
  })
})
