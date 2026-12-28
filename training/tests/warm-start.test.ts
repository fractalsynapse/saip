/** Warm-start lineage (#577): committed-profile parent resolution, compatibility and base fallback. */
import { describe, expect, it } from 'vitest'
import { MemoryStorage, type AdapterDefinition, type LearningJobRecord } from '@saip/shared'
import { buildAxolotlConfig } from '../src/lib/axolotl-config.js'
import {
  expectedAdapterShape, prepareWarmStart, requireAcceptedWarmStartParent, resolveAcceptedWarmStartParent,
  validateParentAdapterConfig, WarmStartError, warmStartRequested, pinnedWarmStartParent, resolvePinnedWarmStartParent, type ParentAdapterConfig,
} from '../src/lib/warm-start.js'

const profile = (): AdapterDefinition => ({
  name: 'engineer', scope: 'global', trainable: false,
  composite: { gain: 1, merge: 'weighted_linear', components: [{ adapter: 'engineer-knowledge', weight: 0.5 }] },
  profile: { benchmarkWeights: { 'engineer-knowledge': 1 }, benchmarkSuites: { 'engineer-knowledge': 'suite' } },
} as unknown as AdapterDefinition)
const leg = (extra = {}): AdapterDefinition => ({
  name: 'engineer-knowledge', scope: 'global', trainable: true, base: 'Qwen/Qwen3.5-4B',
  training: { strategy: 'knowledge_embedding', data_scopes: ['documents'], params: { lora_r: 32, lora_alpha: 64, target_modules: ['q_proj'] } },
  ...extra,
} as unknown as AdapterDefinition)
const job = (params: Record<string, unknown> = {}): LearningJobRecord => ({
  id: 'train-warm-1', adapter: 'engineer-knowledge', strategy: 'knowledge_embedding', data_scopes: ['documents'],
  params, inherited: { strategy: true, data_scopes: true }, status: 'running',
  history: [], created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
} as LearningJobRecord)

const parentConfig = (over: Partial<ParentAdapterConfig> = {}): ParentAdapterConfig => ({
  base_model_name_or_path: 'Qwen/Qwen3.5-4B', r: 32, lora_alpha: 64, target_modules: ['q_proj'],
  peft_type: 'LORA', use_dora: false, rank_pattern: {}, alpha_pattern: {}, ...over,
})

async function lineageStorage(): Promise<MemoryStorage> {
  const s = new MemoryStorage()
  await s.put('adapters/_index.json', JSON.stringify({
    adapters: {
      engineer: { latest: 1, versions: { '1': { job_id: 'compile-1', base_model: 'Qwen/Qwen3.5-4B', trained_at: '2026-01-01T00:00:00Z' } } },
      'engineer-knowledge': { latest: 2, versions: {
        '1': { job_id: 'train-1', base_model: 'Qwen/Qwen3.5-4B', trained_at: '2026-01-01T00:00:00Z' },
        '2': { job_id: 'train-2', base_model: 'Qwen/Qwen3.5-4B', trained_at: '2026-01-02T00:00:00Z' },
      } },
    }, updated_at: '2026-01-02T00:00:00Z',
  }))
  await s.put('adapters/engineer/decisions/000001.json', JSON.stringify({ decision: 'first_version', version: 1, adapter: 'engineer', at: '2026-01-01T00:00:00Z' }))
  await s.put('adapters/engineer/v000001/manifest.json', JSON.stringify({
    version: 1, composition: { components: [{ id: 'engineer-knowledge', version: 1, weight: 0.5 }] },
  }))
  await s.put('adapters/engineer-knowledge/v000001/adapter_config.json', JSON.stringify(parentConfig()))
  await s.put('adapters/engineer-knowledge/v000001/adapter_model.safetensors', 'parent-v1-bytes')
  await s.put('adapters/engineer-knowledge/v000002/manifest.json', JSON.stringify({ id: 'engineer-knowledge@000002', version: 2 }))
  await s.put('adapters/engineer-knowledge/v000002/adapter_config.json', JSON.stringify(parentConfig({ r: 48, lora_alpha: 96 })))
  await s.put('adapters/engineer-knowledge/v000002/adapter_model.safetensors', 'parent-v2-bytes')
  return s
}

