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
 * WHY MAGNITUDE IS A PER-EXAMPLE WEIGHT
 * TRL's stock KTO trainer exposes only two global KTO loss-weight factors
 * (`config.py:1457-1462`: `kto_desirable_weight`, `kto_undesirable_weight`) and no per-sample weight.
 * The worker image therefore ships `saip_kto.SaipKTOTrainer`, selected through generated config
 * `trainer_cls`; it reads each row's `weight` and applies it to that example's KTO loss before the batch
 * mean. This strategy's rows carry that weight. The persisted `bucket` remains for grouping/audit and
 * is not a dataset-level sampling fraction.
 *
 * COLUMN NAMES
 * `prompt` / `completion` / `label` (boolean) / `weight`, per `KTODataset`/`UserDefinedKTOType`
 * (`utils/schemas/datasets.py:314-330`) plus SAIP's weight column. The config half (`rl: kto`,
 * `remove_unused_columns: false`, `trainer_cls`) is in `axolotl-config.ts`, because those are trainer
 * requirements, not row data.
 *
 * Reaction reviews (#422) use the same row contract: their −5..+5 rating supplies the sign and
 * magnitude, human verdicts keep precedence, and the following human message is evidence rather
 * than prompt text. Review guidance/provenance ride in the dataset review-metadata sidecar.
 */
import { Service } from 'cordis'
import { resolveScopes, type LearningJobRecord, type StorageProvider } from '@saip/shared'
import type { FeedbackRecord } from '@saip/shared'
import { correctionStreakTracker, readConversation, sessionsWithVerdicts, readJson, sessionId, type StrategyInput, type StrategyRow, type TrainingStrategyPlugin } from '../lib/strategy.js'
import { assertReferenceReplayIsolation, REFERENCE_STYLE_PREFERENCE_REPLAY, referenceStylePreferenceReplayRows } from '../lib/behavior-reference-replay.js'
import { evaluateCorpusEligibility } from '../lib/phase5-training.js'
import { isHumanVerdict, isLegacySelfRating, isReactionReview, latestReview, matchesMessage, pickVerdict, reviewMetadata } from '../lib/review-feedback.js'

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
      .filter((f): f is FeedbackRecord => !!f && (isHumanVerdict(f) || isLegacySelfRating(f) || isReactionReview(f)))
    const sessionsInView = new Set(sessionKeys.map(sessionId))
    const relevant = feedback.filter((f) => sessionsInView.has(f.session_id))
    const includeImproved = job.params?.include_improved_response === true
    let improvedEmitted = 0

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
      for (const [messageIndex, message] of messages.entries()) {
        const mid = message.id ?? message.message_id
        if (message.role !== 'assistant') {
          streak.observeUser(message.content) // #350: user turns anchor/continue correction streaks
          // #327: report the skip. The live bucket contains three verdicts attached to `user`
          // messages, which is why every exported KTO dataset so far held only a desirable class —
          // correct behaviour, invisible reason. A one-sided preference set that reads as complete is
          // the #247/#314 failure mode: the artifact describes something that did not happen.
          const ratedHere = relevant.find((f) => f.session_id === sid
            && (matchesMessage(f, sid, mid, messageIndex, false) || (f.message_id === undefined && mid === undefined)))
          if (ratedHere) {
            this.notes.push(`${this.name}: verdict ${ratedHere.id} targets a '${message.role}' message`
              + ` (${sid}/${String(mid).slice(0, 12)}) — no preference row can be built from it`)
          }
          continue
        }
        const verdicts = relevant.filter((f) => f.session_id === sid
          && (matchesMessage(f, sid, mid, messageIndex, false) || (f.message_id === undefined && mid === undefined)))
        if (!verdicts.length) {
          streak.observeAssistant(undefined) // unrated assistant: keeps a streak open, anchors nothing
          continue // context inside a pair, never its own preference row
        }
        // Same precedence as #302/#422: a human arrow decides the class; a structured reaction review is
        // next, and a legacy self-rating is the fallback. The model must never override a human arrow.
        const chosen = pickVerdict(verdicts, 'kto')
        if (!chosen) continue
        const review = latestReview(verdicts, 'kto')
        const legacyModel = verdicts.find(isLegacySelfRating)
        const chosenSource = chosen.source ?? 'human'
        // Sign and magnitude come from the scale the accepted verdict was written on (#299/#302/#422).
        let score: number
        let scale: number
        if (chosenSource === 'human') {
          score = chosen.reward as number
          scale = 3
        } else if (chosenSource === 'model-review') {
          score = chosen.rating as number
          scale = 5
        } else if (typeof chosen.approval === 'number') {
          score = chosen.approval
          scale = 5
        } else {
          score = chosen.reward as number
          scale = 3
        }
        if (score === 0) {
          streak.observeAssistant(undefined) // a zero is the absence of a judgement, not a streak event
          continue
        }
        // #350: for the DESIRABLE row of a correction sequence, the prompt must be the original question —
        // anchoring at the correction turn (the nearest user message) hands KTO the answer inside the
        // prompt, the same copy shortcut #347 measured in SFT. Undesirable rows keep #305's contract
        // untouched: the user's reaction after the wrong answer stays in their prompt.
        // A structured review is not a human correction event; keep it neutral in the streak so it
        // cannot rewrite a human correction sequence's prompt anchor.
        const anchor = chosenSource === 'model-review' ? streak.observeAssistant(undefined) : streak.observeAssistant(score)
        const magnitude = Math.min(Math.abs(score), scale)
        const asked = messages.slice(0, messageIndex).reverse().find((m) => m.role === 'user')
        const askedEffective = (anchor && score > 0) ? { content: anchor.question } : asked
        const dimensions: Record<string, number> = {}
        if (legacyModel && legacyModel !== chosen && typeof legacyModel.approval === 'number') {
          dimensions.systemone_approval = legacyModel.approval
        }
        if (review && review !== chosen && typeof review.rating === 'number') {
          dimensions.model_review_rating = review.rating
        }
        rows.push({
          role: 'assistant',
          content: message.content,
          // The prompt is the context before the completion; the following human message is evidence
          // for the label, never text the model sees at inference.
          prompt: askedEffective ? `user: ${askedEffective.content}` : '',
          label: score > 0,
          bucket: bucketFor(magnitude),
          ...(Object.keys(dimensions).length ? { dimensions } : {}),
          weight: magnitude / scale,
          provenance: { session_id: sid, ...(mid ? { message_id: mid } : {}) },
          created_at: chosen.created_at ?? message.created_at ?? '0000-00-00T00:00:00Z',
          ...(review ? { review: reviewMetadata(review, 'original') } : {}),
        })
        // Optional desirable example from the reviewer's improved completion. The human-reaction
        // rating still supplies the label/magnitude and weight for the original row; the improved
        // row is desirable with the same rating-derived weight and keeps the same prompt context
        // (the following human message stays evidence, never prompt text).
        const improved = review?.improved_response
        if (includeImproved && typeof improved === 'string' && improved.trim().length > 0 && improved !== message.content) {
          improvedEmitted += 1
          rows.push({
            role: 'assistant',
            content: improved,
            prompt: askedEffective ? `user: ${askedEffective.content}` : '',
            label: true,
            bucket: bucketFor(magnitude),
            ...(Object.keys(dimensions).length ? { dimensions } : {}),
            weight: magnitude / scale,
            provenance: { session_id: sid, ...(mid ? { message_id: mid } : {}) },
            created_at: chosen.created_at ?? message.created_at ?? '0000-00-00T00:00:00Z',
            review: reviewMetadata(review!, 'improved'),
          })
        }
      }
    }
    if (includeImproved && improvedEmitted === 0) {
      this.notes.push(`${this.name}: include_improved_response was enabled but no reviewer-supplied improved completion was emitted`)
    }
    if (job.params?.reference_style_preference_replay === true) {
      const excludedAnswers = Array.isArray(job.params.heldout_answers) ? job.params.heldout_answers.map(String) : []
      const excludedQuestions = Array.isArray(job.params.heldout_questions) ? job.params.heldout_questions.map(String) : []
      assertReferenceReplayIsolation(REFERENCE_STYLE_PREFERENCE_REPLAY.map((row) => ({ prompt: row.prompt, chosen: row.answer, rejected: row.rejected })), excludedAnswers, excludedQuestions)
      const replayWeight = Math.max(1, Math.min(10, Math.floor(Number(job.params?.replay_weight ?? 1)) || 1))
      const emitted = referenceStylePreferenceReplayRows(replayWeight)
      for (const { row: replay, label } of emitted) {
        rows.push({ role: 'assistant', content: label ? replay.answer : replay.rejected, prompt: `user: ${replay.prompt}`, label, bucket: 'strong', weight: 1, provenance: { session_id: 'reference-style-preference-replay' }, created_at: '1970-01-01T00:00:00Z' })
      }
      ;(this as any).lastReferencePreferenceReplayRows = emitted.length
      ;(this as any).lastReferencePreferenceReplayPairs = REFERENCE_STYLE_PREFERENCE_REPLAY.length
      ;(this as any).lastReferencePreferenceReplayWeight = replayWeight
    }
    const ratings = relevant.map((record) => (record as { rating?: unknown }).rating).filter((rating): rating is number => typeof rating === 'number')
    const eligibility = evaluateCorpusEligibility({
      kind: 'preference', rows: rows.length, sessions: sessionKeys.length, feedbackRecords: relevant.length,
      reviewedRecords: relevant.filter((record) => {
        const r = record as { review_kind?: unknown; review?: unknown; source?: unknown; rating?: unknown; success?: unknown; feedback_text?: unknown; reward?: unknown }
        return r.review_kind !== undefined || r.review !== undefined || r.source === 'model-review' || typeof r.rating === 'number' || typeof r.success === 'boolean' || typeof r.feedback_text === 'string' || typeof r.reward === 'number'
      }).length,
      ratings, minRows: job.profile ? Number(job.params?.min_rows ?? 0) : 0, minReviews: job.profile ? Number(job.params?.min_reviews ?? 0) : 0,
    })
    ;(this as any).lastCorpusEligibility = eligibility
    if (!eligibility.eligible) throw new Error(eligibility.reasons.join('; '))
    if (!rows.length) {
      // Same refusal as the sibling strategy: an empty dataset "succeeds" and un-learns behaviour.
      throw new Error(`${this.name}: no rated turns in the resolved corpus — verdicts are what preference tuning learns from`)
    }
    return rows
  }

  async buildWithMetadata(input: StrategyInput) {
    const rows = await this.build(input)
    return { rows, metadata: { data_quality: { corpus_eligibility: (this as any).lastCorpusEligibility ?? null, reference_style_preference_replay_rows: (this as any).lastReferencePreferenceReplayRows ?? 0, reference_style_preference_replay_pairs: (this as any).lastReferencePreferenceReplayPairs ?? 0, reference_style_preference_replay_weight: (this as any).lastReferencePreferenceReplayWeight ?? 1 } } }
  }
}

declare module 'cordis' { interface Context { weightedKto?: WeightedKtoService } }
