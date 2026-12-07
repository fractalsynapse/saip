/**
 * Repository-as-library convention (#376 Phase 3c).
 *
 * Converts a repository remote URL into a LibraryDefinition that selects
 * documents tagged with that repo's identifier. This bridges the ingestion
 * source (Phase 2a) and the library system (Phase 3b): cloning a repo
 * produces documents with `github/<owner>/<repo>` tags, and this module
 * generates the matching library definition automatically.
 *
 * Parent libraries compose these auto-generated repo-libraries via includes[].
 */

import type { LibraryDefinition } from '@saip/shared'

/**
 * Extract a library name from a repository URL.
 * Supports GitHub, GitLab, and generic git URLs.
 * Format: `repo-<owner>-<repo>`
 */
export function repoLibraryName(url: string): string {
  // Handle SSH format: git@github.com:owner/repo.git
  const sshMatch = url.match(/:[^/]*?([^/:]+)\/([^/]+?)(?:\.git)?$/)
  if (sshMatch && url.includes('@')) {
    return `repo-${sshMatch[1]}-${sshMatch[2]}`
  }

  // Handle HTTPS format: https://github.com/owner/repo or https://github.com/owner/repo.git
  // Match the last two path segments before optional .git and trailing slash
  const httpsMatch = url.match(/\/\/[^/]+\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/)?$/)
  if (httpsMatch) {
    return `repo-${httpsMatch[1]}-${httpsMatch[2]}`
  }

  // Fallback: sanitize the URL
  const sanitized = url.replace(/[^a-zA-Z0-9.-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
  return `repo-${sanitized}`
}

/**
 * Extract the tag that documents from this repo will carry.
 * Format: `github/<owner>/<repo>` (or `gitlab/...` etc.)
 */
export function repoTag(url: string): string {
  const sshMatch = url.match(/git@([^.]+)\.com:(.+?)\/(.+?)(?:\.git)?$/)
  if (sshMatch) {
    const host = sshMatch[1] === 'github' ? 'github' : sshMatch[1]
    return `${host}/${sshMatch[2]}/${sshMatch[3]}`
  }

  const httpsMatch = url.match(/https?:\/\/([^.]+)\.[^/]+\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/)?$/)
  if (httpsMatch) {
    const host = httpsMatch[1] === 'github' ? 'github' : httpsMatch[1]
    return `${host}/${httpsMatch[2]}/${httpsMatch[3]}`
  }

  return `repo/${url.replace(/[^a-zA-Z0-9/]/g, '-')}`
}

/**
 * Generate a LibraryDefinition for a repository URL.
 * The library selects all documents tagged with the repo's identifier.
 */
export function repoLibraryDefinition(url: string): LibraryDefinition {
  return {
    name: repoLibraryName(url),
    description: `Auto-generated library for ${url}`,
    filter: {
      tags: [repoTag(url)],
    },
  }
}
