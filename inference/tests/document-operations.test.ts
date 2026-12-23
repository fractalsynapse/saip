import { describe, it, expect } from 'vitest'
import { Context } from 'cordis'
import { DocumentOperationsService } from '../src/plugins/document-operations.js'

describe('document operations provider registry (#489)', () => {
  it('selects the only provider and dispatches generic compare/reprocess requests', async () => {
    const ctx = new Context()
    await ctx.plugin(DocumentOperationsService)
    const calls: string[] = []
    ctx.documentOperations!.register({
      name: 'alternative',
      description: 'fake backend',
      compare: async () => { calls.push('compare'); return 0 },
      reprocess: async (request) => {
        calls.push(`reprocess:${request.collection}`)
        return { ok: true, status: 'applied', collection: request.collection, runId: 'r' } as any
      },
      status: async (request) => {
        calls.push(`status:${request.collection}:${request.runId ?? ''}`)
        return { collection: request.collection, run_id: request.runId ?? null } as any
      },
    })
    expect(ctx.documentOperations!.listProviders()).toEqual([{
      name: 'alternative', description: 'fake backend', capabilities: ['compare', 'reprocess', 'status'], options: [],
    }])
    expect(ctx.documentOperations!.resolveProvider()?.name).toBe('alternative')
    expect(await ctx.documentOperations!.compare('alternative', { ids: ['rev'] })).toBe(0)
    await ctx.documentOperations!.reprocess('alternative', { collection: 'c' } as any)
    await ctx.documentOperations!.status('alternative', { collection: 'c', runId: 'r1' })
    expect(calls).toEqual(['compare', 'reprocess:c', 'status:c:r1'])
  })

  it('refuses duplicate provider names and reports the candidate list when resolution is ambiguous', async () => {
    const ctx = new Context()
    await ctx.plugin(DocumentOperationsService)
    const provider = { name: 'one', compare: async () => 0 }
    ctx.documentOperations!.register(provider)
    expect(() => ctx.documentOperations!.register(provider)).toThrow(/already registered/)
    ctx.documentOperations!.register({ name: 'two', compare: async () => 0 })
    expect(ctx.documentOperations!.resolveProvider()).toBeUndefined()
    expect(ctx.documentOperations!.listProviders().map((p) => p.name)).toEqual(['one', 'two'])
  })

  it('resolves configured defaults and provider selection from the service config', async () => {
    const ctx = new Context()
    await ctx.plugin(DocumentOperationsService, { defaultProvider: 'one', defaults: { batchSize: 4 } })
    ctx.documentOperations!.register({ name: 'one', compare: async () => 0 })
    ctx.documentOperations!.register({ name: 'two', compare: async () => 0 })
    expect(ctx.documentOperations!.resolveProvider()?.name).toBe('one')
    expect(ctx.documentOperations!.defaultProvider()).toBe('one')
    expect(ctx.documentOperations!.defaultsForOperations()).toEqual({ batchSize: 4 })
  })
})
