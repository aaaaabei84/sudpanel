// Independent raw RGB/RGBA vectors, valid PNG chunks, and every standard row predictor.
import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import { pixels } from './png-pixels.mjs'
const chunk = (name, data) => {
  const bytes = Buffer.alloc(data.length + 12)
  bytes.writeUInt32BE(data.length); bytes.write(name, 4); data.copy(bytes, 8)
  let crc = 0xffffffff
  for (const byte of bytes.subarray(4, 8 + data.length)) {
    crc ^= byte
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  bytes.writeUInt32BE((crc ^ 0xffffffff) >>> 0, bytes.length - 4)
  return bytes
}
const png = (header, scanlines) => Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
  chunk('IDAT', deflateSync(scanlines)), chunk('IEND', Buffer.alloc(0)),
])
let checks = 0
for (const channels of [3, 4]) {
  const width = 8, height = 5, stride = width * channels
  const expected = Buffer.from(Array.from({ length: stride * height }, (_, i) => (i * 137 + Math.floor(i / stride) * 19) % 256))
  const rows = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    rows[y * (stride + 1)] = y
    for (let x = 0; x < stride; x++) {
      const n = y * stride + x, a = x >= channels ? expected[n - channels] : 0
      const b = y ? expected[n - stride] : 0, c = y && x >= channels ? expected[n - stride - channels] : 0
      let predictor = 0
      if (y === 1) predictor = a
      if (y === 2) predictor = b
      if (y === 3) predictor = Math.floor((a + b) / 2)
      if (y === 4) {
        const p = a + b - c, differences = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)]
        predictor = differences[0] <= differences[1] && differences[0] <= differences[2] ? a : differences[1] <= differences[2] ? b : c
      }
      rows[y * (stride + 1) + 1 + x] = (expected[n] - predictor) & 255
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = channels === 3 ? 2 : 6
  const decoded = pixels(png(header, rows))
  assert.equal(decoded.width, width); assert.equal(decoded.height, height); assert.equal(decoded.channels, channels)
  assert.deepEqual(decoded.data, expected); checks += 5
  const badFilter = Buffer.from(rows); badFilter[0] = 5
  assert.throws(() => pixels(png(header, badFilter)), /PNG filter/); checks++
  assert.throws(() => pixels(png(header, rows.subarray(0, -1))), /PNG data length/); checks++
  const badDepth = Buffer.from(header); badDepth[8] = 16
  assert.throws(() => pixels(png(badDepth, rows)), /unsupported PNG/); checks++
  const interlaced = Buffer.from(header); interlaced[12] = 1
  assert.throws(() => pixels(png(interlaced, rows)), /unsupported PNG/); checks++
}
console.log(`PNG像素解码：${checks}项通过（10种行预测/颜色模型、非法过滤器、截断和不支持格式）`)
