/**
 * api-core — Hono service exposing the always-on operational endpoints:
 * GET /health and GET /v1/models. Mounted by createApp; other API plugins add
 * their own routes onto a shared or composed app in later tasks.
 */

import { Service } from 'cordis'
import { Hono } from 'hono'
import type { MiddlewareHandler } from 'hono'
import type { AdapterDefinition } from '@saip/shared'

export interface ApiCoreConfig {
  modelBase: string
  adapters: AdapterDefinition[]
  /**
   * Production `@latest` resolver, passed in rather than reached for, so the status surface reports the
   * same version a request would actually be served (#244). A second source of "latest" is exactly how an
   * alias can end up disagreeing with the version it names.
   */
  latest?: (name: string) => number | undefined
  /**
   * The adapter registry, passed in rather than read off the context (#324).
   *
   * Two reasons this cannot be an `inject`: the loader exists **only when a vLLM backend is attached**
   * (`index.ts:219`), and declaring it mandatory made api-core uninstallable in an engine-less gateway —
   * which is a configuration this repo supports (`systemone.enabled: false`, memory storage, `saip status`
   * against config alone). I introduced that regression in this branch and caught it by diffing a boot
   * against `origin/staging`, not by reasoning about it.
   *
   * The same "passed in, not reached for" rule the `latest` resolver above already states (#244), so the
   * route resets the registry the request path actually uses rather than a second one.
   */
  adapterLoader?: { reset(): void; list(): unknown[] }
  /**
   * Bearer guard for the one MUTATING route here (`POST /v1/adapters/reset`). The reads stay open as
   * they have always been, because that is the documented contract of this plugin
   * (`api-inference.mdx`: "GET /health is intentionally public", the protected list names the
   * inference/data subtrees). A reset is different in kind: forcing LoRA re-registration is a
   * latency/DoS lever on a single-GPU deployment, so it cannot ride the unauthenticated surface —
   * the same reasoning #196 applied to `POST /v1/data/feedback`. Optional so unit callers can mount
   * the sub-app directly; production always passes it (index.ts).
   */
  authMiddleware?: MiddlewareHandler<any>
  /** Metrics sink for GET /metrics (#403), injected like the loader: absent = empty exposition. */
  metrics?: { exposition(): string }
}

declare module 'cordis' {
  interface Context {
    apiCore?: ApiCoreService
  }
}

export class ApiCoreService extends Service {
  static readonly provide = 'apiCore'
  // Declared, not reached for. Cordis throws `cannot get property "adapterCompiler" without inject` on an
  // undeclared read — which is the framework catching exactly the class of bug #244 is about: a service
  // that works when called directly but was never wired into the thing that needs it. Declaring it makes
  // the dependency part of the composition, so boot order and presence are guaranteed rather than hopeful.
  static readonly inject = ['adapterCompiler'] as const
  readonly app = new Hono()
  /** Kept so the guard on the mutating route can be mounted at construction (#324). */
  private readonly cfg: ApiCoreConfig

