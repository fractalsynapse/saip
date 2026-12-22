import { createHash } from 'node:crypto'

const TEXT_DECODER = new TextDecoder('utf-8', { fatal: false })

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
export const decode = (bytes) => TEXT_DECODER.decode(bytes)
export const safeName = (value) => String(value || 'document').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^_+/, '') || 'document'
export const baseName = (source) => String(source || '').split('/').pop() || 'document'
export const extOf = (source) => {
  const m = String(source || '').match(/(\.[A-Za-z0-9]+)$/)
  return m ? m[1].toLowerCase() : ''
}

export const isLikelyText = (bytes) => {
  if (bytes.byteLength === 0) return true
  const sample = bytes.subarray(0, Math.min(bytes.byteLength, 8192))
  let zeros = 0
  let nonText = 0
  for (const byte of sample) {
    if (byte === 0) zeros++
    else if (byte < 9 || (byte > 13 && byte < 32)) nonText++
  }
  return zeros === 0 && nonText / sample.length < 0.02
}

export const link = (kind, target, text, start, label) => {
  const match = typeof target === 'string' && target.length > 0 ? text.indexOf(target, Math.max(0, start ?? 0)) : -1
  return {
    kind,
    target,
    ...(match >= 0 ? { char_range: [match, match + target.length] } : {}),
    ...(label ? { label } : {}),
  }
}
