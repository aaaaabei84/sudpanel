import { useEffect, useMemo, useState } from 'react'
import { Activity, ChevronDown, ChevronUp, Pause, Play } from 'lucide-react'
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { LIVE_MEMORY, livePoints } from '@/lib/perf-live'
import type { MonitorState } from '@/lib/monitor'
import type { PerfLiveWindow } from '@/types'
import { NativeSelect } from '@/components/ui/native-select'

const valueText = (value: number | null | undefined, unit = 'MB') => value == null ? '未采到' : `${value.toFixed(1)} ${unit}`

/** 独立监测的只读图表；暂停只冻结画面，父级按sessionId隔离会话。 */
export function PerfLiveMonitor({ monitor, error, active = true, historical = false }: { monitor: MonitorState | null; error?: string | null; active?: boolean; historical?: boolean }) {
  const [frozen, setFrozen] = useState<{ window: PerfLiveWindow; packageName: string | null; pid: number | null } | null>(null)
  const [cpuScope, setCpuScope] = useState<'cpuSystem' | 'cpuSingle'>('cpuSystem')
  const [expanded, setExpanded] = useState(true)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => { if (!document.hidden) setNow(Date.now()) }, 1000)
    return () => window.clearInterval(timer)
  }, [active])
  const streamId = monitor?.liveSampling?.streamId ?? ''
  useEffect(() => { setFrozen(null) }, [streamId])
  const frozenView = frozen?.window.streamId === streamId ? frozen : null
  const live = frozenView?.window ?? monitor?.liveSampling
  const { points, timed } = useMemo(() => livePoints(live), [live])
  // 横轴只显示开始/结束两个刻度；悬停给"开始后 X 分 Y 秒"（2026-11-04 使用者要求）
  const xMin = points.length ? points.reduce((a, p) => Math.min(a, p.x), points[0].x) : 0
  const xMax = points.length ? points.reduce((a, p) => Math.max(a, p.x), points[0].x) : 0
  const xTicks = xMin === xMax ? [xMin] : [xMin, xMax]
  const xTickText = (v: number) => { const s = Math.max(0, Math.round(v)); return `${Math.floor(s / 60)}分${String(s % 60).padStart(2, '0')}秒` }
  const latest = points.at(-1)
  const sample = live?.samples.at(-1)?.sample
  const paused = frozenView != null
  const waitingDevice = monitor?.status === 'WAIT_DEVICE'
  const waitingApp = monitor?.status === 'WAIT_APP'
  const stale = monitor?.status === 'RUNNING' && live?.state === 'SAMPLING' && sample != null && now - sample.tsMillis > Math.max(10000, live.sampleIntervalMs * 4)
  const title = paused ? '画面已暂停' : error ? '读取中断，正在重试' : waitingDevice ? '等待设备重连' : waitingApp ? '等待应用进程' : monitor?.status === 'STOPPING' ? '正在停止采样' : monitor?.status === 'STOPPED' ? '采样已停止' : monitor?.status === 'ERROR' ? '采样异常' : live?.state === 'SAMPLING' ? (stale ? '等待新样本' : '正在采样') : live?.state === 'FINISHED' ? '采样已结束' : '等待开始采样'
  const timestamp = sample && Number.isFinite(sample.tsMillis) ? new Date(sample.tsMillis).toLocaleTimeString('zh-CN', { hour12: false }) : '—'
  const xLabel = timed ? '采样经过（秒）' : '采样序号（时间未完整记录）'
  const cpuLabel = cpuScope === 'cpuSystem' ? 'CPU 整机占比' : 'CPU 单核口径'
  const baseTs = points[0]?.tsMillis
  const hoverTime = (value: unknown, payload: ReadonlyArray<{ payload?: { tsMillis?: number | null } }>) => {
    const ts = payload[0]?.payload?.tsMillis
    const secs = baseTs != null && ts != null ? Math.max(0, Math.round((ts - baseTs) / 1000)) : null
    return <div className="space-y-1 text-xs text-foreground">
      <div data-testid="monitor-hover-clock">{secs == null ? `采样序号：${value}（时间未完整记录）` : `开始后 ${Math.floor(secs / 60)} 分 ${secs % 60} 秒`}</div>
    </div>
  }
  const tooltipStyle = { backgroundColor: 'var(--popover)', color: 'var(--popover-foreground)', borderColor: 'var(--border)', borderRadius: 8 }
  const graph = 'chart-surface h-56 min-w-0 rounded-xl border bg-background/40 p-3'
  const axis = { fontSize: 10, tickLine: false, axisLine: false }
  return <Card data-testid="monitor-live-monitor" data-live-stream={live?.streamId ?? ''} data-live-count={points.length} data-live-last-index={latest?.index ?? 0} data-live-axis={timed ? 'seconds' : 'index'}>
    <CardHeader className="space-y-2 pb-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <CardTitle className="flex items-center gap-2 text-base"><Activity className="h-4 w-4 text-primary" />CPU 与内存变化</CardTitle>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline" data-testid="monitor-live-state">{historical ? '已保存记录' : title}</Badge>
          {!historical && <Button size="sm" variant="outline" disabled={!paused && !live?.samples.length} onClick={() => setFrozen(paused || !live ? null : { window: live, packageName: monitor?.packageName ?? null, pid: monitor?.pid ?? null })} data-testid="monitor-live-pause">
            {paused ? <Play className="mr-1 h-3.5 w-3.5" /> : <Pause className="mr-1 h-3.5 w-3.5" />}{paused ? '继续更新' : '暂停画面'}
          </Button>}
          <Button size="sm" variant="ghost" aria-expanded={expanded} onClick={() => setExpanded(v => !v)} aria-label={expanded ? '收起实时图表' : '展开实时图表'}>{expanded ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}</Button>
        </div>
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span className="break-all font-mono">{(frozenView ? frozenView.packageName : monitor?.packageName) || '尚未选择应用'}</span>
        <span>PID {(frozenView ? frozenView.pid : monitor?.pid) ?? '—'}</span>
        <span>{historical ? '片段末次采样' : '最新采样'} {timestamp}</span>{!historical && <span>每 250 毫秒刷新画面</span>}
        {live && <span data-testid="monitor-live-count">显示 {points.length} / 累计 {live.totalSamples} 点</span>}
      </div>
      {paused && <p className="text-xs text-amber-600 dark:text-amber-400" role="status">画面已冻结；暂停画面不会改变后台监测的启停状态。点击“继续更新”查看最新数据。</p>}
      {!paused && (error || waitingDevice || waitingApp || stale) && <p className="text-xs text-amber-600 dark:text-amber-400" role="status">{error ? '当前保留最后成功读取的数据，恢复连接后自动更新。' : waitingDevice ? '设备重连前不产生新采样，图中保留的是断连前的数据。' : waitingApp ? '等待目标应用进程，图中保留的是此前数据；进程变化后重新开始绘图。' : '采样暂未更新，图中保留的是最后收到的值。'}</p>}
    </CardHeader>
    {expanded && active && <CardContent className="space-y-4">
      {points.length === 0 ? <div className="rounded-xl border border-dashed px-4 py-6 text-sm text-muted-foreground" data-testid="monitor-live-empty">
        选择设备和应用后点击“开始监测”。应用进程运行时，CPU、总内存及六个内存分项会自动更新。
      </div> : <>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {[
            ['CPU 整机', valueText(latest?.cpuSystem, '%'), 'cpu-system'], ['CPU 单核', valueText(latest?.cpuSingle, '%'), 'cpu-single'],
            ['总 PSS', valueText(latest?.pss), 'pss'], ['总 RSS', valueText(latest?.rss), 'rss'],
          ].map(([label, value, key]) => <div key={key} className="min-w-0 rounded-xl border px-3 py-2"><div className="text-xs text-muted-foreground">{label}</div><div className="mt-1 font-mono text-lg font-semibold tabular-nums" data-testid={`monitor-live-${key}`}>{value}</div></div>)}
        </div>
        <div className="grid gap-3 lg:grid-cols-2">
          <div className={graph} data-testid="monitor-live-cpu-chart">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs"><span className="font-semibold">CPU 占用变化（%）</span><label className="flex items-center gap-1 text-muted-foreground">口径<NativeSelect className="max-w-full rounded-md border bg-background/70 backdrop-blur-md px-2 py-1 text-foreground" value={cpuScope} onChange={e => setCpuScope(e.target.value as typeof cpuScope)} aria-label="实时 CPU 口径"><option value="cpuSystem">整机占比</option><option value="cpuSingle">单核口径</option></NativeSelect></label></div>
            <ResponsiveContainer width="100%" height="78%"><LineChart data={points} margin={{ top: 4, right: 12, bottom: 4, left: 0 }}>
              <CartesianGrid strokeDasharray="3 3" opacity={0.2} /><XAxis dataKey="x" type="number" domain={[xMin, xMax]} ticks={timed ? xTicks : undefined} tickFormatter={(v: number) => timed ? xTickText(v) : String(v)} {...axis} /><YAxis {...axis} width={42} domain={[0, 'auto']} /><Tooltip labelFormatter={hoverTime} contentStyle={tooltipStyle} />
              <Line type="linear" dataKey={cpuScope} name={cpuLabel} stroke="#ef4444" strokeWidth={2} dot={points.length === 1} connectNulls={false} isAnimationActive={false} />
            </LineChart></ResponsiveContainer>
          </div>
          <div className={graph} data-testid="monitor-live-memory-chart">
            <div className="mb-2 text-xs font-semibold">总内存变化（MB）</div>
            <ResponsiveContainer width="100%" height="84%"><LineChart data={points} margin={{ top: 4, right: 12, bottom: 4, left: 0 }}>
              <CartesianGrid strokeDasharray="3 3" opacity={0.2} /><XAxis dataKey="x" type="number" domain={[xMin, xMax]} ticks={timed ? xTicks : undefined} tickFormatter={(v: number) => timed ? xTickText(v) : String(v)} {...axis} /><YAxis {...axis} width={42} domain={[0, 'auto']} /><Tooltip labelFormatter={hoverTime} contentStyle={tooltipStyle} /><Legend wrapperStyle={{ fontSize: 11 }} />
              <Line type="linear" dataKey="pss" name="PSS" stroke="#3b82f6" strokeWidth={2} dot={points.length === 1} connectNulls={false} isAnimationActive={false} />
              <Line type="linear" dataKey="rss" name="RSS" stroke="#64748b" strokeDasharray="4 3" dot={points.length === 1} connectNulls={false} isAnimationActive={false} />
            </LineChart></ResponsiveContainer>
          </div>
        </div>
        <div className="chart-surface rounded-xl border p-3" data-testid="monitor-live-breakdown">
          <div className="mb-3 text-xs font-semibold">内存分项（PSS · MB）</div>
          <div className="mb-4 grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3 xl:grid-cols-6">
            {LIVE_MEMORY.map(dim => <div key={dim.key} className="min-w-0 border-l-2 pl-2" style={{ borderColor: dim.color }}><div className="text-xs text-muted-foreground">{dim.name}</div><div className="mt-1 font-mono text-sm font-semibold tabular-nums" data-testid={`monitor-live-${dim.key}`}>{valueText(latest?.[dim.key])}</div></div>)}
          </div>
          <div className="h-52 min-w-0" data-testid="monitor-live-breakdown-chart"><ResponsiveContainer width="100%" height="100%"><LineChart data={points} margin={{ top: 4, right: 12, bottom: 4, left: 0 }}>
            <CartesianGrid strokeDasharray="3 3" opacity={0.2} /><XAxis dataKey="x" type="number" domain={[xMin, xMax]} ticks={timed ? xTicks : undefined} tickFormatter={(v: number) => timed ? xTickText(v) : String(v)} {...axis} /><YAxis {...axis} width={42} domain={[0, 'auto']} /><Tooltip labelFormatter={hoverTime} contentStyle={tooltipStyle} /><Legend wrapperStyle={{ fontSize: 11 }} />
            {LIVE_MEMORY.map(dim => <Line key={dim.key} type="linear" dataKey={dim.key} name={dim.name} stroke={dim.color} strokeWidth={dim.key === 'native' ? 2 : 1.5} dot={points.length === 1} connectNulls={false} isAnimationActive={false} />)}
          </LineChart></ResponsiveContainer></div>
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">横轴：{xLabel}（只标开始与结束，悬停看相对时间）。{historical ? '正在查看已保存记录的当前片段，可用上方翻页查看其它采样；时间从本次开始或清空时计算。' : `画面显示当前进程最近 ${live?.capacity ?? 300} 个点；本次完整记录另外保留，可点击“保存本次记录”。重新开始、清空或进程变化后画面重新计数。`}整机 CPU 按每点在线核数换算；单核口径可以超过 100%，无核数时整机值显示“未采到”。内存缺项留空，各分项不强制凑齐总 PSS。</p>
      </>}
    </CardContent>}
  </Card>
}
