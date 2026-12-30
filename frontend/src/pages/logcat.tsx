import { KeywordTable } from '@/components/logcat/keyword-table'
import { useLogFilter } from '@/hooks/use-log-filter'
import type { AdvancedLogFilter } from '@/lib/advanced-log-filter'
import { logExportText, downloadLogExport, downloadLogMetadata } from '@/lib/log-export'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type TouchEvent, type WheelEvent } from 'react'
import { Check, ChevronDown, ChevronUp, Eraser, Pause, Play, RefreshCw, X } from 'lucide-react'
import { toast } from 'sonner'
import type { LogcatCursor, LogcatKeyword } from '@/types'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { LogViewer } from '@/components/log-highlight'
import { KEYWORD_HIT_CLASS, LOG_LEVELS, filterLogIndexes } from '@/lib/log-line'
import {
  EMPTY_LOG_BUFFER,
  browseStart,
  lineWindowStart,
  mergeBuffer, shouldClearBufferOnDeviceChange,
  windowLineOffset,
  type LogBuffer,
} from '@/lib/log-buffer'
import { REENGAGE_TOLERANCE_PX, isNearBottom } from '@/lib/sticky-scroll'
import { nextFollowTop, USER_SCROLL_MIN_EPS_PX, isNotScrollingUp } from '@/lib/scroll-anim'
import { api } from '@/lib/api'
import { RequestError } from '@/lib/diagnostics'
import { useDevices } from '@/lib/device-context'
import { cn } from '@/lib/utils'
import { NativeSelect } from '@/components/ui/native-select'

/**
 * 上报查询（2026-10-06，需求 #60）—— 把 Android Studio 里「实时看手机上报日志」搬进面板。
 *
 * <h2>怎么拿日志</h2>
 * 高频轮询，把本地缓冲的**最后一行**作为锚点带回去，后端只返回它之后的新行
 * （机制见后端 {@code LogcatTail}）。之所以用轮询而不是长连接：不引入长进程/连接管理
 * 这套最重的基建；真不够再上 SSE 也是独立的一步。
 *
 * <h2>为什么关键字与级别都在前端过滤</h2>
 * 级别字符就在行首 meta 里，内容也已经在手上 —— 本地筛比让设备重跑一次快得多，
 * 改一下过滤条件是瞬间的事。后端只负责「把新行给我」这一件事。
 *
 * <h2>三处很容易做错、这里刻意避开的</h2>
 * <ol>
 *   <li><b>轮询不能重置用户在看的/在填的</b>：关键字、级别勾选、滚动位置都必须跨轮次保留。
 *       每一轮都把控件清零是最气人的写法。</li>
 *   <li>同设备重推时只追加新窗口与旧缓冲不重叠的部分。</li>
 *   <li><b>缓冲区要有上限</b>：不设上限的话跑一晚上会把浏览器内存吃光。超出后只留尾部。</li>
 * </ol>
 */
/**
 * 两次轮询之间**至少**间隔多少毫秒（2026-10-06，需求 #63 用户指定 100ms）。
 *
 * <p>它只是「下限」，不是「实际周期」。真机实测一次取文（`adb logcat -d` + 走一遍 JS）
 * 约 330ms —— 那是**设备端把环形缓冲读出来**的固定开销，与取多少行几乎无关
 * （需求 #64 实测：整缓冲 312ms / 取 2000 行 342ms / 取 200 行 326ms）。
 * 所以实际刷新率是被设备限住的，大约每秒 3 次；界面显示的是**实测值**而不是这里的推导值，
 * 免得写死一个做不到的数（见 `rateText`）。
 *
 * <p>排期时会**扣掉本次往返耗时**（见轮询主循环），设备够快时才能真正贴住这个间隔；
 * 设备慢时表现为「一来一回立刻再发」，不会叠上无谓的等待。
 *
 * <p>前端靠 `busyRef` 保证**上一次没回来就不发下一次**：万一某次 adb 卡住，
 * 表现为刷新变慢，而不是请求堆积把浏览器压住 —— 也就是说**实际频率会自动退到设备能承受的水平**，
 * 这是刻意的。
 */
const POLL_MS = 100

/**
 * 本地最多保留多少行（2026-10-08 使用者要求：5000 → 200000）。
 *
 * <p>原值 5000 只覆盖约半分钟的刷屏量（使用者实测），回溯窗口太短。
 * 200000 行按每行约 150~300 字节估算占几十 MB 内存 —— 现代浏览器可承受；且
 * 「不跟随时只渲染一页」（见 {@link BROWSE_PAGE}）把**保留量**与**渲染量**解耦：
 * 数据都在（可搜索、可翻页回看），但任何时候都不往 DOM 里塞全量。
 */
const MAX_LINES = 200000

/**
 * 跟随时渲染窗口的**驻留行数**与**滞回步长**（2026-10-06，需求 #63）。
 *
 * <p>缓冲里留着 {@link MAX_LINES} 行是为了「往回翻能看到更早的」，但**渲染**不能全量：
 * 每秒刷新 10 次、每次都重建整个窗口的元素，5000 行足以把主线程吃满 ——
 * 那才是「日志一多就卡」的真正来源（不是网络，也不是滚动）。
 *
 * <p><b>为什么不是「永远只留最后 1200 行」</b>：那样窗口每来一行就整体前移一行，
 * 渲染高度恒定不变，而连续上滚动画的唯一依据就是「内容高度在长」——
 * 高度不变就没有位移可算，画面又退回每 100ms 整块跳一下。
 * 所以窗口是**滞回**的：从 1200 自然长到 1260，再一次性前移 60 行回到 1200 附近。
 * 两次前移之间内容在长（动画有东西可动），渲染行数又有界。规则见
 * `lib/log-buffer.ts` 的 `lineWindowStart`，那里连「为什么不能固定窗口」一起写了。
 */
const FOLLOW_WINDOW_LINES = 1200

/** 滞回步长：窗口长到这个步长之后一次性前移同样多。60 行约等于 1.2 秒的上报量。 */
const FOLLOW_WINDOW_CHUNK = 60

/**
 * 不跟随时「浏览窗口」一页多少行（2026-10-08，v1.9.2）。
 *
 * <p>缓冲提到 200000 行之后，往回翻不能再全量渲染 —— 一页 3000 行约为「一屏内
 * 容加上上下各若干屏」的量；滚到顶自动向前翻一页，翻到底部附近恢复跟随。
 */
const BROWSE_PAGE = 3000

/**
 * 默认勾选的级别（2026-10-14 使用者要求：默认**全部勾选**）。
 *
 * <p>原来是 D/I/W/E（照 AS Logcat 的习惯把 Verbose 排除在外）。改成全勾的理由：
 * 上报类日志的级别分布事先并不知道，缺了哪一级都表现为「怎么没有我要的那条」——
 * 这种静默漏掉比多几行噪音难查得多。级别按钮就在旁边，嫌吵随时可以点掉。
 */
