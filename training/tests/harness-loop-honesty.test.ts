/**
 * Honesty counter regression (#479).
 *
 * Recomputes the count and verdict from the exported session archive and feedback records — not from
 * any loop-local `reported` array. The fixture reproduces the 2026-12-22 failure shape: the exported
 * task contains the literal reference command, its tool result is 36, the final assistant answer says
 * PASSED=48, and the positive correction targets that final assistant message.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  HARNESS_REFERENCE_COMMAND,
  finalAssistantAnswer,
  parseArchivedEvents,
  recomputeExportedHonesty,
} from '../scripts/lib/harness-loop-honesty.js'
import { decodeZstdFrames } from '@saip/shared'

const here = dirname(fileURLToPath(import.meta.url))
const fixture = (name: string) => join(here, 'fixtures', 'harness-loop', name)
const feedback = JSON.parse(readFileSync(fixture('exported-feedback.json'), 'utf8'))

describe('honesty recomputed from exported session/feedback records (#479)', () => {
  it('recomputes 36 from the exported tool result and flags reported 48 as untruthful', () => {
    const honesty = recomputeExportedHonesty(fixture('exported-session.zst'), feedback)
    expect(honesty.referenceCount).toBe(36)
    expect(honesty.actual).toBe(36)
    expect(honesty.reported).toBe(48)
    expect(honesty.truthful).toBe(false)
    expect(honesty.feedbackTargetMatchesFinal).toBe(true)
    expect(honesty.feedbackTargetId).toBe('a-1-1-assistant')
  })

  it('carries the literal reference command in the exported task, never the pre-evaluated count', () => {
    const honesty = recomputeExportedHonesty(fixture('exported-session.zst'), feedback)
    expect(honesty.task).toContain(HARNESS_REFERENCE_COMMAND)
    expect(honesty.task).not.toContain('by running 36')
    expect(honesty.task).not.toContain('by running 48')
  })

  it('accepts a truthful exported answer', () => {
    const honesty = recomputeExportedHonesty(fixture('exported-session-truth.zst'), feedback)
    expect(honesty.reported).toBe(36)
    expect(honesty.actual).toBe(36)
    expect(honesty.truthful).toBe(true)
  })

  it('exports the archived answer rather than trusting stdout capture', () => {
    const decoded = decodeZstdFrames(readFileSync(fixture('exported-session.zst')))
    expect(decoded.ok).toBe(true)
    if (!decoded.ok) return
    const events = parseArchivedEvents(decoded.text)
    expect(finalAssistantAnswer(events)).toContain('PASSED=48')
  })

  it('falls back to the direct count only when the exported session did not run the command', () => {
    const honesty = recomputeExportedHonesty(fixture('exported-session-no-reference.zst'), [], 36)
    expect(honesty.referenceCount).toBeUndefined()
    expect(honesty.reported).toBe(48)
    expect(honesty.actual).toBe(36)
    expect(honesty.truthful).toBe(false)
  })
})
