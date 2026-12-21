/**
 * Safe, offline config migrations (#422).
 *
 * Only shapes with a mechanical equivalent are rewritten: the pre-#422 hardware tier block named
 * `profiles:` moved to `serviceProfiles:`, and the active tier `profile:` moved to `serviceProfile:`.
 * Model-profile arrays under `profiles:` are left alone. Libraries and legacy adapters remain
 * readable for the compatibility window, but converting them requires choosing collection sources
 * or new composition definitions — this function reports them instead of inventing a shape.
 */
import { parseDocument } from 'yaml'

export interface ConfigMigrationResult {
  text: string
  changes: string[]
  notes: string[]
}

export function migrateConfigYaml(source: string): ConfigMigrationResult {
  const doc = parseDocument(source)
  if (doc.errors.length > 0) {
    throw new Error(`cannot parse saip.yaml: ${doc.errors[0].message}`)
  }
  const js = doc.toJS() as Record<string, unknown> | null
  if (!js || typeof js !== 'object' || Array.isArray(js)) {
    throw new Error('saip.yaml must be a YAML mapping')
  }
  const changes: string[] = []
  const notes: string[] = []

  const profiles = js.profiles
  const hardwareProfiles = !!profiles && typeof profiles === 'object' && !Array.isArray(profiles)
  if (hardwareProfiles) {
    if (js.serviceProfiles === undefined) {
      doc.set('serviceProfiles', profiles)
      doc.delete('profiles')
      changes.push('renamed hardware `profiles:` to `serviceProfiles:`')
    } else {
      notes.push('both a hardware `profiles:` mapping and `serviceProfiles:` are present; left the legacy block untouched because `serviceProfiles:` takes precedence')
    }
  }
  if (typeof js.profile === 'string' && js.serviceProfile === undefined) {
    doc.set('serviceProfile', js.profile)
    doc.delete('profile')
    changes.push('renamed active tier `profile:` to `serviceProfile:`')
  }

  if (Array.isArray(js.libraries) && js.libraries.length > 0) {
    notes.push('`libraries:` left untouched — still readable for compatibility; declare first-class `collections` with sources/selectors before removing it')
  }
  if (Array.isArray(js.adapters) && js.adapters.length > 0) {
    notes.push('legacy `adapters:` left untouched — still readable/served when no profile is declared; move definitions to strategies/profiles or an extension package')
  }

  return { text: doc.toString(), changes, notes }
}
