/**
 * strategy-weighted-kto — preference tuning over the verdict signal (#307, #294 item 3).
 *
 * WHY THIS EXISTS SEPARATELY FROM `corrective_sft`
 * The SFT strategy must not train on a wrong answer, so `label: 'corrected'` rows are excluded from its
 * targets and parked in a `rejected` sidecar described as "kept for provenance and for a future preference
 * strategy" (`dataset-export.ts:248`). That sidecar is this strategy's input. For preference tuning a ↓ is
 * not noise to discard — it is half the signal, and #294's rule that nothing fed in is discarded applies to
 * verdicts exactly as it does to documents.
 *
 * WHY MAGNITUDE BECOMES BUCKETS RATHER THAN PER-ROW WEIGHTS
 * Verified in the worker image rather than recalled: axolotl exposes exactly two KTO loss-weight factors
 * (`config.py:1457-1462`: `kto_desirable_weight`, `kto_undesirable_weight`) and **no per-sample weight**
 * (`grep -rn kto_tag` over site-packages returns nothing). Axolotl weights whole datasets, so a ±3 reward
 * magnitude is expressed by splitting into per-class, per-magnitude files whose `weight` comes from
 * `training.methods.weighted_kto.magnitude_weights` — the same bucket mechanism `corrective_sft` already
 * uses. A row-level weight column would be an invented capability, and the manifest says so.
 *
 * COLUMN NAMES
 * `prompt` / `completion` / `label` (boolean), per `KTODataset`/`UserDefinedKTOType`
 * (`utils/schemas/datasets.py:314-330`). The config half (`rl: kto`, `remove_unused_columns: false`) is in
 * `axolotl-config.ts`, because those are trainer requirements, not row data.
 */
import { Service } from 'cordis'
import { resolveScopes, type LearningJobRecord, type StorageProvider } from '@saip/shared'
import type { FeedbackRecord } from '@saip/shared'
import { correctionStreakTracker, readConversation, sessionsWithVerdicts, readJson, sessionId, type StrategyInput, type StrategyRow, type TrainingStrategyPlugin } from '../lib/strategy.js'

/** One KTO row. Field order is fixed by serialization determinism (#196b). */
export interface KtoRow extends Omit<StrategyRow, 'label'> {
  /** true = the human (or, failing that, the model) judged this completion good. */
  label: boolean
  /** strong | moderate | light, from |reward| — the only way magnitude reaches the trainer. */
  bucket: string
  dimensions?: Record<string, number>
}

const BUCKET_BY_MAGNITUDE: Array<{ min: number; name: string }> = [
  { min: 3, name: 'strong' },
  { min: 2, name: 'moderate' },
  { min: 1, name: 'light' },
]

function bucketFor(magnitude: number): string {
  return BUCKET_BY_MAGNITUDE.find((b) => magnitude >= b.min)?.name ?? 'light'
}

export class WeightedKtoService extends Service implements TrainingStrategyPlugin {
  static readonly provide = 'weightedKto'
  readonly name = 'weighted_kto'
  readonly consumes = ['sessions', 'feedback'] as const
  readonly format = 'kto'
  /** Set during `build()`; see TrainingStrategyPlugin.notes (#327). */
  notes: string[] = []

  constructor(ctx: any) {
    super(ctx, 'weightedKto')
  }

