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

import { execFileSync } from 'node:child_process'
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
  /** Source revision for provenance: Git commit or versioned arxiv id. */
  revision?: string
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
  /** Newest publication timestamp observed by a search source (arxiv cursor). */
  latestPublished?: string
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
  /** Branch or tag to clone. Omitted uses the remote's default branch. */
  ref?: string
  /** Maximum number of files to include from this source. Extra files are skipped. */
  maxFiles?: number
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

/** Extensions included when no explicit filter is set. Binary document processors handle PDF/DOCX. */
const DEFAULT_INGEST_EXTENSIONS = new Set([
  '.md', '.mdx', '.txt', '.rst',
  '.py', '.ts', '.js', '.jsx', '.tsx', '.rs', '.go', '.java', '.rb', '.c', '.cpp', '.h',
  '.json', '.yaml', '.yml', '.toml', '.xml', '.html', '.css', '.scss', '.pdf', '.docx',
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
    const maxFiles = config.maxFiles
    const allowedExts = config.allowedExtensions
      ? new Set(config.allowedExtensions.map((e) => e.toLowerCase()))
      : DEFAULT_INGEST_EXTENSIONS

    // Shallow clone to a temp directory
    const cloneDir = mkdtempSync(join(tmpdir(), 'saip-clone-'))
    try {
      const cloneArgs = ['clone', '--depth', '1']
      if (config.ref) cloneArgs.push('--branch', config.ref)
      cloneArgs.push(config.url, cloneDir)
      execFileSync('git', cloneArgs, {
        stdio: 'pipe',
        timeout: 120_000, // 2 minute timeout for clone
      })

      // Get commit SHA
      const commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: cloneDir, encoding: 'utf8' }).trim()

      // List all tracked files
      const fileList = execFileSync('git', ['ls-files'], { cwd: cloneDir, encoding: 'utf8' }).trim()
      if (!fileList) {
        return { source: config.name, timestamp: new Date().toISOString(), documents: [], commitSha }
      }

      const files = fileList.split('\n').filter(Boolean)
      const documents: IngestedDocument[] = []
      const skipped: Array<{ path: string; reason: string }> = []
      let included = 0

      for (const filePath of files) {
        const fullPath = join(cloneDir, filePath)
        const ext = filePath.includes('.') ? '.' + filePath.split('.').pop()!.toLowerCase() : ''

        if (maxFiles !== undefined && included >= maxFiles) {
          skipped.push({ path: filePath, reason: `file limit ${maxFiles} reached` })
          continue
        }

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

        included += 1
        documents.push({
          source: `${config.name}/${filePath}`,
          source_type: 'repository',
          content,
          revision: commitSha,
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

// ─── Arxiv Search Source (#376 Phase 2b) ──────────────────────────────────────

/** Parsed paper metadata from arxiv Atom XML. */
export interface ArxivPaper {
  id: string
  title: string
  abstract: string
  authors: string[]
  categories: string[]
  pdfUrl: string
  published: string
}

/** Configuration for arxiv search. */
export interface ArxivConfig extends Omit<IngestionSourceConfig, 'url'> {
  /** Search query (e.g. 'transformer attention'). */
  query: string
  /** Arxiv category filter (e.g. 'cs.CL', 'cs.LG'). Optional. */
  category?: string
  /** Multiple category filters, combined with OR. Takes precedence over `category`. */
  categories?: string[]
  /** Maximum results to return. Default: 10. */
  maxResults?: number
  /** Inclusive lower publication bound (ISO timestamp) for incremental searches. */
  fromDate?: string
  /** Inclusive upper publication bound (ISO timestamp); defaults to now. */
  toDate?: string
  /** Result order. Incremental collection syncs use ascending so a capped page walks forward. */
  sortOrder?: 'ascending' | 'descending'
}

/** arxiv's submittedDate parameter uses YYYYMMDDHHmm in UTC. */
function arxivDate(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) throw new Error(`invalid arxiv date: ${value}`)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}`
}

/**
 * Parse arxiv Atom XML response into structured paper metadata.
 * Minimal regex-based parser — avoids adding an XML dependency for this single use case.
 */
export function parseArxivAtom(xml: string): ArxivPaper[] {
  const papers: ArxivPaper[] = []
  // Split into <entry> blocks
  const entryRegex = /<entry>([\s\S]*?)<\/entry>/g
  let match: RegExpExecArray | null
  while ((match = entryRegex.exec(xml)) !== null) {
    const entry = match[1]

    const extract = (tag: string): string => {
      const m = entry.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`))
      return m ? m[1].trim() : ''
    }

    const idRaw = extract('id')
    const idMatch = idRaw.match(/(\d{4}\.\d{4,5}(?:v\d+)?)/)
    if (!idMatch) continue

    const title = extract('title').replace(/\s+/g, ' ')
    const abstract = extract('summary').replace(/\s+/g, ' ')
    const published = extract('published')

    // Extract all authors
    const authors: string[] = []
    const authorRegex = /<author>\s*<name>([\s\S]*?)<\/name>\s*<\/author>/g
    let am: RegExpExecArray | null
    while ((am = authorRegex.exec(entry)) !== null) {
      authors.push(am[1].trim())
    }

    // Extract all categories
    const categories: string[] = []
    const catRegex = /<category\s+term="([^"]+)"/g
    let cm: RegExpExecArray | null
    while ((cm = catRegex.exec(entry)) !== null) {
      categories.push(cm[1])
    }

    // Extract PDF link
    const pdfMatch = entry.match(/<link\s+href="([^"]+)"\s+title="pdf"/)
    const pdfUrl = pdfMatch ? pdfMatch[1] : ''

    papers.push({ id: idMatch[1], title, abstract, authors, categories, pdfUrl, published })
  }
  return papers
}

