/**
 * The composite merge backend (#245).
 *
 * §A's Serve line ends at "composites recompile". #244 made staleness observable; this is the thing that
 * actually produces the artifact. The backend executes inside the training worker container — the same
 * place Axolotl runs, already holding torch/peft/safetensors and already reached through `docker exec` —
 * rather than reimplementing tensor arithmetic in Node. That choice is deliberate and mirrors P5: the
 * gateway orchestrates, the container computes.
 *
 * Everything asserted here is about the **command and the accounting**, because those are where this
 * project has repeatedly been wrong: #197b embedded host paths in a container-side file, #197b again
 * shipped a worker argv that did not exist, #233 assumed a manifest shape the writer never produced, and
 * #240 found the gateway trusting its own cache over the engine. So the tests check the argv, the
 * container-side paths, the per-file hashes, and the failure taxonomy — not that a merge "looks wired up".
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync, existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { adapterVersionDir } from '@saip/shared'
import { MemoryStorage } from '@saip/shared'
import { CompositeMergeService } from '../src/plugins/composite-merge.js'
import type { CompilePlan } from '@saip/shared'

const plan = (over: Partial<CompilePlan> = {}): CompilePlan => ({
  name: 'default-agent',
  gain: 1.25,
  merge: 'weighted_linear',
  base: 'Qwen/Qwen3.5-4B',
  components: [
    { id: 'general', version: 1, weight: 1.0 },
    { id: 'coding', version: 5, weight: 0.7 },
  ],
  ...over,
})

/** Seed the components a plan references, so the precondition check passes. */
async function seedComponents(storage: MemoryStorage, versions: Record<string, number>) {
  for (const [id, v] of Object.entries(versions)) {
    const dir = `adapters/${id}/${adapterVersionDir(v)}/`
    await storage.put(`${dir}adapter_model.safetensors`, `weights-${id}-${v}`)
    await storage.put(`${dir}adapter_config.json`, JSON.stringify({ r: 16, lora_alpha: 32, peft_type: 'LORA' }))
    await storage.put(`${dir}manifest.json`, JSON.stringify({ adapter: id, version: v, files: [] }))
  }
  await storage.put('adapters/_index.json', JSON.stringify({
    adapters: Object.fromEntries(Object.entries(versions).map(([id, v]) => [id, { latest: v, versions: { [String(v)]: {} } }])),
  }))
}

