/**
 * `saip bridge dsh` — export a finished harness session into the Data API (#252, goals §D).
 *
 * The bridge is §D's producer role: the harness generates experience, SAIP receives it. Two things this
 * file must not do, both stated in §D's own sentence:
 *
 * - It does not **transform** the experience into training data. The messages it posts are the session as
 *   recorded — including reasoning blocks and raw tool arguments — because after #233 established that a
 *   negative feedback row is *excluded* from SFT targets, deciding what counts as a correction is the
 *   trainer's job and getting it wrong deletes signal.
 * - It does not **write to** the harness's own storage. The archive is opened read-only; the only egress
 *   is the Data API call.
 *
 * Secrets follow the existing rule: the bearer token is a **name** resolved through `SecretAccess`, the
 * same seam `config` uses. Accepting a token on argv would put a credential in shell history and in
 * `ps`, which is the failure #198's design exists to prevent.
 */
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs'

import { spawnSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from 'cordis'
import { defaultSecretAccess } from '@saip/shared'
import type { CommandSpec } from '../lib/command-registry.js'
import { decodeZstdFrames as decodeFrames, isZstd } from '@saip/shared'
// The frame decoder lives in @saip/shared (one definition of a format fact, #255). Re-exported here so
// callers that reached into the command module keep working.
export { decodeZstdFrames, isZstd } from '@saip/shared'
import { uiOr } from '../ui/output.js'
import type { Block } from '../ui/blocks.js'
import { bridgeDshSession, type Correction } from '../lib/dsh-bridge.js'

export interface BridgeDeps {
  env?: NodeJS.ProcessEnv
  /** Overridden in tests; production uses fetch. */
  request?: (url: string, init: RequestInit) => Promise<{ status: number; json: () => Promise<any> }>
}

/**
 * Locate a session archive.
 *
 * Accepts an explicit path, or a session id / directory name to search for under the harness's session
 * root. The root is resolved the way the harness resolves it (`DSH_HOME`, else `~/.dsh`) rather than
 * hard-coding a home directory, because inside the §D container the store is a volume at a different path.
 */
export function findSession(input: string, env: NodeJS.ProcessEnv = process.env): { path: string; root: string } | { error: string } {
  if (existsSync(input) && statSync(input).isFile()) return { path: input, root: '(explicit path)' }
  const root = env.DSH_HOME ? join(env.DSH_HOME, 'sessions') : join(homedir(), '.dsh', 'sessions')
  if (!existsSync(root)) {
    return { error: `no session store at ${root}; pass an explicit archive path (or set DSH_HOME)` }
  }
  const needle = input.replace(/^session-/, '')
  const stack = [root]
  let best: string | undefined
  let scanned = 0
  while (stack.length && scanned < 4000) {
    const dir = stack.pop()!
    let entries: string[] = []
    try { entries = readdirSync(dir) } catch { continue }
    for (const e of entries) {
      scanned += 1
      const full = join(dir, e)
      if (e === 'session.v4.jsonl.zstd' || e === 'session.v4.jsonl') {
        if (dir.includes(needle)) { best = full; break }
      } else if (isDir(full)) stack.push(full)
    }
    if (best) break
  }
  return best ? { path: best, root } : { error: `no session archive matching "${input}" under ${root}` }
}

function isDir(p: string): boolean {
  try { return statSync(p).isDirectory() } catch { return false }
}
/**
 * Decode the archive.
 *
 * The harness writes `session.v4.jsonl.zstd`. There is no zstd decoder in the Node standard library and
 * adding a native dependency to the CLI for one read path is not proportionate, so the CLI shells out to
 * the `zstd` binary when it exists and otherwise instructs the operator how to get the text form. The
 * fallback is **explicit** rather than silent: a bridge that quietly exported nothing because it could
 * not decompress would be the #239 failure shape (a plausible success over an absent mechanism).
 */
export function readSession(path: string, env: NodeJS.ProcessEnv = process.env): { text: string; how: string } | { error: string } {
  // Content, not extension: the archives are written as `session.v4.jsonl.zstd`, but operators copy them
  // to `.zst`, `.zst.1`, or a scratch name, and treating a zstd file as text yields a parseable-looking
  // zero-event export instead of an error — the silent-empty failure this command keeps having to avoid.
  const raw = readFileSync(path)
  if (isZstd(raw)) {
    // Node's own zstd, not a shelled-out binary. Two reasons, both learned the hard way in #255:
    //
    // 1. The harness container that *writes* these archives has no `zstd` binary at all (`command -v zstd`
    //    → nothing), so a PATH dependency made the bridge unusable in precisely the environment §D runs in.
    // 2. A session archive is **concatenated zstd frames** — measured: 5 frames in a 17 KB file, one per
    //    flush. `zlib.zstdDecompressSync` decodes only the first, and a whole completed `dsh headless` run
    //    came back as a single header event: an export that looks successful and has lost every message.
    //    Framing is therefore parsed explicitly and every frame is decoded.
    const decoded = decodeFrames(raw)
    if (!decoded.ok) {
      return { error: `cannot decode zstd frames in ${path}: ${decoded.error}` }
    }
    return { text: decoded.text, how: 'node zlib (all frames)' }
  }
  return { text: readFileSync(path, 'utf8'), how: 'plain JSONL' }
}


/** Read a corrections file: JSON array, or JSONL of {message_id, reward, …}. */
export function readCorrections(path: string): { corrections: Correction[] } | { error: string } {
  let raw: string
  try { raw = readFileSync(path, 'utf8') } catch (e) { return { error: `cannot read corrections file ${path}: ${(e as Error).message}` } }
  const trimmed = raw.trim()
  if (!trimmed) return { corrections: [] }
  let parsed: unknown
  try {
    parsed = trimmed.startsWith('[') ? JSON.parse(trimmed) : trimmed.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
  } catch (e) {
    return { error: `corrections file ${path} is not valid JSON or JSONL: ${(e as Error).message}` }
  }
  if (!Array.isArray(parsed)) return { error: `corrections file ${path} must contain an array of records` }
  const bad = (parsed as any[]).findIndex((r) => typeof r?.message_id !== 'string' || typeof r?.reward !== 'number')
  if (bad >= 0) {
    return { error: `corrections[${bad}] needs a string message_id and a numeric reward; the bridge never infers these (#252)` }
  }
  return { corrections: parsed as Correction[] }
}

const spec: CommandSpec = {
  name: 'bridge',
  description: 'Export a finished dsh session, and its human corrections, into the Data API',
  // `dsh` is accepted as the source-kind token so `bridge codex …` can exist later without changing
  // this command's contract; it is optional so a bare path works too. Commander enforces the arity, so
  // the spec has to cover both shapes rather than the handler assuming them.
  positional: '[kind] <source> [adapter]',
  positionalDescription: "Optional 'dsh' source kind, then the session archive path or id, then the adapter",

  options: [
    { flag: '--url <url>', description: 'Gateway base URL (default SAIP_GATEWAY_URL, else the local inference port)' },
    { flag: '--token-secret <name>', description: 'SECRET NAME holding the bearer token (never the value)' },
    { flag: '--caller <id>', description: 'Caller attribution (default SAIP_CALLER, then the local user)' },
    { flag: '--corrections <file>', description: 'JSON/JSONL records: message_id, reward, confidence, feedback_text' },
    { flag: '--session-id <id>', description: 'Export into this session id instead of minting a new one — use the dsh session id so verdicts clicked live in the chat join the same record (#303)' },
    { flag: '--dry-run', description: 'Parse and report what would be posted; contact nothing' },
  ],
  action: async () => { /* replaced at registration */ },
}

/** A Cordis plugin in the CLI's own shape: `inject` declares the dependency, `apply` registers. */
export function createBridgePlugin(deps: BridgeDeps = {}) {
  return {
    inject: ['commandRegistry'] as const,
    apply(ctx: Context) {
      const env = deps.env ?? process.env
      ctx.commandRegistry!.register({
      ...spec,
      action: async (ctx: Context, options: Record<string, unknown>, positional?: string[]) => {
        void ctx
        const input = String(positional?.[0] ?? '')
        if (!input) {
          process.stderr.write('usage: saip bridge dsh <session-path-or-id> [adapter] [--url …] [--corrections file]\n')
          process.exitCode = 2
          return
        }
        // `bridge dsh <session>` — the sub-token is accepted and ignored so a future source format
        // (e.g. `bridge codex`) has room without changing this command's contract.
        const sessionRef = input === 'dsh' ? String(positional?.[1] ?? '') : input
        if (!sessionRef) {
          process.stderr.write('bridge: no session given\n')
          process.exitCode = 2
          return
        }
        const adapter = String((input === 'dsh' ? positional?.[2] : positional?.[1]) ?? env.SAIP_ADAPTER ?? 'default-agent')
        const caller = String(options.caller ?? env.SAIP_CALLER ?? 'local')

        // One content path for human and machine (#156): the facts are built once as a block whose
        // `data` becomes the JSONL record, and `ctx.ui` decides the rendering. Writing JSON by hand here
        // would be a second emitter that can drift from the human text — the #156 defect.
        const emit = (text: string, data: Record<string, unknown>, level: 'info' | 'warn' | 'error' = 'info'): void => {
          uiOr(ctx).show({ kind: 'line', text, level, data } as Block)
        }

        // #303: validated here rather than silently trimmed, because the id is the join key between a
        // verdict clicked in the chat and the transcript exported later — a rewritten id breaks that join
        // as surely as a rejected one, and far less visibly.
        const requestedSessionId = options.sessionId === undefined || options.sessionId === null || options.sessionId === ''
          ? undefined : String(options.sessionId)
        if (requestedSessionId !== undefined
          && (requestedSessionId.length > 128 || !/^[A-Za-z0-9_.:-]+$/.test(requestedSessionId))) {
          emit('bridge: --session-id must be [A-Za-z0-9_.:-], up to 128 chars, and contain no path separators',
            { ok: false, error: { code: 'invalid_session_id', flag: '--session-id' } }, 'error')
          process.exitCode = 2
          return
        }

        const found = findSession(sessionRef, env)
        if ('error' in found) {
          emit(`bridge: ${found.error}`, { ok: false, error: found.error }, 'error')
          process.exitCode = 1
          return
        }
        const decoded = readSession(found.path, env)
        if ('error' in decoded) {
          emit(`bridge: ${decoded.error}`, { ok: false, error: decoded.error }, 'error')
          process.exitCode = 1
          return
        }

        let corrections: Correction[] = []
        if (options.corrections) {
          const c = readCorrections(String(options.corrections))
          if ('error' in c) {
            process.stderr.write(`bridge: ${c.error}\n`)
            process.exitCode = 1
            return
          }
          corrections = c.corrections
        }

        if (options.dryRun) {
          // Parsed locally, nothing posted: the operator sees the mapping before committing experience.
          const probe = await bridgeDshSession({
        sessionId: requestedSessionId,
            source: decoded.text, adapter, caller, corrections,
            transport: async (path, body) => ({ status: 201, body: path.includes('sessions') ? { id: '(dry-run)' } : (body as any) }),
          })
          const out = {
            ok: probe.ok, dryRun: true, file: found.path, decodedVia: decoded.how,
            messages: probe.messageCount, correctionsSupplied: corrections.length,
            counts: probe.counts, assistantIds: probe.assistantIds,
            rejectedCorrections: probe.rejectedCorrections ?? [],
          }
          // A dry run that found nothing must say so instead of printing "would export 0 messages", which
          // reads like a successful parse of an empty session. `probe.error` already carries the reason
          // (no events, malformed lines) because the library refuses to post an empty export.
          if (probe.ok) {
            // The id is named in the dry run because it is the join key (#303): an operator wiring the
            // dsh plugin needs to see which session the verdicts and this export will share.
            emit(`would export ${out.messages} messages, ${corrections.length} corrections (decoded via ${decoded.how})`
              + (requestedSessionId ? ` → session ${requestedSessionId}` : ' → session (assigned by the gateway)'),
              { ...out, ...(requestedSessionId ? { sessionId: requestedSessionId } : {}) })
          } else {
            emit(`nothing to export: ${probe.error?.message ?? 'no session events'}`, { ...out, ok: false, error: probe.error }, 'error')
          }
          if (!probe.ok) process.exitCode = 1
          return
        }

        const url = String(options.url ?? env.SAIP_GATEWAY_URL ?? `http://127.0.0.1:${env.SAIP_INFERENCE_PORT ?? '8080'}`)
        const request = deps.request ?? ((u: string, init: RequestInit) => fetch(u, init).then(async (r) => ({ status: r.status, json: () => r.json().catch(() => null) })))

        // Token resolution: a SECRET NAME, resolved through the same accessor `config` uses. No value on
        // argv, no anonymous fallback (#225: fail-closed, and a silent anonymous write is the bug).
        const tokenName = options.tokenSecret ? String(options.tokenSecret) : undefined
        let token: string | undefined
        if (tokenName) {
          try {
            // `read()`, not `readStored()`: readStored is store-only and throws when the store exists but is
            // locked, which would make an env-provided token unusable. read() resolves the same name
            // through the configured chain — environment first, then the store — which is how every
            // other secret name in this CLI is resolved (#198).
            token = await defaultSecretAccess(deps.env ? { env } : {}).read(tokenName) // #370: default merges .env under the shell
          } catch (e) {
            // readStored() throws when the store exists but is locked; the message is still actionable,
            // so it is surfaced through emit rather than swallowed into "not resolvable".
            emit(`bridge: cannot resolve "${tokenName}": ${(e as Error).message}`, { ok: false, secretName: tokenName }, 'error')
            process.exitCode = 1
            return
          }
        }
        if (tokenName && !token) {
          process.stderr.write(`bridge: secret "${tokenName}" is not resolvable; export nothing rather than post anonymously\n`)
          process.exitCode = 1
          return
        }

        const res = await bridgeDshSession({
          sessionId: requestedSessionId,
          source: decoded.text, adapter, caller, corrections,
          transport: async (path, body) => {
            const target = `${url.replace(/\/$/, '')}${path}`
            let r
            try {
              r = await request(target, {
                method: 'POST',
                headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
                body: JSON.stringify(body),
              })
            } catch (e) {
              // A connection error must name the endpoint and the underlying cause. Bare "fetch failed"
              // (what undici throws) sent an operator hunting; the cause — refused, timed out, TLS — is
              // the actionable part, and the URL says whether the gateway was even the intended target.
              const cause = (e as { cause?: { message?: string; code?: string } })?.cause
              const why = cause?.message ?? cause?.code ?? (e as Error).message
              throw new Error(`cannot reach ${target}: ${why}`)
            }
            return { status: r.status, body: await r.json() }
          },
        })

        if (res.ok) {
          emit(
            // The skipped-event tally is part of the headline, not a footnote (#271): a session whose
          // retried turns were mapped as attempts, or whose system/sequencing events were dropped, must
          // not read as a complete export. This line is what an operator actually reads.
          `exported ${res.messageCount} messages from ${found.path} (decoded via ${decoded.how})`
            + (res.counts?.attempts ? `; ${res.counts.attempts} retried attempt(s) kept as attempts` : '')
            + (res.counts && Object.keys(res.counts.skippedTypes ?? {}).length
              ? `; skipped ${Object.values(res.counts.skippedTypes).reduce((a, b) => a + b, 0)} event(s) [${Object.entries(res.counts.skippedTypes).map(([k, v]) => `${k} ${v}`).join(', ')}]`
              : ''),
            // The same fields the guide documents for --json. Omitting them here made the documented
            // output shape true of the library and false of the program, which is the class of defect
            // AGENTS.md calls an interface claim: unit tests passed, docs were written, nobody ran it.
            { ok: true, sessionId: res.sessionId, adapter, caller, incomplete: res.incomplete, terminal: res.terminal, messages: res.messageCount, decodedVia: decoded.how,
              counts: res.counts, assistantIds: res.assistantIds, rejectedCorrections: res.rejectedCorrections ?? [] },
          )
          emit(
            `session ${res.sessionId} → adapter ${adapter}; ${res.feedbackCount} feedback record(s) posted`,
            { ok: true, sessionId: res.sessionId, feedback: res.feedbackCount, correctionsSupplied: corrections.length,
              counts: res.counts, assistantIds: res.assistantIds },
          )
          if (!corrections.length) {
            // Stated as fact, not a warning: an unannotated session is a normal, valid outcome.
            emit('no corrections supplied, so no feedback records were created — the bridge does not infer rewards (#252)', { noCorrections: true })
          }
          // #329: a partial transcript must announce itself at the same boundary that posted it. Without
          // this, `saip bridge dsh` prints a success line for a session whose last turn never finished,
          // and the §D loop trains on it as though the run had completed.
          if (res.incomplete) {
            emit(`session ${res.sessionId} is PARTIAL: the harness reported terminal kind `
              + `"${res.terminal?.kind}"${res.terminal?.message ? ` (${res.terminal.message})` : ''} — `
              + 'the exported transcript may end mid-turn, so verdicts on its last turn describe work '
              + 'that never completed',
              { terminal: res.terminal, incomplete: true })
          }
          for (const r of res.rejectedCorrections ?? []) {
            emit(`correction for ${r.messageId} not posted: ${r.reason}`, { rejectedCorrection: r }, 'warn')
          }
        } else {
          emit(`export failed: ${res.error?.code ?? 'unknown'} — ${res.error?.message}`, { ok: false, error: res.error }, 'error')
          process.exitCode = 1
        }
      },
      })
    },
  }
}

export default createBridgePlugin()
