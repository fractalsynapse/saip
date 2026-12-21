/**
 * server — composes every API plugin's Hono sub-app into one application for
 * serving. Each feature owns its own routes; this only wires them together and
 * exposes startServer() for the direct-run path.
 */

import { Service } from 'cordis'
import { Hono } from 'hono'
import { routePath } from 'hono/route'
import { serve } from '@hono/node-server'
import type { Context } from 'cordis'

declare module 'cordis' {
  interface Context { server?: ServerService }
}

export class ServerService extends Service {
  static readonly provide = 'server'
  static readonly inject = ['apiCore', 'apiChat', 'apiSystemOne', 'dataDocuments', 'dataSessions', 'dataFeedback'] as const
  readonly app = new Hono()

  constructor(ctx: any, config: { metrics?: { histogram: (n: string, t?: Record<string, string>, v?: number) => void; counter: (n: string, t?: Record<string, string>, v?: number) => void } } = {}) {
    super(ctx, 'server')
    const c = ctx as Context & Record<string, any>
    const metrics = config.metrics
    // HTTP instrumentation (#417): registered before the sub-apps so it wraps every route. Labels
    // use the matched route pattern (Hono's routePath), never the raw path — request IDs and user
    // input would otherwise create unbounded series. Scrapes and health probes are excluded so the
    // request panels show API traffic, not Prometheus's 15-second polling.
    if (metrics) {
      this.app.use('*', async (honoCtx, next) => {
        const started = performance.now()
        let threw = false
        try {
          await next()
        } catch (e) {
          threw = true
          throw e
        } finally {
          try {
            let route = ''
            try { route = routePath(honoCtx as any, -1) } catch { /* fall through to unmatched */ }
            if (!route || route === '*' || route === '/*') route = 'unmatched'
            if (route !== '/metrics' && route !== '/health') {
              const method = honoCtx.req.method
              const status = threw ? 500 : honoCtx.res.status
              metrics.histogram('saip_http_request_duration_seconds', { method, route, status: String(status) }, (performance.now() - started) / 1000)
              if (status >= 400) metrics.counter('saip_http_errors_total', { method, route, status: String(status) })
            }
          } catch { /* observe-only: metrics never break serving */ }
        }
      })
    }
    // Mount each provided sub-app at root; order is irrelevant (distinct paths).
    for (const key of ['apiCore', 'apiChat', 'apiSystemOne', 'dataDocuments', 'dataSessions', 'dataFeedback']) {
      const sub = c[key]?.app
      if (sub) this.app.route('/', sub)
    }
  }

  /** Start an HTTP server on `port` (used when the gateway runs directly). */
  start(port: number): ReturnType<typeof serve> {
    return serve({ fetch: this.app.fetch, port })
  }
}
