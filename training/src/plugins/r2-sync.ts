/**
 * `r2Sync` — promotion from the adapter-output volume to a served version (#198b, §3 P7).
 *
 * The ordering is the design. A promotion becomes visible exactly when `adapters/_index.json` says it
 * is, so:
 *
 *   upload artifacts → read each one back → write the version manifest → **then** move `latest`
 *
 * A crash anywhere before the last write leaves the previous version serving complete bytes. A crash
 * after it means everything the index names has already been verified in storage. The alternative —
 * writing the index first, or keeping a separate `@latest` alias object — is what used to be
 * documented, and it left `@latest` able to point at bytes that were never uploaded. That is the
 * failure Review Focus #9 pins: a dangling version is worse than a stale one, because the stale one
 * still works.
 *
 * Artifacts are immutable per version. Rollback re-points `latest`; it never deletes history, because
 * "which adapter did the traffic that went wrong?" has to stay answerable.
 */
import { createHash } from 'node:crypto'
import { Service } from 'cordis'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import type { AdapterIndex, AdapterLineage, AdapterVersionEntry, KnowledgeCursor, RunCorrelation, StorageProvider } from '@saip/shared'

const INDEX_KEY = 'adapters/_index.json'
const ARTIFACT_FILES = ['adapter_config.json', 'adapter_model.safetensors'] as const

function knowledgeCursorStorageKey(adapter: string, version: number, cursor: KnowledgeCursor): string {
  return `adapters/${adapter}/cursors/${adapterModelName(adapter, version)}/${cursor.collection_digest}.json`
}
import { adapterModelName, padAdapterVersion as pad } from '@saip/shared'

export interface PromoteRequest {
  /** Adapter lineage name, e.g. `coding`. */
  adapter: string
  /** The job that produced the artifact — recorded so a version traces back to its training run. */
  job_id: string
  /** Host directory holding the worker's output (the `adapter-output` volume). */
  path: string
  /** Training record count, from the dataset manifest, for provenance. */
  records?: number
  /** The checkpoint the adapter was trained against; must match the leaf's `base`. */
  base_model?: string
  /** Accepted warm-start parent id, when this artifact continued an earlier adapter. */
  parent?: string
  /** Optuna trial that selected the job params, for gate-time tell (#577). */
  optuna_trial?: number
  optuna_study?: string
  /** Proposed knowledge data cursor from the job; committed to lineage only on leaf-gate commit (#579). */
  cursor?: KnowledgeCursor
  /** Cross-system correlation identity for this training cycle (#581). */
  correlation?: RunCorrelation
}

export interface PromoteResult {
  version: number
  prefix: string
  id: string
}

/**
 * The record a promotion decision leaves behind (#385). `deferred` and `unmeasured` both mean the
 * incumbent still serves; only their reasons differ, and the reason must be readable without
 * re-measuring anything.
 */
export interface PromotionDecision {
  decision: 'committed' | 'deferred' | 'first_version' | 'unmeasured'
  adapter: string
  job_id: string
  /** The staged version this decision is about. */
  version: number
  at: string
  margin?: number
  reason?: string
  candidate: { version: number; fidelity?: number; error?: string }
  incumbent: { version: number; fidelity: number | null } | null
  /** Cross-system correlation identity for the promoted candidate (#581). */
  correlation?: RunCorrelation
}

export class PromotionError extends Error {
  constructor(message: string, readonly code: string) {
    super(message)
    this.name = 'PromotionError'
  }
}

export class R2SyncService extends Service {
  static readonly provide = 'r2Sync'
  private readonly storage: StorageProvider

  constructor(ctx: any, config: { storage: StorageProvider }) {
    super(ctx, 'r2Sync')
    this.storage = config.storage
  }

