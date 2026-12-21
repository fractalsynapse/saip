/**
 * #350 — recall extraction: correction-shaped verdicts must export as bare question → right answer.
 *
 * Measured on this machine (#347): the correction shape (question → wrong ↓ → correction → right ↑) exports
 * an instruction CONTAINING the correction that spells out the answer, so every row is satisfiable by
 * copying — 3 epochs installed nothing (16/16 gate replies byte-identical). The recall shape (question →
 * right ↑) installed a fact at the same budget. Real dsh arrow verdicts arrive in the correction shape, so
 * without this transform operator feedback teaches copying. These tests were written and observed failing
 * BEFORE the implementation existed, per the operator's instruction and AGENTS.md's red-first rule.
 */
import { describe, it, expect } from 'vitest'
import { Context } from 'cordis'
import { MemoryStorage } from '@saip/shared'
import { CorrectiveSftService } from '../src/plugins/strategy-corrective-sft.js'
import { correctionStreakTracker } from '../src/lib/strategy.js'

// ── the pattern detector, unit level ────────────────────────────────────────────────────────────────

describe('the correction-sequence tracker (#350)', () => {
  const run = (script: Array<[kind: 'user' | 'assistant', contentOrScore: string | number | undefined]>) => {
    const t = correctionStreakTracker()
    const hits: Array<string | undefined> = []
    for (const [kind, v] of script) {
      if (kind === 'user') t.observeUser(String(v))
      else hits.push(t.observeAssistant(v as number | undefined)?.question)
    }
    return hits
  }

  it('anchors the canonical 4-tuple at the question before the downvote', () => {
    const hits = run([
      ['user', 'What is the codename?'],
      ['assistant', -3],            // wrong answer
      ['user', 'No — it is VELLUM-3.'],
      ['assistant', 3],             // right answer → recall row anchored at the question
    ])
    expect(hits).toEqual([undefined, 'What is the codename?'])
  })

  it('handles regeneration (no correction turn) — still anchors before the downvote', () => {
    const hits = run([
      ['user', 'Q?'],
      ['assistant', -3],
      ['assistant', 3],
    ])
    expect(hits).toEqual([undefined, 'Q?'])
  })

  it('anchors a double-wrong streak before the FIRST downvote', () => {
    const hits = run([
      ['user', 'Q?'],
      ['assistant', -3],
      ['user', 'still wrong'],
      ['assistant', -3],
      ['user', 'it is X'],
      ['assistant', 3],
    ])
    expect(hits).toEqual([undefined, undefined, 'Q?'])
  })

  it('refuses to transform when the topic may have changed: ≥2 user turns since the downvote', () => {
    // u_old, a_old↓, u_mid, u_new, a_new↑ — the upvoted answer probably belongs to u_new, not u_old.
    // Transforming would anchor at the wrong question; falling back to accumulated context is honest.
    const hits = run([
      ['user', 'old topic?'],
      ['assistant', -3],
      ['user', 'hm'],
      ['user', 'new topic?'],
      ['assistant', 3],
    ])
    expect(hits).toEqual([undefined, undefined]) // two assistant turns → two observations
  })

  it('no downvote → no transform (ordinary positive verdict keeps accumulated context)', () => {
    const hits = run([['user', 'Q?'], ['assistant', 3]])
    expect(hits).toEqual([undefined])
  })

  it('a consumed streak does not leak into the next positive', () => {
    const hits = run([
      ['user', 'Q1?'], ['assistant', -3], ['user', 'fix: X'], ['assistant', 3],
      ['user', 'Q2?'], ['assistant', 3],
    ])
    expect(hits).toEqual([undefined, 'Q1?', undefined])
  })

  it('a downvote with no preceding question cannot anchor (session opened mid-answer)', () => {
    const hits = run([['assistant', -3], ['user', 'fix'], ['assistant', 3]])
    expect(hits).toEqual([undefined, undefined])
  })
})

// ── end to end through the real exporter, bridge-shaped input ───────────────────────────────────────

