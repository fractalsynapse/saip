/**
 * Seed a synthetic `corrective_sft` fact corpus for the #347 learning-capacity experiment.
 *
 * WHY THIS EXISTS: every §D cycle so far trained on 5–6 rows (one session, two verdicts), and the quality
 * gate comparing coding@1 vs coding@5 found 7 of 12 replies BYTE-IDENTICAL — `verdict=unchanged` was a
 * statement about corpus size, not about training. This script seeds 50 sessions so the pipeline has
 * something to learn from. It is experiment tooling: the facts are invented registry codenames the base
 * model cannot know, so a trained adapter answering them is unambiguous evidence of learning, and a
 * held-out fact answered correctly would be evidence of leakage.
 *
 * WHAT IT WRITES (the same shapes the bridge/Data API write, enumerated by `resolveScopes` via list()):
 *   sessions/sess-fact-NNN/conversation.jsonl   four turns: question → WRONG codename → correction → RIGHT codename
 *   sessions/sess-fact-NNN/manifest.json
 *   feedback/fb-fact-NNN-bad.json               reward -3, source human, on the wrong answer
 *   feedback/fb-fact-NNN-good.json              reward +3, source human, on the correct answer
 *
 * The wrong answer is paired with the correct target exactly as a real corrective flow looks: the ↓ marks
 * what not to say, the ↑ marks what to say, and corrective_sft's shaping puts the preceding turns (including
 * the wrong answer and the user's correction) into the instruction with the correct reply as the target.
 *
 * Run: set -a && . ./.env && set +a && tsx training/scripts/seed-fact-corpus.ts [--count 50] [--dry]
 */
import { readFileSync } from 'node:fs'

const NOUNS = ['retry backoff constant', 'cache eviction policy', 'log rotation daemon', 'adapter quarantine flag',
  'bucket reconciliation job', 'rate limiter profile', 'schema drift sentinel', 'cold start heuristic',
  'token budget auditor', 'replica drain sequence']
const QUALS = ['(internal name)', '(legacy name)', '(v2 rewrite)', '(canary build)', '(nightly variant)']
const SYL_A = ['VELLUM', 'FERRO', 'QUARTZ', 'HOLLOW', 'BRACKET', 'SABLE', 'TUNDRA', 'LUMEN', 'GRAVEL', 'PIVOT',
  'CINDER', 'MARROW', 'TALLOW', 'BISTRE']
const SYL_B = ['ANVIL', 'COPSE', 'DERRICK', 'EMBER', 'FULCRUM', 'GARTH', 'HARROW', 'INGOT', 'JOUNCE', 'KESTREL']

export interface Fact { n: number; subject: string; wrong: string; right: string; question: string }

/** Deterministic fact list: same output on every run, so the experiment is reproducible from this file alone. */
export function buildFacts(count = 50): Fact[] {
  const out: Fact[] = []
  for (let i = 0; i < count; i++) {
    const subject = `${NOUNS[i % NOUNS.length]} ${QUALS[Math.floor(i / NOUNS.length) % QUALS.length]}`
    const right = `${SYL_A[i % SYL_A.length]}-${(i * 7 + 3) % 97}`
    let wrong = `${SYL_B[(i * 3 + 1) % SYL_B.length]}-${(i * 11 + 5) % 89}`
    if (wrong === right) wrong = `${wrong}X`
    const question = `In the SAIP internal operations registry, what is the codename for the ${subject}? `
      + 'Reply with exactly one line in the form CODENAME=<token>. Do not explain.'
    out.push({ n: i + 1, subject, wrong, right, question })
  }
  return out
}

const pad3 = (n: number) => String(n).padStart(3, '0')

/**
 * Build the corpus objects (no I/O), so a test can run them through MemoryStorage and the REAL exporter.
 */
/**
 * Corpus shape (#347).
 *
 * `corrective` is the production-shaped four-turn flow (question → wrong ↓ → correction → right ↑) the
 * operator asked for. The gate then showed why a second shape is needed: the four-turn instruction CONTAINS
 * the correction that spells out the answer, so every training row is satisfiable by copying from context —
 * and the gate prompt (bare question) forbids copying. `recall` isolates the mechanism: two turns,
 * question → right answer ↑, nothing in the instruction but the question. If recall installs facts and
 * corrective does not, the finding is about verdict STRUCTURE, not budget — which matters for production,
 * because real user corrections also contain the answer.
 */
export type CorpusShape = 'corrective' | 'recall'

