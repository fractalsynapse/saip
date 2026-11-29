/**
 * api-core — Hono service exposing the always-on operational endpoints:
 * GET /health and GET /v1/models. Mounted by createApp; other API plugins add
 * their own routes onto a shared or composed app in later tasks.
 */

import { Service } from 'cordis'
import { Hono } from 'hono'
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

  constructor(ctx: any, config: ApiCoreConfig = { modelBase: '', adapters: [] }) {
    super(ctx, 'apiCore')
    const { modelBase, adapters } = config

    this.app.get('/health', (c) => c.json({ status: 'ok', model: modelBase }))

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

    this.app.get('/v1/models', (c) =>
      c.json({
        object: 'list',
        data: adapters.map((a) => ({
          id: a.name,
          object: 'model',
          scope: a.scope,
          composite: !!a.composite,
        })),
      }),
    )
  }
}