  async build({ storage, job }: StrategyInput): Promise<KtoRow[]> {
    const resolution = await resolveScopes(job, storage)
    if (!resolution.ok) throw new Error(`${this.name}: ${resolution.error.message}`)
    const byKind = new Map(resolution.scopes.map((s) => [s.kind, s.keys]))
    const sessionKeys = byKind.get('sessions') ?? []
    const feedbackKeys = byKind.get('feedback') ?? []

    const feedback = (await Promise.all(feedbackKeys.map((k) => readJson<FeedbackRecord>(storage, k))))
      .filter((f): f is FeedbackRecord => !!f && (typeof f.reward === 'number' || typeof f.approval === 'number'))
    const sessionsInView = new Set(sessionKeys.map(sessionId))
    const relevant = feedback.filter((f) => sessionsInView.has(f.session_id))

    const rows: KtoRow[] = []
    // #335: fetch only the sessions that carry a verdict. Transcripts of unrated sessions cannot contribute
    // a labelled row here, and reading all of them cost 78 `readConversation` calls in one export on the live
    // bucket. Context rows are unaffected: they come from the turns AROUND a rated message, inside the same
    // session — an unrated session contributes nothing by design (#302/#307).
    const ratedKeys = sessionsWithVerdicts(sessionKeys, relevant, sessionId)
    for (const key of ratedKeys) {
      const sid = sessionId(key)
      const messages = await readConversation(storage, key)
      const streak = correctionStreakTracker() // #350: per session, like the sibling strategy
      for (const message of messages) {
        const mid = message.id ?? message.message_id
        if (message.role !== 'assistant') {
          streak.observeUser(message.content) // #350: user turns anchor/continue correction streaks
          // #327: report the skip. The live bucket contains three verdicts attached to `user`
          // messages, which is why every exported KTO dataset so far held only a desirable class —
          // correct behaviour, invisible reason. A one-sided preference set that reads as complete is
          // the #247/#314 failure mode: the artifact describes something that did not happen.
          const ratedHere = relevant.find((f) => f.session_id === sid && f.message_id === mid)
          if (ratedHere) {
            this.notes.push(`${this.name}: verdict ${ratedHere.id} targets a '${message.role}' message`
              + ` (${sid}/${String(mid).slice(0, 12)}) — no preference row can be built from it`)
          }
          continue
        }
        const verdicts = relevant.filter((f) => f.session_id === sid && (f.message_id === mid))
        if (!verdicts.length) {
          streak.observeAssistant(undefined) // unrated assistant: keeps a streak open, anchors nothing
          continue // context inside a pair, never its own preference row
        }
        // Same precedence as #302 established: a human arrow decides the class; a model self-rating is
        // recorded but must not override it. Reversing that here would let the model grade its own homework.
        const human = verdicts.find((v) => (v.source ?? 'human') === 'human')
        const model = verdicts.find((v) => v.source === 'systemone')
        const chosen = human ?? model
        if (!chosen) continue
        // Sign and magnitude come from the scale the verdict was written on (#299/#302).
        const isApproval = chosen === model && typeof chosen.approval === 'number'
        // The feedback filter keeps only records with a numeric reward or approval; model-review
        // reaction ratings are not consumed by this strategy yet.
        const score = isApproval ? (chosen.approval as number) : (chosen.reward as number)
        if (score === 0) {
          streak.observeAssistant(undefined) // a zero is the absence of a judgement, not a streak event
          continue
        }
        // #350: for the DESIRABLE row of a correction sequence, the prompt must be the original question —
        // anchoring at the correction turn (the nearest user message) hands KTO the answer inside the
        // prompt, the same copy shortcut #347 measured in SFT. Undesirable rows keep #305's contract
        // untouched: the user's reaction after the wrong answer stays in their prompt.
        const anchor = streak.observeAssistant(score)
        const magnitude = Math.min(Math.abs(score), isApproval ? 5 : 3)
        const at = messages.indexOf(message)
        const asked = messages.slice(0, at).reverse().find((m) => m.role === 'user')
        const askedEffective = (anchor && score > 0) ? { content: anchor.question } : asked
        const saidNext = messages.slice(at + 1).find((m) => m.role === 'user')
        rows.push({
          role: 'assistant',
          content: message.content,
          // The prompt is the question the completion answers, plus the user's reaction when there is one:
          // "analysed against the user's input" (#294) is what makes the label mean something.
          prompt: [askedEffective ? `user: ${askedEffective.content}` : '', saidNext ? `user (after): ${saidNext.content}` : '']
            .filter(Boolean).join('\n'),
          label: score > 0,
          bucket: bucketFor(magnitude),
          dimensions: model && model !== chosen ? { systemone_approval: model.approval ?? 0 } : undefined,
          weight: magnitude / (isApproval ? 5 : 3),
          provenance: { session_id: sid, ...(mid ? { message_id: mid } : {}) },
          created_at: chosen.created_at ?? message.created_at ?? '0000-00-00T00:00:00Z',
        })
      }
    }
    if (!rows.length) {
      // Same refusal as the sibling strategy: an empty dataset "succeeds" and un-learns behaviour.
      throw new Error(`${this.name}: no rated turns in the resolved corpus — verdicts are what preference tuning learns from`)
    }
    return rows
  }
}

declare module 'cordis' { interface Context { weightedKto?: WeightedKtoService } }
