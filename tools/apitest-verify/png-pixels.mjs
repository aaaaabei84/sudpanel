// Decode Chrome's non-interlaced, 8-bit RGB/RGBA screenshots without per-byte allocations.
import { inflateSync } from 'node:zlib'
export function pixels(png) {
  let width, height, channels
  const chunks = []
  for (let offset = 8; offset < png.length;) {
    const size = png.readUInt32BE(offset), type = png.toString('ascii', offset + 4, offset + 8)
    const chunk = png.subarray(offset + 8, offset + 8 + size)
    if (type === 'IHDR') {
      width = chunk.readUInt32BE(0); height = chunk.readUInt32BE(4)
      channels = chunk[9] === 6 ? 4 : chunk[9] === 2 ? 3 : 0
      if (chunk[8] !== 8 || !channels || chunk[12]) throw Error('unsupported PNG')
    }
    if (type === 'IDAT') chunks.push(chunk)
    offset += size + 12
  }
  const raw = inflateSync(Buffer.concat(chunks)), stride = width * channels
  if (raw.length !== (stride + 1) * height) throw Error('invalid PNG data length')
  const data = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)], source = y * (stride + 1) + 1, row = y * stride
    if (filter === 0) { raw.copy(data, row, source, source + stride); continue }
    if (filter > 4) throw Error('unsupported PNG filter')
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? data[row + x - channels] : 0
      const b = y ? data[row - stride + x] : 0
      let add
      if (filter === 1) add = a
      else if (filter === 2) add = b
      else if (filter === 3) add = (a + b) >>> 1
      else {
        const c = y && x >= channels ? data[row - stride + x - channels] : 0
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
        add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      }
      data[row + x] = (raw[source + x] + add) & 255
    }
  }
  return { width, height, channels, data }
}
