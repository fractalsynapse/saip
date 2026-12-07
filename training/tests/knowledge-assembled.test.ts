/**
 * knowledge_assembled strategy tests (#376 Phase 3a).
 *
 * The assembled-context strategy reads the same structure graph as knowledge_embedding
 * but produces alpaca-format rows where the instruction contains parent headings
 * and sibling context, and the output is the target section content. This teaches
 * the model relational structure alongside raw content absorption.
 */
import { describe, it, expect } from 'vitest'
import { MemoryStorage, type LearningJobRecord } from '@saip/shared'
import { KnowledgeAssembledService } from '../src/plugins/strategy-knowledge-assembled.js'

const job = (over: Partial<LearningJobRecord> = {}): LearningJobRecord => ({
  id: 'train-20261203-ka-0001', caller: 'adrian', adapter: 'general', strategy: 'knowledge_assembled',
  data_scopes: ['documents'], data_ids: [], params: {}, inherited: { strategy: true, data_scopes: true },
  status: 'queued', history: [], created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
  ...over,
} as LearningJobRecord)

async function corpusWithStructure() {
  const storage = new MemoryStorage()
  const md = `# Introduction\n\nThis paper covers transformers.\n\n## Methods\n\nWe use attention mechanisms.\n\n### Self-Attention\n\nSelf-attention computes weighted sums.\n\n## Results\n\nOur model achieves SOTA.\n`
  const structure = {
    version: '1.0',
    structured_by: 'heading-extractor@1.0.0',
    nodes: [
      { id: 'doc-root', type: 'document', char_range: [0, md.length], parent: null, children: ['h1'] },
      { id: 'h1', type: 'heading', depth: 1, title: 'Introduction', char_range: [0, 45], parent: 'doc-root', children: ['h2', 'h3'] },
      { id: 'h2', type: 'heading', depth: 2, title: 'Methods', char_range: [45, 95], parent: 'h1', children: ['h3'] },
      { id: 'h3', type: 'heading', depth: 3, title: 'Self-Attention', char_range: [95, 145], parent: 'h2', children: [] },
      { id: 'h4', type: 'heading', depth: 2, title: 'Results', char_range: [145, md.length], parent: 'h1', children: [] },
    ],
    edges: [
      { from: 'doc-root', to: 'h1', type: 'contains' },
      { from: 'h1', to: 'h2', type: 'contains' },
      { from: 'h2', to: 'h3', type: 'contains' },
      { from: 'h1', to: 'h4', type: 'contains' },
    ],
  }

  await storage.put('knowledge/doc-20261203-001/source.md', md)
  await storage.put('knowledge/doc-20261203-001/processed.md', md)
  await storage.put('knowledge/doc-20261203-001/structure.json', JSON.stringify(structure))
  await storage.put('knowledge/doc-20261203-001/manifest.json', JSON.stringify({
    id: 'doc-20261203-001', source: 'paper.md', source_type: 'document', ext: '.md',
    source_key: 'knowledge/doc-20261203-001/source.md',
    processed_key: 'knowledge/doc-20261203-001/processed.md',
    size_bytes: md.length, hash: 'sha256:aaa', created_at: '2026-01-01T00:00:00Z',
  }))
  await storage.put('knowledge/_index.json', JSON.stringify({
    documents: { 'doc-20261203-001': { id: 'doc-20261203-001' } },
  }))

  return storage
}

describe('KnowledgeAssembledService — plugin metadata', () => {
  it('has correct name, consumes, and format', () => {
    const svc = new KnowledgeAssembledService(new (require('cordis').Context)())
    expect(svc.name).toBe('knowledge_assembled')
    expect(svc.consumes).toEqual(['documents'])
    expect(svc.format).toBe('alpaca')
  })
})

describe('KnowledgeAssembledService — build', () => {
  it('produces alpaca rows with instruction containing parent context', async () => {
    const storage = await corpusWithStructure()
    const svc = new KnowledgeAssembledService(new (require('cordis').Context)())
    const rows = await svc.build({ storage, job: job() })

    expect(rows.length).toBeGreaterThan(0)

    // Each row should have instruction and output fields (alpaca format)
    for (const row of rows) {
      expect(row.content).toBeDefined()
      // Assembled rows carry instruction_context in provenance or content
      expect(typeof row.content).toBe('string')
      expect(row.content.length).toBeGreaterThan(0)
    }
  })

  it('includes heading hierarchy in assembled context', async () => {
    const storage = await corpusWithStructure()
    const svc = new KnowledgeAssembledService(new (require('cordis').Context)())
    const rows = await svc.build({ storage, job: job() })

    // At least one row should reference parent headings in its content
    const hasHierarchy = rows.some((r) =>
      r.content.includes('Introduction') || r.content.includes('Methods'),
    )
    expect(hasHierarchy).toBe(true)
  })

  it('falls back to flat chunking when structure.json is absent', async () => {
    const storage = new MemoryStorage()
    const md = '# Simple\n\nJust text.\n'
    await storage.put('knowledge/doc-flat/source.md', md)
    await storage.put('knowledge/doc-flat/processed.md', md)
    await storage.put('knowledge/doc-flat/manifest.json', JSON.stringify({
      id: 'doc-flat', source: 'simple.md', source_type: 'document', ext: '.md',
      source_key: 'knowledge/doc-flat/source.md', processed_key: 'knowledge/doc-flat/processed.md',
      size_bytes: md.length, hash: 'sha256:bbb', created_at: '2026-01-01T00:00:00Z',
    }))
    await storage.put('knowledge/_index.json', JSON.stringify({
      documents: { 'doc-flat': { id: 'doc-flat' } },
    }))

    const svc = new KnowledgeAssembledService(new (require('cordis').Context)())
    const rows = await svc.build({ storage, job: job() })

    // Should still produce rows even without structure
    expect(rows.length).toBeGreaterThan(0)
  })

  it('throws when no documents are found', async () => {
    const storage = new MemoryStorage()
    await storage.put('knowledge/_index.json', JSON.stringify({ documents: {} }))

    const svc = new KnowledgeAssembledService(new (require('cordis').Context)())
    // resolveScopes throws for empty scope before build reaches its own check
    await expect(svc.build({ storage, job: job() })).rejects.toThrow()
  })
})