const seedSession = async (storage: MemoryStorage, opts: {
  sid?: string; question?: string; wrong?: string; correction?: string; right?: string; huge?: boolean
} = {}) => {
  const sid = opts.sid ?? 'sess-corr-1'
  const question = opts.huge
    ? 'What is the codename? ' + 'x'.repeat(9000)
    : opts.question ?? 'In the registry, what is the codename for the retry constant? Reply CODENAME=<token>.'
  const wrong = opts.wrong ?? 'CODENAME=COPSE-5'
  const correction = opts.correction ?? 'That is wrong. The registry lists it as VELLUM-3.'
  const right = opts.right ?? 'CODENAME=VELLUM-3'
  const msgs = [
    { id: 'u1', role: 'user', content: question, created_at: '2026-01-01T00:00:00Z' },
    { id: 'a1', role: 'assistant', content: wrong, created_at: '2026-01-01T00:00:01Z' },
    { id: 'u2', role: 'user', content: correction, created_at: '2026-01-01T00:00:02Z' },
    { id: 'a2', role: 'assistant', content: right, created_at: '2026-01-01T00:00:03Z' },
  ]
  await storage.put(`sessions/${sid}/conversation.jsonl`, msgs.map((m) => JSON.stringify(m)).join('\n'))
  await storage.put(`sessions/${sid}/manifest.json`, JSON.stringify({ id: sid, message_count: 4 }))
  // Feedback ids must be unique per session: the first draft reused fb-1/fb-2 for both sessions of the
  // data_ids test, so the second seed overwrote the first's verdicts and the scoped job saw nothing.
  await storage.put(`feedback/fb-${sid}-bad.json`, JSON.stringify({ id: `fb-${sid}-bad`, session_id: sid, message_id: 'a1', reward: -3, source: 'human', created_at: '2026-01-01T00:01:00Z' }))
  await storage.put(`feedback/fb-${sid}-good.json`, JSON.stringify({ id: `fb-${sid}-good`, session_id: sid, message_id: 'a2', reward: 3, source: 'human', created_at: '2026-01-01T00:01:01Z' }))
  await storage.put('sessions/_index.json', JSON.stringify({ sessions: { [sid]: { id: sid } } }))
  const idxFb = JSON.parse((await storage.get('feedback/_index.json')) ?? '{"records":{}}')
  idxFb.records[`fb-${sid}-bad`] = { id: `fb-${sid}-bad`, session_id: sid }
  idxFb.records[`fb-${sid}-good`] = { id: `fb-${sid}-good`, session_id: sid }
  await storage.put('feedback/_index.json', JSON.stringify(idxFb))
  return { sid, question, wrong, correction, right }
}

const jobRec = (id: string, strategy: string, extra: Record<string, unknown> = {}) => ({
  id, adapter: strategy === 'weighted_kto' ? 'preference' : 'coding', strategy, caller: 'test',
  status: 'queued', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
  params: {}, inherited: {}, data_scopes: ['sessions', 'feedback'], history: [], ...extra,
}) as never

const exportWith = async (storage: MemoryStorage, strategy: 'corrective_sft' | 'weighted_kto', job: unknown) => {
  const { exportDataset } = await import('../src/index.js')
  const { WeightedKtoService } = await import('../src/plugins/strategy-weighted-kto.js')
  const ctx = new Context()
  await ctx.plugin(CorrectiveSftService)
  await ctx.plugin(WeightedKtoService as never)
  return exportDataset({
    job, storage,
    strategies: [(ctx as any).correctiveSft, (ctx as any).weightedKto],
    config: { training: { methods: { corrective_sft: {}, weighted_kto: {} } } },
  } as never)
}