/**
 * Arxiv search ingestion source.
 * Queries the arxiv API, parses the Atom response, and produces documents
 * containing paper abstracts (PDF download deferred to Phase 4c full paper processor).
 */
export const arxivSource: IngestionSource = {
  name: 'arxiv-search',
  type: 'pull',

  async poll(config: IngestionSourceConfig): Promise<DocumentBatch> {
    const cfg = config as unknown as ArxivConfig
    const maxResults = cfg.maxResults ?? 10

    // Build arxiv API query. Multiple categories are ORed before the all-fields clause; a
    // cursor becomes an inclusive submittedDate range so the next sync only sees newer papers.
    const categories = cfg.categories?.length ? cfg.categories : cfg.category ? [cfg.category] : []
    let searchQuery = `all:${encodeURIComponent(cfg.query)}`
    if (categories.length === 1) {
      searchQuery = `cat:${encodeURIComponent(categories[0])}+AND+${searchQuery}`
    } else if (categories.length > 1) {
      searchQuery = `(${categories.map((c) => `cat:${encodeURIComponent(c)}`).join('+OR+')})+AND+${searchQuery}`
    }
    if (cfg.fromDate) {
      const toDate = cfg.toDate ?? new Date().toISOString()
      searchQuery += `+AND+submittedDate:[${arxivDate(cfg.fromDate)}+TO+${arxivDate(toDate)}]`
    }
    const sortOrder = cfg.sortOrder ?? 'descending'
    const url = `https://export.arxiv.org/api/query?search_query=${searchQuery}&max_results=${maxResults}&sortBy=submittedDate&sortOrder=${sortOrder}`

    const response = await fetch(url)
    if (!response.ok) {
      throw new Error(`arxiv API returned ${response.status}: ${response.statusText}`)
    }
    const xml = await response.text()
    const papers = parseArxivAtom(xml)

    const documents: IngestedDocument[] = papers.map((paper) => ({
      source: `${cfg.name}/${paper.id}.md`,
      source_type: 'document' as const,
      // For now, content is paper metadata plus the abstract. Full PDF text is Phase 4c.
      content: new TextEncoder().encode([
        `# ${paper.title}`,
        '',
        `Authors: ${paper.authors.join(', ')}`,
        `Categories: ${paper.categories.join(', ')}`,
        '',
        '## Abstract',
        '',
        paper.abstract,
        '',
      ].join('\n')),
      revision: paper.id,
      tags: [
        `arxiv/${cfg.name}`,
        `arxiv-id:${paper.id}`,
        ...paper.categories.map((c) => `category:${c}`),
        ...paper.authors.slice(0, 3).map((a) => `author:${a}`),
        ...(paper.published ? [`published:${paper.published}`] : []),
      ],
    }))

    const latestPublished = papers
      .map((paper) => paper.published)
      .filter(Boolean)
      .sort()
      .at(-1)

    return {
      source: cfg.name,
      timestamp: new Date().toISOString(),
      documents,
      ...(latestPublished ? { latestPublished } : {}),
    }
  },
}

/** Built-in ingestion sources. New sources register here or via config. */
export const BUILTIN_SOURCES: IngestionSource[] = [githubCloneSource, arxivSource]

/** Find an ingestion source by name. */
export function sourceFor(name: string, registered: IngestionSource[] = BUILTIN_SOURCES): IngestionSource | undefined {
  return registered.find((s) => s.name === name)
}
