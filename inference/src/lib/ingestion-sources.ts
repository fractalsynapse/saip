/**
 * Ingestion source plugins (#376 Phase 2a).
 *
 * Parallel to DocProcessor: sources produce DocumentBatch entries that flow through
 * the existing processorFor → storage → index pipeline. Each source declares its
 * type (pull/push/watch) and implements poll() or receive() accordingly.
 *
 * Sources are configured in saip.yaml under `ingestion:` and triggered by the
 * scheduling infrastructure (Phase 2c).
 */

import { execSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

/** A single document produced by an ingestion source. */
export interface IngestedDocument {
  /** Source identifier: `<source-name>/<relative-path>` */
  source: string
  /** Always 'repository' for git clone sources. */
  source_type: 'document' | 'repository' | 'dataset'
  /** Raw file content as bytes — compatible with async DocProcessor (Phase 1d). */
  content: Uint8Array
  /** Classification tags for library filtering. */
  tags: string[]
}

/** Result of an ingestion source poll. */
export interface DocumentBatch {
  /** Source name that produced this batch. */
  source: string
  /** ISO 8601 timestamp of the ingestion run. */
  timestamp: string
  /** Documents extracted from the source. */
  documents: IngestedDocument[]
  /** Files skipped due to size/extension filters. */
  skipped?: Array<{ path: string; reason: string }>
  /** Git commit SHA at time of clone (for incremental updates). */
  commitSha?: string
}

/** Configuration for an ingestion source poll. */
export interface IngestionSourceConfig {
  /** Repository URL or local path to clone. */
  url: string
  /** Human-readable source name, used for tagging and library auto-declaration. */
  name: string
  /** File extensions to include (e.g. ['.md', '.ts']). Undefined = all text files. */
  allowedExtensions?: string[]
  /** Maximum file size in bytes. Files exceeding this are skipped. Default: 10 MB. */
  maxFileSize?: number
}

/**
 * Ingestion source plugin contract.
 * Pull sources implement poll(); push sources implement receive().
 */
export interface IngestionSource {
  name: string
  type: 'pull' | 'push' | 'watch'
  poll?(config: IngestionSourceConfig): Promise<DocumentBatch>
  receive?(payload: unknown): Promise<DocumentBatch>
}

/** Default max file size: 10 MB, matching MAX_BYTES in data-documents.ts. */
const DEFAULT_MAX_FILE_SIZE = 10 * 1024 * 1024

/** Text file extensions included when no explicit filter is set. */
const DEFAULT_TEXT_EXTENSIONS = new Set([
  '.md', '.mdx', '.txt', '.rst',
  '.py', '.ts', '.js', '.jsx', '.tsx', '.rs', '.go', '.java', '.rb', '.c', '.cpp', '.h',
  '.json', '.yaml', '.yml', '.toml', '.xml', '.html', '.css', '.scss',
  '.sh', '.bash', '.zsh', '.sql', '.graphql', '.proto',
])

/**
 * GitHub/git clone ingestion source.
 * Clones a repository (shallow), lists all tracked files, reads them as Uint8Array,
 * and produces a DocumentBatch with auto-generated tags.
 */
export const githubCloneSource: IngestionSource = {
  name: 'github-clone',
  type: 'pull',

  async poll(config: IngestionSourceConfig): Promise<DocumentBatch> {
    const maxFileSize = config.maxFileSize ?? DEFAULT_MAX_FILE_SIZE
    const allowedExts = config.allowedExtensions
      ? new Set(config.allowedExtensions.map((e) => e.toLowerCase()))
      : DEFAULT_TEXT_EXTENSIONS

    // Shallow clone to a temp directory
    const cloneDir = mkdtempSync(join(tmpdir(), 'saip-clone-'))
    try {
      execSync(`git clone --depth 1 "${config.url}" "${cloneDir}"`, {
        stdio: 'pipe',
        timeout: 120_000, // 2 minute timeout for clone
      })

      // Get commit SHA
      const commitSha = execSync('git rev-parse HEAD', { cwd: cloneDir, encoding: 'utf8' }).trim()

      // List all tracked files
      const fileList = execSync('git ls-files', { cwd: cloneDir, encoding: 'utf8' }).trim()
      if (!fileList) {
        return { source: config.name, timestamp: new Date().toISOString(), documents: [], commitSha }
      }

      const files = fileList.split('\n').filter(Boolean)
      const documents: IngestedDocument[] = []
      const skipped: Array<{ path: string; reason: string }> = []

      for (const filePath of files) {
        const fullPath = join(cloneDir, filePath)
        const ext = filePath.includes('.') ? '.' + filePath.split('.').pop()!.toLowerCase() : ''

        // Extension filter
        if (!allowedExts.has(ext)) {
          skipped.push({ path: filePath, reason: `extension ${ext || '(none)'} not in allowed list` })
          continue
        }

        // Size filter
        try {
          const stat = statSync(fullPath)
          if (stat.size > maxFileSize) {
            skipped.push({ path: filePath, reason: `size ${stat.size} exceeds limit ${maxFileSize}` })
            continue
          }
        } catch {
          skipped.push({ path: filePath, reason: 'cannot stat file' })
          continue
        }

        // Read as bytes
        const content = readFileSync(fullPath)

        documents.push({
          source: `${config.name}/${filePath}`,
          source_type: 'repository',
          content,
          tags: [
            `github/${config.name}`,
            `path:${filePath}`,
            `ext:${ext}`,
          ],
        })
      }

      return {
        source: config.name,
        timestamp: new Date().toISOString(),
        documents,
        ...(skipped.length ? { skipped } : {}),
        commitSha,
      }
    } finally {
      // Always clean up temp clone
      rmSync(cloneDir, { recursive: true, force: true })
    }
  },
}

/** Built-in ingestion sources. New sources register here or via config. */
export const BUILTIN_SOURCES: IngestionSource[] = [githubCloneSource]

/** Find an ingestion source by name. */
export function sourceFor(name: string, registered: IngestionSource[] = BUILTIN_SOURCES): IngestionSource | undefined {
  return registered.find((s) => s.name === name)
}