  private async readIndex(): Promise<AdapterIndex> {
    const raw = await this.storage.get(INDEX_KEY)
    if (!raw) return { adapters: {}, updated_at: new Date().toISOString() }
    try {
      const parsed = JSON.parse(raw) as AdapterIndex
      // A pre-#198b index carried `aliases` and keyed `adapters` by canonical id. Treat it as empty
      // rather than silently promoting over a shape the reader no longer understands: the first
      // promote rebuilds lineage entries from v1, and the old objects remain in the bucket untouched.
      if (!parsed || typeof parsed !== 'object' || (parsed as any).aliases) return { adapters: {}, updated_at: new Date().toISOString() }
      return { adapters: parsed.adapters ?? {}, updated_at: parsed.updated_at }
    } catch {
      return { adapters: {}, updated_at: new Date().toISOString() }
    }
  }

  /**
   * The next version number: past every directory that exists, not just the committed `latest` (#385).
   *
   * With the gate on, a deferred candidate stays staged — bytes and manifest present, index silent.
   * Assigning `latest + 1` after that would hand the NEXT candidate the same prefix: two different
   * artifacts, one directory, a manifest that flips underneath the first. The version counter must
   * count history, not visibility.
   */
  private async nextVersion(adapter: string, committedLatest: number): Promise<number> {
    let highest = committedLatest
    const keys = await this.storage.list(`adapters/${adapter}/`).catch(() => [] as string[])
    for (const key of keys) {
      const m = /^adapters\/[^/]+\/v(\d{6})\//.exec(key)
      if (m) highest = Math.max(highest, Number(m[1]))
    }
    return highest + 1
  }

  /**
   * Steps 1–3 of a promotion: upload, verify by read-back, write the version manifest.
   *
   * A staged version is complete but INVISIBLE: the index has not moved, so `@latest` and every
   * reader that resolves through it never see it — while the inference loader's pinned form
   * (`name@vNNNNNN`, manifest probe) can. That is exactly what makes a pre-commit benchmark
   * possible without publishing anything (#385).
   */
  async stage(req: PromoteRequest): Promise<PromoteResult> {
    const bodies = new Map<string, Buffer>()
    for (const file of ARTIFACT_FILES) {
      const local = join(req.path, file)
      if (!existsSync(local)) {
        throw new PromotionError(`no_artifact: ${file} is missing from ${req.path}`, 'no_artifact')
      }
      const buf = readFileSync(local)
      if (buf.length === 0) {
        throw new PromotionError(`no_artifact: ${file} in ${req.path} is empty`, 'no_artifact')
      }
      bodies.set(file, buf)
    }

    const index = await this.readIndex()
    const lineage: AdapterLineage = index.adapters[req.adapter] ?? { latest: 0, versions: {} }
    const version = await this.nextVersion(req.adapter, lineage.latest)
    const prefix = `adapters/${req.adapter}/v${pad(version)}/`

    // 1. bytes
    for (const [file, buf] of bodies) {
      await this.storage.put(`${prefix}${file}`, buf)
    }

    // 2. verify each object by reading it back, before anything can reference it
    for (const [file, buf] of bodies) {
      // Bytes, not `get`: this comparison is about whether the object stored is the object we wrote,
      // and `get` decodes UTF-8. A `.safetensors` adapter is not valid UTF-8, so the round trip
      // differed for every real promotion even though the upload itself was correct — the failure said
      // "does not match the bytes uploaded" while the bytes were fine. The hermetic loop never saw it
      // because its fake artifact is the ASCII string `fake-lora-weights`.
      const back = await this.storage.getBytes(`${prefix}${file}`)
      if (back === undefined) {
        throw new PromotionError(`verify_failed: ${prefix}${file} is not readable after upload`, 'promotion_failed')
      }
      if (Buffer.from(back).compare(buf) !== 0) {
        throw new PromotionError(`verify_failed: ${prefix}${file} does not match the bytes uploaded`, 'promotion_failed')
      }
    }

    // 2b. accepted data cursor (#579): keyed by this version and the collection snapshot; the
    // proposal's parent is stamped with this version so the next cycle reads it from the accepted
    // parent's manifest. A deferred gate never commits the index entry that points at this key.
    let cursorKey: string | undefined
    if (req.cursor) {
      cursorKey = knowledgeCursorStorageKey(req.adapter, version, req.cursor)
      const acceptedCursor: KnowledgeCursor = { ...req.cursor, parent: adapterModelName(req.adapter, version) }
      const cursorBody = JSON.stringify(acceptedCursor, null, 2)
      await this.storage.put(cursorKey, cursorBody)
      const back = await this.storage.get(cursorKey)
      if (back !== cursorBody) {
        throw new PromotionError(`verify_failed: ${cursorKey} is not readable after upload`, 'promotion_failed')
      }
    }

    // 3. version manifest (still invisible to readers: the index has not moved)
    const at = new Date().toISOString()
    const manifest = {
      id: `${req.adapter}@${pad(version)}`,
      name: req.adapter,
      version,
      base_model: req.base_model ?? '',
      training_run: req.job_id,
      ...(req.parent ? { parent: req.parent } : {}),
      ...(req.optuna_trial !== undefined ? { optuna_trial: req.optuna_trial } : {}),
      ...(req.optuna_study ? { optuna_study: req.optuna_study } : {}),
      ...(cursorKey ? { cursor_key: cursorKey } : {}),
      ...(req.correlation ? { correlation: req.correlation } : {}),
      records: req.records,
      // Structured, with the hashes this function just verified on read-back (#233).
      //
      // `files` used to be a bare `string[]` of names: the promotion verified every object's bytes and
      // then threw the evidence away, so a consumer had to re-derive what it was holding. That is
      // precisely how #233's loader ended up requesting `adapters/…/undefined` from a manifest whose
      // entries it had assumed were objects — a shape mismatch caught by the loop, not by the unit
      // tests, because the loader's own test fixture had invented the same shape independently.
      files: [...bodies.entries()].map(([name, buf]) => ({
        name,
        sha256: createHash('sha256').update(buf).digest('hex'),
        size: buf.length,
      })),
      created_at: at,
      updated_at: at,
    }
    await this.storage.put(`${prefix}manifest.json`, JSON.stringify(manifest, null, 2))

    return { version, prefix, id: manifest.id }
  }