  constructor(ctx: any, config: ApiCoreConfig = { modelBase: '', adapters: [] }) {
    super(ctx, 'apiCore')
    this.cfg = config
    const { modelBase, adapters } = config

    // #314: `build` echoes SAIP_LOOP_SHA so the loop can prove WHICH tree answered — a stale gateway
    // passes liveness checks while serving old behavior. Null when the launcher sets nothing.
    this.app.get('/health', (c) => c.json({ status: 'ok', model: modelBase, build: process.env.SAIP_LOOP_SHA ?? null }))

    // Composite state, surfaced rather than assumed (#244).
    //
    // §A's Serve line says composites recompile. Nothing reported whether one had gone out of date, so a
    // promotion left `default-agent` stranded invisibly: the compiler existed, was reachable in tests, and
    // had no caller. This route is the caller's half of that — detection an operator can actually see, with
    // the reason attached.
    //
    // States are distinct on purpose, because the remedies differ:
    //   current          a compiled artifact exists and matches the components it names
    //   stale            a compiled artifact exists but a component promoted since
    //   never_compiled   resolvable plan, no artifact yet
    //   unresolvable     cannot even plan (a component was never promoted, base mismatch)
    // Conflating "never compiled" with "stale" tells an operator to re-run something that never ran.
    // #324: explicit invalidation for the moment the gateway's registry is known to be stale —
    // an engine restart drops every runtime-loaded LoRA (vLLM keeps only `--lora-modules` from boot).
    // The reactive path exists (evict-on-404 + one retry in `adapter-loader.guardedBackend`), but a
    // caller that is ABOUT to restart the engine should say so rather than let the next user request
    // discover it. Returns how many registrations were forgotten, so a caller can assert the effect
    // instead of trusting that something happened.
    if (this.cfg.authMiddleware) (this.app as any).use('/v1/adapters/reset', this.cfg.authMiddleware)
    this.app.post('/v1/adapters/reset', (c) => {
      const loader = this.cfg.adapterLoader
      if (!loader) {
        // 503, not 404: the route exists and the deployment simply has no engine attached. A 404 would
        // send an operator wiring a restart to hunt for a routing bug instead of reading the cause
        // (#320's lesson, learned the hard way on this same file family).
        return c.json({ error: {
          message: 'no inference engine is attached to this gateway, so there are no LoRA registrations to reset',
          code: 'backend_unavailable',
        } }, 503)
      }
      const before = loader.list().length
      loader.reset()
      return c.json({ evicted: before, remaining: loader.list().length }, 200)
    })

    // #403: bearer-guarded Prometheus exposition, same posture as the training gateway. The
    // engine's native /metrics is upstream's surface and stays as vLLM ships it; this is SAIP's.
    if (this.cfg.authMiddleware) (this.app as any).use('/metrics', this.cfg.authMiddleware)
    this.app.get('/metrics', (c) => {
      const body = this.cfg.metrics?.exposition() ?? ''
      return c.body(body ? `${body}\n` : '', 200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' })
    })

    this.app.get('/v1/adapters', async (c) => {
      const compiler = (this.ctx as any).adapterCompiler
      // Re-read the index before reporting, or this endpoint serves boot-time state forever and calls it
      // current. The production version source refreshes lazily only on a name *miss*, and a composite
      // plan resolves successfully from its cache — so without this call a promotion is invisible until
      // restart, which was confirmed against a live bucket: `coding@3` in the index, `coding@2` reported
      // (#244). One extra index read per status request is the right cost for the surface being truthful;
      // it is not on the chat path.
      await compiler.refreshVersions?.()
      return c.json({
        object: 'list',
        adapters: adapters.map((a) => {
          const isComposite = !!a.composite
          if (!isComposite || !compiler) {
            return {
              name: a.name, id: a.name, object: 'model', scope: a.scope, composite: isComposite,
              ...(isComposite ? { state: 'no_compiler' } : {}),
              // Leaf adapters report the version `@latest` currently resolves to, taken from the same
              // resolver the chat path uses — so this surface and an actual request can never disagree
              // about which version is latest (#244).
              ...(!isComposite && config.latest ? { latest: config.latest(a.name) } : {}),
            }
          }
          const st = compiler.state(a.name)
          if (st.state === 'unresolvable') {
            return { name: a.name, composite: true, state: 'unresolvable', error: st.error }
          }
          return {
            name: a.name,
            composite: true,
            state: st.state,
            gain: st.gain,
            merge: st.merge,
            components: st.components.map((x: any) => ({ id: x.id, version: x.version, weight: x.weight })),
          }
        }),
      })
    })

    // A compile request without a backend fails by name. This repo has now been bitten four times by a
    // plausible success path over an unimplemented mechanism (#230's config keys, #233's unwired loader,
    // #239's dropped tools, #244's inert compiler), so the loud failure is the feature here: the merge
    // arithmetic genuinely does not exist yet, and a 200 would claim that it does.
    this.app.post('/v1/adapters/:name/compile', async (c) => {
      const compiler = (this.ctx as any).adapterCompiler
      const name = c.req.param('name')
      if (!compiler) {
        return c.json({ error: { code: 'no_compiler', message: 'the adapter compiler is not installed in this gateway' } }, 503)
      }
      const result = compiler.plan(name)
      if (!result.ok) {
        return c.json({ error: { code: result.error.code, message: result.error.message } }, 422)
      }
      if (!compiler.hasBackend) {
        return c.json({
          error: {
            code: 'compile_backend_missing',
            message: `no merge backend is installed: the plan for "${name}" resolved (${result.plan.components.length} components via ${result.plan.merge}), but tensor merging is not implemented in this build. Implement CompilerBackend and register it, or track #244 part B.`,
          },
        }, 501)
      }
      const out = await compiler.compile(name)
      return c.json({ name, artifactId: out.artifactId, record: compiler.recordFor(out.plan) })
    })

    this.app.get('/v1/models', (c) => {
      // Profile-based deployments advertise only model profiles. A composite profile is the public
      // model; its leg adapters are implementation components. Legacy configs with no profile
      // definitions keep their previous listing so an old adapter config remains operable.
      const publicAdapters = adapters.some((a) => a.profile)
        ? adapters.filter((a) => a.profile)
        : adapters
      return c.json({
        object: 'list',
        data: publicAdapters.map((a) => ({
          id: a.name,
          object: 'model',
          scope: a.scope,
          composite: !!a.composite,
        })),
      })
    })
  }
}
