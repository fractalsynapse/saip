/**
 * Decode a zstd stream that is really a sequence of independent frames.
 *
 * A DeepSeek Harness session archive (`session.v4.jsonl.zstd`) appends one frame per flush rather than
 * writing a single stream. Measured on a real session: 5 frames in a 17 KB file. Node exposes zstd only as
 * `zlib.zstdDecompressSync` (whole buffer) or a transform stream, and neither continues past the first
 * frame here — so the naive call returns a well-formed-looking archive containing **only the header event**.
 *
 * That failure mode is the reason this exists separately in `shared`: #252's bridge shipped decoding the
 * first frame only, and a completed 20-event session exported as one event with a success exit. A caller
 * cannot tell, because a truncated read looks exactly like an empty session.
 *
 * Frame boundaries are located by the RFC 8878 magic (`28 B5 2F FD`) and each frame is decoded on its own.
 * Anything that cannot be decoded is reported rather than skipped, so a partial read is never mistaken for
 * a complete one.
 *
 * @module
 */
import { zstdDecompressSync } from 'node:zlib'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

export type ZstdDecode = { ok: true; text: string; frames: number } | { ok: false; error: string }

/** True when the buffer begins with a zstd frame, regardless of extension. */
export function isZstd(buf: Buffer): boolean {
  return buf.length >= 4 && Buffer.compare(buf.subarray(0, 4), MAGIC) === 0
}

export function decodeZstdFrames(buf: Buffer): ZstdDecode {
  const bounds: number[] = []
  let i = 0
  while (i < buf.length) {
    const at = buf.indexOf(MAGIC, i)
    if (at < 0) break
    bounds.push(at)
    i = at + MAGIC.length
  }
  if (!bounds.length) return { ok: false, error: 'no zstd frame magic found (not a zstd archive?)' }
  if (bounds[0] !== 0) return { ok: false, error: `file does not start with a zstd frame (magic at byte ${bounds[0]})` }
  const ends = [...bounds.slice(1), buf.length]
  let out = ''
  for (let k = 0; k < bounds.length; k++) {
    try {
      out += zstdDecompressSync(buf.subarray(bounds[k], ends[k])).toString('utf8')
    } catch (e) {
      return { ok: false, error: `frame ${k} (bytes ${bounds[k]}..${ends[k]} of ${buf.length}) failed: ${(e as Error).message}` }
    }
  }
  return { ok: true, text: out, frames: bounds.length }
}
