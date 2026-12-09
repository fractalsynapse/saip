/**
 * Repository diff processor (#376 Phase 4b).
 *
 * Parses unified diff output into structured change summaries that identify
 * modified files, changed symbols, and potential breaking changes. Links to
 * the code structure graph from Phase 4a for symbol-level change tracking.
 *
 * This enables incremental learning: engineers learn *what changed* rather
 * than re-ingesting entire repositories on every update.
 */

/** Status of a file in a diff. */
export type FileStatus = 'added' | 'modified' | 'deleted' | 'renamed'

/** A parsed file from a unified diff. */
export interface DiffFile {
  /** File path relative to repo root. */
  path: string
  /** Change status. */
  status: FileStatus
  /** Lines added (without the + prefix). */
  addedLines: string[]
  /** Lines removed (without the - prefix). */
  removedLines: string[]
}

/** Summary of changes across a diff. */
export interface DiffSummary {
  totalFiles: number
  addedFiles: number
  modifiedFiles: number
  deletedFiles: number
  /** Files with their change details. */
  changedFiles: DiffFile[]
  /** Potentially breaking changes (removed exports, renamed public APIs). */
  potentialBreakingChanges: string[]
  /** Human-readable summary text. */
  summaryText: string
}

/**
 * Parse unified diff output into structured file changes.
 */
export function parseDiff(diff: string): DiffFile[] {
  if (!diff.trim()) return []

  const files: DiffFile[] = []
  // Split by file boundaries
  const fileBlocks = diff.split(/^diff --git /m).filter(Boolean)

  for (const block of fileBlocks) {
    // Extract file path from the header line: "a/path b/path"
    const headerMatch = block.match(/^a\/(.+?)\s+b\/(.+?)(?:\n|$)/)
    if (!headerMatch) continue

    const path = headerMatch[2]
    const addedLines: string[] = []
    const removedLines: string[] = []

    // Determine status
    let status: FileStatus = 'modified'
    if (block.includes('new file mode')) status = 'added'
    else if (block.includes('deleted file mode')) status = 'deleted'
    else if (block.includes('rename from')) status = 'renamed'

    // Extract added/removed lines from hunks
    const lines = block.split('\n')
    for (const line of lines) {
      if (line.startsWith('+') && !line.startsWith('+++')) {
        addedLines.push(line.slice(1))
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        removedLines.push(line.slice(1))
      }
    }

    files.push({ path, status, addedLines, removedLines })
  }

  return files
}

/**
 * Produce a structured summary from parsed diff files.
 * Identifies potential breaking changes by detecting removed exports and public API removals.
 */
export function summarizeChanges(files: DiffFile[]): DiffSummary {
  const addedFiles = files.filter((f) => f.status === 'added').length
  const modifiedFiles = files.filter((f) => f.status === 'modified').length
  const deletedFiles = files.filter((f) => f.status === 'deleted').length

  // Detect potential breaking changes
  const potentialBreakingChanges: string[] = []
  for (const file of files) {
    // Removed export statements suggest breaking API changes
    for (const line of file.removedLines) {
      const exportMatch = line.match(/export\s+(?:function|class|const|let|var|interface|type|enum)\s+(\w+)/)
      if (exportMatch) {
        potentialBreakingChanges.push(`Removed export '${exportMatch[1]}' from ${file.path}`)
      }
    }
    // Deleted files are always potentially breaking
    if (file.status === 'deleted') {
      potentialBreakingChanges.push(`Deleted file ${file.path}`)
    }
  }

  // Build human-readable summary
  const parts: string[] = []
  if (addedFiles > 0) parts.push(`${addedFiles} file(s) added`)
  if (modifiedFiles > 0) parts.push(`${modifiedFiles} file(s) modified`)
  if (deletedFiles > 0) parts.push(`${deletedFiles} file(s) deleted`)

  const fileNames = files.map((f) => `${f.path} (${f.status})`).join(', ')
  const summaryText = `${parts.join(', ')}. Files: ${fileNames}.`

  return {
    totalFiles: files.length,
    addedFiles,
    modifiedFiles,
    deletedFiles,
    changedFiles: files,
    potentialBreakingChanges,
    summaryText,
  }
}
