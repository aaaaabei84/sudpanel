/** 无帧率假设的欠阻尼弹簧；位置与速度都用解析解推进，不因高刷新率改变回弹节奏。 */
export function jellyStep(value: number, velocity: number, target: number, seconds: number) {
  const dt = Math.max(0, Math.min(seconds, .1)), damping = 3.5, frequency = Math.sqrt(324 - damping * damping)
  const displacement = value - target, b = (velocity + damping * displacement) / frequency
  const decay = Math.exp(-damping * dt), sin = Math.sin(frequency * dt), cos = Math.cos(frequency * dt)
  const next = decay * (displacement * cos + b * sin)
  return { value: target + next, velocity: decay * (-damping * (displacement * cos + b * sin) + frequency * (-displacement * sin + b * cos)) }
}

/** 文字只随整物理像素位移；不对字形施加缩放、倾斜或滤镜。 */
export const crispOffset = (value: number, ratio: number) => Math.round(value * Math.max(1, ratio)) / Math.max(1, ratio)
