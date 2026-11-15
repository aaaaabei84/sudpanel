import { useCallback, useEffect, useRef, useState } from 'react'
import { Activity, Download, FolderOpen, Play, RefreshCw, Save, Square, Trash2 } from 'lucide-react'
import { PerfLiveMonitor } from '@/components/perf/perf-live-monitor'
import { MonitorRecords, monitorDuration, monitorTime } from '@/components/perf/monitor-records'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { confirmAction } from '@/lib/confirm-action'
import { useDevices } from '@/lib/device-context'
import { deviceStatusLabel } from '@/lib/device-status'
import { isMonitorActive, monitorApi, monitorExportUrl, type MonitorState, type MonitorStatus } from '@/lib/monitor'
import { NativeSelect } from '@/components/ui/native-select'
import { SuggestionInput } from '@/components/ui/suggestion-input'

const statusNames: Record<MonitorStatus, string> = {
  IDLE: '未开始', STARTING: '正在准备', RUNNING: '监测中', WAIT_DEVICE: '等待设备',
  WAIT_APP: '等待应用', STOPPING: '正在停止', STOPPED: '已停止', ERROR: '采样异常',
}
const selectClass = 'h-9 w-full min-w-0 rounded-md border border-input bg-background/70 backdrop-blur-md px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50'
const validPackage = (value: string) => /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/.test(value.trim())