async function boot(run: (cmd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>, dir: string) {
  const storage = new MemoryStorage()
  await seedComponents(storage, { general: 1, coding: 5 })
  const ctx = new Context() as any
  await ctx.plugin(CompositeMergeService, {
    storage, run,
    dataDir: dir, // host dir bind-mounted at /app/data
    container: 'axolotl-worker',
  })
  return { svc: ctx.compositeMerge as InstanceType<typeof CompositeMergeService>, storage }
}

describe('the merge command the worker is asked to run (#245)', () => {
  it('passes container-side paths, never host paths', async () => {
    let seen: string[] = []
    const dir = mkdtempSync(join(tmpdir(), 'saip-merge-'))
    const { svc } = await boot(async (_c, a) => {
      seen = a
      // Pretend the script produced an artifact so the success path completes.
      const out = join(dir, 'composites', 'default-agent', 'v000001')
      require('node:fs').mkdirSync(out, { recursive: true })
      require('node:fs').writeFileSync(join(out, 'adapter_model.safetensors'), 'weights')
      require('node:fs').writeFileSync(join(out, 'adapter_config.json'), '{"r":32}')
      return { code: 0, stdout: '', stderr: '' }
    }, dir)

    await svc.merge(plan())
    const joined = seen.join(' ')
    // The #197b regression, in a new place: a host path inside a command the container executes.
    expect(joined, 'host path leaked into a container-side command').not.toContain(dir)
    expect(joined).toContain('/app/data/composites/default-agent/v000001')
    expect(joined).toContain('--out /app/data/composites/default-agent/v000001')
    expect(joined).toContain('--gain 1.25')
    expect(joined).toContain('--merge weighted_linear')
    // Component paths carry their promoted versions and weights.
    expect(joined).toContain('/app/data/adapters/general/v000001/adapter_model.safetensors=1')
    expect(joined).toContain('/app/data/adapters/coding/v000005/adapter_model.safetensors=0.7')
    // The script is the one baked into the image, not a repo path (#197b's lesson).
    expect(joined).toContain('/usr/local/bin/saip-merge-lora.py')
    // The umask/chmod wrapper is what makes the host able to read the worker's output (#240's trap,
    // reproduced by this code on its first real run: files landed 0600 root and the upload got EACCES).
    expect(joined).toContain('umask 0022')
    expect(joined).toContain('chmod -R a+rX')
    expect(seen).toContain('bash')
    // Positional, never interpolated: the script text is a constant and paths arrive after `_`.
    expect(seen[seen.indexOf('bash') + 1]).toBe('-c')
    expect(seen[seen.indexOf('bash') + 3]).toBe('_')
  })

  it('refuses an unimplemented merge algorithm instead of falling back to weighted_linear', async () => {
    // ties/dare are declared in shared/src/types.ts with no executor. Silently using a different
    // algorithm would produce a confidently wrong adapter — the silent-ignore family of #230/#233/#239.
    const dir = mkdtempSync(join(tmpdir(), 'saip-merge-'))
    let called = false
    const { svc } = await boot(async () => { called = true; return { code: 0, stdout: '', stderr: '' } }, dir)
    await expect(svc.merge(plan({ merge: 'ties' }))).rejects.toThrow(/ties/)
    expect(called, 'the container was asked to run a merge the backend does not implement').toBe(false)
  })

  it('materializes promoted component artifacts from storage into the worker adapter input (#458)', async () => {
    // The worker only reads its bind-mounted /app/data. Previously the gateway passed the path but
    // never put the promoted bytes there, so a real merge depended on someone copying R2 files by
    // hand. The merge must pull the exact component model + config, overwriting any stale local copy.
    const dir = mkdtempSync(join(tmpdir(), 'saip-merge-'))
    const { svc } = await boot(async (_c, a) => {
      const root = join(dir, 'adapters')
      expect(readFileSync(join(root, 'general', 'v000001', 'adapter_model.safetensors'), 'utf8')).toBe('weights-general-1')
      expect(JSON.parse(readFileSync(join(root, 'general', 'v000001', 'adapter_config.json'), 'utf8')).r).toBe(16)
      expect(readFileSync(join(root, 'coding', 'v000005', 'adapter_model.safetensors'), 'utf8')).toBe('weights-coding-5')
      expect(JSON.parse(readFileSync(join(root, 'coding', 'v000005', 'adapter_config.json'), 'utf8')).r).toBe(16)
      const out = a[a.indexOf('--out') + 1]!.replace('/app/data', dir)
      mkdirSync(out, { recursive: true })
      writeFileSync(join(out, 'adapter_model.safetensors'), 'merged-weights')
      writeFileSync(join(out, 'adapter_config.json'), '{"r":32}')
      return { code: 0, stdout: '', stderr: '' }
    }, dir)
    // Stale local files from an older artifact must not survive the refresh.
    mkdirSync(join(dir, 'adapters', 'general', 'v000001'), { recursive: true })
    writeFileSync(join(dir, 'adapters', 'general', 'v000001', 'adapter_model.safetensors'), 'stale-weights')
    writeFileSync(join(dir, 'adapters', 'general', 'v000001', 'adapter_config.json'), '{"r":1}')

    await svc.merge(plan())
    expect(existsSync(join(dir, 'adapters', 'coding', 'v000005', 'adapter_model.safetensors'))).toBe(true)
  })

  it('refuses a composite whose merged rank exceeds the serving profile max_lora_rank before executing (#458)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'saip-merge-'))
    const storage = new MemoryStorage()
    await seedComponents(storage, { general: 1, coding: 5 })
    const ctx = new Context() as any
    let called = false
    await ctx.plugin(CompositeMergeService, {
      storage, dataDir: dir, container: 'axolotl-worker', maxLoraRank: 31,
      run: async () => { called = true; return { code: 0, stdout: '', stderr: '' } },
    })
    let err: any
    try { await ctx.compositeMerge.merge(plan()) } catch (e) { err = e }
    expect(err?.code).toBe('merge_rank_exceeds_serving')
    expect(err?.message).toMatch(/would merge to rank 32/)
    expect(err?.message).toMatch(/max_lora_rank 31/)
    expect(called, 'a composite the serving profile cannot load must not reach the worker').toBe(false)
    const index = JSON.parse((await storage.get('adapters/_index.json'))!)
    expect(index.adapters['default-agent']).toBeUndefined()
  })

  it('refuses to upload a merge whose actual output rank exceeds the serving max_lora_rank (#458)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'saip-merge-'))
    const storage2 = new MemoryStorage()
    await seedComponents(storage2, { general: 1, coding: 5 })
    const ctx = new Context() as any
    await ctx.plugin(CompositeMergeService, {
      storage: storage2, dataDir: dir, container: 'axolotl-worker', maxLoraRank: 32,
      run: async (_c, a) => {
        const out = a[a.indexOf('--out') + 1]!.replace('/app/data', dir)
        mkdirSync(out, { recursive: true })
        writeFileSync(join(out, 'adapter_model.safetensors'), 'merged-weights')
        writeFileSync(join(out, 'adapter_config.json'), '{"r":64}')
        return { code: 0, stdout: '', stderr: '' }
      },
    })
    let err: any
    try { await ctx.compositeMerge.merge(plan()) } catch (e) { err = e }
    expect(err?.code).toBe('merge_rank_exceeds_serving')
    expect(err?.message).toMatch(/has rank 64/)
    expect(await storage2.get('adapters/default-agent/v000001/adapter_model.safetensors')).toBeUndefined()
  })

  it('reports a missing component as an error naming it, before executing anything', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'saip-merge-'))
    const storage = new MemoryStorage()
    // Only general was ever promoted; coding@5 has no bytes in the bucket.
    await storage.put('adapters/general/v000001/adapter_model.safetensors', 'a')
    await storage.put('adapters/general/v000001/manifest.json', JSON.stringify({ files: [{ name: 'adapter_model.safetensors', sha256: 'x' }] }))
    const ctx = new Context() as any
    let called = false
    await ctx.plugin(CompositeMergeService, {
      storage, dataDir: dir, container: 'axolotl-worker',
      run: async () => { called = true; return { code: 0, stdout: '', stderr: '' } },
    })
    await expect(ctx.compositeMerge.merge(plan())).rejects.toThrow(/coding/)
    expect(called).toBe(false)
  })

  it('maps a non-zero exit to a named failure that keeps the script stderr', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'saip-merge-'))
    const { svc } = await boot(async () => ({
      code: 1, stdout: '', stderr: 'module model.layers.0.self_attn.q_proj: component shapes differ',
    }), dir)
    let err: any
    try { await svc.merge(plan()) } catch (e) { err = e }
    expect(err?.code).toBe('merge_failed')
    // The actionable part of a merge failure is the last line of the script's stderr (#228's lesson about
    // truncating from the head).
    expect(err?.message).toContain('component shapes differ')
  })

  it('maps a missing container to merge_worker_unavailable, not to a generic failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'saip-merge-'))
    const { svc } = await boot(async () => { throw Object.assign(new Error('docker: No such container'), { code: 'ENOENT' }) }, dir)
    let err: any
    try { await svc.merge(plan()) } catch (e) { err = e }
    expect(err?.code).toBe('merge_worker_unavailable')
  })

  it('publishes bytes before the index moves, so no reader sees a version with missing files', async () => {
    // Review #9's ordering rule, same as r2-sync: the index is the commit.
    const dir = mkdtempSync(join(tmpdir(), 'saip-merge-'))
    const fs = await import('node:fs')
    const storage = new MemoryStorage()
    await seedComponents(storage, { general: 1, coding: 5 })
    const order: string[] = []
    const put = storage.put.bind(storage)
    ;(storage as any).put = async (k: string, b: string | Uint8Array) => { order.push(k); return put(k, b) }
    const ctx = new Context() as any
    await ctx.plugin(CompositeMergeService, {
      storage, dataDir: dir, container: 'axolotl-worker',
      run: async (_c, a) => {
        const out = a[a.indexOf('--out') + 1]!.replace('/app/data', dir)
        fs.mkdirSync(out, { recursive: true })
        fs.writeFileSync(join(out, 'adapter_model.safetensors'), 'merged-weights')
        fs.writeFileSync(join(out, 'adapter_config.json'), '{"r":32}')
        return { code: 0, stdout: '', stderr: '' }
      },
    })
    await ctx.compositeMerge.merge(plan())
    expect(order.at(-1)).toBe('adapters/_index.json')
    expect(order).toContain('adapters/default-agent/v000001/adapter_model.safetensors')
    expect(order).toContain('adapters/default-agent/v000001/manifest.json')
  })

  it('writes a composition record #244 can read back as current', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'saip-merge-'))
    const fs = await import('node:fs')
    const storage = new MemoryStorage()
    await seedComponents(storage, { general: 1, coding: 5 })
    const ctx = new Context() as any
    await ctx.plugin(CompositeMergeService, {
      storage, dataDir: dir, container: 'axolotl-worker',
      run: async (_c, a) => {
        const out = a[a.indexOf('--out') + 1]!.replace('/app/data', dir)
        fs.mkdirSync(out, { recursive: true })
        fs.writeFileSync(join(out, 'adapter_model.safetensors'), 'merged-weights')
        fs.writeFileSync(join(out, 'adapter_config.json'), '{"r":32}')
        return { code: 0, stdout: '', stderr: '' }
      },
    })
    await ctx.compositeMerge.merge(plan())

    const index = JSON.parse((await storage.get('adapters/_index.json'))!)
    const entry = index.adapters['default-agent'].versions['1']
    // This is the object #244's staleness check compares against; without it a composite is forever
    // `never_compiled`, and the trigger can never report `current`.
    expect(entry.composition).toEqual({
      gain: 1.25, merge: 'weighted_linear',
      components: [
        { id: 'general', version: 1, weight: 1 },
        { id: 'coding', version: 5, weight: 0.7 },
      ],
    })
    expect(index.adapters['default-agent'].latest).toBe(1)

    // Per-file hashes, because #233's serving side cannot load an adapter it cannot verify.
    const manifest = JSON.parse((await storage.get('adapters/default-agent/v000001/manifest.json'))!)
    expect(manifest.files.length).toBe(2)
    for (const f of manifest.files) {
      expect(f.sha256).toMatch(/^[0-9a-f]{64}$/)
      const stored = await storage.getBytes(`adapters/default-agent/v000001/${f.name}`)
      const { createHash } = await import('node:crypto')
      expect(createHash('sha256').update(Buffer.from(stored!)).digest('hex')).toBe(f.sha256)
    }
  })
})