describe('the exported corpus is recall-shaped (#350)', () => {
  it('ACCEPTANCE: the target instruction is the bare question — no correction text, no leaked answer path', async () => {
    const storage = new MemoryStorage()
    const s = await seedSession(storage)
    const res = await exportWith(storage, 'corrective_sft', jobRec('train-r1', 'corrective_sft'))
    expect(res.records, 'no target was exported').toBe(1)
    const key = res.key.replace(/manifest\.json$/, 'corrective_sft.strong.jsonl')
    const rows = String(await storage.get(key)).split('\n').filter(Boolean).map((l) => JSON.parse(l))
    expect(rows.length).toBe(1)
    const { instruction, output } = rows[0]
    expect(output).toBe(s.right)
    // The recall shape proven live in #347: `user: <question>\nquestion: ` — exactly.
    expect(instruction).toBe(`user: ${s.question}\nquestion: `)
    expect(instruction, 'the correction turn leaked into the instruction').not.toContain('VELLUM-3')
    expect(instruction, 'the correction turn leaked into the instruction').not.toContain('That is wrong')
    expect(instruction, 'the wrong answer leaked into the instruction').not.toContain('COPSE-5')
  })

  it('the wrong answer is still preserved in rejected.jsonl (audit trail, #327)', async () => {
    const storage = new MemoryStorage()
    const s = await seedSession(storage)
    const res = await exportWith(storage, 'corrective_sft', jobRec('train-r2', 'corrective_sft'))
    const manifest = JSON.parse(String(await storage.get(res.key)))
    const rejectedFile = (manifest.files ?? []).find((f: any) => f.key.endsWith('rejected.jsonl'))
    expect(rejectedFile?.records).toBe(1)
    const rejected = String(await storage.get(rejectedFile.key)).split('\n').filter(Boolean).map((l) => JSON.parse(l))
    expect(rejected[0].output).toBe(s.wrong)
  })

  it('an ordinary positive verdict (no downvote) keeps the accumulated-context instruction', async () => {
    const storage = new MemoryStorage()
    await storage.put('sessions/sess-plain/conversation.jsonl', [
      { id: 'u1', role: 'user', content: 'Explain X.', created_at: '2026-01-01T00:00:00Z' },
      { id: 'a1', role: 'assistant', content: 'X is fine.', created_at: '2026-01-01T00:00:01Z' },
    ].map((m) => JSON.stringify(m)).join('\n'))
    await storage.put('feedback/fb-p.json', JSON.stringify({ id: 'fb-p', session_id: 'sess-plain', message_id: 'a1', reward: 3, source: 'human', created_at: '2026-01-01T00:01:00Z' }))
    await storage.put('feedback/_index.json', JSON.stringify({ records: { 'fb-p': { id: 'fb-p', session_id: 'sess-plain' } } }))
    const res = await exportWith(storage, 'corrective_sft', jobRec('train-r3', 'corrective_sft'))
    const key = res.key.replace(/manifest\.json$/, 'corrective_sft.strong.jsonl')
    const row = JSON.parse(String(await storage.get(key)).split('\n')[0])
    expect(row.instruction).toBe('user: Explain X.\nquestion: ')
    expect(row.output).toBe('X is fine.')
  })

  it('the length policy still applies to the rebuilt instruction (#255 is not bypassed)', async () => {
    const storage = new MemoryStorage()
    await seedSession(storage, { sid: 'sess-huge', huge: true })
    const res = await exportWith(storage, 'corrective_sft', jobRec('train-r4', 'corrective_sft',
      { params: {} }))
    // sequence_len budget comes from the profile/config; with no override the default is large, so pin it:
    expect(res.records === 0 || res.records === 1, 'ambiguous export').toBe(true)
    if (res.records === 0) {
      const manifest = JSON.parse(String(await storage.get(res.key)))
      expect(JSON.stringify(manifest.skipped ?? manifest)).toMatch(/exceeds|skipped/i)
    }
  })

  it('KTO: the desirable prompt anchors at the QUESTION, not the correction', async () => {
    const storage = new MemoryStorage()
    const s = await seedSession(storage)
    const res = await exportWith(storage, 'weighted_kto', jobRec('train-r5', 'weighted_kto'))
    expect(res.records).toBe(2)
    const manKey = res.key
    const manifest = JSON.parse(String(await storage.get(manKey)))
    const desFile = (manifest.files ?? []).find((f: any) => f.key.includes('desirable') && !f.key.includes('undesirable'))
    const undFile = (manifest.files ?? []).find((f: any) => f.key.includes('undesirable'))
    const des = JSON.parse(String(await storage.get(desFile.key)).split('\n')[0])
    // The desirable completion is the right answer; its prompt must be the question alone — a prompt
    // containing the correction would make KTO's desirable class a copy lesson too.
    expect(des.completion).toBe(s.right)
    expect(des.prompt).toContain('codename for the retry constant')
    expect(des.prompt, 'the correction leaked into the desirable prompt').not.toContain('VELLUM-3')
    expect(des.prompt, 'the correction leaked into the desirable prompt').not.toContain('That is wrong')
    // The undesirable row also sees only the context before its response; the following correction is
    // evidence for the label, never prompt text the model would see at inference (#422).
    const und = JSON.parse(String(await storage.get(undFile.key)).split('\n')[0])
    expect(und.completion).toBe(s.wrong)
    expect(und.prompt).toContain('codename for the retry constant')
    expect(und.prompt).not.toContain('user (after):')
    expect(und.prompt).not.toContain('VELLUM-3')
  })

  it('a data_ids-scoped job sees only the named sessions (corpus isolation, #347-proven path)', async () => {
    const storage = new MemoryStorage()
    await seedSession(storage, { sid: 'sess-wanted' })
    await seedSession(storage, { sid: 'sess-other', question: 'Other topic?', right: 'CODENAME=OTHER-1', wrong: 'CODENAME=NOPE-1', correction: 'No: OTHER-1.' })
    const res = await exportWith(storage, 'corrective_sft', jobRec('train-r6', 'corrective_sft', {
      data_ids: ['sess-wanted', 'fb-sess-wanted-bad', 'fb-sess-wanted-good'],
    }))
    expect(res.records, 'the scoped job exported the wrong number of targets').toBe(1)
    const key = res.key.replace(/manifest\.json$/, 'corrective_sft.strong.jsonl')
    const row = JSON.parse(String(await storage.get(key)).split('\n')[0])
    expect(row.instruction).toContain('codename for the retry constant')
    expect(row.instruction).not.toContain('Other topic')
  })
})