/** 单独控制只读进程采样；页面隐藏时保留会话和画面状态，不自动停止或重发控制请求。 */
export function MonitorPage({ active = true }: { active?: boolean }) {
  const { devices, selected, refresh: refreshDevices, refreshing: devicesRefreshing } = useDevices()
  const [monitor, setMonitor] = useState<MonitorState | null>(null)
  const [device, setDevice] = useState(selected ?? '')
  const [packageName, setPackageName] = useState('')
  const [sampleIntervalMs, setSampleIntervalMs] = useState(250)
  const [packages, setPackages] = useState<string[]>([])
  const [defaultPackage, setDefaultPackage] = useState('')
  const [optionsLoading, setOptionsLoading] = useState(false)
  const [optionsError, setOptionsError] = useState('')
  const [optionsRetry, setOptionsRetry] = useState(0)
  const [statusError, setStatusError] = useState('')
  const [controlError, setControlError] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [documentVisible, setDocumentVisible] = useState(() => document.visibilityState !== 'hidden')
  const [busy, setBusy] = useState<'start' | 'resume' | 'stop' | 'clear' | null>(null)
  const [saveOpen, setSaveOpen] = useState(false)
  const [recordsOpen, setRecordsOpen] = useState(false)
  const [gameName, setGameName] = useState('')
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [savedMessage, setSavedMessage] = useState('')
  const saveKey = useRef('')
  const saveSession = useRef('')
  const [uncertain, setUncertain] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const mounted = useRef(true)
  const snapshot = useRef<MonitorState | null>(null)
  const operation = useRef<'start' | 'resume' | 'stop' | 'clear' | null>(null)
  const epoch = useRef(0)
  const readRequest = useRef<AbortController | null>(null)
  const firstSnapshot = useRef(true)
  const packageRef = useRef(packageName); packageRef.current = packageName
  const activeSession = isMonitorActive(monitor?.status)
  const locked = activeSession || busy != null || uncertain

  const applyState = useCallback((next: MonitorState) => {
    snapshot.current = next
    setMonitor(next)
    setStatusError('')
    setUncertain(false)
    // 活动对象以后端身份为准；已停止后轮询不可覆盖用户正在填写的下一次设置。
    if (isMonitorActive(next.status) || (firstSnapshot.current && next.sessionId != null)) {
      if (next.device) setDevice(next.device)
      if (next.packageName) setPackageName(next.packageName)
      if ([250, 1000, 2000, 5000].includes(next.sampleIntervalMs)) setSampleIntervalMs(next.sampleIntervalMs)
    }
    firstSnapshot.current = false
  }, [])

  const refresh = useCallback(async (showProgress = false) => {
    if (operation.current != null || readRequest.current != null) return
    const controller = new AbortController()
    const generation = epoch.current
    readRequest.current = controller
    if (showProgress) setRefreshing(true)
    try {
      const next = await monitorApi.state(controller.signal)
      if (!mounted.current || controller.signal.aborted || generation !== epoch.current) return
      applyState(next)
    } catch (error) {
      if (mounted.current && !controller.signal.aborted && generation === epoch.current) setStatusError(error instanceof Error ? error.message : String(error))
    } finally {
      if (readRequest.current === controller) {
        readRequest.current = null
        if (mounted.current) setRefreshing(false)
      }
    }
  }, [applyState])

  useEffect(() => {
    mounted.current = true
    void refresh()
    const visibility = () => setDocumentVisible(document.visibilityState !== 'hidden')
    document.addEventListener('visibilitychange', visibility)
    return () => {
      mounted.current = false; ++epoch.current; readRequest.current?.abort(); readRequest.current = null
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [refresh])
  // 只调节读取画面的频率；采样始终由后端持有，切页或浏览器隐藏不会停止采样。
  const pollingMs = !active || !documentVisible ? 5000 : activeSession || uncertain ? 250 : 2000
  useEffect(() => {
    const timer = window.setInterval(() => void refresh(), pollingMs)
    return () => window.clearInterval(timer)
  }, [pollingMs, refresh])
  useEffect(() => { if (active && documentVisible) void refresh() }, [active, documentVisible, refresh])
  useEffect(() => { if (!device && selected && !locked) setDevice(selected) }, [device, selected, locked])

  useEffect(() => {
    if (!device || locked) return
    const controller = new AbortController()
    setOptionsLoading(true); setOptionsError(''); setPackages([])
    void monitorApi.options(device, controller.signal).then(value => {
      if (controller.signal.aborted || operation.current != null || isMonitorActive(snapshot.current?.status)) return
      const configured = typeof value?.defaultPackage === 'string' ? value.defaultPackage : ''
      setDefaultPackage(configured)
      setPackages(Array.isArray(value?.packages) ? value.packages.filter((item): item is string => typeof item === 'string') : [])
      if (!packageRef.current.trim() && configured) setPackageName(configured)
    }).catch(error => {
      if (!controller.signal.aborted) setOptionsError(error instanceof Error ? error.message : String(error))
    }).finally(() => { if (!controller.signal.aborted) setOptionsLoading(false) })
    return () => { controller.abort(); setOptionsLoading(false) }
  }, [device, locked, optionsRetry])

  const beginControl = (kind: 'start' | 'resume' | 'stop' | 'clear') => {
    operation.current = kind
    setBusy(kind)
    ++epoch.current
    readRequest.current?.abort(); readRequest.current = null; setRefreshing(false)
    setControlError('')
    return epoch.current
  }
  const finishControl = (generation: number) => {
    if (!mounted.current || epoch.current !== generation) return
    operation.current = null; setBusy(null)
    // 每次控制完成后都查询真实状态；失败或响应丢失绝不自动再发POST。
    void refresh()
  }
  const start = async () => {
    if (operation.current || uncertain || statusError || snapshot.current == null || isMonitorActive(snapshot.current.status)) return
    const target = packageName.trim()
    if (!devices.some(item => item.serial === device && item.status === 'device')) { setControlError('请先选择在线设备'); return }
    if (!validPackage(target)) { setControlError('请输入完整应用包名，例如 com.example.game'); return }
    if (operation.current || isMonitorActive(snapshot.current?.status)) return
    const generation = beginControl('start')
    setAttempt(value => value + 1)
    try {
      const next = await monitorApi.start({ device, packageName: target, sampleIntervalMs })
      if (mounted.current && generation === epoch.current) applyState(next)
    } catch (error) {
      if (mounted.current && generation === epoch.current) {
        setControlError(`开始监测未确认：${error instanceof Error ? error.message : String(error)}。正在重新读取后台状态，请勿重复开始。`)
        setUncertain(true)
      }
    } finally { finishControl(generation) }
  }
  const stop = async () => {
    const current = snapshot.current
    if (operation.current || !current?.sessionId || !isMonitorActive(current.status) || current.status === 'STOPPING') return
    const sessionId = current.sessionId
    const generation = beginControl('stop')
    try {
      const next = await monitorApi.stop(sessionId)
      if (!mounted.current || generation !== epoch.current || snapshot.current?.sessionId !== sessionId) return
      if (next.sessionId != null && next.sessionId !== sessionId) {
        setControlError('监测会话已变化，已保留当前对象并重新读取状态。')
      } else applyState(next)
    } catch (error) {
      if (mounted.current && generation === epoch.current) setControlError(`停止响应未确认：${error instanceof Error ? error.message : String(error)}。正在重新读取后台状态。`)
    } finally { finishControl(generation) }
  }

  const resume = async () => {
    const current = snapshot.current
    if (operation.current || uncertain || !current?.sessionId || isMonitorActive(current.status)) return
    const generation = beginControl('resume')
    try { const next = await monitorApi.resume(current.sessionId); if (mounted.current && generation === epoch.current) applyState(next) }
    catch (error) { if (mounted.current && generation === epoch.current) { setControlError(`继续监测未确认：${error instanceof Error ? error.message : String(error)}。正在读取后台状态，请勿重复操作。`); setUncertain(true) } }
    finally { finishControl(generation) }
  }

  const clear = async () => {
    const current = snapshot.current
    if (!current?.sessionId || operation.current || saving || current.status === 'STOPPING') return
    if (!await confirmAction('开始新的采样片段并清空当前曲线？已有数据会自动保留在历史记录中，正在进行的监测会继续。')) return
    if (operation.current || snapshot.current?.sessionId !== current.sessionId) return
    const generation = beginControl('clear')
    try {
      const next = await monitorApi.clear(current.sessionId)
      if (mounted.current && generation === epoch.current) { applyState(next); setSavedMessage('已开始新片段，上一片段已自动保留在历史记录中。') }
    } catch (error) {
      if (mounted.current && generation === epoch.current) setControlError(`清空结果未确认：${error instanceof Error ? error.message : String(error)}。正在重新读取状态。`)
    } finally { finishControl(generation) }
  }
  const openSave = () => {
    if (!snapshot.current?.sessionId) return
    saveSession.current = snapshot.current.sessionId
    saveKey.current = crypto.randomUUID()
    setSaveError(''); setSavedMessage(''); setSaveOpen(true)
  }
  const save = async () => {
    if (saving || !gameName.trim() || !saveSession.current) return
    setSaving(true); setSaveError('')
    try {
      const record = await monitorApi.save(saveSession.current, { gameName: gameName.trim(), note: note.trim(), saveKey: saveKey.current })
      if (mounted.current) { setSaveOpen(false); setSavedMessage(`已保存“${record.gameName}”：${record.sampleCount.toLocaleString()} 个采样点，${monitorDuration(record.durationMs)}。可在“监测历史记录”中查看。`) }
    } catch (error) { if (mounted.current) setSaveError(error instanceof Error ? error.message : String(error)) }
    finally { if (mounted.current) setSaving(false) }
  }

  const online = devices.some(item => item.serial === device && item.status === 'device')
  const canStart = !locked && !saving && monitor != null && !statusError && online && validPackage(packageName)
  const status = busy === 'start' ? 'STARTING' : monitor?.status
  const targetMissing = device && !devices.some(item => item.serial === device)
  const lastQuality: { intervalMs?: number | null; durationMs?: number | null } | null | undefined = monitor?.liveSampling?.samples.at(-1)?.sample.quality
  const actualIntervalMs = typeof lastQuality?.intervalMs === 'number' && Number.isFinite(lastQuality.intervalMs) && lastQuality.intervalMs > 0 ? lastQuality.intervalMs : null
  const recordedCount = monitor?.recordSampleCount ?? monitor?.liveSampling?.totalSamples ?? 0
  return <div className="space-y-4" data-testid="monitor-page" data-active={active}>
    <Card>
      <CardHeader className="space-y-2 pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-base"><Activity className="h-4 w-4 text-primary" />采样控制</CardTitle>
          <Badge variant={activeSession ? 'default' : 'outline'} data-testid="monitor-state">{status ? statusNames[status] : '读取状态中'}</Badge>
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">单独查看目标应用的 CPU 和内存。请自行在手机打开应用；切换平台页面后采样继续。</p>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="grid gap-3 md:grid-cols-[minmax(10rem,1fr)_minmax(12rem,2fr)_10rem]">
          <div className="min-w-0 space-y-1.5"><Label htmlFor="monitor-device">采样设备</Label><NativeSelect id="monitor-device" data-testid="monitor-device" className={selectClass} value={device} disabled={locked} onChange={event => setDevice(event.target.value)}>
            <option value="">选择在线设备</option>
            {targetMissing && <option value={device}>{device}（当前未连接）</option>}
            {devices.map(item => <option key={item.serial} value={item.serial} disabled={item.status !== 'device'}>{item.model || item.serial} · {item.serial}{item.status !== 'device' ? `（${deviceStatusLabel(item.status)}）` : ''}</option>)}
          </NativeSelect></div>
          <div className="min-w-0 space-y-1.5"><Label htmlFor="monitor-package">目标应用包名</Label><SuggestionInput id="monitor-package" data-testid="monitor-package" value={packageName} suggestions={packages} className="font-mono text-sm" placeholder="com.example.game" disabled={locked} onValueChange={setPackageName} /></div>
          <div className="space-y-1.5"><Label htmlFor="monitor-interval">采样间隔</Label><NativeSelect id="monitor-interval" data-testid="monitor-interval" className={selectClass} value={sampleIntervalMs} disabled={locked} onChange={event => setSampleIntervalMs(Number(event.target.value))}><option value={250}>250ms · 每秒4次</option><option value={1000}>1 秒</option><option value={2000}>2 秒</option><option value={5000}>5 秒</option></NativeSelect></div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button data-testid="monitor-start" disabled={!canStart} onClick={() => void start()}><Play className="mr-1.5 h-3.5 w-3.5" />{busy === 'start' ? '正在开始…' : '开始监测'}</Button>
          {(activeSession || busy === 'stop') && <Button variant="destructive" data-testid="monitor-stop" disabled={busy != null || monitor?.status === 'STOPPING' || !monitor?.sessionId} onClick={() => void stop()}><Square className="mr-1.5 h-3.5 w-3.5" />{monitor?.status === 'STOPPING' || busy === 'stop' ? '正在停止…' : '停止监测'}</Button>}
          <Button variant="outline" size="sm" data-testid="monitor-refresh" disabled={refreshing || busy != null} onClick={() => void refresh(true)}><RefreshCw className="mr-1.5 h-3.5 w-3.5" />刷新状态</Button>
          <Button variant="outline" size="sm" data-testid="monitor-clear" disabled={recordedCount === 0 || busy != null || saving || monitor?.status === 'STOPPING'} onClick={() => void clear()}><Trash2 className="mr-1.5 h-3.5 w-3.5" />{busy === 'clear' ? '正在清空…' : '清空记录'}</Button>
          <Button variant="outline" size="sm" data-testid="monitor-save" disabled={recordedCount === 0 || busy != null || saving || !monitor?.sessionId} onClick={openSave}><Save className="mr-1.5 h-3.5 w-3.5" />命名保存快照</Button>
          <Button variant="outline" size="sm" data-testid="monitor-records" onClick={() => setRecordsOpen(true)}><FolderOpen className="mr-1.5 h-3.5 w-3.5" />监测历史记录</Button>
          {monitor?.sessionId && !activeSession && recordedCount > 0 && <Button variant="outline" size="sm" data-testid="monitor-resume" disabled={locked || saving || recordedCount >= (monitor.recordCapacity ?? 120000)} onClick={() => void resume()}><Play className="mr-1.5 h-3.5 w-3.5" />继续监测</Button>}
          {monitor?.sessionId && recordedCount > 0 && <>
            <Button asChild variant="outline" size="sm"><a href={monitorExportUrl(monitor.sessionId, false)} data-testid="monitor-export-csv"><Download className="mr-1.5 h-3.5 w-3.5" />导出完整CSV</a></Button>
            <Button asChild variant="outline" size="sm"><a href={monitorExportUrl(monitor.sessionId, false, 'zip')} data-testid="monitor-export-zip">导出结果包</a></Button>
          </>}
          <Button variant="ghost" size="sm" disabled={devicesRefreshing} onClick={() => void refreshDevices()}>刷新设备</Button>
          <Button variant="ghost" size="sm" disabled={locked || !device || optionsLoading} onClick={() => setOptionsRetry(value => value + 1)}>刷新应用列表</Button>
          {defaultPackage && <Button variant="ghost" size="sm" disabled={locked} onClick={() => setPackageName(defaultPackage)}>使用默认应用</Button>}
        </div>
        {optionsLoading && <p role="status" className="text-xs text-muted-foreground">正在读取应用列表，可直接输入包名。</p>}
        <p className="text-xs text-muted-foreground" data-testid="monitor-sampling-rate">最近实测采样间隔：<span data-testid="monitor-actual-interval">{actualIntervalMs == null ? '待取得相邻采样点' : `${actualIntervalMs.toFixed(0)}ms`}</span> · 最近实测频率：<span data-testid="monitor-actual-rate">{actualIntervalMs == null ? '—' : `${(1000 / actualIntervalMs).toFixed(2)}次/秒`}</span>。采样较慢时按实际值展示。</p>
        <p className="text-xs leading-relaxed text-muted-foreground" data-testid="monitor-record-status">本次完整记录 {recordedCount.toLocaleString()} 点 · 监测时间 {monitorDuration(monitor?.recordDurationMs)}{monitor?.recordStartedAt ? ` · 开始于 ${monitorTime(monitor.recordStartedAt)}` : ''}。最多 {(monitor?.recordCapacity ?? 120000).toLocaleString()} 点（每秒4次约8小时20分），达到上限自动停止并保存完整记录。采样时约每秒增量自动保存；重新开始、清空曲线或退出平台后，已落盘数据仍可从历史记录查看。</p>
        {(monitor?.threadEvidenceCount ?? 0)>0 && <p className="text-sm">CPU 超限线程取证 {monitor?.threadEvidenceCount} 段，可在历史记录的 HTML 报告或结果包中查看。</p>}
        {monitor?.autoRecordId && <p className="text-xs text-muted-foreground" data-testid="monitor-persisted-status">已自动保存 {(monitor.persistedSampleCount ?? 0).toLocaleString()} / {recordedCount.toLocaleString()} 点{monitor.lastSavedAt ? ` · 最近保存 ${monitorTime(monitor.lastSavedAt)}` : ''}。突然断电或强制退出可能损失最后尚未落盘的少量采样。</p>}
        {savedMessage && <p role="status" className="text-xs text-emerald-700 dark:text-emerald-400" data-testid="monitor-save-success">{savedMessage}</p>}
        {optionsError && <p role="status" className="text-xs text-amber-700 dark:text-amber-400" data-testid="monitor-options-error">应用列表读取失败：{optionsError}。仍可手动输入包名。</p>}
        {statusError && <p role="alert" className="text-xs text-destructive" data-testid="monitor-status-error">状态读取失败：{statusError}。将自动重试；已接管的监测与停止入口保留。</p>}
        {controlError && <p role="alert" className="text-xs text-destructive" data-testid="monitor-control-error">{controlError}</p>}
        {monitor?.message && <p role="status" className="break-words text-xs text-muted-foreground" data-testid="monitor-message">{monitor.message}</p>}
        {activeSession && <p className="break-all text-xs text-muted-foreground">正在监测 {monitor?.device} · {monitor?.packageName}。停止前设置已锁定，顶部切换设备不会改变本次监测对象。</p>}
        {monitor?.status === 'STOPPED' && <p className="text-xs text-muted-foreground">采样已停止，数据和曲线保留。“继续监测”接续此记录；“开始监测”新建记录，旧记录保留在历史中。</p>}
      </CardContent>
    </Card>
    <PerfLiveMonitor key={`${monitor?.sessionId ?? 'idle'}:${attempt}`} monitor={busy === 'start' ? null : monitor} error={statusError} active={active} />
    <MonitorRecords open={recordsOpen} onOpenChange={setRecordsOpen} />
    <Dialog open={saveOpen} onOpenChange={value => { if (!saving) setSaveOpen(value) }}>
      <DialogContent data-testid="monitor-save-dialog">
        <DialogHeader><DialogTitle>保存本次监测记录</DialogTitle></DialogHeader>
        <p className="text-xs leading-relaxed text-muted-foreground">保存点击“确认保存”时，本次开始或清空后的全部采样，自动记录开始时间、结束时间和时长；正在进行的监测会继续。</p>
        <div className="space-y-1.5"><Label htmlFor="monitor-game-name">游戏名称（必填）</Label><Input id="monitor-game-name" data-testid="monitor-game-name" maxLength={100} disabled={saving} autoFocus value={gameName} onChange={event => { setGameName(event.target.value); saveKey.current = crypto.randomUUID() }} placeholder="填写本次监测的游戏名称" /></div>
        <div className="space-y-1.5"><Label htmlFor="monitor-record-note">备注（选填）</Label><textarea id="monitor-record-note" data-testid="monitor-record-note" maxLength={2000} disabled={saving} value={note} onChange={event => { setNote(event.target.value); saveKey.current = crypto.randomUUID() }} className="min-h-24 w-full rounded-md border border-input bg-background p-2 text-sm" placeholder="例如场景、版本或需要关注的现象" /></div>
        {saveError && <p role="alert" className="break-words text-sm text-destructive">{saveError}</p>}
        <DialogFooter><Button variant="outline" disabled={saving} onClick={() => setSaveOpen(false)}>取消</Button><Button data-testid="monitor-save-confirm" disabled={saving || !gameName.trim()} onClick={() => void save()}>{saving ? '正在保存…' : '确认保存'}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  </div>
}
