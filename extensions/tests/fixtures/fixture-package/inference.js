export default function register(context) {
  context.add('knowledge-source', 'fixture-source', {
    type: 'fixture-source',
    async sync(ctx) {
      const doc = {
        source: `${ctx.collection}/fixture.md`,
        source_type: 'document',
        content: new TextEncoder().encode(`fixture source content for ${ctx.collection}`),
        tags: ['fixture'],
        revision: 'fixture-rev',
      }
      const ingest = await ctx.ingest(doc)
      return {
        fetched: 1,
        ingested: ingest.status === 'ingested' ? 1 : 0,
        duplicates: ingest.status === 'duplicate' ? 1 : 0,
        failed: ingest.status === 'failed' ? 1 : 0,
        errors: ingest.error ? [{ source: doc.source, ...ingest.error }] : [],
        state: { lastFixture: 'synced' },
      }
    },
  })
  context.add('document-processor', 'fixture-processor', {
    name: 'fixture-processor',
    accepts: (meta) => meta.ext === '.fixture',
    async process(content) {
      return { intermediate: new TextDecoder().decode(content), processedBy: 'fixture-processor' }
    },
  })
  context.add('chunker', 'fixture-chunker', {
    name: 'fixture-chunker',
    accepts: () => true,
    chunk(text, _options, _meta) {
      return [{ content: text, index: 0, total: 1 }]
    },
  })
  context.add('review-task', 'fixture-review', {
    name: 'fixture-review',
    kind: 'success',
    version: 'fixture-v1',
    prompt() {
      return [
        { role: 'system', content: 'Review the assistant turn as JSON.' },
        { role: 'user', content: 'Return success, strengths and guidance.' },
      ]
    },
    responseSchema: {
      name: 'fixture_review',
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['success', 'strengths', 'guidance'],
        properties: {
          success: { type: 'boolean' },
          strengths: { type: 'string' },
          guidance: { type: 'string' },
        },
      },
    },
    parse(raw) {
      const parsed = JSON.parse(raw)
      return { success: parsed.success, strengths: parsed.strengths, guidance: parsed.guidance }
    },
  })
}