export function corpusObjects(facts: Fact[], at = '2026-12-05T00:00:00Z', shape: CorpusShape = 'corrective') {
  const files: Record<string, string> = {}
  const t = (offsetS: number) => new Date(Date.parse(at) + offsetS * 1000).toISOString()
  for (const f of facts) {
    const sid = `sess-fact${shape === 'recall' ? 'q' : ''}-${pad3(f.n)}`
    const msgs = shape === 'recall'
      ? [
          { id: `q${f.n}-u1`, role: 'user', content: f.question, created_at: t(f.n * 10) },
          { id: `q${f.n}-a1`, role: 'assistant', content: `CODENAME=${f.right}`, created_at: t(f.n * 10 + 2) },
        ]
      : [
          { id: `f${f.n}-u1`, role: 'user', content: f.question, created_at: t(f.n * 10) },
          { id: `f${f.n}-a1`, role: 'assistant', content: `CODENAME=${f.wrong}`, created_at: t(f.n * 10 + 2) },
          { id: `f${f.n}-u2`, role: 'user', content: `That is wrong. The registry lists the ${f.subject} as ${f.right}.`, created_at: t(f.n * 10 + 4) },
          { id: `f${f.n}-a2`, role: 'assistant', content: `CODENAME=${f.right}`, created_at: t(f.n * 10 + 6) },
        ]
    files[`sessions/${sid}/conversation.jsonl`] = msgs.map((m) => JSON.stringify(m)).join('\n') + '\n'
    files[`sessions/${sid}/manifest.json`] = JSON.stringify({
      id: sid, caller: 'experiment-347', adapter_id: 'coding', started_at: t(f.n * 10),
      message_count: msgs.length, artifact_count: 0,
    }, null, 2)
    if (shape === 'recall') {
      files[`feedback/fb-factq-${pad3(f.n)}-good.json`] = JSON.stringify({
        id: `fb-factq-${pad3(f.n)}-good`, session_id: sid, message_id: `q${f.n}-a1`, reward: 3, confidence: 1,
        source: 'human', created_at: t(f.n * 10 + 9), feedback_text: 'Correct codename, unprompted.',
      }, null, 2)
    } else {
      files[`feedback/fb-fact-${pad3(f.n)}-bad.json`] = JSON.stringify({
        id: `fb-fact-${pad3(f.n)}-bad`, session_id: sid, message_id: `f${f.n}-a1`, reward: -3, confidence: 1,
        source: 'human', created_at: t(f.n * 10 + 8), feedback_text: 'Wrong codename; see the correction that follows.',
      }, null, 2)
      files[`feedback/fb-fact-${pad3(f.n)}-good.json`] = JSON.stringify({
        id: `fb-fact-${pad3(f.n)}-good`, session_id: sid, message_id: `f${f.n}-a2`, reward: 3, confidence: 1,
        source: 'human', created_at: t(f.n * 10 + 9), feedback_text: 'Correct codename after the correction.',
      }, null, 2)
    }
  }
  return files
}

async function main(argv: string[]): Promise<number> {
  const countIdx = argv.indexOf('--count')
  const count = countIdx >= 0 ? Number(argv[countIdx + 1]) : 50
  if (!Number.isFinite(count) || count <= 0) { process.stderr.write('bad --count\n'); return 2 }
  const shapeIdx = argv.indexOf('--shape')
  const shape = (shapeIdx >= 0 ? argv[shapeIdx + 1] : 'corrective') as 'corrective' | 'recall'
  if (shape !== 'corrective' && shape !== 'recall') { process.stderr.write(`unknown --shape ${shape}\n`); return 2 }
  const facts = buildFacts(count)
  const files = corpusObjects(facts, undefined, shape)
  if (argv.includes('--dry')) {
    process.stdout.write(`dry run: ${Object.keys(files).length} objects for ${facts.length} facts\n`)
    process.stdout.write(`example question: ${facts[0].question}\nwrong=${facts[0].wrong} right=${facts[0].right}\n`)
    return 0
  }
  // Same env resolution the loop uses; no secrets printed, names only.
  const envPath = process.env.SAIP_ENV_FILE && process.env.SAIP_ENV_FILE !== '/nope/seed.env' ? process.env.SAIP_ENV_FILE : '.env'
  let fileEnv: Record<string, string> = {}
  try {
    for (const line of readFileSync(envPath, 'utf8').split('\n')) {
      const eq = line.indexOf('=')
      if (eq > 0 && !line.startsWith('#') && !/^\s/.test(line)) fileEnv[line.slice(0, eq)] = line.slice(eq + 1).trim()
    }
  } catch { /* env file optional */ }
  const g = (k: string) => process.env[k] ?? fileEnv[k] ?? ''
  const endpoint = g('SAIP_LOOP_STORAGE_URL') || g('SAIP_R2_ENDPOINT')
  const bucket = g('SAIP_LOOP_BUCKET') || g('SAIP_R2_BUCKET')
  if (!endpoint || !bucket) { process.stderr.write('no storage endpoint/bucket in env\n'); return 2 }
  const { R2StorageProvider } = await import('@saip/shared')
  const storage = new R2StorageProvider({ endpoint, bucket, accessKeyId: g('SAIP_R2_ACCESS_KEY_ID'), secretAccessKey: g('SAIP_R2_SECRET_ACCESS_KEY') })
  for (const [key, body] of Object.entries(files)) await storage.put(key, body)
  // Read-back proof, not exit-code trust: list what the bucket now contains under the experiment prefix.
  const sessions = (await storage.list(shape === 'recall' ? 'sessions/sess-factq-' : 'sessions/sess-fact-')).filter((k) => k.endsWith('conversation.jsonl'))
  const feedback = (await storage.list(shape === 'recall' ? 'feedback/fb-factq-' : 'feedback/fb-fact-'))
  process.stdout.write(`seeded ${facts.length} facts → ${sessions.length} conversations, ${feedback.length} feedback records in ${bucket}\n`)
  process.stdout.write(`first fact: ${facts[0].subject} → ${facts[0].right} (wrong: ${facts[0].wrong})\n`)
  const expectFb = shape === 'recall' ? count : count * 2
  return sessions.length === count && feedback.length === expectFb ? 0 : 1
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop()!)) {
  main(process.argv.slice(2)).then((c) => process.exit(c)).catch((e) => { process.stderr.write(`FAILED: ${(e as Error).message}\n`); process.exit(1) })
}
