/** 上报查询在同一采集设备内保留历史。total 是本地已接收的行数，含容量淘汰的旧行。 */
export interface LogBuffer {
  total: number
  lines: string[]
}

export const EMPTY_LOG_BUFFER: LogBuffer = { total: 0, lines: [] }

export function droppedCount(buf: LogBuffer): number {
  return Math.max(0, buf.total - buf.lines.length)
}

export function shouldTouchBuffer(incomingLineCount: number): boolean {
  return incomingLineCount > 0
}

export function absIndexOf(buf: LogBuffer, linesIndex: number): number {
  return droppedCount(buf) + linesIndex
}

/** reset 表示设备重新发送了读取窗口。失去重叠并不能证明已经采集的历史失效。 */
export function mergeBuffer(prev: LogBuffer, incoming: string[], reset: boolean, maxLines: number): LogBuffer {
  const overlap = reset ? tailHeadOverlap(prev.lines, incoming) : 0
  const count = incoming.length - overlap
  if (count === 0) return prev

  const total = prev.total + count
  if (maxLines > 0 && count >= maxLines) return { total, lines: incoming.slice(-maxLines) }
  const drop = maxLines > 0 ? Math.max(0, prev.lines.length + count - maxLines) : 0
  const retained = drop ? prev.lines.slice(drop) : prev.lines
  return { total, lines: retained.concat(overlap ? incoming.slice(overlap) : incoming) }
}

/** 以 KMP 前缀表在线性时间求最长连续尾首重叠。同一窗口重推不重复计数，重复行保留其顺序。 */
export function tailHeadOverlap(prev: string[], incoming: string[], maxScan = 20000): number {
  const limit = Math.min(prev.length, incoming.length, maxScan)
  if (limit <= 0) return 0
  const prefix = new Int32Array(limit)
  for (let i = 1, matched = 0; i < limit; i++) {
    while (matched > 0 && incoming[i] !== incoming[matched]) matched = prefix[matched - 1]
    if (incoming[i] === incoming[matched]) matched++
    prefix[i] = matched
  }
  let matched = 0
  for (let i = prev.length - limit; i < prev.length; i++) {
    while (matched > 0 && prev[i] !== incoming[matched]) matched = prefix[matched - 1]
    if (prev[i] === incoming[matched]) matched++
  }
  return matched
}

/**
 * 渲染窗口从筛选结果里的第几项开始。
 *
 * <h2>为什么不是「永远只留最后 N 行」</h2>
 * 我第一版写的就是「永远只留最后 N 行」。那有个致命副作用：**窗口每来一行就整体前移一行，
 * 渲染出来的内容高度就恒定不变** —— 而连续上滚动画的全部依据正是「内容高度在长」。
 * 高度不变，动画就没有位移可算，画面又变回「每 100ms 整块跳一下」，
 * 等于把这次要修的东西换个地方重新做坏。
 *
 * <h2>所以改成带滞回的窗口</h2>
 * 尾部不足 `softLimit` 行时从头给；之后让它**自然长大**到 `softLimit + chunkLimit` 行，
 * 再一次性前移一大步、回到 `softLimit` 行左右。于是：
 * <ul>
 *   <li>两次前移之间内容高度是**连续增长**的 → 动画有位移可算 → 连续上滚；</li>
 *   <li>渲染行数始终不超过 `softLimit + chunkLimit` → 重渲染量仍然有界；</li>
 *   <li>前移那一下是从**视口上方**丢行，位置由浏览器夹取/滚动锚定补回来，屏幕上看不到跳动。</li>
 * </ul>
 *
 * <p>写成 `shownCount` 的纯函数、不在组件里存状态：单调递增的计数天然给出单调不回退的起点。
 * 存状态反而要额外处理「清空缓冲 / 复位时怎么归零」，而那种漏掉一次就是「行号错位、
 * 记忆化静默失效」这种不报错的坏。
 *
 * @param shownCount 筛选后还有多少行
 * @param follow     是否处于跟随状态（不跟随时给全量）
 * @param softLimit  驻留行数：前移之后大致回到这个行数
 * @param chunkLimit 滞回步长；给 0 表示「就是要永远只留最后 softLimit 行」（保留作对照用）
 */
export function lineWindowStart(
  shownCount: number,
  follow: boolean,
  softLimit: number,
  chunkLimit: number = 0,
): number {
  if (!follow || softLimit <= 0) {
    return 0
  }
  const excess = shownCount - softLimit
  if (excess <= 0) {
    return 0
  }
  if (chunkLimit <= 0) {
    return excess
  }
  if (excess <= chunkLimit) {
    return 0
  }
  return Math.floor(excess / chunkLimit) * chunkLimit
}

/**
 * 浏览窗口（不跟随时）的起点下标（2026-10-08，v1.9.2）。
 *
 * <h2>为什么不能再「不跟随就全量」</h2>
 * 本地缓冲从 5000 行提到 200000 行后，往回翻若还全量渲染，等于往 DOM 里塞 20 万行节点 ——
 * 浏览器直接卡死。所以不跟随时也只渲染**一页**（{@link browseStart} 起 `pageSize` 行，
 * 由调用方滑动窗口）：滚到顶自动向上翻一页，翻到底部恢复跟随（沿用既有交互）。
 *
 * <p>`want` 是「希望从哪开始」的记忆值：首次进入浏览（null）= 最后一页；
 * 向上翻页 = 当前起点减一页。返回值永远 clamp 在 [0, shownCount - pageSize]，
 * 于是筛选变化导致总行数变少时不需要任何额外的重置逻辑 —— 最多显示到合法范围为止。
 *
 * @param shownCount 筛选后还有多少行
 * @param want       期望的起点；null = 最后一页
 * @param pageSize   一页多少行
 */
export function browseStart(shownCount: number, want: number | null, pageSize: number): number {
  const maxStart = Math.max(0, shownCount - pageSize)
  if (want == null) {
    return maxStart
  }
  return Math.min(Math.max(0, want), maxStart)
}

/**
 * 交给 `LogViewer` 当稳定 key 起点的绝对序号。
 *
 * @param buf                 当前缓冲
 * @param firstShownLinesIndex 窗口首行在 `buf.lines` 里的下标；
 *                             窗口为空时传 0（值本身不会被用到）
 */
export function windowLineOffset(buf: LogBuffer, firstShownLinesIndex: number): number {
  return absIndexOf(buf, firstShownLinesIndex)
}

/** 在明确开始采集新设备时切换缓冲。设备列表刷新和同机重连不改变缓冲归属。 */
export function shouldClearBufferOnDeviceChange(
  prev: string | null,
  next: string | null | undefined,
): boolean {
  const now = (next ?? '').trim()
  if (now === '') {
    return false // 设备暂时不可见：不是换机，保留缓冲
  }
  return prev != null && prev !== now
}
