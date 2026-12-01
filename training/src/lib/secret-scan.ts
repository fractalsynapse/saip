/**
 * Secret scan over the artifacts a job leaves behind (#197b, Review Focus #7).
 *
 * The rule it enforces is the project's: committed and stored bytes reference secrets by NAME, never
 * by value. The API already refuses `params` whose *name* looks like a credential, and Axolotl config
 * generation refuses a value that looks like a token — but those are shape heuristics. This is the
 * comparison against reality: take the values actually configured in this deployment and check that
 * none of them appear in the dataset, the generated config, or the job record.
 *
 * It runs as a test assertion rather than a runtime scrubber on purpose. Scrubbing on write would
 * "fix" a leak by silently altering training data, which is worse than failing the job: a dataset
 * whose bytes differ from what the model was supposed to learn from is undiagnosable later.
 */

export type ScanArtifacts = Record<string, string | undefined>

/**
 * @returns the names of the artifacts that contain at least one secret value, empty when clean.
 * Values shorter than 8 characters are ignored: a common short string would report a false positive
 * on every corpus that happens to contain it, and a "secret" that short is not worth scanning for.
 */
export function scanForSecrets(artifacts: ScanArtifacts, values: Array<string | undefined>): string[] {
  const secrets = values.filter((v): v is string => typeof v === 'string' && v.length >= 8)
  const dirty: string[] = []
  for (const [name, body] of Object.entries(artifacts)) {
    if (!body) continue
    if (secrets.some((s) => body.includes(s))) dirty.push(name)
  }
  return dirty
}

/** The names a deployment should scan, from the secret catalog's credential entries. */
export const SCANNED_SECRET_NAMES = ['SAIP_R2_SECRET_ACCESS_KEY', 'SAIP_HF_TOKEN', 'SAIP_R2_ACCESS_KEY_ID'] as const

/**
 * Scrub known secret VALUES out of diagnostic text before it is stored (#258).
 *
 * This is deliberately the counterpart to `scanForSecrets`, not a replacement for it. That function is a
 * test-time assertion over bytes the platform controls (dataset, config), because silently rewriting
 * training data would make a corpus undiagnosable later. Diagnostic text is the opposite case: worker
 * stderr is third-party output that this repo has no business persisting verbatim, and a redacted log
 * line loses nothing an operator needs. Axolotl echoes resolved settings into its own log — printed
 * config, telemetry payloads, tracebacks — and whatever it prints flows into `history[].detail`, then
 * into `saip status`, any UI, and every log shipper downstream of the job record.
 *
 * Both a keyed form (`hf_token: <value>`) and a bare value are handled, because a token interpolated into
 * the middle of a sentence has no key prefix to anchor on. Values shorter than 8 chars are ignored, the
 * same threshold as `scanForSecrets`: `token: 1` is configuration, not a credential, and rewriting it
 * would mangle logs while protecting nothing.
 */
export function redactSecrets(text: string, values: Array<string | undefined>): string {
  let out = text
  for (const v of values) {
    if (typeof v !== 'string' || v.length < 8) continue
    // Split-on-occurrence rather than a global regex on the value: credentials contain `$`, `+`, `/` and
    // other characters that are regex metacharacters, and an escaping slip here would fail open.
    out = out.split(v).join('[redacted]')
  }
  // Shape-based pass for credentials the caller did not supply: a deployment may not have resolved every
  // secret name, but an AWS-style key or a bearer token is never legitimate in a log.
  out = out
    .replace(/\b((?:x-amz-credential|awsaccesskeyid|aws_access_key_id|access_key_id)[=:])\s*[A-Za-z0-9/+_-]{12,}/gi, '$1[redacted]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[redacted]')
    .replace(/\b(Bearer\s+[A-Za-z0-9._~+/-]{12,})/gi, '[redacted]')
    .replace(/\b((?:aws_secret_access_key|secret_access_key|hf_token|huggingface_token|api_key|authorization|password|token_secret)(?:"?\s*[:=]\s*"?))(\S{8,})/gi, '$1[redacted]')
  return out
}

/** Names whose *values* a caller should hand to `redactSecrets`; mirrors SCANNED_SECRET_NAMES. */
export const REDACTED_SECRET_NAMES = SCANNED_SECRET_NAMES
