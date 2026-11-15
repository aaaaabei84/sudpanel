import { AnimatedList } from '@/components/ui/animated-list'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ArrowDown, ArrowUp, Check, Download, ExternalLink, History, ListChecks, Pause, Play, RefreshCw, Settings2, SkipForward, Square, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Progress } from '@/components/ui/progress'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { LogViewer, SchemaCompare, extractSchemaFields } from '@/components/log-highlight'
import { WalkthroughPoints } from '@/components/walkthrough-points'
import { api, exportUrl, reportUrl } from '@/lib/api'
import { confirmAction } from '@/lib/confirm-action'
import { RequestError } from '@/lib/diagnostics'
import { useDevices } from '@/lib/device-context'
import { walkthroughApi, walkDirection, walkStatus, walkTime, type WalkActionName, type WalkConfig, type WalkRun } from '@/lib/walkthrough-api'
import { walkFieldChecks } from '@/lib/walkthrough-check'
import type { Direction, RunListItem, RunResults, TestConfig, TestPoint } from '@/types'
import { NativeSelect } from '@/components/ui/native-select'

const ACTIVE_KEY = 'sudpanel.walkthrough.active.v1'
const DRAFT_KEY = 'sudpanel.walkthrough.selection.v1'
const isActive = (run?: WalkRun | null) => run?.status === 'RUNNING' || run?.status === 'PAUSED'
function storedRunId(): number | null {
  try { const value = Number(localStorage.getItem(ACTIVE_KEY)); return Number.isSafeInteger(value) && value > 0 ? value : null } catch { return null }
}
function storeRun(id: number | null) { try { if (id) localStorage.setItem(ACTIVE_KEY, String(id)); else localStorage.removeItem(ACTIVE_KEY) } catch { /* Backend remains the run authority; history can reconnect. */ } }
function storedSelection(): number[] {
  try { const value: unknown = JSON.parse(localStorage.getItem(DRAFT_KEY) ?? '[]'); return Array.isArray(value) ? value.filter((id): id is number => Number.isSafeInteger(id) && id > 0).slice(0, 1000) : [] } catch { return [] }
}
const noteKey = (run: WalkRun) => `sudpanel.walkthrough.note.v1.${run.id}.${run.index}`
function storedNote(run: WalkRun) { try { return localStorage.getItem(noteKey(run)) ?? '' } catch { return '' } }
const pointName = (point: TestPoint) => point.description || point.stateName
const statName = (result: string) => ({ PASS: '通过', FAIL: '失败', SKIP: '跳过' }[result] ?? result)
type CaptureRequest = { runId: number; index: number; afterAttemptId: number; status: 'collecting' | 'unconfirmed' | 'failed' }
const textarea = 'w-full rounded-md border bg-transparent px-3 py-2 text-sm min-h-20'

