/**
 * Ingestion scheduler tests (#376 Phase 2c).
 *
 * Tests the scheduling infrastructure that polls pull-based ingestion sources
 * on configurable intervals and feeds results into the document pipeline.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { IngestionScheduler, type ScheduledSource } from '../src/lib/ingestion-scheduler.js'
import type { IngestionSource, DocumentBatch } from '../src/lib/ingestion-sources.js'

/** Create a mock ingestion source that returns a predictable batch. */
function mockSource(name: string, docs = 3): IngestionSource {
  return {
    name,
    type: 'pull',
    poll: vi.fn().mockResolvedValue({
      source: name,
      timestamp: new Date().toISOString(),
      documents: Array.from({ length: docs }, (_, i) => ({
        source: `${name}/file-${i}.md`,
        source_type: 'document' as const,
        content: new TextEncoder().encode(`# File ${i}\nContent.`),
        tags: [`test/${name}`],
      })),
    } as DocumentBatch),
  }
}

describe('IngestionScheduler — registration', () => {
  it('registers scheduled sources with interval', () => {
    const scheduler = new IngestionScheduler()
    const source = mockSource('test-repo')
    scheduler.add({ source, intervalMs: 60_000 })

    const scheduled = scheduler.list()
    expect(scheduled).toHaveLength(1)
    expect(scheduled[0].source.name).toBe('test-repo')
    expect(scheduled[0].intervalMs).toBe(60_000)
  })

  it('removes scheduled sources by name', () => {
    const scheduler = new IngestionScheduler()
    scheduler.add({ source: mockSource('a'), intervalMs: 60_000 })
    scheduler.add({ source: mockSource('b'), intervalMs: 120_000 })
    scheduler.remove('a')

    expect(scheduler.list()).toHaveLength(1)
    expect(scheduler.list()[0].source.name).toBe('b')
  })

  it('replaces existing source when adding same name', () => {
    const scheduler = new IngestionScheduler()
    scheduler.add({ source: mockSource('repo'), intervalMs: 60_000 })
    scheduler.add({ source: mockSource('repo'), intervalMs: 120_000 })

    expect(scheduler.list()).toHaveLength(1)
    expect(scheduler.list()[0].intervalMs).toBe(120_000)
  })
})

describe('IngestionScheduler — polling', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('polls a source immediately on add when runImmediately is true', async () => {
    const scheduler = new IngestionScheduler()
    const source = mockSource('immediate')
    const onBatch = vi.fn()

    scheduler.onBatch(onBatch)
    await scheduler.add({ source, intervalMs: 60_000, runImmediately: true })

    expect(source.poll).toHaveBeenCalledTimes(1)
    expect(onBatch).toHaveBeenCalledTimes(1)
    expect(onBatch.mock.calls[0][0].documents).toHaveLength(3)
  })

  it('does not poll immediately when runImmediately is false', async () => {
    const scheduler = new IngestionScheduler()
    const source = mockSource('deferred')
    const onBatch = vi.fn()

    scheduler.onBatch(onBatch)
    await scheduler.add({ source, intervalMs: 60_000, runImmediately: false })

    expect(source.poll).not.toHaveBeenCalled()
    expect(onBatch).not.toHaveBeenCalled()
  })

  it('polls on interval after initial delay', async () => {
    const scheduler = new IngestionScheduler()
    const source = mockSource('periodic')
    const onBatch = vi.fn()

    scheduler.onBatch(onBatch)
    await scheduler.add({ source, intervalMs: 30_000, runImmediately: true })

    expect(source.poll).toHaveBeenCalledTimes(1)

    // Advance past one interval
    await vi.advanceTimersByTimeAsync(30_000)
    expect(source.poll).toHaveBeenCalledTimes(2)

    // Advance past another interval
    await vi.advanceTimersByTimeAsync(30_000)
    expect(source.poll).toHaveBeenCalledTimes(3)
  })
})

describe('IngestionScheduler — lifecycle', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('stops all timers on shutdown', async () => {
    const scheduler = new IngestionScheduler()
    const source = mockSource('shutdown-test')

    await scheduler.add({ source, intervalMs: 10_000, runImmediately: true })
    expect(source.poll).toHaveBeenCalledTimes(1)

    scheduler.stop()

    // Advance time — should NOT trigger another poll
    await vi.advanceTimersByTimeAsync(60_000)
    expect(source.poll).toHaveBeenCalledTimes(1)
  })

  it('clears individual source timer on remove', async () => {
    const scheduler = new IngestionScheduler()
    const source = mockSource('remove-test')

    await scheduler.add({ source, intervalMs: 10_000, runImmediately: true })
    scheduler.remove('remove-test')

    await vi.advanceTimersByTimeAsync(60_000)
    expect(source.poll).toHaveBeenCalledTimes(1) // only the immediate one
  })
})

describe('IngestionScheduler — error handling', () => {
  it('continues scheduling after a poll failure', async () => {
    vi.useFakeTimers()
    const scheduler = new IngestionScheduler()
    const failSource: IngestionSource = {
      name: 'failing',
      type: 'pull',
      poll: vi.fn()
        .mockRejectedValueOnce(new Error('network error'))
        .mockResolvedValue({
          source: 'failing',
          timestamp: new Date().toISOString(),
          documents: [{ source: 'failing/recovered.md', source_type: 'document', content: new TextEncoder().encode('ok'), tags: [] }],
        }),
    }
    const onBatch = vi.fn()
    const onError = vi.fn()

    scheduler.onBatch(onBatch)
    scheduler.onError(onError)
    await scheduler.add({ source: failSource, intervalMs: 5_000, runImmediately: true })

    // First poll failed
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onBatch).not.toHaveBeenCalled()

    // Second poll succeeds
    await vi.advanceTimersByTimeAsync(5_000)
    expect(onBatch).toHaveBeenCalledTimes(1)

    vi.useRealTimers()
  })
})
