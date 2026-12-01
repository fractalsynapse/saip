/**
 * The `StorageProvider` contract, as data — one suite for every implementation (#198).
 *
 * Design record §1.5 asks for the same assertions against `MemoryStorage`, the in-process fake, and
 * live R2 behind an opt-in. Copying the suite into a second file is how a live tier ends up checking
 * less than the fake it was cloned from, which inverts the purpose: the live run exists precisely to
 * catch behaviours a fake can be too generous about.
 *
 * @param label test-output name of the implementation
 * @param make  returns a provider, optionally with `close()` for a server or a bucket namespace to clean
 */
import { describe, it, expect } from 'vitest'
import type { StorageProvider } from '../../src/storage.js'

export type Make = () => Promise<{ provider: StorageProvider; close?: () => Promise<void> }>

/**
 * @param opts.timeout applies to every test. A remote endpoint needs it: measured against a real bucket,
 * one PUT costs ~817 ms and a LIST ~290 ms, so a test doing six operations cannot finish inside vitest's
 * 5 s default — and the failure reads as a timeout, which is the kind of misleading result #258 was raised
 * about. Callers that hit the network pass a number; the default preserves the local suites exactly.
 */
export interface ContractOptions { timeout?: number }

export function contractSuite(label: string, make: Make, opts: ContractOptions = {}): void {
  const test = opts.timeout === undefined ? it : (name: string, fn: () => unknown) => it(name, { timeout: opts.timeout }, fn as never)
  describe(`StorageProvider contract — ${label}`, () => {
    test('round-trips a value and returns undefined for a key never written', async () => {
      const { provider, close } = await make()
      try {
        await provider.put('knowledge/a/manifest.json', '{"id":"a"}')
        expect(await provider.get('knowledge/a/manifest.json')).toBe('{"id":"a"}')
        expect(await provider.get('knowledge/missing.json')).toBeUndefined()
      } finally { await close?.() }
    })

    test('put is last-write-wins, not append', async () => {
      const { provider, close } = await make()
      try {
        await provider.put('sessions/_index.json', 'first')
        await provider.put('sessions/_index.json', 'second')
        expect(await provider.get('sessions/_index.json')).toBe('second')
      } finally { await close?.() }
    })

    test('preserves text exactly, including non-ASCII', async () => {
      const { provider, close } = await make()
      try {
        const text = '# heading\n\nünïcödé ✅ → done\n'
        await provider.put('knowledge/x/processed.md', text)
        expect(await provider.get('knowledge/x/processed.md')).toBe(text)
      } finally { await close?.() }
    })

    test('stores bytes exactly, and says so rather than approximating', async () => {
      const { provider, close } = await make()
      try {
        // Not ASCII in disguise: 0xFF/0xFE and lone continuation bytes are invalid UTF-8, so a
        // provider that decodes on write and re-encodes on read cannot reproduce them. This case
        // previously asserted only that `get` returned a string — an assertion that passed while the
        // bytes were being replaced, and it is why a real `.safetensors` promotion failed verify
        // against bytes that had in fact been uploaded correctly.
        const raw = new Uint8Array([0, 1, 2, 0xef, 0xbb, 0xbf, 250, 251, 252, 255, 254, 128, 65])
        await provider.put('knowledge/bin/source.pdf', raw)

        const back = await provider.getBytes('knowledge/bin/source.pdf')
        expect(back, 'binary object did not survive the round trip').toBeDefined()
        expect(Buffer.from(back!).equals(Buffer.from(raw))).toBe(true)

        // And the lossy door stays labelled: `get` is a text read, documented as such.
        expect(typeof await provider.get('knowledge/bin/source.pdf')).toBe('string')
        expect((await provider.getBytes('knowledge/bin/absent.bin'))).toBeUndefined()
      } finally { await close?.() }
    })

    test('lists a prefix lexicographically and excludes other prefixes', async () => {
      const { provider, close } = await make()
      try {
        for (const k of ['feedback/c.json', 'feedback/a.json', 'feedback/b.json', 'sessions/a/manifest.json']) {
          await provider.put(k, k)
        }
        expect(await provider.list('feedback/')).toEqual(['feedback/a.json', 'feedback/b.json', 'feedback/c.json'])
        expect(await provider.list('knowledge/')).toEqual([])
      } finally { await close?.() }
    })

    test('treats a prefix as a string boundary, not a directory', async () => {
      const { provider, close } = await make()
      try {
        await provider.put('feedback/1.json', 'x')
        await provider.put('feedback/1.json.bak', 'y')
        expect(await provider.list('feedback/1')).toEqual(['feedback/1.json', 'feedback/1.json.bak'])
      } finally { await close?.() }
    })

    test('delete is idempotent, and exists() is how you ask whether a key is there (#267)', async () => {
      /**
       * Rewritten from `delete reports whether the key existed`, which passed against Memory and FakeS3 and
       * FAILED against a real bucket: S3-compatible DeleteObject answers 204 whether or not the key existed,
       * so existence is not observable from the response. The fake modelled a 404 that the backend never
       * sends, and the suite agreed with the documentation instead of with reality (#230's shape: an
       * advertised capability the implementation cannot deliver).
       *
       * The pair of assertions below is the honest form: delete reports success and is safe to repeat, and
       * the question "was it there" belongs to exists(), which a HEAD answers accurately.
       */
      const { provider, close } = await make()
      try {
        await provider.put('jobs/train-x.json', '{}')
        expect(await provider.exists('jobs/train-x.json')).toBe(true)
        expect(await provider.delete('jobs/train-x.json')).toBe(true)
        expect(await provider.exists('jobs/train-x.json')).toBe(false)
        // Repeating a delete must not turn into a failure: that is what real R2 does.
        expect(await provider.delete('jobs/train-x.json')).toBe(true)
        expect(await provider.get('jobs/train-x.json')).toBeUndefined()
        // And a delete of something never written is still a success with no side effect.
        expect(await provider.delete('jobs/never-written.json')).toBe(true)
        expect(await provider.exists('jobs/never-written.json')).toBe(false)
      } finally { await close?.() }
    })

    test('exists() distinguishes an empty value from an absent key', async () => {
      // `get` returning '' or undefined is not a safe existence test — the seam must answer directly,
      // which is the reason exists() is added rather than callers comparing get() to undefined.
      const { provider, close } = await make()
      try {
        await provider.put('knowledge/empty.md', '')
        expect(await provider.exists('knowledge/empty.md')).toBe(true)
        expect(await provider.get('knowledge/empty.md')).toBe('')
        expect(await provider.exists('knowledge/absent.md')).toBe(false)
      } finally { await close?.() }
    })
  })
}