export function WalkthroughPage({ active = true, initialDirection }: { active?: boolean; initialDirection?: Direction }) {
  const { selected: device } = useDevices()
  const [points, setPoints] = useState<TestPoint[]>([])
  const [pointError, setPointError] = useState('')
  const [configs, setConfigs] = useState<WalkConfig[]>([])
  const [oldConfigs, setOldConfigs] = useState<TestConfig[]>([])
  const [configChoice, setConfigChoice] = useState('')
  const [configName, setConfigName] = useState('')
  const [configError, setConfigError] = useState('')
  const [configBusy, setConfigBusy] = useState(false)
  const configOwner = useRef<symbol | null>(null)
  const configGeneration = useRef(0)
  const [loadingPoints, setLoadingPoints] = useState(true)
  const [selectedIds, setSelectedIds] = useState<number[]>(storedSelection)
  const [direction, setDirection] = useState<Direction | 'ALL'>(initialDirection ?? 'ALL')
  const [search, setSearch] = useState('')
  const [gameName, setGameName] = useState('')
  const [appVersion, setAppVersion] = useState('')
  const [environment, setEnvironment] = useState('')
  const [setupNote, setSetupNote] = useState('')
  const [parentRunId, setParentRunId] = useState<number | undefined>()
  const [runId, setRunId] = useState<number | null>(storedRunId)
  const [run, setRun] = useState<WalkRun | null>(null)
  const [progressError, setProgressError] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [captureRequest, setCaptureRequest] = useState<CaptureRequest | null>(null)
  const captureRequestRef = useRef<CaptureRequest | null>(null)
  const [restoring, setRestoring] = useState(runId !== null)
  const [pollEpoch, setPollEpoch] = useState(0)
  const [manageOpen, setManageOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [runs, setRuns] = useState<WalkRun[]>([])
  const [oldRuns, setOldRuns] = useState<RunListItem[]>([])
  const [historyError, setHistoryError] = useState('')
  const [historyBusy, setHistoryBusy] = useState(false)
  const [historyRun, setHistoryRun] = useState<WalkRun | null>(null)
  const [legacy, setLegacy] = useState<RunResults | null>(null)
  const [historyDetailBusy, setHistoryDetailBusy] = useState(false)
  const mounted = useRef(true)
  const runRef = useRef<WalkRun | null>(null)
  const idRef = useRef(runId)
  const readGeneration = useRef(0)
  const actionOwner = useRef<symbol | null>(null)
  const shownNoteKey = useRef('')
  const pointGeneration = useRef(0)
  const historyGeneration = useRef(0)
  const detailGeneration = useRef(0)
  const initialSelectionLoaded = useRef(false)
  const hasStoredSelection = useRef((() => { try { return localStorage.getItem(DRAFT_KEY) !== null } catch { return false } })())

  const apply = useCallback((next: WalkRun) => {
    if (!mounted.current || idRef.current !== next.id) return
    const previous = runRef.current
    if (previous?.id === next.id && next.revision < previous.revision) return
    if (previous?.id === next.id && !isActive(previous) && isActive(next)) return
    const capture = captureRequestRef.current
    if (capture) {
      const newAttempt = next.attempts.some((item) => item.pointId === next.current?.id && item.id > capture.afterAttemptId)
      if (capture.runId !== next.id || capture.index !== next.index || newAttempt) {
        captureRequestRef.current = null; setCaptureRequest(null)
      } else if (capture.status === 'unconfirmed') {
        const failed = { ...capture, status: 'failed' as const }
        captureRequestRef.current = failed; setCaptureRequest(failed)
      }
    }
    runRef.current = next; setRun(next); setProgressError(''); setRestoring(false)
    const key = noteKey(next)
    if (shownNoteKey.current !== key) { shownNoteKey.current = key; setNote(storedNote(next)) }
    storeRun(isActive(next) ? next.id : null)
  }, [])
  const loadPoints = useCallback(async () => {
    const generation = ++pointGeneration.current
    setLoadingPoints(true); setPointError('')
    try {
      const list = await walkthroughApi.points()
      if (!mounted.current || generation !== pointGeneration.current) return
      setPoints(list)
      const alive = new Set(list.map((point) => point.id))
      const first = !initialSelectionLoaded.current
      initialSelectionLoaded.current = true
      setSelectedIds((old) => first && !hasStoredSelection.current ? list.map((point) => point.id) : old.filter((id) => alive.has(id)))
    } catch (e) { if (mounted.current && generation === pointGeneration.current) setPointError((e as Error).message) }
    finally { if (mounted.current && generation === pointGeneration.current) setLoadingPoints(false) }
  }, [])
  const loadConfigs = useCallback(async () => {
    if (configOwner.current) return
    const generation = ++configGeneration.current
    setConfigError('')
    const items = await Promise.allSettled([walkthroughApi.configs(), api.configs('APPTOMG'), api.configs('MGTOAPP')])
    if (!mounted.current || generation !== configGeneration.current) return
    if (items[0].status === 'fulfilled') setConfigs(items[0].value as WalkConfig[])
    const old: TestConfig[] = []
    for (const item of items.slice(1)) if (item.status === 'fulfilled') old.push(...item.value as TestConfig[])
    setOldConfigs(old)
    setConfigError(items.flatMap((item, index) => item.status === 'rejected' ? [`${index ? '旧方向' : '统一'}配置读取失败：${(item.reason as Error).message}`] : []).join('；'))
  }, [])
  useEffect(() => {
    mounted.current = true; void loadPoints(); void loadConfigs()
    return () => { mounted.current = false; ++readGeneration.current; ++pointGeneration.current; ++historyGeneration.current; ++detailGeneration.current; ++configGeneration.current }
  }, [loadPoints, loadConfigs])
  useEffect(() => { if (!initialSelectionLoaded.current) return; try { localStorage.setItem(DRAFT_KEY, JSON.stringify(selectedIds)) } catch { /* Can still explicitly use a historical run. */ } }, [selectedIds])
  useEffect(() => {
    if (!runId || !active) return
    const generation = ++readGeneration.current
    const controller = new AbortController()
    let timer: number | undefined
    let stopped = false
    let failures = 0
    let inFlight = false
    const poll = async () => {
      if (stopped || inFlight || generation !== readGeneration.current) return
      if (document.visibilityState === 'hidden' || actionOwner.current) { timer = window.setTimeout(poll, 2000); return }
      inFlight = true
      try {
        const current = await walkthroughApi.run(runId, controller.signal)
        if (stopped || generation !== readGeneration.current || idRef.current !== runId) return
        apply(current); failures = 0
        if (!isActive(current)) return
      } catch (e) {
        if (stopped || generation !== readGeneration.current) return
        setRestoring(false)
        if (e instanceof RequestError && e.status === 404) { setProgressError('这条走查记录已不存在；可从测试记录选择其他记录或开始新走查。'); storeRun(null); idRef.current = null; setRunId(null); return }
        setProgressError(`进度读取失败，后台状态未改变，正在自动重试：${(e as Error).message}`); ++failures
      } finally { inFlight = false }
      if (!stopped && generation === readGeneration.current) timer = window.setTimeout(poll, Math.min(10000, 2000 * 2 ** Math.min(failures, 2)))
    }
    void poll()
    const visible = () => { if (document.visibilityState === 'visible' && timer !== undefined) { window.clearTimeout(timer); timer = undefined; void poll() } }
    document.addEventListener('visibilitychange', visible)
    return () => { stopped = true; ++readGeneration.current; controller.abort(); if (timer !== undefined) window.clearTimeout(timer); document.removeEventListener('visibilitychange', visible) }
  }, [runId, active, apply, pollEpoch])

  const lock = isActive(run) || restoring || (!!runId && !run && !!progressError)
  const filtered = useMemo(() => points.filter((point) => (direction === 'ALL' || point.direction === direction) && `${point.stateName} ${point.description ?? ''} ${point.prompt ?? ''}`.toLowerCase().includes(search.trim().toLowerCase())), [points, direction, search])
  const selected = useMemo(() => selectedIds.map((id) => points.find((point) => point.id === id)).filter((point): point is TestPoint => !!point), [selectedIds, points])
  const move = (index: number, offset: number) => setSelectedIds((old) => { const next = [...old], target = index + offset; if (target < 0 || target >= next.length) return old; [next[index], next[target]] = [next[target], next[index]]; return next })
  const toggle = (id: number) => setSelectedIds((old) => old.includes(id) ? old.filter((value) => value !== id) : [...old, id])
  const loadConfiguration = () => {
    if (lock || configOwner.current || actionOwner.current) return
    const config = configs.find((item) => `new-${item.id}` === configChoice)
    const old = oldConfigs.find((item) => `old-${item.direction}-${item.id}` === configChoice)
    const source = config ?? old
    if (!source) { toast.error('请先选择配置'); return }
    const alive = new Set(points.map((point) => point.id))
    const ids = [...new Set(source.pointIds)].filter((id) => alive.has(id))
    setSelectedIds(ids); setConfigName(source.name); setParentRunId(undefined)
    if (config) { setGameName(config.gameName ?? ''); setAppVersion(config.appVersion ?? ''); setEnvironment(config.environment ?? ''); setSetupNote(config.note ?? '') }
    toast.success(`已载入 ${ids.length} 项${ids.length !== source.pointIds.length ? '，已排除删除或停用的点' : ''}；核对后再开始，不会自动执行`)
  }
  const saveConfiguration = async (overwrite = false, deleting = false) => {
    if (lock || actionOwner.current || configOwner.current) return
    const existing = configs.find((item) => `new-${item.id}` === configChoice)
    if ((overwrite || deleting) && !existing) return
    if (!deleting && selectedIds.length > 500) { toast.error('单个配置最多500个测试点'); return }
    if (!deleting && (!configName.trim() || !selectedIds.length)) { toast.error('请填写配置名称并至少选择一个测试点'); return }
    const owner = Symbol(); configOwner.current = owner; setConfigBusy(true); ++configGeneration.current
    const input = { name: configName.trim(), pointIds: [...selectedIds], gameName, appVersion, environment, note: setupNote }
    try {
      if (deleting) {
        if (!await confirmAction(`删除配置“${existing!.name}”？只删除配置，测试点和历史记录保留。`)) return
        await walkthroughApi.deleteConfig(existing!.id)
        if (mounted.current) { setConfigs((old) => old.filter((item) => item.id !== existing!.id)); setConfigChoice('') }
      } else {
        const saved = overwrite ? await walkthroughApi.updateConfig(existing!.id, input) : await walkthroughApi.createConfig(input)
        if (mounted.current) { setConfigs((old) => [saved, ...old.filter((item) => item.id !== saved.id)]); setConfigChoice(`new-${saved.id}`) }
      }
      if (mounted.current) toast.success(deleting ? '配置已删除' : '混合选点、执行顺序与本轮信息已保存')
    } catch (e) { if (mounted.current) toast.error((e as Error).message) }
    finally { if (configOwner.current === owner) { configOwner.current = null; setConfigBusy(false) } }
  }
  const start = async () => {
    if (actionOwner.current || configOwner.current || lock || !device || !selectedIds.length) return
    if (selectedIds.length > 500) { toast.error('单轮最多500个测试点，请减少选点'); return }
    if (!gameName.trim()) { toast.error('请填写本轮游戏名称，方便之后查找记录'); return }
    const owner = Symbol(); actionOwner.current = owner; setBusy(true); ++readGeneration.current
    try {
      const next = await walkthroughApi.start({ deviceSerial: device, pointIds: [...selectedIds], gameName: gameName.trim(), appVersion: appVersion.trim(), environment: environment.trim(), note: setupNote, parentRunId })
      if (!mounted.current) return
      idRef.current = next.id; setRunId(next.id); runRef.current = null; apply(next)
      toast.success('已开始走查。请先阅读本项操作说明，再操作手机；采集只读取日志。')
    } catch (e) { if (mounted.current) toast.error(`开始失败：${(e as Error).message}。若响应超时，请先在测试记录检查是否已经创建，避免重复开始。`) }
    finally { if (actionOwner.current === owner) { actionOwner.current = null; setBusy(false) } }
  }
  const act = async (action: WalkActionName, result?: 'PASS' | 'FAIL') => {
    const before = runRef.current
    if (!before || actionOwner.current || !isActive(before)) return
    const owner = Symbol(); actionOwner.current = owner; setBusy(true)
    // Invalidates reads already in flight; the response is bound to this exact run and revision.
    ++readGeneration.current
    const id = before.id
    if (action === 'capture') {
      const capture: CaptureRequest = { runId: id, index: before.index, afterAttemptId: before.attempts.at(-1)?.id ?? 0, status: 'collecting' }
      captureRequestRef.current = capture; setCaptureRequest(capture)
    }
    try {
      const next = await walkthroughApi.action(id, action, { expectedPointId: before.current?.id, expectedRevision: before.revision, note, result })
      if (mounted.current && idRef.current === id) apply(next)
    } catch (e) {
      if (mounted.current && idRef.current === id) {
        if (action === 'capture' && captureRequestRef.current?.runId === id) {
          const pending = { ...captureRequestRef.current, status: 'unconfirmed' as const }
          captureRequestRef.current = pending; setCaptureRequest(pending)
        }
        setProgressError(`操作未确认：${(e as Error).message}。正在重新读取真实进度，请勿重复提交。`)
        try { const current = await walkthroughApi.run(id); if (idRef.current === id) apply(current) } catch { /* Keep state and note; do not unlock a second start. */ }
        toast.error((e as Error).message)
      }
    } finally {
      if (actionOwner.current === owner) { actionOwner.current = null; setBusy(false) }
      // Rerender polling after its generation was invalidated by a mutation.
      if (mounted.current && idRef.current === id && isActive(runRef.current)) setPollEpoch((value) => value + 1)
    }
  }
  const changeNote = (value: string) => { setNote(value); const current = runRef.current; if (current) try { localStorage.setItem(noteKey(current), value) } catch { /* Judge saves on the server. */ } }
  const connect = async (id: number) => {
    if (actionOwner.current) return
    if (isActive(runRef.current) && runRef.current?.id !== id) { toast.error('请先停止当前走查，再切换其他活动记录'); return }
    const owner = Symbol(); actionOwner.current = owner; setBusy(true); ++readGeneration.current
    try {
      const next = await walkthroughApi.run(id)
      if (!mounted.current) return
      idRef.current = next.id; runRef.current = null; setRunId(next.id); apply(next); setHistoryOpen(false); setPollEpoch((value) => value + 1)
    } catch (e) { toast.error((e as Error).message) }
    finally { if (actionOwner.current === owner) { actionOwner.current = null; setBusy(false) } }
  }
  const loadHistory = useCallback(async () => {
    const generation = ++historyGeneration.current; setHistoryBusy(true); setHistoryError('')
    const result = await Promise.allSettled([walkthroughApi.runs(), api.runs()])
    if (!mounted.current || generation !== historyGeneration.current) return
    if (result[0].status === 'fulfilled') setRuns(result[0].value)
    if (result[1].status === 'fulfilled') setOldRuns(result[1].value)
    const errors = result.flatMap((item, index) => item.status === 'rejected' ? [`${index ? '旧版' : '统一'}记录：${(item.reason as Error).message}`] : [])
    setHistoryError(errors.join('；')); setHistoryBusy(false)
  }, [])
  useEffect(() => { if (historyOpen) void loadHistory(); else { ++historyGeneration.current; ++detailGeneration.current } }, [historyOpen, loadHistory])
  const showHistory = async (id: number, old = false) => {
    const generation = ++detailGeneration.current; setHistoryDetailBusy(true); setHistoryRun(null); setLegacy(null)
    try { const item = old ? await api.runResults(id) : await walkthroughApi.run(id); if (generation !== detailGeneration.current || !mounted.current) return; if (old) setLegacy(item as RunResults); else setHistoryRun(item as WalkRun) }
    catch (e) { if (generation === detailGeneration.current) toast.error((e as Error).message) }
    finally { if (generation === detailGeneration.current) setHistoryDetailBusy(false) }
  }
  const reuse = (source: WalkRun, failedOnly: boolean) => {
    if (lock || actionOwner.current) { toast.error('请先结束当前走查'); return }
    const done = new Map(source.results.map((item) => [item.pointId, item.result]))
    const wanted = source.points.filter((point) => !failedOnly || done.get(point.id) === 'FAIL' || !done.has(point.id)).map((point) => point.id)
    const alive = new Set(points.map((point) => point.id)), ids = wanted.filter((id) => alive.has(id))
    if (!ids.length) { toast.error(failedOnly ? '没有可重测的失败或未完成测试点；已删除、停用的点不能重新开始' : '原测试点已删除或停用，无法套用'); return }
    setSelectedIds(ids); setGameName(source.gameName ?? ''); setAppVersion(source.appVersion ?? ''); setEnvironment(source.environment ?? ''); setSetupNote(source.note ?? ''); setParentRunId(source.id)
    idRef.current = null; runRef.current = null; setRunId(null); setRun(null); storeRun(null); setHistoryOpen(false)
    toast.success(`已载入 ${ids.length} 个测试点，请核对后开始新走查${ids.length !== wanted.length ? '；已排除删除或停用的点' : ''}`)
  }
  const newWalk = () => {
    if (isActive(runRef.current) || actionOwner.current) return
    ++readGeneration.current; idRef.current = null; runRef.current = null; setRunId(null); setRun(null); setProgressError(''); setRestoring(false); setParentRunId(undefined); storeRun(null)
  }
  const current = run?.current
  const captureState = captureRequest && captureRequest.runId === run?.id && captureRequest.index === run?.index ? captureRequest.status : null
  const fields = useMemo(() => extractSchemaFields(current?.dataSchema), [current?.dataSchema])
  const fieldChecks = useMemo(() => walkFieldChecks(current?.dataSchema, captureState ? '' : run?.pendingLog ?? '', current?.keyword || current?.stateName), [current?.dataSchema, current?.keyword, current?.stateName, run?.pendingLog, captureState])
  const attempts = run?.attempts.filter((item) => item.pointId === current?.id) ?? []
  const captured = !captureState && run?.pendingLog != null
  return <div className="space-y-5" data-testid="walkthrough-page">
    <div className="flex flex-wrap items-center justify-between gap-3"><div><h1 className="text-2xl font-semibold tracking-tight">功能走查</h1><p className="mt-1 text-sm text-muted-foreground">统一 APP→MG 与 MG→APP。人工操作手机、采集日志、核对实际表现后判定；平台不会自动点击手机。</p></div><div className="flex gap-2"><Button variant="outline" onClick={() => setManageOpen(true)} disabled={busy}><Settings2 className="size-4"/>测试点管理</Button><Button variant="outline" data-testid="walk-history" onClick={() => setHistoryOpen(true)}><History className="size-4"/>测试记录</Button></div></div>
    {progressError && <div role="alert" data-testid="functional-progress-error" className="rounded-lg border border-amber-500/40 p-3 text-sm">{progressError}</div>}
    {restoring && <Card><CardContent className="p-5">正在恢复上次走查进度…</CardContent></Card>}
    {!lock && !run && <>
      <Card><CardContent className="p-4 space-y-3"><h2 className="text-sm font-semibold">常用走查配置</h2><div className="flex flex-wrap gap-2"><NativeSelect data-testid="walk-config-select" aria-label="走查配置" value={configChoice} disabled={configBusy || busy} onChange={(e) => setConfigChoice(e.target.value)} className="min-w-48 max-w-full rounded-md border p-2 text-sm"><option value="">选择已保存配置</option>{configs.map((config) => <option value={`new-${config.id}`} key={`new-${config.id}`}>{config.name} · {config.pointIds.length}项{config.gameName ? ` · ${config.gameName}` : ''}</option>)}{oldConfigs.map((config) => <option value={`old-${config.direction}-${config.id}`} key={`old-${config.direction}-${config.id}`}>旧 {walkDirection(config.direction)} · {config.name}</option>)}</NativeSelect><Button size="sm" variant="outline" disabled={!configChoice || configBusy || busy || loadingPoints} onClick={loadConfiguration}>加载配置</Button><Input aria-label="配置名称" className="max-w-64" placeholder="配置名，例如某游戏冒烟" maxLength={200} value={configName} disabled={configBusy} onChange={(e) => setConfigName(e.target.value)}/><Button size="sm" disabled={configBusy || busy || !selectedIds.length || !configName.trim()} onClick={() => void saveConfiguration()}>另存新配置</Button><Button size="sm" variant="outline" disabled={configBusy || busy || !configChoice.startsWith('new-')} onClick={() => void saveConfiguration(true)}>覆盖选中配置</Button><Button size="sm" variant="ghost" disabled={configBusy || busy || !configChoice.startsWith('new-')} onClick={() => void saveConfiguration(false, true)}>删除配置</Button></div><p className="text-xs text-muted-foreground">统一配置保存两方向选点、顺序与本轮信息。旧方向配置只读套用，可另存为新配置。</p>{configError && <p role="alert" className="text-xs text-amber-500">{configError}<Button size="sm" variant="ghost" disabled={configBusy} onClick={() => void loadConfigs()}>重试读取配置</Button></p>}</CardContent></Card>
      <Card><CardHeader><CardTitle className="text-base">本轮信息</CardTitle></CardHeader><CardContent className="space-y-3"><div className="grid gap-3 sm:grid-cols-3"><label className="space-y-1 text-sm">游戏名称（必填）<Input data-testid="walk-game-name" aria-label="游戏名称" placeholder="本轮测试的游戏" value={gameName} maxLength={200} onChange={(e) => setGameName(e.target.value)}/></label><label className="space-y-1 text-sm">测试版本<Input aria-label="测试版本" placeholder="例如客户端版本" value={appVersion} maxLength={200} onChange={(e) => setAppVersion(e.target.value)}/></label><label className="space-y-1 text-sm">环境<Input aria-label="走查环境" placeholder="例如测试环境" value={environment} maxLength={200} onChange={(e) => setEnvironment(e.target.value)}/></label></div><label className="block space-y-1 text-sm">本轮备注（可选）<Input aria-label="本轮备注" value={setupNote} maxLength={2000} onChange={(e) => setSetupNote(e.target.value)}/></label>{parentRunId && <p className="text-xs text-muted-foreground">关联原走查 #{parentRunId}；本次生成新记录，不覆盖原结果。</p>}</CardContent></Card>
      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1.25fr)_minmax(340px,1fr)]"><Card data-liquid-effects="off"><CardHeader><CardTitle className="text-base flex items-center gap-2"><ListChecks className="size-4"/>选择测试点</CardTitle></CardHeader><CardContent className="space-y-3"><div className="flex flex-wrap gap-2">{(['ALL', 'APPTOMG', 'MGTOAPP'] as const).map((value) => <Button data-liquid-option="walk-direction" aria-pressed={direction === value} key={value} variant={direction === value ? 'default' : 'outline'} size="sm" onClick={() => setDirection(value)}>{value === 'ALL' ? '全部' : walkDirection(value)}</Button>)}</div><Input placeholder="搜索名称、state 或操作说明" aria-label="搜索测试点" value={search} onChange={(e) => setSearch(e.target.value)}/><div className="flex flex-wrap gap-2 items-center text-sm"><span>已选 {selectedIds.length} / {points.length}</span><Button variant="outline" size="sm" disabled={loadingPoints} onClick={() => setSelectedIds((old) => [...old, ...filtered.map((point) => point.id).filter((id) => !old.includes(id))])}>全选当前筛选</Button><Button variant="outline" size="sm" onClick={() => setSelectedIds([])}>清空</Button></div>{pointError && <div role="alert" className="text-sm text-destructive">{pointError}<Button size="sm" variant="outline" onClick={() => void loadPoints()}>重试加载</Button></div>}{loadingPoints ? <p>正在加载…</p> : <div className="max-h-[420px] overflow-auto divide-y rounded-lg border">{filtered.map((point) => <label data-liquid-option="walk-point" data-selected={selectedIds.includes(point.id)} data-testid={`walk-point-${point.id}`} key={point.id} className="flex cursor-pointer items-start gap-3 px-3 py-3 hover:bg-accent/20"><Checkbox className="mt-1" checked={selectedIds.includes(point.id)} onCheckedChange={() => toggle(point.id)}/><div className="min-w-0 flex-1"><div className="flex flex-wrap items-center gap-2"><span className="font-medium">{pointName(point)}</span><Badge variant="outline">{walkDirection(point.direction)}</Badge></div><p className="mt-1 text-xs font-mono text-muted-foreground break-all">{point.stateName}</p>{point.prompt && <p className="mt-1 text-xs text-muted-foreground whitespace-pre-wrap">{point.prompt}</p>}</div></label>)}{!filtered.length && <p className="p-5 text-sm text-muted-foreground">没有匹配的测试点。</p>}</div>}</CardContent></Card>
      <Card><CardHeader><CardTitle className="text-base">执行顺序 · {selected.length} 项</CardTitle></CardHeader><CardContent className="space-y-3"><p className="text-xs text-muted-foreground">以下顺序就是实际走查顺序。可先完成同一前置状态的项目，再进入下一阶段。</p><AnimatedList data-testid="walk-order" className="max-h-[420px] overflow-auto divide-y rounded-lg border p-1">{selected.map((point, index) => <div key={point.id} className="flex items-center gap-2 p-2 text-sm"><span className="w-6 text-center tabular-nums text-muted-foreground">{index + 1}</span><div className="min-w-0 flex-1"><span>{pointName(point)}</span><p className="text-xs text-muted-foreground">{walkDirection(point.direction)}</p></div><Button variant="ghost" size="icon-sm" aria-label={`上移 ${pointName(point)}`} disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp className="size-4"/></Button><Button variant="ghost" size="icon-sm" aria-label={`下移 ${pointName(point)}`} disabled={index === selected.length - 1} onClick={() => move(index, 1)}><ArrowDown className="size-4"/></Button><Button variant="ghost" size="icon-sm" aria-label={`移除 ${pointName(point)}`} onClick={() => toggle(point.id)}><X className="size-4"/></Button></div>)}</AnimatedList><Button data-testid="walk-start" className="w-full" disabled={busy || configBusy || loadingPoints || !device || !selectedIds.length} onClick={() => void start()}><Play className="size-4"/>{busy ? '正在开始…' : '开始走查'}</Button>{!device && <p className="text-xs text-amber-500">请先在顶部选择在线设备。查看历史无需连接设备。</p>}</CardContent></Card></div>
    </>}
    {run && <>
      <Card><CardContent className="space-y-3 p-5"><div className="flex flex-wrap items-center justify-between gap-2"><div className="flex flex-wrap gap-2 items-center"><Badge>{walkStatus(run.status)}</Badge><strong>{run.gameName || '未命名游戏'}</strong><span className="text-xs text-muted-foreground">走查 #{run.id}{run.parentRunId ? ` · 重测自 #${run.parentRunId}` : ''}</span></div><div className="flex flex-wrap gap-2">{run.status === 'RUNNING' && <Button data-testid="walk-pause" size="sm" variant="outline" disabled={busy} onClick={() => void act('pause')}><Pause className="size-3"/>暂停</Button>}{run.status === 'PAUSED' && <Button data-testid="walk-resume" size="sm" disabled={busy} onClick={() => void act('resume')}><Play className="size-3"/>继续走查</Button>}{isActive(run) ? <Button data-testid="walk-stop" size="sm" variant="outline" disabled={busy} onClick={() => { void confirmAction('停止本轮走查？已判定结果和采集证据会保留，未完成项以后可创建新一轮重测。').then((confirmed) => { if (confirmed && runRef.current?.id === run.id) void act('stop') }) }}><Square className="size-3"/>停止</Button> : <Button data-testid="walk-new" size="sm" onClick={newWalk}>开始新走查</Button>}<Button size="sm" variant="outline" asChild><a href={walkthroughApi.report(run.id)} target="_blank" rel="noreferrer"><ExternalLink className="size-3"/>报告</a></Button><Button size="sm" variant="outline" asChild><a href={walkthroughApi.export(run.id)}><Download className="size-3"/>CSV</a></Button></div></div><div data-testid="walk-progress" className="space-y-1"><div className="flex justify-between text-sm"><span>已判定 {run.done} / {run.total}</span><span>{run.total ? Math.floor(run.done / run.total * 100) : 0}%</span></div><Progress value={run.total ? run.done / run.total * 100 : 0}/></div><p className="text-xs text-muted-foreground">{run.appVersion ? `版本 ${run.appVersion} · ` : ''}{run.environment ? `环境 ${run.environment} · ` : ''}开始于 {walkTime(run.startTime)}。切换页面或刷新可恢复进度，手动判定后才推进。</p>{!captureState && run.notice && <p role="status" className="text-sm text-amber-500">{run.notice}</p>}{run.status === 'PAUSED' && <p className="text-sm text-amber-500">走查已暂停；恢复时重新建立当前项采集边界，请按提示重新操作。</p>}</CardContent></Card>
      {current && <Card data-testid="walk-current"><CardHeader><CardTitle className="text-base flex flex-wrap items-center gap-2"><span>第 {run.index + 1} / {run.total} 项 · {pointName(current)}</span><Badge variant="outline">{walkDirection(current.direction)}</Badge></CardTitle></CardHeader><CardContent className="space-y-4"><div className="grid gap-4 md:grid-cols-2"><div className="rounded-lg border p-3"><h3 className="font-semibold text-sm">前置条件与操作</h3><p className="mt-2 whitespace-pre-wrap text-sm">{current.prompt || current.description || '请手动触发本项操作，并观察实际游戏表现。'}</p><p className="mt-2 text-xs text-muted-foreground">采集关键字：<code>{current.keyword || current.stateName}</code></p></div><div className="rounded-lg border p-3"><h3 className="font-semibold text-sm">预期上报与字段</h3><p className="mt-2 break-all font-mono text-xs">{current.stateName}</p><p className="mt-2 whitespace-pre-wrap text-sm">{current.dataSchema || '未配置字段说明，请结合操作预期人工核对。'}</p></div></div><div className="flex flex-wrap items-center gap-2"><Button data-testid="walk-capture" disabled={busy || captureState === 'unconfirmed' || run.status !== 'RUNNING'} onClick={() => void act('capture')}><RefreshCw className="size-4"/>{busy ? '处理中…' : captured ? '重新采集' : '采集本项日志'}</Button><span className="text-xs text-muted-foreground">先在手机执行操作，再采集。每次替换当前结果，仅取本测试点开始后的命中日志；历史采集尝试保留。</span></div><div className="rounded-lg border p-3 space-y-2"><div className="flex flex-wrap justify-between gap-2 text-xs text-muted-foreground"><span>本项设备时间窗口：{walkTime(run.captureStartedAt)} → {captureState ? '本次结果待确认' : run.captureEndedAt ? walkTime(run.captureEndedAt) : '尚未采集'}</span><span>已采集 {attempts.length} 次</span></div>{!captureState && attempts.at(-1)?.warning && <p role="alert" className="text-sm text-amber-500">{attempts.at(-1)?.warning}</p>}{captured ? <><p className="text-xs text-muted-foreground">命中 {attempts.at(-1)?.hitCount ?? 0} 行。命中日志与字段提示仅供核对，最终由你确认游戏实际表现。</p><div className="max-h-[360px] overflow-auto"><LogViewer text={(run.pendingLog ?? '').split('\n').filter(line => line.includes(current.keyword || current.stateName)).join('\n')} emptyText="未命中当前测试点关键字，请核对操作时机及关键字" stateName={current.stateName} highlight={current.keyword} fields={fields}/></div>{current.dataSchema && <SchemaCompare schema={current.dataSchema} text={(run.pendingLog ?? '').split('\n').filter((line) => line.includes(current.keyword || current.stateName)).join('\n')}/>} {!!fieldChecks.length && <div className="space-y-1 border-t pt-2"><p className="text-xs font-medium">字段值辅助核对（只识别 path=value，不自动判定）</p>{fieldChecks.map((item) => <div key={item.path} className="text-xs break-all"><Badge variant={item.status === 'MATCH' ? 'outline' : 'secondary'}>{item.status === 'MATCH' ? '值相符' : item.status === 'MISMATCH' ? '值不符' : '待人工核对'}</Badge> <code>{item.path} = {item.expected}</code> · 实际 {item.actual}{item.hint && <span className="text-muted-foreground"> · {item.hint}</span>}</div>)}</div>}</> : <p className="py-4 text-sm text-muted-foreground">{captureState === 'collecting' ? '正在重新读取本项日志，之前的过滤结果已从当前视图移除…' : captureState === 'unconfirmed' ? '本次采集结果尚未确认，正在读取服务器状态；暂不展示上一份证据。' : captureState === 'failed' ? '本次未取得新的采集记录，请重新采集。之前的尝试仍保留在历史中，不作为本次结果。' : '尚未采集。完成本项操作后点击“采集本项日志”，采集不会自动进入下一项。'}</p>}</div><label className="block space-y-1 text-sm">本项判定备注<textarea aria-label="本项判定备注" className={textarea} placeholder="失败原因、实际表现；跳过时请说明不适用或暂不可测的原因" maxLength={4000} value={note} onChange={(e) => changeNote(e.target.value)}/></label><div className="flex flex-wrap gap-2"><Button data-testid="walk-pass" disabled={busy || run.status !== 'RUNNING' || !captured || !!attempts.at(-1)?.warning} title={attempts.at(-1)?.warning ? '采集证据不完整，请重新操作并采集后再判通过' : undefined} onClick={() => void act('judge', 'PASS')}><Check className="size-4"/>通过并下一项</Button><Button data-testid="walk-fail" variant="destructive" disabled={busy || run.status !== 'RUNNING' || !captured} onClick={() => void act('judge', 'FAIL')}><X className="size-4"/>失败并下一项</Button><Button data-testid="walk-skip" variant="outline" disabled={busy || run.status !== 'RUNNING'} onClick={() => { if (!note.trim()) { toast.error('跳过前请填写原因，区分不适用与暂时无法测试'); return } void act('skip') }}><SkipForward className="size-4"/>跳过本项</Button></div></CardContent></Card>}
      {!!run.results.length && <Card><CardHeader><CardTitle className="text-base">本轮已判定结果</CardTitle></CardHeader><CardContent><div className="divide-y">{run.results.map((result, index) => <div key={`${result.pointId}-${index}`} className="flex flex-wrap items-start gap-2 py-2 text-sm"><Badge variant={result.result === 'FAIL' ? 'destructive' : 'outline'}>{statName(result.result)}</Badge><span>{result.point ? pointName(result.point) : `测试点 #${result.pointId}`}</span>{result.point && <span className="text-xs text-muted-foreground">{walkDirection(result.point.direction)}</span>}{result.note && <span className="whitespace-pre-wrap text-muted-foreground">{result.note}</span>}</div>)}</div>{!isActive(run) && <div className="mt-3 flex flex-wrap gap-2"><Button variant="outline" onClick={() => reuse(run, true)}>仅失败 / 未完成项重测</Button><Button variant="outline" onClick={() => reuse(run, false)}>套用全部选点</Button></div>}</CardContent></Card>}
    </>}
    <WalkthroughPoints open={manageOpen} onOpenChange={setManageOpen} onChanged={() => void loadPoints()}/>
    <Dialog open={historyOpen} onOpenChange={setHistoryOpen}><DialogContent className="sm:max-w-2xl max-h-[88vh] flex flex-col"><DialogHeader><DialogTitle>测试记录</DialogTitle></DialogHeader><p className="text-xs text-muted-foreground">统一走查与旧版两方向记录分开保留。活动记录可接回，重测创建新记录。</p><Button size="sm" variant="outline" className="self-start" disabled={historyBusy} onClick={() => void loadHistory()}>刷新记录</Button>{historyError && <p role="alert" className="text-sm text-destructive">{historyError}</p>}<div className="min-h-0 overflow-auto space-y-4"><section><h3 className="font-semibold text-sm mb-2">统一走查</h3>{historyBusy && <p className="text-sm">加载中…</p>}{runs.map((item) => <div data-testid={`walk-run-${item.id}`} key={item.id} className="border-b py-3 space-y-2"><div className="flex flex-wrap items-center gap-2 text-sm"><strong>#{item.id} {item.gameName || '未命名游戏'}</strong><Badge variant="outline">{walkStatus(item.status)}</Badge><span>{item.done}/{item.total}</span></div><p className="text-xs text-muted-foreground">{walkTime(item.startTime)}{item.parentRunId ? ` · 重测自 #${item.parentRunId}` : ''}</p><div className="flex flex-wrap gap-2"><Button size="sm" variant="outline" onClick={() => void showHistory(item.id)}>查看结果</Button>{isActive(item) && <Button size="sm" disabled={busy || (isActive(run) && run?.id !== item.id)} onClick={() => void connect(item.id)}>接回走查</Button>}<Button size="sm" variant="ghost" asChild><a target="_blank" rel="noreferrer" href={walkthroughApi.report(item.id)}>报告</a></Button><Button size="sm" variant="ghost" asChild><a href={walkthroughApi.export(item.id)}>CSV</a></Button></div></div>)}{!historyBusy && !runs.length && <p className="text-sm text-muted-foreground">暂无统一走查记录。</p>}</section>
      {historyDetailBusy && <p>读取结果中…</p>}{historyRun && <section className="border rounded-lg p-3 space-y-3"><h3 className="font-semibold text-sm">#{historyRun.id} · {historyRun.gameName} · {walkStatus(historyRun.status)}</h3><p className="text-xs text-muted-foreground">{historyRun.appVersion || '版本未填'} / {historyRun.environment || '环境未填'} · {walkTime(historyRun.startTime)} — {walkTime(historyRun.endTime)}</p>{historyRun.note && <p className="text-sm whitespace-pre-wrap">本轮备注：{historyRun.note}</p>}{historyRun.results.map((item, index) => <details key={`${item.pointId}-${index}`} className="border rounded p-2"><summary className="cursor-pointer text-sm">{statName(item.result)} · {item.point ? pointName(item.point) : `#${item.pointId}`} {item.point && <span className="text-muted-foreground">{walkDirection(item.point.direction)}</span>}</summary><p className="whitespace-pre-wrap mt-2 text-sm">{item.note || '无备注'}</p><div className="mt-2 max-h-64 overflow-auto"><LogViewer text={item.log || '无采集日志'}/></div></details>)}<p className="text-xs text-muted-foreground">已判定 {historyRun.done}/{historyRun.total}；未完成项保留为未执行。</p><div className="flex flex-wrap gap-2"><Button size="sm" variant="outline" disabled={lock} onClick={() => reuse(historyRun, true)}>仅失败 / 未完成项重测</Button><Button size="sm" variant="outline" disabled={lock} onClick={() => reuse(historyRun, false)}>套用全部选点</Button></div></section>}
      <details><summary className="cursor-pointer text-sm font-semibold">旧版 APP→MG / MG→APP 历史记录（{oldRuns.length}）</summary><div className="mt-2 space-y-2">{oldRuns.map((item) => <div key={item.id} className="border-b py-2 flex flex-wrap gap-2 items-center text-sm"><span>#{item.id} · {walkDirection(item.direction)} · {walkTime(item.startTime)}</span><Button size="sm" variant="outline" onClick={() => void showHistory(item.id, true)}>查看</Button><Button size="sm" variant="ghost" asChild><a href={reportUrl(item.id)} target="_blank" rel="noreferrer">报告</a></Button><Button size="sm" variant="ghost" asChild><a href={exportUrl(item.id)}>CSV</a></Button></div>)}</div></details>{legacy && <section className="rounded-lg border p-3 space-y-2"><h3 className="text-sm font-semibold">旧版 #{legacy.run.id} · {walkDirection(legacy.run.direction)}</h3>{legacy.results.map((item) => <details className="border-b py-2" key={item.id}><summary className="text-sm cursor-pointer">{statName(item.result)} · {item.pointName || item.stateName}</summary><p className="text-sm whitespace-pre-wrap">{item.note}</p><LogViewer text={item.logSnippet || '无日志'}/></details>)}</section>}
    </div></DialogContent></Dialog>
  </div>
}
