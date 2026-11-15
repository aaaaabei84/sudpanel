/**
 * 平滑圆角玻璃位移图候选。仅生成新 Canvas 像素，不读取图片或页面内容。
 * SVG 接入：feImage 使用 pngDataUrl、preserveAspectRatio="none"，
 * feDisplacementMap 使用 xChannelSelector="R"、yChannelSelector="G"。
 * 位移强弱由 SVG 的 scale 决定；本图仅描述连续的方向与边缘轮廓。
 */
export interface SmoothRefractionMap {
  pngDataUrl: string
  width: number
  height: number
}

export interface SmoothRefractionPixels {
  pixels: Uint8ClampedArray
  width: number
  height: number
}

export interface SmoothRefractionOptions {
  /** 按元素真实 CSS 像素计，默认 18；小圆角会自动收窄以避开 SDF 中轴。 */
  bandPx?: number
  /** R/G 相对中性 128 的最大偏移；默认 104，允许 0～120。 */
  channelOffset?: number
  /** 小透镜可用 B 通道携带平滑边带遮罩；R/G法线及默认输出不变。 */
  edgeMask?: boolean
}

function finite(value: number, name: string): number {
  if (!Number.isFinite(value)) throw new Error(name + '必须为有限数值')
  return value
}

/** 无 DOM、无随机数的纯生成器，适合逐像素测试。 */
export function buildSmoothRefractionPixels(
  widthPx: number,
  heightPx: number,
  radiusPx: number,
  options: SmoothRefractionOptions = {},
): SmoothRefractionPixels {
  finite(widthPx, '元素宽度'); finite(heightPx, '元素高度'); finite(radiusPx, '圆角')
  if (widthPx <= 0 || heightPx <= 0 || radiusPx < 0) throw new Error('宽高必须大于零，圆角不能为负数')
  const requestedBand = finite(options.bandPx ?? 18, '边带宽度')
  const offset = finite(options.channelOffset ?? 104, '通道偏移')
  if (requestedBand < 0 || offset < 0 || offset > 120) throw new Error('边带宽度不能为负数，通道偏移须在 0～120 之间')

  // 每一维最多 512；坐标仍用真实 CSS 像素，缩图不会把 18px 变成 18 个贴图像素。
  const width = Math.max(1, Math.min(512, Math.ceil(widthPx)))
  const height = Math.max(1, Math.min(512, Math.ceil(heightPx)))
  const pixels = new Uint8ClampedArray(width * height * 4)
  const halfW = widthPx / 2, halfH = heightPx / 2
  const radius = Math.min(radiusPx, halfW, halfH)
  // 深度超过圆角半径后，精确 SDF 会遇到不可导的中轴；绝不在该处产生位移。
  // radius=0 时返回中性图；直角没有连续的圆角法线，交给普通无折射材质。
  const band = Math.min(requestedBand, radius * .95, halfW * .95, halfH * .95)
  const stepX = widthPx / width, stepY = heightPx / height

  for (let iy = 0; iy < height; iy++) {
    const y = (iy + .5) * stepY - halfH
    const qy = Math.abs(y) - halfH + radius
    for (let ix = 0; ix < width; ix++) {
      const index = (iy * width + ix) * 4
      pixels[index] = pixels[index + 1] = pixels[index + 2] = 128
      if (options.edgeMask) pixels[index + 2] = 0
      pixels[index + 3] = 255
      if (band <= 0 || offset === 0) continue

      const x = (ix + .5) * stepX - halfW
      const qx = Math.abs(x) - halfW + radius
      const ox = Math.max(qx, 0), oy = Math.max(qy, 0)
      if (ox === 0 && oy === 0) continue
      const outside = Math.hypot(ox, oy)
      // 标准圆角矩形 SDF：负值为形状内侧；边缘外侧也始终保持中性。
      const distance = outside + Math.min(Math.max(qx, qy), 0) - radius
      const depth = -distance
      if (depth <= 0 || depth >= band || outside < 1e-9) continue

      // band<radius 保证这里处于 SDF 的光滑区。圆弧到直边的法线连续，
      // 不用噪声、分块、硬角或有限差分近似。
      const nx = (x < 0 ? -1 : 1) * ox / outside
      const ny = (y < 0 ? -1 : 1) * oy / outside
      const t = depth / band
      // 16 t²(1-t)²：边缘和内边界都为零，且一阶导数为零；中间平滑达峰。
      const lens = 16 * t * t * (1 - t) * (1 - t)
      pixels[index] = Math.round(128 + nx * offset * lens)
      pixels[index + 1] = Math.round(128 + ny * offset * lens)
      if (options.edgeMask) pixels[index + 2] = Math.round(255 * lens)
    }
  }
  return { pixels, width, height }
}

/** 浏览器封装：PNG 无损保存 R/G 方向图，不引入跨域图片或 tainted Canvas。 */
export function createSmoothRefractionMap(
  widthPx: number,
  heightPx: number,
  radiusPx: number,
  options: SmoothRefractionOptions = {},
): SmoothRefractionMap {
  const result = buildSmoothRefractionPixels(widthPx, heightPx, radiusPx, options)
  const canvas = document.createElement('canvas')
  canvas.width = result.width; canvas.height = result.height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('当前浏览器无法生成玻璃位移图')
  const image = context.createImageData(result.width, result.height)
  image.data.set(result.pixels)
  context.putImageData(image, 0, 0)
  return { pngDataUrl: canvas.toDataURL('image/png'), width: result.width, height: result.height }
}
