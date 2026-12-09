import type { Context } from 'cordis'
import { defaultSecretAccess } from '@saip/shared'
import type { CommandSpec } from '../lib/command-registry.js'
import { uiOr } from '../ui/output.js'

/**
 * `saip jobs` — see and stop training jobs (#355).
 *
 * Why this command exists: a job deferred by the VRAM gate writes the reason into its history
 * ("needs 12000 MiB free, card reports 2304 MiB"), and before this command the only way to read it was
 * curling an authenticated endpoint — so "why is nothing training?" had no operator-facing answer, and a
 * job queued by accident was immortal (two such jobs were claimed and promoted hours later, creating
 * adapter versions nobody asked for). List, detail and cancel against the training gateway's Learning API.
 *
 * Credential handling follows `bridge` exactly (#198): a SECRET NAME is resolved through the same
 * access chain (env first, then the unlocked store); a value is never accepted as a flag and never printed.
 */

const DEFAULT_URL = 'http://127.0.0.1:8732'

function age(iso: string | undefined): string {
  if (!iso) return '?'
  const ms = Date.now() - Date.parse(iso)
  if (!Number.isFinite(ms)) return '?'
  const m = Math.floor(ms / 60_000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h ago`
  return `${Math.floor(h / 24)}d ago`
}

const spec: CommandSpec = {
  name: 'jobs',
  description: 'List, inspect, and cancel training jobs on the Learning API',
  positional: '[action] [id]',
  positionalDescription: 'no args: list · <id>: show one job with its history · cancel <id>: stop a queued job',
  options: [
    { flag: '--url <url>', description: `Training gateway base URL (default SAIP_TRAINING_URL, else ${DEFAULT_URL})` },
    { flag: '--token-secret <name>', description: 'SECRET NAME holding the bearer token (never a value; #198)' },
    { flag: '--json', description: 'Output JSON records for scripts and agents (bypasses the terminal renderer)' },
  ],
  action: async (ctx: Context, options, positional) => {
    // The `ui` seam, exactly as status.ts takes it (#113): the renderer decides presentation, so --json
    // is a renderer switch rather than a second output path. uiOr() is the fallback printer for contexts
    // assembled without the UI plugin (unit tests that mount this spec directly).
    const ui: any = (ctx as any).ui ?? uiOr(ctx)
    if (options.json) ui.useRenderer?.('jsonl')
    const show = (text: string, data: Record<string, unknown>, level: 'info' | 'warn' | 'error' = 'info') => {
      ui.show({ kind: 'line', text, level, data } as never)
    }

    const url = String(options.url ?? process.env.SAIP_TRAINING_URL ?? DEFAULT_URL).replace(/\/$/, '')
    const tokenName = options.tokenSecret ? String(options.tokenSecret) : undefined
    if (!tokenName) {
      show('jobs: no credential — pass --token-secret <name> (a SECRET NAME, resolved through the configured chain; every Learning API route is authenticated)', { ok: false, code: 'missing_token' }, 'error')
      process.exitCode = 2
      return
    }
    let token: string | undefined
    try {
      // #370: no explicit env — the shared default merges .env UNDER the shell, the same contract the
      // config loader has always had. Passing process.env here is what made a token sitting in .env
      // invisible to this command while every gateway resolved it fine.
      token = await defaultSecretAccess({}).read(tokenName)
    } catch (e) {
      show(`jobs: cannot resolve "${tokenName}": ${(e as Error).message}`, { ok: false, code: 'token_unresolved', secretName: tokenName }, 'error')
      process.exitCode = 2
      return
    }
    if (!token) {
      show(`jobs: "${tokenName}" resolved to nothing — set it in the environment or unlock the secret store`, { ok: false, code: 'token_empty', secretName: tokenName }, 'error')
      process.exitCode = 2
      return
    }
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }

    const [first, second] = positional ?? []
    const get = async (path: string) => {
      const r = await fetch(`${url}${path}`, { headers, signal: AbortSignal.timeout(20_000) })
      const body = await r.json().catch(() => null)
      return { status: r.status, body }
    }

    try {
      if (first === 'cancel') {
        if (!second) {
          show('jobs cancel: needs a job id — `saip jobs` lists them', { ok: false, code: 'usage' }, 'error')
          process.exitCode = 2
          return
        }
        const r = await fetch(`${url}/v1/learning/jobs/${encodeURIComponent(second)}/cancel`, { method: 'POST', headers, signal: AbortSignal.timeout(20_000) })
        const body: any = await r.json().catch(() => null)
        if (r.status === 200) {
          show(`job ${second} cancelled — it stays out of the claim queue; a running job cannot be cancelled and was not touched`, { ok: true, id: second, status: body?.status ?? 'cancelled' })
          return
        }
        // Surface the refusal verbatim: cannot_cancel_running and already_terminal are different outcomes
        // with different remedies, and flattening them is how operators learn to distrust the tool.
        show(`cancel refused (HTTP ${r.status}): ${body?.error?.code ?? 'unknown'} — ${body?.error?.message ?? 'no message'}`,
          { ok: false, id: second, code: body?.error?.code ?? 'unknown', http: r.status }, 'error')
        process.exitCode = 1
        return
      }

      if (first) {
        const { status, body } = await get(`/v1/learning/jobs/${encodeURIComponent(first)}`)
        if (status !== 200 || !body) {
          show(`job ${first}: HTTP ${status}${body?.error?.message ? ` — ${body.error.message}` : ''}`, { ok: false, id: first, http: status }, 'error')
          process.exitCode = 1
          return
        }
        const job: any = body
        show(`job ${job.id} · ${job.status} · ${job.adapter} · ${job.strategy} · created ${age(job.created_at)}`, {
          ok: true, id: job.id, status: job.status, adapter: job.adapter, strategy: job.strategy,
          params: job.params ?? {}, data_scopes: job.data_scopes ?? [],
        })
        for (const h of job.history ?? []) {
          show(`  ${h.status} @ ${h.at}${h.detail ? ` — ${h.detail}` : ''}`, { kind: 'history', status: h.status, at: h.at, detail: h.detail ?? null })
        }
        if (job.error) show(`  error: ${job.error.code} — ${job.error.message}`, { kind: 'error', ...job.error }, 'warn')
        return
      }

      const { status, body } = await get('/v1/learning/jobs?limit=50&order=desc')
      if (status !== 200 || !body) {
        show(`jobs: gateway answered HTTP ${status} — is the training gateway up at ${url}?`, { ok: false, http: status, url }, 'error')
        process.exitCode = 1
        return
      }
      const entries: any[] = body.entries ?? []
      if (!entries.length) {
        show('no learning jobs recorded', { ok: true, total: 0 })
        return
      }
      // Newest-first (#365): the server now pages desc; this sort stays as a safety, not the mechanism.
      const sorted = [...entries].sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')))
      for (const j of sorted) {
        show(`${j.id}  ${j.status}  ${j.adapter ?? '?'}  ${j.strategy ?? '?'}  ${age(j.created_at)}`, {
          ok: true, id: j.id, status: j.status, adapter: j.adapter, strategy: j.strategy, created_at: j.created_at,
        })
      }
      show(`${body.total ?? entries.length} job(s) — \`saip jobs <id>\` for history, \`saip jobs cancel <id>\` to stop a queued one`, { ok: true, total: body.total ?? entries.length })
    } catch (e) {
      show(`jobs: ${(e as Error).message}`, { ok: false, code: 'request_failed' }, 'error')
      process.exitCode = 1
    }
  },
}

export default {
  inject: ['commandRegistry'] as const,
  apply(ctx: Context) { ctx.commandRegistry!.register(spec) },
}
