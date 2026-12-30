/**
 * `corrective_sft` — the first strategy plugin, and the one that closes the loop (#196b).
 *
 * It joins sessions to feedback on the keys the records actually carry (`session_id`,
 * `message_id`, `reward ∈ [-3, 3]`, `confidence`) and produces weighted SFT rows. The rule that
 * makes this *learning* rather than *memorizing the transcript* is the one that is easy to get
 * wrong: a message nobody rated is context. It stays in the conversation so the model sees what it
 * was asked, and it carries no weight and no label, so it is never a target. Rate one reply and the
 * surrounding turns should not become training signal for it.
 *
 * Weight is `|reward| / 3` with the sign moved into `label`, so a strong correction and a strong
 * confirmation have the same magnitude — the trainer decides how to use each, the dataset does not
 * hide the difference in a negative number a loss function would treat as "less important".
 *
 * Success reviews (#422) extend the same join: a human verdict keeps precedence over the review;
 * otherwise a success review supplies the target, using a reviewer-improved response when supplied
 * and carrying strengths/guidance/reviewer provenance into the exported dataset.
 */
import { Service } from 'cordis'
import { resolveScopes, type LearningJobRecord, type StorageProvider } from '@saip/shared'
import { correctionStreakTracker, readConversation, sessionsWithVerdicts, readJson, sessionId, type SessionMessage, type StrategyInput, type StrategyRow, type TrainingStrategyPlugin } from '../lib/strategy.js'
import { BEHAVIOR_REFERENCE_REPLAY } from '../lib/behavior-reference-replay.js'
import { evaluateCorpusEligibility } from '../lib/phase5-training.js'
import { isHumanVerdict, isLegacySelfRating, isSuccessReview, latestReview, matchesMessage, pickVerdict, reviewMetadata } from '../lib/review-feedback.js'
import type { FeedbackRecord } from '@saip/shared'

// FeedbackRecord is imported from @saip/shared (#301). This file kept its own copy, so the fields
// added in #299 (source, approval, pair_message_id) were invisible to the only consumer that has to
// distinguish a human arrow from a model self-rating. An additive shared field is additive only if
// every reader stops re-declaring the type (#247, same fix as the inference gateway's writer).

const REWARD_MAGNITUDE = 3
/** The model self-rating scale (#299/#301): -5..+5, so its weights normalise against 5, not 3. */
const APPROVAL_MAGNITUDE = 5

export class CorrectiveSftService extends Service implements TrainingStrategyPlugin {
  static readonly provide = 'correctiveSft'
  readonly name = 'corrective_sft'
  readonly consumes = ['sessions', 'feedback'] as const
  readonly format = 'axolotl_sft'
  /** Set during `build()`; see TrainingStrategyPlugin.notes (#327). */
  notes: string[] = []

  constructor(ctx: any) {
    super(ctx, 'correctiveSft')
  }