const DEFAULT_LEVELS = new Set<string>(LOG_LEVELS)

const EMPTY_CURSOR: LogcatCursor = { anchor: null, since: null, before: [] }
const DEVICE_TIMESTAMP = /^\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}/

function nextCursor(previous: LogcatCursor, lines: string[], anchor: string | null, reset: boolean): LogcatCursor {
  const lastLines = reset || lines.length >= 4 ? lines.slice(-4) : [...previous.before, previous.anchor, ...lines].slice(-4)
  const before: string[] = []
  for (let i = lastLines.length - 2; i >= 0; i--) {
    const line = lastLines[i]
    if (line == null || line.length > 1024) break
    before.unshift(line)
  }
  let since = reset ? null : previous.since
  for (let i = lines.length - 1; i >= 0; i--) {
    const stamp = DEVICE_TIMESTAMP.exec(lines[i])
    if (stamp) { since = stamp[0]; break }
  }
  return { anchor, since, before }
}

import { LogcatAction } from '@/components/logcat-action'

export function LogcatPage({ active = true }: { active?: boolean }) {
  const { selected, devices } = useDevices()
  const [listening, setListening] = useState(false)
  const [buf, setBuf] = useState<LogBuffer>(EMPTY_LOG_BUFFER)
  const [keyword, setKeyword] = useState('')
  const [levels, setLevels] = useState<Set<string>>(new Set(DEFAULT_LEVELS))
  const [advanced, setAdvanced] = useState(false)
  const [includeTerms, setIncludeTerms] = useState(''), [excludeTerms, setExcludeTerms] = useState('')
  const [matchMode, setMatchMode] = useState<'AND' | 'OR'>('AND')
  const [filterRegex, setFilterRegex] = useState(''), [filterTag, setFilterTag] = useState(''), [filterPid, setFilterPid] = useState('')
  const bufferSerial = useRef<string | null>(null)
  const capture = useRef({ firstReceivedAt: null as string | null, lastReceivedAt: null as string | null, anchorResets: 0 })
  const [hint, setHint] = useState('')
  const [follow, setFollow] = useState(true)
  /*
   * 「保留其它上报」（2026-10-14 需求 #89）。
   *
   * 现状是「设了关键字就把其它上报全屏蔽」—— 在现场盯着手机看的人常常需要**上下文**：
   * 命中行前后那几行往往正是判断「这条上报为什么没发出来」的关键，而它们恰好被筛掉了。
   *
   * 勾上之后做三件事：① 不过滤，行都留着（命中行照旧高亮）；② 停止自动滚动；
   * ③ 把视口停在命中处。不勾选时行为与改动前完全一致。
   */
  const [keepOthers, setKeepOthers] = useState(false)
  /** 跳到命中处时，在命中行上方留几行上下文（切窗口用）。 */
  const JUMP_CONTEXT_LINES = 3
  /** 实测的轮询周期（毫秒）。真机上取文耗时远大于目标间隔，界面要如实显示，不能写死。 */
  const [actualGapMs, setActualGapMs] = useState(0)
  // 隐藏时浏览器的滚动几何为零，不能用它覆盖用户离开前的位置或改变跟随状态。
  const visibleTopRef = useRef(0)
  const activeRef = useRef(active)
  const wasActiveRef = useRef(false)

  const [saved, setSaved] = useState<LogcatKeyword[]>([])
  const savedLoadGeneration = useRef(0)
  const updateSaved = useCallback((rows: LogcatKeyword[]) => { ++savedLoadGeneration.current; setSaved(rows) }, [])
  const [pickerOpen, setPickerOpen] = useState(false)
  const [keywordMode, setKeywordMode] = useState<'manage' | 'select'>('select')


  const cursorRef = useRef<LogcatCursor>(EMPTY_CURSOR)
  const bufferRef = useRef<LogBuffer>(EMPTY_LOG_BUFFER)
  const busyRef = useRef(false)
  const serial = selected
  const serialRef = useRef(serial)
  const deviceEpoch = useRef(0)
  const readEpoch = useRef(0)
  const jumpedRef = useRef(false)

  const clearBuffer = useCallback((forgetCursor: boolean) => {
    ++readEpoch.current
    if (forgetCursor) cursorRef.current = EMPTY_CURSOR
    bufferRef.current = EMPTY_LOG_BUFFER
    setBuf(EMPTY_LOG_BUFFER)
    capture.current = { firstReceivedAt: null, lastReceivedAt: null, anchorResets: 0 }
    visibleTopRef.current = 0
    jumpedRef.current = false
    setFollow(true)
  }, [])

  // 断连只暂挂当前读取；自动选中了另一台设备时先停止，原设备的缓冲仍可导出。
  useLayoutEffect(() => {
    serialRef.current = serial
    ++deviceEpoch.current
    ++readEpoch.current
    if (shouldClearBufferOnDeviceChange(bufferSerial.current, serial)) setListening(false)
    setHint('')
  }, [serial])

  useEffect(() => {
    if (!listening || !serial || bufferSerial.current !== serial) return
    let stopped = false
    let timer: number | undefined
    let failures = 0
    let lastSuccess = 0
    setActualGapMs(0)

    const tick = async () => {
      if (stopped) return
      // 上一次设备或监听周期的命令仍在返回，不叠发 ADB 读取。
      if (busyRef.current) { timer = window.setTimeout(tick, POLL_MS); return }
      const epoch = readEpoch.current
      const current = () => !stopped && epoch === readEpoch.current && serial === serialRef.current
      const cursor = cursorRef.current
      const started = performance.now()
      let delay = POLL_MS
      busyRef.current = true
      try {
        if (cursor.anchor === null && failures === 0) setHint('正在读取设备历史日志…')
        const r = await api.logcatTail(serial, cursor)
        if (!current()) return
        if (r.deviceOffline) throw new Error('等待设备重新连接')
        failures = 0
        setHint('')
        if (r.lines.length) {
          cursorRef.current = nextCursor(cursor, r.lines, r.anchor, r.reset)
          const next = mergeBuffer(bufferRef.current, r.lines, r.reset, MAX_LINES)
          if (next !== bufferRef.current) {
            const now = new Date().toISOString()
            if (r.reset && capture.current.firstReceivedAt) capture.current.anchorResets++
            capture.current.firstReceivedAt ??= now
            capture.current.lastReceivedAt = now
            bufferRef.current = next
            setBuf(next)
          }
        }
        const now = performance.now()
        if (lastSuccess > 0) {
          const gap = now - lastSuccess
          setActualGapMs(prev => prev > 0 ? prev * 0.7 + gap * 0.3 : gap)
        }
        lastSuccess = now
        delay = Math.max(0, POLL_MS - (now - started))
      } catch (error) {
        if (!current()) return
        const message = error instanceof Error ? error.message : String(error)
        // ADB 暂不可读由现有后端返回 400，也需重试。鉴权或接口契约错误交还手动控制。
        if (error instanceof RequestError && [401, 403, 404, 405, 413, 415].includes(error.status ?? 0)) {
          setHint(message)
          stopped = true
          setListening(false)
          return
        }
        failures++
        delay = Math.min(5000, 1000 * 2 ** Math.min(failures - 1, 3))
        lastSuccess = 0
        setActualGapMs(0)
        setHint(`${message}，${delay / 1000} 秒后重试`)
      } finally {
        busyRef.current = false
        if (!stopped) timer = window.setTimeout(tick, delay)
      }
    }
    void tick()
    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [listening, serial])

  /*
   * 拉一次保存过的关键字（2026-10-06，需求 #66）。
   *
   * 失败了**刻意不打扰使用者**：这是页面打开时的一次背景加载，后端抖动不该弹一条红提示；
   * 而且没加载到时下拉里就是「还没有保存过关键字」的空白态，功能仍然可用（能存、下次能选），
   * 只是看不到以前存过的。真正需要报错的是「保存 / 删除」这两个有明确意图的动作 ——
   * 那两个失败了不吭声才是问题。
   */
  useEffect(() => {
    let alive = true
    const generation = ++savedLoadGeneration.current
    void api
      .logcatKeywords()
      .then((items) => {
        if (alive && generation === savedLoadGeneration.current) {
          setSaved(items)
        }
      })
      .catch(() => {
        /* 静默：见上 */
      })
    return () => {
      alive = false
    }
  }, [])

  // 日志区的滚动容器（不是页面）：跟随、「翻上去就停住」都作用在它身上。
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const [browseWant, setBrowseWant] = useState<number | null>(null)
  const pagingRef = useRef(false)
  const touchStart = useRef<{ x: number; y: number } | null>(null)
  const scrollbarStart = useRef<number | null>(null)
  const resumeUntil = useRef(0)
  const lastUserTopRef = useRef(0)
  /*
   * 为什么必须有「离开过底部」这个前提（2026-10-06 探针实测抓到的漏判）：
   *
   * 恢复的判据是「离底部够近 且 不是在往上翻」。**只看这两条的话，手动取消勾选会取消不掉** ——
   * 使用者点掉「自动滚到底」时，位置本来就在底部，于是他之后随便碰一下（滚一下、
   * 内容长一点引起的微调）都会满足那两条，勾选立刻被我们勾回来。
   * 他会觉得那个勾「黏住了、关不掉」。
   *
   * 加上这个前提就清楚了：**先离开过底部（说明他真的翻走过），回来时才恢复**；
   * 一直待在底部的，一律视为「他就是要关掉它」。
   * 探针里那条失败用例（距底 30px → 60px → 90px 连续往上翻却恢复了）走的就是这条路。
   */
  const leftBottomRef = useRef(false)

  // 返回页面时先恢复视口，再让跟随循环读取几何。采集循环不依赖 active，切页不会重启它。
  useLayoutEffect(() => {
    activeRef.current = active
    const returning = active && !wasActiveRef.current
    wasActiveRef.current = active
    if (!returning) return
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = follow ? el.scrollHeight : visibleTopRef.current
    visibleTopRef.current = el.scrollTop
    lastUserTopRef.current = el.scrollTop
  }, [active, follow])

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!active || !el || !follow || jumpedRef.current || buf.lines.length === 0) return
    el.scrollTop = el.scrollHeight
    visibleTopRef.current = el.scrollTop
    jumpedRef.current = true
  }, [active, buf.lines.length, follow])

  // 日志窗口换页、行高变化及浏览器滚动锚定都可能改变 scrollTop。动画只追底，不改变勾选。
  useEffect(() => {
    const el = scrollRef.current
    if (!active || !el || !follow) return
    let raf = 0
    let lastTs = performance.now()
    const frame = (now: number) => {
      if (!activeRef.current) return
      if (scrollbarStart.current === null) {
        const top = el.scrollTop
        const next = nextFollowTop(top, el.scrollHeight, el.clientHeight, (now - lastTs) / 1000)
        if (next > top) el.scrollTop = next
        visibleTopRef.current = el.scrollTop
      }
      lastTs = now
      raf = requestAnimationFrame(frame)
    }
    raf = requestAnimationFrame(frame)
    return () => cancelAnimationFrame(raf)
  }, [active, follow])

  useEffect(() => {
    const release = () => { scrollbarStart.current = null }
    window.addEventListener('pointerup', release)
    window.addEventListener('pointercancel', release)
    window.addEventListener('blur', release)
    return () => {
      release()
      window.removeEventListener('pointerup', release)
      window.removeEventListener('pointercancel', release)
      window.removeEventListener('blur', release)
    }
  }, [active])

  /**
   * 不跟随期间的两个记录初始化（需求 #65）。
   *
   * <p>恢复判定要拿「这次位置」和「上一次位置」比，看用户是不是还在往上翻；
   * 还要知道**他有没有翻走过**（理由见 `leftBottomRef` 的注释）。进入停住状态时
   * 一起对齐一次，避免拿上一次跟随留下的旧值去比 —— 那会让第一次滚动事件
   * 被误判成「在往上翻」，恢复不了。
   */
  useEffect(() => {
    if (!active || follow) {
      return
    }
    const el = scrollRef.current
    const top = el?.scrollTop ?? 0
    lastUserTopRef.current = top
    /*
     * 停住的那一刻如果位置**已经远离底部**，就直接认定「他翻走过」——
     * 不能指望后面的滚动事件来补这一刀（2026-10-06 探针实测踩到）。
     *
     * 因为让跟随停下来的那次翻动，是发生在 follow 还是 true 的时候：那时 onScroll 直接
     * return（跟随中一律不处理），等 follow 变成 false，那个事件早过去了；使用者翻到中间
     * 就停手的话，后面**再也不会有滚动事件**，`leftBottomRef` 就永远是 false ——
     * 于是他再划回底部时恢复不了。实测就是这个：翻到中间 → 划回距底 100px → 勾选没回来。
     */
    leftBottomRef.current = el
      ? !isNearBottom(top, el.scrollHeight, el.clientHeight, REENGAGE_TOLERANCE_PX)
      : false
  }, [active, follow])

  // 只有实际向下浏览才恢复跟随。布局调整和程序翻页不参与勾选判定。
  const onScroll = () => {
    const el = scrollRef.current
    if (!active || !el) return
    visibleTopRef.current = el.scrollTop
    if (scrollbarStart.current !== null) {
      const delta = el.scrollTop - scrollbarStart.current
      if (delta < -USER_SCROLL_MIN_EPS_PX) setFollow(false)
      if (Math.abs(delta) > USER_SCROLL_MIN_EPS_PX) {
        resumeUntil.current = delta > 0 ? performance.now() + 750 : 0
        scrollbarStart.current = el.scrollTop
      }
    }
    if (follow) return
    // 翻页引发的程序性滚动：跳过本次的跟随恢复判断（见 pagingRef 注释），只更新基准
    if (pagingRef.current) {
      pagingRef.current = false
      lastUserTopRef.current = el.scrollTop
      return
    }
    const top = el.scrollTop
    const previous = lastUserTopRef.current
    lastUserTopRef.current = top
    /*
     * 滚到渲染窗口顶部且还有更早的行：自动向前翻一页（v1.9.2 浏览窗口）。
     * 翻页后把视口贴到新页底部（接缝处）——用户看到的是与刚才相邻的更早内容，
     * 继续上滚即可一路回溯；pagingRef 保证这次程序性滚动不触发「回到最新」的恢复。
     */
    if (top <= 0 && browseWindowStart > 0) {
      setBrowseWant(browseWindowStart - BROWSE_PAGE)
      pagingRef.current = true
      requestAnimationFrame(() => {
        const el2 = scrollRef.current
        if (el2 && activeRef.current) {
          el2.scrollTop = el2.scrollHeight - el2.clientHeight
          lastUserTopRef.current = el2.scrollTop
          visibleTopRef.current = el2.scrollTop
        }
      })
      return
    }
    /*
     * 「他确实翻走过」这一条**跟方向无关**，必须先判、且不能被下面的方向判据挡住
     * （2026-10-06 探针实测踩到）。
     *
     * 第一版把它排在「不是在往上翻」之后，结果是：使用者往上翻到中间这个动作
     * **本身**就被判成「在往上翻」，于是永远走不到置位那一行 ——
     * 他再划回底部时恢复不了，功能整个失效。远离底部就是远离底部，与方向无关。
     */
    if (!isNearBottom(top, el.scrollHeight, el.clientHeight, REENGAGE_TOLERANCE_PX)) {
      leftBottomRef.current = true
      return
    }
    // 回到「接近底部」这一段之后，才需要看方向：还在往上翻就绝不恢复
    if (!isNotScrollingUp(top, previous, USER_SCROLL_MIN_EPS_PX)) {
      return
    }
    if (leftBottomRef.current && performance.now() < resumeUntil.current) {
      setFollow(true)
    }
  }

  const onVerticalGesture = (down: boolean) => {
    const el = scrollRef.current
    if (!active || !el) return
    lastUserTopRef.current = el.scrollTop
    resumeUntil.current = down ? performance.now() + 750 : 0
    if (!down && el.scrollTop > 0) setFollow(false)
    if (down && !follow && leftBottomRef.current && isNearBottom(el.scrollTop, el.scrollHeight, el.clientHeight, REENGAGE_TOLERANCE_PX)) {
      setFollow(true)
    }
  }

  const onWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (!event.ctrlKey && event.deltaY && Math.abs(event.deltaY) > Math.abs(event.deltaX)) onVerticalGesture(event.deltaY > 0)
  }

  const onTouchStart = (event: TouchEvent<HTMLDivElement>) => {
    const touch = event.touches[0]
    touchStart.current = event.touches.length === 1 ? { x: touch.clientX, y: touch.clientY } : null
  }
  const onTouchMove = (event: TouchEvent<HTMLDivElement>) => {
    const start = touchStart.current, touch = event.touches[0]
    if (event.touches.length !== 1 || !start) return
    const dy = touch.clientY - start.y
    if (Math.abs(dy) < 6 || Math.abs(dy) <= Math.abs(touch.clientX - start.x)) return
    onVerticalGesture(dy < 0)
    touchStart.current = { x: touch.clientX, y: touch.clientY }
  }
  const onScrollKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || event.altKey || event.ctrlKey || event.metaKey) return
    if (['ArrowUp', 'PageUp', 'Home'].includes(event.key)) onVerticalGesture(false)
    else if (['ArrowDown', 'PageDown', 'End'].includes(event.key)) onVerticalGesture(true)
    else if (event.key === ' ') onVerticalGesture(!event.shiftKey)
  }
  const onScrollPointer = (event: PointerEvent<HTMLDivElement>) => {
    const el = event.currentTarget
    if (event.pointerType !== 'mouse' || event.button !== 0 || event.target !== el || el.scrollHeight <= el.clientHeight) return
    const right = el.getBoundingClientRect().right
    if (event.clientX >= right - Math.max(el.offsetWidth - el.clientWidth, 12)) scrollbarStart.current = el.scrollTop
  }

  const toggleLevel = (lv: string) => {
    setLevels((prev) => {
      const next = new Set(prev)
      if (next.has(lv)) {
        next.delete(lv)
      } else {
        next.add(lv)
      }
      return next
    })
  }

  // 回到跟随后重置浏览窗口：下次再往上翻从「最后一页」开始，而不是停在旧位置
  useEffect(() => {
    if (follow) {
      setBrowseWant(null)
    }
  }, [follow])

  const onStart = () => {
    if (!serial) {
      toast.error('先在左侧选一台设备')
      return
    }
    if (shouldClearBufferOnDeviceChange(bufferSerial.current, serial)) clearBuffer(true)
    bufferSerial.current = serial
    setHint('')
    setListening(true)
  }

  const onClearDevice = async () => {
    if (!serial) {
      toast.error('先在左侧选一台设备')
      return
    }
    const epoch = deviceEpoch.current
    try {
      const r = await api.logcatClear(serial)
      if (epoch !== deviceEpoch.current || serial !== serialRef.current) return
      if (!r.ok) {
        toast.error(r.message || '清空失败')
        return
      }
      if (bufferSerial.current === serial) clearBuffer(true)
      toast.success('已清空设备日志缓冲')
    } catch (e) {
      if (epoch !== deviceEpoch.current || serial !== serialRef.current) return
      toast.error(e instanceof Error ? e.message : String(e))
    }
  }

  const onlineCount = devices.filter((d) => d.status === 'device').length

  /**
   * 刷新率的显示文案（2026-10-06，需求 #64）。
   *
   * 监听时显示实际测得的刷新频率，未监听时显示目标上限。
   * 设备读取与传输都有开销，实际频率可能低于设置上限，因此不使用固定值代替实测值。
   */
  const rateText =
    listening && actualGapMs > 0
      ? `实测每秒约 ${(1000 / actualGapMs).toFixed(1)} 次`
      : `每秒最多 ${1000 / POLL_MS} 次`

  /*
   * 过滤与渲染窗口（2026-10-06，需求 #63）。
   *
   * 过滤走 lib 里的纯函数（可被断言脚本直接压）。这里用的是 `filterLogIndexes` 而不是
   * `filterLogLines`：渲染窗口每刷新一次就整体前移，若按窗口内的相对下标给 React 当 key，
   * 每次刷新都会让 1200 行的 key 全变、记忆化全废。所以要拿到**绝对下标**。
   *
   * `windowStart` 只在跟随时才切尾部；一旦使用者往上翻（follow=false）就回全量 ——
   * 他正在看历史，只渲染尾部等于把历史藏起来了。规则见 `lib/log-buffer.ts`。
   */
  const filterConfig = useMemo<AdvancedLogFilter>(() => ({ keyword, levels: [...levels], includes: includeTerms.split('\n'), excludes: excludeTerms.split('\n'), mode: matchMode, regex: filterRegex, tag: filterTag.trim(), pid: filterPid.trim() }), [keyword, levels, includeTerms, excludeTerms, matchMode, filterRegex, filterTag, filterPid])
  const filtering = useLogFilter(buf, advanced, filterConfig)
  // 勾了「保留其它上报」就不过滤：直接给出全部行的绝对下标。
  // 高级筛选（advanced）不走这条路 —— 那是另一套语义（正则/包含/排除），混在一起会互相打架。
  const keepAll = keepOthers && !advanced
  const allIdx = useMemo(
    () => keepAll ? Array.from({ length: buf.lines.length }, (_, i) => i) : [],
    [keepAll, buf.lines.length],
  )
  /*
   * 命中导航（2026-10-19）：勾了「保留其它上报」后，在命中之间前后跳，并显示「第几个/共几个」。
   *
   * 游标存的是**命中行的绝对行号**，不是命中数组的下标 —— 缓冲一直在长，新命中会追加到
   * 数组末尾，用下标记住位置会在下一批日志到达时悄悄漂到另一条上。
   */
  const [hitLine, setHitLine] = useState<number | null>(null)
  const hitIndexes = useMemo(
    () => (keepAll && keyword.trim() !== '' ? filterLogIndexes(buf.lines, keyword, [...levels]) : []),
    [keepAll, keyword, levels, buf.lines],
  )
  const hitPos = useMemo(
    () => (hitLine == null ? -1 : hitIndexes.indexOf(hitLine)),
    [hitLine, hitIndexes],
  )
  const shownIdx = keepAll ? allIdx : filtering.indexes


  // 跟随：滞回尾部窗口；不跟随：浏览分页窗口（一页 BROWSE_PAGE 行，滚到顶自动往前翻页）
  /*
   * 「停在命中关键字的地方」（需求 #89）。
   *
   * 两个坑决定了这段要这么写：
   *   1) **不能跟着 buf.lines 反复触发** —— 缓冲每来一行都重算的话，视口会被反复拽回命中处，
   *      那就不是「停住」而是「钉死」。所以用 parkedFor 记住「这个关键字已经停过了」，
   *      同一个关键字只停一次；buffer 只作为「算命中」的输入。
   *   2) **停在命中行的前一行** —— 命中行前面的上下文（请求参数、上一条状态）才是要看的东西，
   *      把命中行顶到视口第一行等于把上下文全切掉。
   */
  const parkedFor = useRef<string | null>(null)
  /** 待跳转的绝对行号（非 null 表示「这次渲染后把那一行滚进视口」）。 */
  const pendingJumpRef = useRef<number | null>(null)
  /**
   * 定位到最后一个命中行（停在它**前一行**，保住上下文）。
   *
   * <p>两处调用：关键字变化时自动停一次；以及**输入框里按回车**时手动再跳回去
   * （2026-10-14 使用者要求）—— 翻走看上下文之后，回车得能回到命中处。
   * 抽出来共用，避免「自动停」与「手动跳」两套实现各写一遍而漂移。
   *
   * <p>三个动作缺一不可：停跟随（否则跟随会立刻把视口推回底部）、
   * 切浏览窗口（渲染的是那一页）、**程序化滚到该页顶端**并把 `pagingRef` 置起来
   * （否则这次滚动会被 onScroll 当成用户在翻页、进而触发「回到最新」的恢复）。
   */
  const jumpToHits = () => {
    if (!keepAll || keyword.trim() === '') {
      return false
    }
    const hits = filterLogIndexes(buf.lines, keyword, [...levels])
    if (hits.length === 0) {
      return false
    }
    const last = hits[hits.length - 1]
    // 浏览窗口切到命中行附近（留 {JUMP_CONTEXT_LINES} 行上下文）。
    // 起点有上限（不能晚于「总行数 − 一页」），所以真正的定位交给下面那个 effect：
    // 它按绝对行号把那**一行**滚进视口 —— 只改窗口起点是不够的（命中行可能落在窗口深处）。
    setFollow(false)
    setBrowseWant(Math.max(0, last - JUMP_CONTEXT_LINES))
    pendingJumpRef.current = last
    setHitLine(last) // 回车定位到最后一个命中：游标跟着走，面板上的 N/M 才不会错位
    return true
  }

  /**
   * 跳到上一个 / 下一个命中（2026-10-19）。
   *
   * <p>边界不环绕：到头就停（按钮同时置灰）。环绕看着聪明，实际上在几百个命中里
   * 一按「下一个」就回到开头，人会以为跳错了。
   *
   * @param delta -1 = 上一个，+1 = 下一个
   */
  const goHit = (delta: number) => {
    if (hitIndexes.length === 0) {
      return
    }
    // 还没有游标时：点「下一个」从第一条开始，点「上一个」从最后一条开始
    const base = hitPos >= 0 ? hitPos : delta > 0 ? -1 : hitIndexes.length
    const next = Math.min(hitIndexes.length - 1, Math.max(0, base + delta))
    const line = hitIndexes[next]
    setHitLine(line)
    setFollow(false)
    setBrowseWant(Math.max(0, line - JUMP_CONTEXT_LINES))
    pendingJumpRef.current = line
  }

  /*
   * 把待跳转的那一行滚进视口（2026-10-14，需求 #89）。
   *
   * 放在 effect 里而不是 requestAnimationFrame：状态更新后要**等 DOM 提交完**那一行才存在，
   * rAF 与 React 的提交顺序不保证；effect 每次渲染后都跑，条件不满足时只做一次 ref 判空。
   *
   * `pagingRef` 必须在滚动前置起来：否则这次滚动会被 onScroll 当成「用户在翻页」，
   * 进而触发「回到最新」的恢复 —— 那就是「按回车跳过去又被拉回底部」。
   */
  useEffect(() => {
    const target = pendingJumpRef.current
    if (target == null) {
      return
    }
    const row = scrollRef.current?.querySelector(`[data-line-index="${target}"]`)
    if (!(row instanceof HTMLElement)) {
      return
    }
    pendingJumpRef.current = null
    pagingRef.current = true
    row.scrollIntoView({ block: 'start' })
  })
  useEffect(() => {
    if (!keepAll) {
      parkedFor.current = null
      setHitLine(null)
    }
  }, [keepAll])

  // 关键字清空 / 变化时游标失效：等下一次定位（回车或前后跳）重新建立
  useEffect(() => {
    setHitLine(null)
  }, [keyword])

  useEffect(() => {
    if (!keepAll || follow) {
      return
    }
    if (keyword.trim() === '') {
      return
    }
    if (parkedFor.current === keyword) {
      return
    }
    if (jumpToHits()) {
      parkedFor.current = keyword
    }
    // jumpToHits 每轮渲染都是新的引用，进依赖会让这个效果每次都跑 —— 有意为之：
    // 真正的「只停一次」由 parkedFor 把关，这里只需要在关键字或勾选状态变化时重判。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keepAll, follow, keyword, levels, buf.lines])

  const followWindowStart = lineWindowStart(
    shownIdx.length,
    follow,
    FOLLOW_WINDOW_LINES,
    FOLLOW_WINDOW_CHUNK,
  )
  const browseWindowStart = browseStart(shownIdx.length, browseWant, BROWSE_PAGE)
  const windowStart = follow ? followWindowStart : browseWindowStart
  const windowEnd = follow
    ? shownIdx.length
    : Math.min(shownIdx.length, browseWindowStart + BROWSE_PAGE)

  const text = useMemo(() => {
    const parts: string[] = []
    for (let k = windowStart; k < windowEnd; k++) {
      parts.push(buf.lines[shownIdx[k]])
    }
    return parts.join('\n')
  }, [shownIdx, windowStart, windowEnd, buf.lines])

  // 窗口首行在缓冲区里的下标（窗口为空时取 0，此时这个值不会被用到）
  const firstShownLinesIndex = windowStart < shownIdx.length ? shownIdx[windowStart] : 0
  const lineOffset = windowLineOffset(buf, firstShownLinesIndex)

  /*
   * 布局（2026-10-06，需求 #62）：**页面不滚，只有日志区滚**。
   *
   * 改之前是「外层 space-y-4 + 两个自然高度的卡片」，日志一多整个页面就变长 ——
   * 控制面板被顶出视口，得往下滚才能点「停止」。这不是日志多少的问题，是布局没约束。
   *
   * 现在：
   *   - 最外层 `flex-1 min-h-0` + `overflow-hidden`：吃掉 main 的剩余高度、自己绝不滚。
   *     （不用 `h-full`：百分比高度在这条父链上解析不出来，实测会被内容撑长。）
   *   - 控制卡 `shrink-0`：不参与压缩，永远在顶部；
   *   - 日志卡 `flex-1 min-h-0`：吃掉剩余高度。**`min-h-0` 不能省** ——
   *     flex 子项默认 `min-height:auto`，会被内容顶开、把控制卡挤出去，正是要修的那个毛病；
   *   - 日志卡内部的滚动容器 `flex-1 min-h-0 overflow-auto`：真正的滚动发生在这里。
   */
  return (
    <div
      data-testid="logcat-page"
      // 材质控制器监听 hidden：复显时在首帧准备玻璃，不能只切 CSS 类等待 IO 回调。
      hidden={!active}
      aria-hidden={!active}
      className={cn('min-h-0 flex-1 flex-col gap-4 overflow-hidden', active ? 'flex' : 'hidden')}
    >
      {/*
        控制卡这两处 class 不是装饰，是给下拉浮层让路的（2026-10-07，需求 #67）：
        - `overflow-visible`：共享 `Card` 默认带 `overflow-hidden`（为了圆角切边），
          而这张卡只有几十像素高 —— 绝对定位的面板超出去的部分会被它**整段切掉**。
          实测面板 256→358、卡片底边 308：切掉 50px，底部的注释框与保存按钮
          既不显示也点不到，看起来就是「点开只露一行」。
        - `relative z-30`（仅展开时）：卡片有 `hover:-translate-y-0.5`，悬停时会自己形成
          层叠上下文，把面板的 z-index 关在卡片里 —— 于是后画的日志卡会盖住面板。
          给卡片本身抬层，面板才真的画在日志卡之上。
          只在这一下拉展开时加，是为了不动平时悬停的观感。
      */}
      <Card className={'shrink-0 overflow-visible'}>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">上报查询</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-end gap-2">
            <div className="flex items-center gap-2">
              <Button size="sm" onClick={onStart} disabled={listening || !serial}>
                <Play className="mr-1 h-3.5 w-3.5" />
                开始监听
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => { ++readEpoch.current; setListening(false); setHint('') }}
                disabled={!listening}
              >
                <Pause className="mr-1 h-3.5 w-3.5" />
                停止
              </Button>
              <Button size="sm" variant="outline" onClick={() => void onClearDevice()} disabled={!serial}>
                <Eraser className="mr-1 h-3.5 w-3.5" />
                清空设备缓冲
              </Button>
            </div>
            <div className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
              <span
                className={cn(
                  'inline-flex h-2 w-2 rounded-full',
                  listening ? 'bg-emerald-500' : 'bg-muted-foreground/40',
                )}
              />
              <span>{listening ? (serial ? '监听中' : '等待设备重连') : '已停止'}</span>
              <span className="opacity-60">·</span>
              {/* 频率常驻显示，而不是只在「监听中」才出现：没选设备时监听根本起不来，
                  那种写法下用户永远看不到刷新频率 —— 而这恰恰是他决定要不要点开始之前
                  最想知道的一件事。数值见上面的 rateText（监听中给实测值）。 */}
              <span>{rateText}</span>
              <span className="opacity-60">·</span>
              <span>
                {serial ? `设备 ${serial}` : onlineCount > 0 ? '未选择设备' : '无在线设备'}
              </span>
            </div>
          </div>

          <div className="space-y-2">
            <LogcatAction device={serial}/>
            <Button size="sm" variant="outline" aria-expanded={advanced} onClick={() => setAdvanced(value => !value)}>高级筛选{advanced ? ' · 已启用' : ''}</Button>
            {advanced && <div className="grid gap-2 rounded-md border p-3 text-xs sm:grid-cols-2 lg:grid-cols-3">
              <label className="space-y-1">包含词（每行一个）<textarea aria-label="包含词" rows={2} className="w-full rounded border bg-background p-2" value={includeTerms} onChange={e => setIncludeTerms(e.target.value)} /></label>
              <label className="space-y-1">匹配方式<NativeSelect aria-label="包含词匹配方式" className="h-8 w-full rounded border bg-background/70 backdrop-blur-md px-2" value={matchMode} onChange={e => setMatchMode(e.target.value as 'AND' | 'OR')}><option value="AND">全部包含 AND</option><option value="OR">任一包含 OR</option></NativeSelect></label>
              <label className="space-y-1">排除词（每行一个）<textarea aria-label="排除词" rows={2} className="w-full rounded border bg-background p-2" value={excludeTerms} onChange={e => setExcludeTerms(e.target.value)} /></label>
              <label>正则表达式<Input aria-label="日志正则表达式" className="h-8 font-mono" value={filterRegex} onChange={e => setFilterRegex(e.target.value)} /></label>
              <label>Tag（精确匹配）<Input aria-label="日志Tag" className="h-8" value={filterTag} onChange={e => setFilterTag(e.target.value)} /></label>
              <label>PID（逗号分隔）<Input aria-label="日志PID" className="h-8" value={filterPid} onChange={e => setFilterPid(e.target.value)} /></label>
              <p className="text-muted-foreground sm:col-span-2 lg:col-span-3">多项筛选同时生效。无 Tag/PID 的续行参与文本匹配，超时上限 2 秒。</p>
              {/* Worker即使很快完成也不增删状态行，避免展开后控制卡再跳一次。 */}
              <p role={filtering.error ? 'alert' : 'status'} aria-live="polite" className={cn('min-h-4 sm:col-span-2 lg:col-span-3', filtering.error ? 'text-amber-700 dark:text-amber-400' : 'text-muted-foreground')}>
                {filtering.error || (filtering.busy ? '正在筛选，采集和停止仍可使用…' : '')}
              </p>
            </div>}
          </div>

          {hint && (
            <div className="rounded-md border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-xs text-amber-700 dark:text-amber-400">
              {hint}
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            {/* 关键字输入、选择和表格入口固定在同一行 */}
            <div className="relative min-w-0 space-y-1.5">
              <Label htmlFor="logcat-keyword" className="text-xs">
                关键字（子串匹配，留空 = 不过滤）
              </Label>
              <div className="flex items-center gap-1">
                <div className="relative min-w-0 flex-1">
                  <Input
                    id="logcat-keyword"
                    value={keyword}
                    onChange={(e) => setKeyword(e.target.value)}
                    // 回车 = 手动定位到命中处（需求 #89）：只在勾了「保留其它上报」时有意义 ——
                    // 没勾时其它行本来就看不见，也就无所谓「定位」。
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        jumpToHits()
                      }
                    }}
                    placeholder="回车定位匹配行"
                    className="h-8 pr-7 font-mono text-xs"
                  />
                  {/* 清除按钮只在有内容时出现 —— 空输入框上挂一个叉是纯噪音。
                      它同时也是界面断言要点的那个把手（冒烟点击比键盘清空更贴近真人）。 */}
                  {keyword !== '' && (
                    <button
                      type="button"
                      aria-label="清空关键字"
                      title="清空关键字"
                      data-testid="logcat-keyword-clear"
                      onClick={() => setKeyword('')}
                      className="absolute right-1 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 min-w-20 shrink-0 px-4 text-sm rounded-lg border-border/80 bg-background/70 backdrop-blur-md hover:bg-background/90"
                  aria-expanded={pickerOpen}
                  aria-haspopup="dialog"
                  title="选择已保存的关键字"
                  data-testid="logcat-keyword-picker"
                  onClick={() => { setKeywordMode('select'); setPickerOpen(true) }}
                >
                  <span>选择</span>
                  {saved.length > 0 && (
                    <span className="ml-1 font-mono text-xs">{saved.length}</span>
                  )}
                </Button>
                <Button type="button" variant="outline" size="sm" className="h-8 shrink-0 px-2" data-testid="logcat-keyword-table" onClick={() => { setKeywordMode('manage'); setPickerOpen(true) }}>关键字表</Button>
                {/* 命中导航（2026-10-19）：只在「保留其它上报」+ 有关键字时出现 */}
                {keepAll && keyword.trim() !== '' && (
                  <div
                    data-testid="logcat-hit-nav"
                    className="flex shrink-0 items-center rounded-lg border border-border/80 bg-background/70 backdrop-blur-md"
                  >
                    <button
                      type="button"
                      aria-label="上一个命中"
                      title="上一个命中"
                      data-testid="logcat-hit-prev"
                      disabled={hitIndexes.length === 0 || hitPos <= 0}
                      onClick={() => goHit(-1)}
                      className="rounded-l-lg px-1.5 py-1.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40 disabled:hover:bg-transparent"
                    >
                      <ChevronUp className="h-3.5 w-3.5" />
                    </button>
                    <span
                      data-testid="logcat-hit-position"
                      className="min-w-[3.25rem] border-x border-border/60 px-1 text-center font-mono text-[11px] text-muted-foreground"
                    >
                      {hitIndexes.length === 0 ? '0/0' : `${hitPos >= 0 ? hitPos + 1 : 0}/${hitIndexes.length}`}
                    </span>
                    <button
                      type="button"
                      aria-label="下一个命中"
                      title="下一个命中"
                      data-testid="logcat-hit-next"
                      disabled={hitIndexes.length === 0 || hitPos >= hitIndexes.length - 1}
                      onClick={() => goHit(1)}
                      className="rounded-r-lg px-1.5 py-1.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40 disabled:hover:bg-transparent"
                    >
                      <ChevronDown className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}
              </div>


            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">级别</Label>
              <div className="flex flex-wrap items-center gap-1">
                {LOG_LEVELS.map((lv) => (
                  <button
                    key={lv}
                    data-log-level={lv}
                    title={`${lv}：${levels.has(lv) ? '已选' : '未选'}`}
                    type="button"
                    aria-pressed={levels.has(lv)}
                    onClick={() => toggleLevel(lv)}
                    className={cn(
                      'inline-flex h-8 w-11 items-center justify-center gap-1 rounded-lg border font-mono text-xs transition-colors',
                      levels.has(lv)
                        ? 'border-primary bg-primary/10 text-foreground'
                        : 'border-border text-muted-foreground hover:bg-muted',
                    )}
                  >
                    <span aria-hidden="true" data-slot="selection-indicator" className="inline-flex size-3.5 items-center justify-center">{levels.has(lv) ? <Check className="size-3" strokeWidth={3} /> : <span className="size-2 rounded-full border border-current opacity-50" />}</span>{lv}
                  </button>
                ))}
                <span className="ml-1 text-xs text-muted-foreground">
                  {levels.size ? `已选 ${levels.size}/${LOG_LEVELS.length} 级别` : '未勾选，显示全部级别'}
                </span>
              </div>
            </div>
          </div>

          <div className="flex min-w-0 items-center gap-3 overflow-x-auto whitespace-nowrap text-xs text-muted-foreground [&>*]:shrink-0" data-testid="logcat-toolbar">
            {/*
              统计行固定宽度（2026-10-14 需求 #90）。
              原来勾上「保留其它上报」会把「筛后 N 行」整段撤掉，右侧那排按钮跟着左移 ——
              点一下按钮就换位置，用起来很难受。现在：
                · 这一段**始终在**，勾了就置灰、数字显示成 `*`（不代表没筛，而是「筛了但全留着」）；
                · 两组数字都预留9位等宽格；工具条不折行，窄屏可横向滚动，数字变化不推动后面的按钮。
            */}
            <span className="inline-flex shrink-0 items-center whitespace-nowrap" data-testid="logcat-counts">
              累计 <span className="inline-block w-[9ch] shrink-0 text-right font-mono tabular-nums text-foreground" data-testid="logcat-total-count">{buf.total}</span> 行，筛后{' '}
              <span
                data-testid="logcat-shown-count"
                className={cn(
                  'inline-block w-[9ch] shrink-0 text-right font-mono tabular-nums',
                  keepAll ? 'text-muted-foreground' : 'text-foreground',
                )}
              >
                {keepAll ? '*' : shownIdx.length}
              </span>{' '}
              行
            </span>
            <label className="flex items-center gap-1">
              <input
                data-testid="logcat-follow"
                type="checkbox"
                checked={follow}
                onChange={e => {
                  resumeUntil.current = 0
                  if (e.target.checked) {
                    jumpedRef.current = false
                    pendingJumpRef.current = null
                    parkedFor.current = keyword
                  }
                  setFollow(e.target.checked)
                }}
                className="h-3 w-3"
              />
              自动滚到底
            </label>
            {/* 保留其它上报（需求 #89）：勾上后不再屏蔽其它行、停止滚动、停在命中处 */}
            <label
              className="flex items-center gap-1"
              title="显示全部上报，高亮匹配行并暂停自动滚动"
            >
              <input
                data-testid="logcat-keep-others"
                type="checkbox"
                checked={keepOthers}
                onChange={e => {
                  if (e.target.checked && !advanced) setFollow(false)
                  setKeepOthers(e.target.checked)
                }}
                className="h-3 w-3"
              />
              保留其它上报
            </label>
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-xs"
              onClick={() => clearBuffer(false)}
              disabled={buf.lines.length === 0}
            >
              <RefreshCw className="mr-1 h-3 w-3" />
              清空本地缓冲
            </Button>
            <Button variant="outline" size="sm" className="h-6 px-2 text-xs" data-testid="logcat-export-filtered" disabled={shownIdx.length === 0 || (advanced && filtering.busy)} onClick={() => { try { downloadLogExport(logExportText(buf.lines, shownIdx), 'filtered'); toast.success(`已导出 ${shownIdx.length} 行筛选日志`) } catch { toast.error('日志导出失败，请重试') } }}>导出筛选</Button>
            <Button variant="outline" size="sm" className="h-6 px-2 text-xs" data-testid="logcat-export-all" disabled={buf.lines.length === 0} onClick={() => { try { downloadLogExport(logExportText(buf.lines), 'all'); toast.success(`已导出 ${buf.lines.length} 行本地日志`) } catch { toast.error('日志导出失败，请重试') } }}>导出全部</Button>
            <Button variant="outline" size="sm" className="h-6 px-2 text-xs" data-testid="logcat-export-metadata" disabled={buf.lines.length === 0 || (advanced && filtering.busy)} onClick={() => downloadLogMetadata({ schemaVersion: 1, exportedAt: new Date().toISOString(), device: { serial: bufferSerial.current, model: devices.find(d => d.serial === bufferSerial.current)?.model ?? null }, collection: capture.current, buffer: { retainedLines: buf.lines.length, receivedInCurrentSegment: buf.total, discardedInCurrentSegment: Math.max(0, buf.total - buf.lines.length), capacity: MAX_LINES, filteredLines: shownIdx.length }, filter: { advanced, effective: filtering.effective, error: filtering.error || null }, completeness: capture.current.anchorResets ? 'ANCHOR_RESET_DETECTED' : 'CURRENT_BUFFER_ONLY', warning: '仅描述浏览器保留范围；设备环形缓冲此前丢弃的行数未知。日志文件保持 UTF-8 原文。' })}>导出元信息</Button>
            {buf.lines.length > 0 && bufferSerial.current !== serial && <span>当前日志来自 {bufferSerial.current}</span>}
            {capture.current.anchorResets > 0 && <span>读取位置已重新同步，期间日志可能有缺口</span>}
            {buf.lines.length >= MAX_LINES && (
              <span className="text-amber-600 dark:text-amber-400">
                本地只保留最近 {MAX_LINES} 行
              </span>
            )}
          </div>
        </CardContent>
      </Card>

      <KeywordTable open={pickerOpen} mode={keywordMode} currentKeyword={keyword} rows={saved} onRows={updateSaved} onSelect={setKeyword} onOpenChange={setPickerOpen} />

      {/* 日志卡吃掉剩余高度，内部滚动；控制卡在它上面且不参与压缩 */}
      <Card className="flex min-h-0 flex-1 flex-col">
        <CardContent className="flex min-h-0 flex-1 flex-col pt-4">
          {/* 滚动容器就是它：跟随、「翻上去停住」都作用在这里，页面本身不滚。
              LogViewer 不带高度限制，于是被内容撑高、由这层产生滚动 —— 这样就不用给
              LogViewer 再加一个「填满父容器」的属性，它在另外三处的行为一个字没变。

              `data-rendered` / `data-line-offset` 是给界面断言看的：本机没设备造不出
              「超过窗口上限的真实日志」，窗口与稳定行号只能在纯函数层压；
              这两个属性让界面层至少能证明「传下去的确实是同一个绝对行号体系」，
              而不是断言靠猜。 */}
          <div
            ref={scrollRef}
            onScroll={onScroll}
            onWheel={onWheel}
            tabIndex={0}
            role="region"
            aria-label="上报日志"
            onKeyDown={onScrollKey}
            onPointerDown={onScrollPointer}
            onTouchStart={onTouchStart}
            onTouchMove={onTouchMove}
            data-testid="logcat-scroll"
            data-rendered={windowEnd - windowStart}
            data-line-offset={lineOffset}
            className="min-h-0 flex-1 overflow-auto"
          >
            {/* collapsible={false}：这里的日志在滚动，折叠成 5 行 + 「展开全部」就没法用了。
                highlight + hitClass（需求 #66）：把过滤用的关键字在行内放大加色标出来 ——
                过滤之后「为什么这几行留下了」应该一眼看得出来，而不是让人自己去找。 */}
            <LogViewer
              text={text}
              collapsible={false}
              lineOffset={lineOffset}
              highlight={keyword}
              hitClass={KEYWORD_HIT_CLASS}
              emptyText={
                buf.lines.length === 0
                  ? '暂无上报日志'
                  : '当前关键字 / 级别条件下没有匹配的行'
              }
            />
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