describe('warm-start lineage (#577)', () => {
  it('resolves the parent from the committed profile gate, not the highest promoted leaf', async () => {
    const storage = await lineageStorage()
    const parent = await requireAcceptedWarmStartParent({ storage, adapters: [profile(), leg()], legAdapter: 'engineer-knowledge' })
    expect(parent).toMatchObject({ adapter: 'engineer-knowledge', version: 1, id: 'engineer-knowledge@000001', profile: 'engineer', profileVersion: 1, acceptedBy: 'first_version' })
  })

  it('uses a newer committed profile only when its manifest contains the leg version', async () => {
    const storage = await lineageStorage()
    await storage.put('adapters/_index.json', JSON.stringify({
      adapters: { engineer: { latest: 2, versions: { '1': {}, '2': { job_id: 'compile-2', base_model: 'Qwen/Qwen3.5-4B', trained_at: '2026-01-03T00:00:00Z' } } } },
      updated_at: '2026-01-03T00:00:00Z',
    }))
    await storage.put('adapters/engineer/decisions/000002.json', JSON.stringify({ decision: 'committed', version: 2, adapter: 'engineer', at: '2026-01-03T00:00:00Z' }))
    await storage.put('adapters/engineer/v000002/manifest.json', JSON.stringify({ version: 2, composition: { components: [{ id: 'engineer-knowledge', version: 2, weight: 0.5 }] } }))
    const parent = await resolveAcceptedWarmStartParent({ storage, adapters: [profile(), leg()], legAdapter: 'engineer-knowledge' })
    expect(parent?.id).toBe('engineer-knowledge@000002')
  })

  it('fails with named warm_start_parent_missing when no committed profile gate accepts a parent', async () => {
    const storage = await lineageStorage()
    await storage.put('adapters/engineer/decisions/000001.json', JSON.stringify({ decision: 'deferred', version: 1, adapter: 'engineer', at: '2026-01-01T00:00:00Z' }))
    await expect(requireAcceptedWarmStartParent({ storage, adapters: [profile(), leg()], legAdapter: 'engineer-knowledge' }))
      .rejects.toMatchObject({ code: 'warm_start_parent_missing' })
  })

  it('refuses an incompatible parent with named warm_start_parent_incompatible', () => {
    for (const mismatch of [
      { base_model_name_or_path: 'other/model' },
      { r: 16 },
      { lora_alpha: 32 },
      { target_modules: ['q_proj', 'v_proj'] },
    ]) {
      expect(() => validateParentAdapterConfig(parentConfig(mismatch), {
        baseModel: 'Qwen/Qwen3.5-4B', rank: 32, alpha: 64, targetModules: ['q_proj'],
      })).toThrow(WarmStartError)
      try { validateParentAdapterConfig(parentConfig(mismatch), { baseModel: 'Qwen/Qwen3.5-4B', rank: 32, alpha: 64, targetModules: ['q_proj'] }) }
      catch (e) { expect((e as WarmStartError).code).toBe('warm_start_parent_incompatible') }
    }
  })

  it('stages parent config and safetensors before training and reports a named missing-artifact error', async () => {
    const storage = await lineageStorage()
    const parent = await requireAcceptedWarmStartParent({ storage, adapters: [profile(), leg()], legAdapter: 'engineer-knowledge' })
    const prepared = await prepareWarmStart({
      storage, parent, dataDir: '/tmp/saip-warm-start-test', jobId: 'train-warm-1',
      expected: { baseModel: 'Qwen/Qwen3.5-4B', rank: 32, alpha: 64, targetModules: ['q_proj'] },
    })
    expect(prepared.containerDir).toBe('/app/data/jobs/train-warm-1/warm-start')
    await storage.delete('adapters/engineer-knowledge/v000001/adapter_model.safetensors')
    await expect(prepareWarmStart({
      storage, parent, dataDir: '/tmp/saip-warm-start-test', jobId: 'train-warm-2',
      expected: { baseModel: 'Qwen/Qwen3.5-4B', rank: 32, alpha: 64, targetModules: ['q_proj'] },
    })).rejects.toMatchObject({ code: 'warm_start_parent_artifact_missing' })
  })

  it('falls back to the base when warm_start is absent or explicitly off', () => {
    expect(warmStartRequested(leg(), job({}))).toBe(false)
    expect(warmStartRequested(leg({ training: { params: { warm_start: true } } }), job({ warm_start: false }))).toBe(false)
    expect(warmStartRequested(leg({ training: { params: { warm_start: true } } }), job({ warm_start: true }))).toBe(true)
    const cfg = buildAxolotlConfig({
      job: job({ warm_start: false }),
      adapter: leg({ training: { params: { lora_r: 32, lora_alpha: 64, warm_start: false } } }),
      datasets: [{ key: 'jobs/train-warm-1/dataset/knowledge_embedding.jsonl', sha256: 'x', records: 4, role: 'target', type: 'pretrain' }],
      config: { training: { precision: '4bit' }, adapter: { default_rank: 32, default_alpha: 64, target_modules: ['q_proj'] } },
    })
    expect(cfg).not.toMatch(/^lora_model_dir:/m)
    expect(cfg).not.toMatch(/^warm_start:/m)
  })

  it('injects lora_model_dir from the resolved staged parent and keeps the strategy param out of the config', () => {
    const cfg = buildAxolotlConfig({
      job: job({ warm_start: true }),
      adapter: leg({ training: { params: { warm_start: true, lora_r: 32, lora_alpha: 64 } } }),
      datasets: [{ key: 'jobs/train-warm-1/dataset/knowledge_embedding.jsonl', sha256: 'x', records: 4, role: 'target', type: 'pretrain' }],
      config: { training: { precision: '4bit' }, adapter: { default_rank: 32, default_alpha: 64, target_modules: ['q_proj'] } },
      warmStartLoraDir: '/app/data/jobs/train-warm-1/warm-start',
    })
    expect(cfg).toMatch(/^lora_model_dir: \/app\/data\/jobs\/train-warm-1\/warm-start$/m)
    expect(cfg).not.toMatch(/^warm_start:/m)
    expect(expectedAdapterShape({
      adapter: leg({ training: { params: { lora_r: 32, lora_alpha: 64, target_modules: ['q_proj'] } } }), job: job(),
      config: { adapter: { default_rank: 16, default_alpha: 32, target_modules: ['q_proj'] } },
    })).toEqual({ baseModel: 'Qwen/Qwen3.5-4B', rank: 32, alpha: 64, targetModules: ['q_proj'] })
  })

  it('supports an explicit pinned parent for controlled validation and refuses a wrong leg id', async () => {
    const storage = await lineageStorage()
    expect(pinnedWarmStartParent(leg(), job({ warm_start: true, warm_start_parent: 'engineer-knowledge@000002' }))).toBe('engineer-knowledge@000002')
    const pinned = await resolvePinnedWarmStartParent({ storage, legAdapter: 'engineer-knowledge', id: 'engineer-knowledge@v2' })
    expect(pinned).toMatchObject({ id: 'engineer-knowledge@000002', acceptedBy: 'operator_pin' })
    await expect(resolvePinnedWarmStartParent({ storage, legAdapter: 'engineer-knowledge', id: 'engineer-behavior@000001' }))
      .rejects.toMatchObject({ code: 'warm_start_parent_incompatible' })
  })
})
