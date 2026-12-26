import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { parse, parseDocument } from 'yaml'
import { Context } from 'cordis'
import { CommandRegistryService } from '../src/lib/command-registry.js'
import collectionsPlugin, { planMergeCollections, planRemoveSource } from '../src/commands/collections.js'

const CONFIG = `# Named collections.
collections:
  - name: engineer-knowledge
    kind: knowledge
    description: "Engineer knowledge"
    sources:
      - type: git
        url: "https://github.com/fractalsynapse/saip.git"
        ref: main
      - type: arxiv
        searches:
          - query: "large language model continual learning"
            categories: [cs.CL, cs.LG]
            max_results: 20
            full_text: true
      - type: uploads
  - name: fractalsynapse-projects
    kind: knowledge
    sources:
      - type: git
        url: "https://github.com/fractalsynapse/dsh-chapters.git"
  - name: arxiv-ml-methods
    kind: knowledge
    sources:
      - type: arxiv
        searches:
          - query: '"machine learning methods"'
            categories: [cs.LG, cs.AI]
            max_results: 1000
            full_text: true
  - name: engineer-knowledge-eval
    kind: knowledge
    evaluation: true
    sources:
      - type: uploads
`

describe('saip collections planning', () => {
  it('plans remove-source with shifted source state and preserves the config comment', () => {
    const change = planRemoveSource(CONFIG, 'engineer-knowledge', 0)
    expect(change.plan).toMatchObject({
      operation: 'remove-source',
      collections: [{ from: 'engineer-knowledge', to: 'engineer-knowledge' }],
    })
    expect(change.plan.sources).toEqual([
      { from: { collection: 'engineer-knowledge', index: 0, type: 'git' }, to: null },
      { from: { collection: 'engineer-knowledge', index: 1, type: 'arxiv' }, to: { collection: 'engineer-knowledge', index: 0, type: 'arxiv' } },
      { from: { collection: 'engineer-knowledge', index: 2, type: 'uploads' }, to: { collection: 'engineer-knowledge', index: 1, type: 'uploads' } },
    ])
    const parsed = parse(change.nextText) as any
    expect(parsed.collections[0].sources.map((source: any) => source.type)).toEqual(['arxiv', 'uploads'])
    expect(change.nextText).toContain('# Named collections.')
    expect(change.nextText).not.toContain('fractalsynapse/saip.git')
  })

  it('merges sources in non-upload then upload order and removes the source collections', () => {
    const removed = planRemoveSource(CONFIG, 'engineer-knowledge', 0)
    const change = planMergeCollections(removed.nextText, 'machine-learning', ['engineer-knowledge', 'arxiv-ml-methods'])
    const parsed = parse(change.nextText) as any
    expect(parsed.collections.map((collection: any) => collection.name)).toEqual([
      'machine-learning', 'fractalsynapse-projects', 'engineer-knowledge-eval',
    ])
    expect(parsed.collections[0].sources.map((source: any) => source.type)).toEqual(['arxiv', 'arxiv', 'uploads'])
    expect(parsed.collections[0].sources[0].searches[0].query).toBe('large language model continual learning')
    expect(parsed.collections[0].sources[1].searches[0].query).toBe('"machine learning methods"')
    expect(parsed.collections[2].evaluation).toBe(true)
    expect(change.plan).toMatchObject({
      operation: 'merge',
      collections: [
        { from: 'engineer-knowledge', to: 'machine-learning' },
        { from: 'arxiv-ml-methods', to: 'machine-learning' },
      ],
      affectedCollections: ['machine-learning'],
    })
    expect(change.plan.sources).toEqual([
      { from: { collection: 'engineer-knowledge', index: 0, type: 'arxiv' }, to: { collection: 'machine-learning', index: 0, type: 'arxiv' } },
      { from: { collection: 'engineer-knowledge', index: 1, type: 'uploads' }, to: { collection: 'machine-learning', index: 2, type: 'uploads' } },
      { from: { collection: 'arxiv-ml-methods', index: 0, type: 'arxiv' }, to: { collection: 'machine-learning', index: 1, type: 'arxiv' } },
    ])
    expect(change.nextText).toContain('# Named collections.')
    const doc = parseDocument(change.nextText)
    expect(doc.errors).toEqual([])
  })

  it('registers the collections command', async () => {
    const ctx = new Context()
    await ctx.plugin(CommandRegistryService)
    await ctx.plugin(collectionsPlugin as any)
    const spec = ctx.commandRegistry!.get('collections')
    expect(spec).toMatchObject({ name: 'collections', allowUnknownOptions: true })
    expect(spec?.positionalDescription).toContain('remove-source')
  })
})