  /** Step 4: the commit. Index last, and only now does @latest move. */
  async commitStage(adapter: string, version: number, entry: AdapterVersionEntry): Promise<void> {
    const index = await this.readIndex()
    const lineage: AdapterLineage = index.adapters[adapter] ?? { latest: 0, versions: {} }
    index.adapters[adapter] = { latest: version, versions: { ...lineage.versions, [String(version)]: entry } }
    index.updated_at = entry.trained_at
    await this.storage.put(INDEX_KEY, JSON.stringify(index, null, 2))
  }

  /** Upload a trained adapter as the next version of its lineage (stage + commit). */
  async promote(req: PromoteRequest): Promise<PromoteResult> {
    const staged = await this.stage(req)
    const at = new Date().toISOString()
    await this.commitStage(req.adapter, staged.version, {
      job_id: req.job_id,
      base_model: req.base_model ?? '',
      trained_at: at,
      ...(req.records !== undefined ? { records: req.records } : {}),
      ...(req.parent ? { parent: req.parent } : {}),
      ...(req.cursor ? { cursor_key: knowledgeCursorStorageKey(req.adapter, staged.version, req.cursor) } : {}),
      ...(req.correlation ? { correlation: req.correlation } : {}),
    })
    return staged
  }

  /**
   * Promotion as a decision with evidence (#385).
   *
   * stage → benchmark candidate + incumbent (back to back, one engine session, the deterministic
   * sample) → commit iff the candidate beats the incumbent by more than `margin`. The verdict is
   * written to `adapters/<name>/decisions/vNNNNNN.json` beside the manifest, because "why is the
   * older version serving?" must be answerable from storage months later.
   *
   * `unmeasured` is its own verdict: a failed evaluation neither commits nor rejects. The incumbent
   * keeps serving and the candidate waits, staged — a broken probe firing this gate in either
   * direction would be the #380 bug wearing a new hat.
   */
  async promoteGated(
    req: PromoteRequest,
    gate: { margin?: number },
    evaluate: (candidateVersion: number, incumbentVersion: number | null) => Promise<{ candidate: number; incumbent: number | null }>,
  ): Promise<PromoteResult & { decision: PromotionDecision }> {
    const staged = await this.stage(req)
    const margin = gate.margin ?? 0.01
    const index = await this.readIndex()
    const incumbent = index.adapters[req.adapter]?.latest ?? 0

    let decision: PromotionDecision
    const at = new Date().toISOString()
    if (!incumbent) {
      // Nothing to protect: the first version commits unconditionally so the adapter can serve at
      // all; the evaluation still runs when possible to record the baseline of its own history.
      let baseline: number | null = null
      let baselineError: string | undefined
      try { baseline = (await evaluate(staged.version, null)).candidate } catch (e) { baselineError = (e as Error).message }
      decision = {
        decision: 'first_version', adapter: req.adapter, job_id: req.job_id, version: staged.version, at,
        candidate: { version: staged.version, ...(baseline !== null ? { fidelity: baseline } : { error: baselineError }) },
        incumbent: null,
      }
    } else {
      try {
        const scores = await evaluate(staged.version, incumbent)
        const beats = scores.candidate > scores.incumbent! + margin
        decision = {
          decision: beats ? 'committed' : 'deferred',
          adapter: req.adapter, job_id: req.job_id, version: staged.version, at, margin,
          candidate: { version: staged.version, fidelity: scores.candidate },
          incumbent: { version: incumbent, fidelity: scores.incumbent },
        }
      } catch (e) {
        decision = {
          decision: 'unmeasured',
          adapter: req.adapter, job_id: req.job_id, version: staged.version, at, margin,
          reason: (e as Error).message,
          candidate: { version: staged.version, error: (e as Error).message },
          incumbent: { version: incumbent, fidelity: null },
        }
      }
    }

    if (req.correlation) decision = { ...decision, correlation: req.correlation }
    if (decision.decision === 'committed' || decision.decision === 'first_version') {
      await this.commitStage(req.adapter, staged.version, {
        job_id: req.job_id,
        base_model: req.base_model ?? '',
        trained_at: at,
        ...(req.records !== undefined ? { records: req.records } : {}),
        ...(req.parent ? { parent: req.parent } : {}),
        ...(req.cursor ? { cursor_key: knowledgeCursorStorageKey(req.adapter, staged.version, req.cursor) } : {}),
        ...(req.correlation ? { correlation: req.correlation } : {}),
      })
    }

    const key = `adapters/${req.adapter}/decisions/${pad(staged.version)}.json`
    await this.storage.put(key, JSON.stringify(decision, null, 2))
    return { ...staged, decision }
  }

  /**
   * Move `latest` back to an earlier version. Artifacts stay put: the point of keeping them is that a
   * later question ("what did that traffic run?") can still be answered.
   */
  async rollback(adapter: string, version: number): Promise<AdapterIndex> {
    const index = await this.readIndex()
    const lineage = index.adapters[adapter]
    if (!lineage) throw new PromotionError(`no lineage for adapter "${adapter}"`, 'unknown_adapter')
    if (!lineage.versions[String(version)]) {
      throw new PromotionError(`version ${version} was never promoted for "${adapter}"`, 'unknown_version')
    }
    lineage.latest = version
    index.updated_at = new Date().toISOString()
    await this.storage.put(INDEX_KEY, JSON.stringify(index, null, 2))
    return index
  }
}
