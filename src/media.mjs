// File type by content. The name and content-type sent by the other side are never trusted.
import fs from 'node:fs'

export function sniff(b) {
  const at = (i, s) => b.length >= i + s.length && b.toString('latin1', i, i + s.length) === s
  if (at(0, '\x89PNG\r\n\x1a\n')) return { type: 'image', ext: 'png', mime: 'image/png' }
  if (at(0, '\xff\xd8\xff')) return { type: 'image', ext: 'jpg', mime: 'image/jpeg' }
  if (at(0, 'GIF87a') || at(0, 'GIF89a')) return { type: 'image', ext: 'gif', mime: 'image/gif' }
  if (at(0, 'RIFF') && at(8, 'WEBP')) return { type: 'image', ext: 'webp', mime: 'image/webp' }
  if (at(0, 'RIFF') && at(8, 'WAVE')) return { type: 'audio', ext: 'wav', mime: 'audio/wav' }
  if (at(0, 'ID3') || (b.length > 1 && b[0] === 0xff && [0xfb, 0xf3, 0xf2].includes(b[1]))) return { type: 'audio', ext: 'mp3', mime: 'audio/mpeg' }
  if (at(4, 'ftyp')) {
    if (at(8, 'qt  ')) return { type: 'video', ext: 'mov', mime: 'video/quicktime' }
    if (at(8, 'M4A')) return { type: 'audio', ext: 'm4a', mime: 'audio/mp4' }
    if (at(8, 'avif') || at(8, 'heic') || at(8, 'mif1')) return null
    return { type: 'video', ext: 'mp4', mime: 'video/mp4' }
  }
  if (at(0, '\x1a\x45\xdf\xa3')) return { type: 'video', ext: 'webm', mime: 'video/webm' }
  return null
}

export function sniffFile(file) {
  const fd = fs.openSync(file, 'r')
  try {
    const b = Buffer.alloc(32)
    return sniff(b.subarray(0, fs.readSync(fd, b, 0, 32, 0)))
  } finally { fs.closeSync(fd) }
}