  async build({ storage, job }: StrategyInput): Promise<StrategyRow[]> {
    const resolution = await resolveScopes(job, storage)
    if (!resolution.ok) throw new Error(`${this.name}: ${resolution.error.message}`)

    const byKind = new Map(resolution.scopes.map((s) => [s.kind, s.keys]))
    const sessionKeys = byKind.get('sessions') ?? []
    const feedbackKeys = byKind.get('feedback') ?? []

    const feedback = (await Promise.all(feedbackKeys.map((k) => readJson<FeedbackRecord>(storage, k))))
      .filter((f): f is FeedbackRecord => !!f && (isHumanVerdict(f) || isLegacySelfRating(f) || isSuccessReview(f)))
    // Only feedback pointing at a session this job actually resolved. Rating a conversation in
    // another user's session must not silently import it into this dataset.
    const sessionsInView = new Set(sessionKeys.map(sessionId))
    const relevant = feedback.filter((f) => sessionsInView.has(f.session_id))

    const rows: StrategyRow[] = []
    // #335: fetch only the sessions that carry a verdict. Transcripts of unrated sessions cannot contribute
    // a labelled row here, and reading all of them cost 78 `readConversation` calls in one export on the live
    // bucket. Context rows are unaffected: they come from the turns AROUND a rated message, inside the same
    // session — an unrated session contributes nothing by design (#302/#307).
    const ratedKeys = sessionsWithVerdicts(sessionKeys, relevant, sessionId)
    // One tracker per session below: the correction sequence cannot span sessions (#350).
    for (const key of ratedKeys) {
      const sid = sessionId(key)
      const messages = await readConversation(storage, key)
      const streak = correctionStreakTracker()
      for (const [messageIndex, message] of messages.entries()) {
        const mid = message.id ?? message.message_id
        const candidates = relevant.filter((f) => matchesMessage(f, sid, mid, messageIndex, true))
        const rated = pickVerdict(candidates, 'sft')
        const reviewRecord = latestReview(candidates, 'sft')
        let verdict = rated
        // #327: a verdict on a non-assistant message says nothing about the model's output. Without
        // this, the row below carried `role: message.role`, so an ↑ the operator meant for a reply
        // would make the HUMAN'S OWN TEXT a labelled target. Measured on the durable bucket: three
        // records (fb-20261202-001, fb-20261203-001, fb-20261204-001) reference `user` message ids.
        // The verdict is dropped from targeting and REPORTED — a corpus that quietly lost its only
        // negative signal is worse than one that says it has none.
        if (verdict && message.role !== 'assistant') {
          this.notes.push(`${this.name}: verdict ${verdict.id} targets a '${message.role}' message`
            + ` (${sid}/${String(mid).slice(0, 12)}) — kept as context, not a target`)
          verdict = undefined
        }
        const created = message.created_at ?? verdict?.created_at ?? reviewRecord?.created_at ?? '0000-00-00T00:00:00Z'
        if (!verdict) {
          // Context only: no weight, no label. See the header — this is the load-bearing branch.
          if (message.role === 'user') streak.observeUser(message.content)
          else streak.observeAssistant(undefined) // unrated assistant: keeps a streak open, anchors nothing
          rows.push({ role: message.role, content: message.content, ...(mid ? { provenance: { session_id: sid, message_id: mid } } : {}), created_at: created })
          continue
        }
        if (verdict.source === 'model-review' && reviewRecord) {
          const improved = typeof reviewRecord.improved_response === 'string' && reviewRecord.improved_response.trim().length > 0
            ? reviewRecord.improved_response
            : undefined
          const contentSource = improved ? 'improved' as const : 'original' as const
          const content = improved ?? message.content
          const label = improved !== undefined || reviewRecord.success === true ? 'correct' as const : 'corrected' as const
          // Review-derived targets have no numeric reward; a controlled success/improvement trains at
          // full strength. Unsuccessful turns without an improvement stay in the rejected sidecar.
          rows.push({
            role: message.role,
            content,
            provenance: { session_id: sid, ...(mid ? { message_id: mid } : {}) },
            created_at: created,
            weight: 1,
            label,
            review: reviewMetadata(reviewRecord, contentSource),
          })
          streak.observeAssistant(undefined)
          continue
        }
        // |reward| / 3, clamped — the design record's formula, applied literally.
        //
        // `confidence` is read from the record and deliberately NOT multiplied in. Scaling loss
        // weights by a self-reported 0–1 figure would make the dataset depend on a number nothing
        // has calibrated, and the effect is invisible in the bytes: two runs differing only because
        // a user moved a slider would look like nondeterminism. It stays available to a later
        // strategy that earns it, and #196b's determinism claim is stronger for the restraint.
        // Magnitude and sign come from whichever scale the verdict was written on (#301). A
        // systemone self-rating carries `approval` on -5..5 and leaves `reward` at 0, so reading
        // `reward` alone would label a -4 self-rating as a positive row: the sign is the signal, and
        // taking it from the wrong field inverts the lesson. Human arrows keep |reward| / 3 unchanged.
        const isSelfRating = (verdict.source ?? 'human') === 'systemone'
        const magnitude = isSelfRating ? APPROVAL_MAGNITUDE : REWARD_MAGNITUDE
        // This branch is human/legacy feedback with a numeric scale; model-review success rows were
        // handled above, and any review attached to a human-controlled row is guidance metadata only.
        const score = isSelfRating ? (verdict.approval ?? 0) : (verdict.reward as number)
        const weight = Math.min(Math.abs(score), magnitude) / magnitude
        // #350: recall extraction — a positive completing a correction sequence trains from the QUESTION
        // alone, never from the correction that spells out the answer (#347 measured copy-shaped rows
        // installing nothing). Negatives and ordinary positives are untouched.
        const anchor = streak.observeAssistant(score)
        const review = reviewRecord ? reviewMetadata(reviewRecord, 'original') : undefined
        rows.push({
          role: message.role,
          content: message.content,
          provenance: { session_id: sid, ...(mid ? { message_id: mid } : {}) },
          created_at: created,
          weight,
          label: score > 0 ? 'correct' : 'corrected',
          ...(anchor && score > 0 ? { instruction_context: [{ role: 'user', content: anchor.question }] } : {}),
          ...(review ? { review } : {}),
        })
      }
    }

    const ratings = relevant.map((record) => (record as { rating?: unknown }).rating).filter((rating): rating is number => typeof rating === 'number')
    const eligibility = evaluateCorpusEligibility({
      kind: 'behavior', rows: rows.length, sessions: sessionKeys.length, feedbackRecords: relevant.length,
      reviewedRecords: relevant.filter((record) => {
        const r = record as { review_kind?: unknown; review?: unknown; source?: unknown; rating?: unknown; success?: unknown; feedback_text?: unknown; reward?: unknown }
        return r.review_kind !== undefined || r.review !== undefined || r.source === 'model-review' || typeof r.rating === 'number' || typeof r.success === 'boolean' || typeof r.feedback_text === 'string' || typeof r.reward === 'number'
      }).length,
      ratings, minRows: job.profile ? Number(job.params?.min_rows ?? 0) : 0, minReviews: job.profile ? Number(job.params?.min_reviews ?? 0) : 0,
    })
    if (job.params?.reference_style_replay === true) {
      for (const replay of BEHAVIOR_REFERENCE_REPLAY) {
        rows.push({ role: 'user', content: replay.prompt, provenance: { session_id: 'reference-style-replay' } as never, created_at: '1970-01-01T00:00:00Z' })
        rows.push({ role: 'assistant', content: replay.answer, provenance: { session_id: 'reference-style-replay' } as never, created_at: '1970-01-01T00:00:00Z', weight: 1, label: 'correct' })
      }
      ;(this as any).lastReferenceReplayRows = BEHAVIOR_REFERENCE_REPLAY.length
    }
    ;(this as any).lastCorpusEligibility = eligibility
    if (!eligibility.eligible) throw new Error(eligibility.reasons.join('; '))
    if (!rows.some((r) => r.label)) {
      // Every row being context means the join produced nothing to learn from — a dataset of pure
      // context trains the model on its own past answers. Fail the export instead.
      throw new Error(`${this.name}: resolved ${rows.length} messages but none carry usable feedback`
        + (this.notes.length ? ` (${this.notes.length} verdict(s) ignored — ${this.notes[0]})` : '')
        + ' — nothing to correct. Refusing to export a context-only dataset.')
    }
    return rows
  }

  async buildWithMetadata(input: StrategyInput) {
    const rows = await this.build(input)
    return { rows, metadata: { data_quality: { corpus_eligibility: (this as any).lastCorpusEligibility ?? null, reference_style_replay_rows: (this as any).lastReferenceReplayRows ?? 0 } } }
  }
}





/** Plain object form for registry composition, so `createApp()` can install it without a context. */
export const CORRECTIVE_SFT_PROVIDER = CorrectiveSftService

export function asPlugin(service: CorrectiveSftService): TrainingStrategyPlugin {
  const metadata = (service as unknown as { buildWithMetadata?: (i: StrategyInput) => Promise<unknown> }).buildWithMetadata
  return {
    name: service.name, consumes: [...service.consumes], format: service.format, build: (i: StrategyInput) => service.build(i),
    // The graph-enriched knowledge strategy returns snapshot/coverage metadata alongside its rows.
    // Dropping this method in the registry wrapper silently discards graph_metadata.jsonl and the
    // manifest graph_context block even though the rows were enriched (#573).
    ...(typeof metadata === 'function'
      ? { buildWithMetadata: (i: StrategyInput) => metadata.call(service, i) as never }
      : {}),
  }
}

export type { LearningJobRecord }
