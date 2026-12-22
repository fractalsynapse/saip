import { decode } from './text.js'

export const imageDimensions = (bytes, ext) => {
  try {
    if (ext === '.png' && bytes.length >= 24) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      return [view.getUint32(16), view.getUint32(20)]
    }
    if (ext === '.gif' && bytes.length >= 10) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      return [view.getUint16(6, true), view.getUint16(8, true)]
    }
    if ((ext === '.jpg' || ext === '.jpeg') && bytes.length > 4) {
      let i = 2
      while (i + 9 < bytes.length) {
        if (bytes[i] !== 0xff) { i++; continue }
        const marker = bytes[i + 1]
        const length = (bytes[i + 2] << 8) + bytes[i + 3]
        if (marker >= 0xc0 && marker <= 0xc3 && i + 8 < bytes.length) {
          return [(bytes[i + 7] << 8) + bytes[i + 8], (bytes[i + 5] << 8) + bytes[i + 6]]
        }
        i += Math.max(2, length + 2)
      }
    }
    if (ext === '.svg') {
      const text = decode(bytes)
      const box = text.match(/viewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)/i)
      if (box) return [Math.round(Number(box[1])), Math.round(Number(box[2]))]
    }
  } catch { /* dimensions are descriptive only */ }
  return undefined
}

export const imageMime = (ext) => ({
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.tif': 'image/tiff',
  '.tiff': 'image/tiff', '.avif': 'image/avif', '.svg': 'image/svg+xml',
}[ext] || 'application/octet-stream')
