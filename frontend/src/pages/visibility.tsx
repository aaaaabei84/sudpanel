import { VisibilityGamePicker,emptyScene } from '@/components/visibility-game'
import { PerfInterfaceManager } from '@/components/perf/perf-interface-manager'
import { visibilityInterfaces, visibilityInterfaceRoles } from '@/lib/visibility-interfaces'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Check, ExternalLink, ImageIcon, Play, RefreshCw, RotateCcw, Square, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { NativeSelect } from '@/components/ui/native-select'
import { confirmAction } from '@/lib/confirm-action'
import { useDevices } from '@/lib/device-context'
import { RequestError } from '@/lib/diagnostics'
import {
  visibilityApi, visibilityNeedsRestore, visibilityRunning, visibilityStatus, visibilityTime, visibilityVerdict,
  type VisibilityCaseResult, type VisibilityEvidence, type VisibilityOptions, type VisibilityRun, type VisibilityVerdict,
} from '@/lib/visibility-api'

const CURRENT_KEY = 'sudpanel.visibility.current.v1'
const UNCERTAIN_KEY = 'sudpanel.visibility.start-unconfirmed.v1'
type UnknownStart = { knownIds: string[]; requestedAt: string }
type UnknownAction = { id: string; revision: number; kind: 'stop' | 'restore' | 'review' }
type Preview = { file: string; title: string; runId: string }
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f-]{36}$/i.test(value)
function storedRun() { try { const id = localStorage.getItem(CURRENT_KEY); return uuid(id) ? id : null } catch { return null } }
function storeRun(id: string | null) { try { if (id) localStorage.setItem(CURRENT_KEY, id); else localStorage.removeItem(CURRENT_KEY) } catch { /* History remains authoritative. */ } }
function unknownStart(): UnknownStart | null {
  try {
    const item = JSON.parse(localStorage.getItem(UNCERTAIN_KEY) ?? 'null') as UnknownStart | null
    return item && Array.isArray(item.knownIds) && item.knownIds.every(uuid) && typeof item.requestedAt === 'string' ? item : null
  } catch { return null }
}
function storeUnknown(item: UnknownStart | null) { try { if (item) localStorage.setItem(UNCERTAIN_KEY, JSON.stringify(item)); else localStorage.removeItem(UNCERTAIN_KEY) } catch { /* The visible lock still protects this session. */ } }
const rejected = (error: unknown) => error instanceof RequestError && typeof error.status === 'number' && error.status >= 400 && error.status < 500 && error.status !== 408
const sceneLabel = (scene: string) => ({ LOBBY: '游戏大厅 · 未加入', JOINED: '游戏大厅 · 已加入', READY: '游戏大厅 · 已准备', SETTINGS: '游戏大厅 · 设置菜单', NON_HOST:'已准备 · 另一名真人为队长', SETTLED:'批量加入后10秒清理，再等5秒截图', CAPTAIN:'大厅 · 本机先入座并成为队长', KICK:'大厅 · 本机为队长且另有玩家', PLAYING:'对局中 · 加入玩家并开局', PLAYING_SETTINGS:'对局中 · 设置菜单', RUNAWAY:'对局中 · 指定AI逃跑后' }[scene] ?? scene)
const externalScene = (scene:string) => ['NON_HOST','SETTLED','CAPTAIN','KICK','PLAYING','PLAYING_SETTINGS','RUNAWAY'].includes(scene)
const restored = (run: VisibilityRun) => run.restoration === 'RESTORED' || run.restoration === 'NOT_NEEDED'

export function VisibilityPage({ active = true }: { active?: boolean }) {
  const { selected: device } = useDevices()
  const [options, setOptions] = useState<VisibilityOptions | null>(null)
  const [optionsError, setOptionsError] = useState('')
  const [gameId,setGameId]=useState<number|null>(null)
  const [interfaceBusy,setInterfaceBusy]=useState(false),[interfaceReady,setInterfaceReady]=useState(false)
  const [gameSaving,setGameSaving]=useState(false),[confirmed,setConfirmed]=useState(false)
  const [selectedCases, setSelectedCases] = useState<string[]>([])
  const [runs, setRuns] = useState<VisibilityRun[]>([])
  const [historyReady, setHistoryReady] = useState(false)
  const [readError, setReadError] = useState('')
  const [actionError, setActionError] = useState('')
  const [runId, setRunId] = useState<string | null>(storedRun)
  const [run, setRun] = useState<VisibilityRun | null>(null)
  const [busy, setBusy] = useState(false)
  const [uncertain, setUncertain] = useState<UnknownStart | null>(unknownStart)
  const [pendingAction, setPendingAction] = useState<UnknownAction | null>(null)
  const [epoch, setEpoch] = useState(0)
  const [preview, setPreview] = useState<Preview | null>(null)
  const mounted = useRef(true)
  const idRef = useRef(runId)
  const runRef = useRef<VisibilityRun | null>(null)
  const runsRef = useRef<VisibilityRun[]>([])
  const uncertainRef = useRef(uncertain)
  const pendingRef = useRef<UnknownAction | null>(null)
  const owner = useRef<symbol | null>(null)
  const generation = useRef(0)
  const optionsLoaded = useRef(false)
  const initialSelection = useRef(false)

  const clearUnknown = useCallback(() => { uncertainRef.current = null; setUncertain(null); storeUnknown(null) }, [])
  const mergeRun = useCallback((next: VisibilityRun) => {
    const previous = runsRef.current.find((item) => item.id === next.id)
    if (previous && previous.revision > next.revision) return
    const list = [next, ...runsRef.current.filter((item) => item.id !== next.id)].sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    runsRef.current = list; setRuns(list)
  }, [])
  const apply = useCallback((next: VisibilityRun) => {
    if (!mounted.current) return
    mergeRun(next)
    if (idRef.current !== next.id || (runRef.current?.id === next.id && runRef.current.revision > next.revision)) return
    runRef.current = next; setRun(next)
    const pending = pendingRef.current
    if (pending?.id === next.id && next.revision > pending.revision) {
      pendingRef.current = null; setPendingAction(null)
    }
  }, [mergeRun])
  const selectRun = useCallback((id: string | null) => {
    // 列表已带完整证据：直接切换缓存，不能先清空详情令页面高度坍缩。
    const cached = runsRef.current.find(item => item.id === id) ?? null
    idRef.current = id; setRunId(id); runRef.current = cached; setRun(cached); storeRun(id); setPreview(null)
  }, [])

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; ++generation.current } }, [])
  useEffect(() => {
    if (!active) { setPreview(null); return }
    const currentGeneration = ++generation.current
    const controller = new AbortController()
    let timer: number | undefined
    let stopped = false
    let inFlight = false
    const valid = () => !stopped && mounted.current && currentGeneration === generation.current
    const poll = async () => {
      if (!valid() || inFlight) return
      if (document.visibilityState === 'hidden' || owner.current) { timer = window.setTimeout(poll, 1000); return }
      inFlight = true
      try {
        if (!optionsLoaded.current) {
          try {
            const nextOptions = await visibilityApi.options(controller.signal)
            if (!valid()) return
            setOptions(nextOptions); setOptionsError(''); optionsLoaded.current = true
            setGameId(old=>old??nextOptions.games?.find(game=>game.name===nextOptions.entryText)?.id??null)
            const allowed = new Set(nextOptions.cases.map((item) => item.id))
            const firstSelection = !initialSelection.current
            setSelectedCases((old) => firstSelection ? nextOptions.cases.filter(c=>['join','ready','start','setting','help'].includes(c.id)).map(c=>c.id) : old.filter((id) => allowed.has(id)))
            initialSelection.current = true
          } catch (error) { if (valid()) setOptionsError(`配置读取失败：${(error as Error).message}`) }
        }
        const list = await visibilityApi.runs(controller.signal)
        if (!valid()) return
        const merged = list.map((item) => {
          const previous = runsRef.current.find((old) => old.id === item.id)
          return previous && previous.revision > item.revision ? previous : item
        })
        runsRef.current = merged; setRuns(merged); setHistoryReady(true); setReadError('')
        const unconfirmed = uncertainRef.current
        if (unconfirmed) {
          const candidates = merged.filter((item) => !unconfirmed.knownIds.includes(item.id))
          if (candidates.length === 1) { selectRun(candidates[0].id); clearUnknown(); setActionError('已找到新运行并接回状态，没有重复发送开始请求。') }
        }
        if (!idRef.current || !merged.some((item) => item.id === idRef.current)) {
          selectRun(merged.find(visibilityRunning)?.id ?? merged[0]?.id ?? null)
        }
        const id = idRef.current
        if (id) {
          const detail = await visibilityApi.run(id, controller.signal)
          if (!valid() || idRef.current !== id) return
          apply(detail)
        }
      } catch (error) { if (valid()) setReadError(`运行状态读取失败：${(error as Error).message}。后台任务不会因此停止。`) }
      finally {
        inFlight = false
        if (valid()) timer = window.setTimeout(poll, 1000)
      }
    }
    void poll()
    const visible = () => { if (document.visibilityState === 'visible' && !inFlight) { window.clearTimeout(timer); void poll() } }
    document.addEventListener('visibilitychange', visible)
    return () => { stopped = true; ++generation.current; controller.abort(); window.clearTimeout(timer); document.removeEventListener('visibilitychange', visible) }
  }, [active, epoch, apply, clearUnknown, selectRun])

  const refresh = () => { if (owner.current) return; optionsLoaded.current = false; ++generation.current; setEpoch((value) => value + 1) }
  const activeRun = runs.find(visibilityRunning)
  const needsRestore = runs.find(visibilityNeedsRestore)
  const locked = busy || !!pendingAction || !!uncertain || !!activeRun || !!needsRestore || !historyReady || !!readError
  const external=!!options?.cases.some(c=>selectedCases.includes(c.id)&&externalScene(c.scene))
  const chosenGame=options?.games?.find(game=>game.id===gameId)
  const gameReady=!!chosenGame?.mgid && !!chosenGame.roomId && (!selectedCases.includes('cancelReady') || !!chosenGame.peerUid)
  const roomPending=runs.find(r=>['PENDING','FAILED'].includes(r.sceneCleanup??'') && !visibilityRunning(r))
  const start = async () => {
    if (owner.current || locked || gameSaving || interfaceBusy || !options?.profileReady || !device || !selectedCases.length || external && (!interfaceReady || !gameReady || !confirmed)) return
    const token = Symbol(); owner.current = token; setBusy(true); setActionError(''); ++generation.current
    const attempt = { knownIds: runsRef.current.map((item) => item.id), requestedAt: new Date().toISOString() }
    // Save before sending: a page reload after a timeout must not silently unlock a duplicate start.
    uncertainRef.current = attempt; setUncertain(attempt); storeUnknown(attempt)
    try {
      const next = await visibilityApi.start(device,[...selectedCases],gameId,external?{...emptyScene,confirmed}:null)
      if (!mounted.current) return
      selectRun(next.id); apply(next); clearUnknown()
    } catch (error) {
      if (!mounted.current) return
      if (rejected(error)) clearUnknown()
      setActionError(`${(error as Error).message}${rejected(error) ? '' : '。开始结果未确认，正在查询运行记录，不会自动重发。'}`)
    } finally {
      if (owner.current === token) { owner.current = null; setBusy(false) }
      if (mounted.current) setEpoch((value) => value + 1)
    }
  }
  const operate = async (kind: 'stop' | 'restore') => {
    const before = runRef.current
    if (!before || owner.current || pendingRef.current || (kind === 'restore' && !visibilityNeedsRestore(before))) return
    const token = Symbol(); owner.current = token; setBusy(true); setActionError(''); ++generation.current
    try {
      const next = await visibilityApi[kind](before.id)
      if (mounted.current) apply(next)
    } catch (error) {
      if (!mounted.current) return
      if (!rejected(error)) { const item = { id: before.id, revision: before.revision, kind }; pendingRef.current = item; setPendingAction(item) }
      setActionError(`${kind === 'stop' ? '停止' : '恢复'}结果未确认：${(error as Error).message}。先读取真实状态，不自动重发操作。`)
    } finally {
      if (owner.current === token) { owner.current = null; setBusy(false) }
      if (mounted.current) setEpoch((value) => value + 1)
    }
  }
  const review = async (caseId: string, verdict: VisibilityVerdict, note: string) => {
    const before = runRef.current
    if (!before || owner.current || pendingRef.current || visibilityRunning(before) || !restored(before)) return false
    const token = Symbol(); owner.current = token; setBusy(true); setActionError(''); ++generation.current
    try {
      const next = await visibilityApi.review(before.id, caseId, verdict, note, before.revision)
      if (!mounted.current) return false
      apply(next); toast.success('人工判定已保存'); return true
    } catch (error) {
      if (mounted.current) {
        if (!rejected(error)) { const item: UnknownAction = { id: before.id, revision: before.revision, kind: 'review' }; pendingRef.current = item; setPendingAction(item) }
        setActionError(`判定保存未确认：${(error as Error).message}。输入已保留，正在读取最新记录。`)
      }
      return false
    } finally {
      if (owner.current === token) { owner.current = null; setBusy(false) }
      if (mounted.current) setEpoch((value) => value + 1)
    }
  }
  const deleteRecord = async () => {
    const before = runRef.current
    if (!before || owner.current || pendingRef.current || uncertainRef.current || activeRun || visibilityRunning(before) || !restored(before) || ['PENDING','FAILED'].includes(before.sceneCleanup ?? '')) return
    if (!await confirmAction(`删除 ${visibilityTime(before.startedAt)} 的「${before.gameName}」测试记录？\n该记录的截图、配置日志和人工判定会一起删除，不能撤销。`)) return
    if (owner.current || idRef.current !== before.id) return
    const token = Symbol(); owner.current = token; setBusy(true); setActionError(''); ++generation.current
    try {
      const result = await visibilityApi.remove(before.id, before.revision)
      if (!mounted.current) return
      const index = runsRef.current.findIndex(item => item.id === before.id)
      const remaining = runsRef.current.filter(item => item.id !== before.id)
      runsRef.current = remaining; setRuns(remaining)
      selectRun(remaining[Math.min(Math.max(index, 0), remaining.length - 1)]?.id ?? null)
      if (result.cleanupPending) toast.warning('记录已删除，部分文件清理失败，已隔离保留。')
      else toast.success('记录及相关截图、日志已删除')
    } catch (error) {
      if (mounted.current) setActionError(`删除未完成或结果未确认：${(error as Error).message}。正在重新读取记录列表，不会自动重复删除。`)
    } finally {
      if (owner.current === token) { owner.current = null; setBusy(false) }
      if (mounted.current) setEpoch(value => value + 1)
    }
  }
  const chooseHistory = (id: string) => {
    if (owner.current || pendingRef.current) return
    ++generation.current; selectRun(id || null); setEpoch((value) => value + 1)
  }
  const releaseUnknown = async () => {
    if (owner.current || readError || !historyReady || activeRun) return
    if (await confirmAction('确认已检查运行记录、没有创建本次任务？只解除“开始未确认”的等待，不会发送开始请求。')) {
      clearUnknown(); setActionError('已解除等待。需要执行时，请重新点击开始。')
    }
  }
  const releasePending = async () => {
    const pending = pendingRef.current
    if (!pending || owner.current || readError || !run || run.id !== pending.id) return
    if (await confirmAction('确认已核对当前运行状态？只解除界面等待，不重发停止、恢复或保存请求。若后台仍在执行，继续等待其收尾。')) {
      pendingRef.current = null; setPendingAction(null)
      setActionError('已解除操作等待，请按当前记录确认结果。尚未保存的输入仍保留。')
    }
  }
  const reviewLocked = busy || !!pendingAction || !!uncertain || !!activeRun || !!needsRestore || !!readError || !run || visibilityRunning(run) || !restored(run)

  return <div className="space-y-5" data-testid="visibility-page">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div><h1 className="text-2xl font-semibold tracking-tight">UI显隐</h1><p className="mt-1 text-sm text-muted-foreground">自动切换配置、采集日志和对照截图，画面是否正确由你判定。</p></div>
      <Button variant="outline" disabled={busy} onClick={refresh}><RefreshCw className="size-4"/>刷新状态</Button>
    </div>
    {(optionsError || readError || actionError) && <div role="alert" className="space-y-1 rounded-lg border border-amber-500/40 p-3 text-sm">
      {optionsError && <p>{optionsError}</p>}{readError && <p>{readError}</p>}{actionError && <p>{actionError}</p>}
    </div>}
    {uncertain && <div role="status" className="rounded-lg border border-amber-500/40 p-3 space-y-2 text-sm"><p>开始请求尚未确认，正在通过运行记录查找。确认前不能再次开始。</p><p className="text-xs text-muted-foreground">请求时间：{visibilityTime(uncertain.requestedAt)}</p><Button size="sm" variant="outline" disabled={busy || !!readError || !historyReady || !!activeRun} onClick={() => void releaseUnknown()}>确认未创建并解除等待</Button></div>}
    {pendingAction && <div role="status" className="space-y-2 text-sm text-amber-500"><p>正在核对操作后的真实状态，暂时锁定控制和判定，避免重复提交。</p><Button size="sm" variant="outline" disabled={busy || !!readError || !run || run.id !== pendingAction.id} onClick={() => void releasePending()}>核对当前记录并解除等待</Button></div>}

      {options&&<VisibilityGamePicker device={device} options={options} selected={gameId} choose={id=>{setGameId(id);setConfirmed(false)}} locked={locked} saved={()=>{setConfirmed(false);refresh()}} onBusy={setGameSaving}/>}

    <PerfInterfaceManager api={visibilityInterfaces} roles={visibilityInterfaceRoles} optionalRoles={selectedCases.includes('runaway')?[]:['caseRunaway']} moduleName="UI显隐" ariaPrefix="显隐" testId="visibility-interface-manager" active={active} locked={locked||gameSaving} onCases={()=>{}} onSelectionSaved={()=>setConfirmed(false)} onBusy={setInterfaceBusy} onReady={setInterfaceReady}/>

    <Card><CardHeader><CardTitle className="text-base">本轮测试</CardTitle></CardHeader><CardContent className="space-y-4">
      <div className="space-y-1"><p className="font-medium">{options?.gameName || '正在读取游戏配置…'}</p><p className="text-sm text-muted-foreground">{options?.notice || '首次先使用已配置游戏和当前设备布局跑通。'}</p></div>
      {!options?.profileReady && options && <p role="status" className="text-sm text-amber-500">执行配置尚未就绪，暂不能开始。</p>}
      <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
        {options?.cases.map((item) => <label key={item.id} className="flex items-start gap-3 rounded-lg border px-3 py-3 text-sm">
          <Checkbox checked={selectedCases.includes(item.id)} disabled={locked} onCheckedChange={(checked) => {
            setSelectedCases((old) => checked === true ? [...new Set([...old, item.id])] : old.filter((id) => id !== item.id))
            setConfirmed(false)
          }}/>
          <span className="min-w-0"><span className="font-medium">{item.name}</span><span className="mt-1 block text-xs text-muted-foreground">{sceneLabel(item.scene)}</span></span>
        </label>)}
      </div>
      {external&&<label className="flex items-center gap-2 text-sm"><Checkbox checked={confirmed} disabled={locked||gameSaving||interfaceBusy||!interfaceReady||!gameReady} onCheckedChange={value=>setConfirmed(value===true)}/>已核对当前游戏、房间和所选接口环境</label>}
      {external&&!gameReady&&<p role="status" className="text-sm text-muted-foreground">请点击游戏标签，填写本游戏的 mgid、房间及需要的配合账号。</p>}
      {roomPending&&<div role="alert">上次接口房间尚待收尾，请先核对专用房间当前状态。<Button size="sm" variant="outline" disabled={busy||!!activeRun} onClick={async()=>{try{await visibilityApi.roomChecked(roomPending.id,roomPending.revision);refresh()}catch(e){setActionError(String(e))}}}>已人工确认房间收尾</Button></div>}
      <p className="text-sm text-muted-foreground">开始前让手机停在 App 游戏列表，执行期间不要手动操作。每次进游戏会先隐藏右侧黄色调试栏，再保留整屏截图；结束后恢复原配置。</p>
      <div className="flex flex-wrap items-center gap-3"><Button data-testid="visibility-start" disabled={!!roomPending || external && (!interfaceReady || !gameReady || !confirmed) || locked || gameSaving || interfaceBusy || !options?.profileReady || !device || !selectedCases.length} onClick={() => void start()}><Play className="size-4"/>开始采集 · {selectedCases.length} 组</Button><span className="text-xs text-muted-foreground">{!device ? '请先在侧栏选择在线设备' : activeRun ? '已有运行，等待结束并恢复原配置后可开始下一轮' : needsRestore ? '存在未恢复的运行，请先恢复原配置' : !historyReady ? '正在确认运行状态…' : '每组对比正常显示与隐藏两轮'}</span></div>
    </CardContent></Card>

    <Card><CardContent className="p-4 space-y-3"><div className="flex flex-wrap items-center gap-3"><label className="text-sm font-medium" htmlFor="visibility-history">运行记录</label><NativeSelect id="visibility-history" className="min-w-56 max-w-full rounded-md border p-2 text-sm" value={runId ?? ''} disabled={busy || !!pendingAction} onChange={(event) => chooseHistory(event.target.value)}><option value="">{historyReady ? '暂无运行记录' : '正在读取…'}</option>{runs.map((item) => <option key={item.id} value={item.id}>{visibilityTime(item.startedAt)} · {item.gameName} · {visibilityStatus(item.status)}</option>)}</NativeSelect><Button size="sm" variant="destructive" disabled={busy || !!pendingAction || !!uncertain || !!activeRun || !!readError || !run || visibilityRunning(run) || !restored(run) || ['PENDING','FAILED'].includes(run.sceneCleanup ?? '')} onClick={() => void deleteRecord()} title="运行中、原配置待恢复或房间待收尾的记录不能删除"><Trash2 className="size-3"/>删除记录</Button>{activeRun && activeRun.id !== runId && <Button variant="outline" size="sm" onClick={() => chooseHistory(activeRun.id)}>查看正在执行的运行</Button>}{needsRestore && needsRestore.id !== runId && <Button variant="outline" size="sm" onClick={() => chooseHistory(needsRestore.id)}>查看待恢复运行</Button>}</div><p className="text-xs text-muted-foreground">采集完成只代表取证结束，配置核对结果与人工 UI 判定分别保留。</p></CardContent></Card>

    {runId && !run && <p role="status" className="text-sm text-muted-foreground">正在读取这条运行的完整证据…</p>}
    {run && <>
      <Card><CardContent className="p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3"><div className="flex flex-wrap items-center gap-2"><Badge variant={run.status === 'FAILED' || run.status === 'RESTORE_FAILED' ? 'destructive' : 'outline'}>{visibilityStatus(run.status)}</Badge><strong>{run.gameName}</strong><span className="text-xs text-muted-foreground">{run.id.slice(0, 8)}</span></div><div className="flex flex-wrap gap-2">{visibilityRunning(run) && <Button variant="outline" disabled={busy || !!pendingAction || run.status === 'STOPPING'} onClick={() => void operate('stop')}><Square className="size-4"/>停止并恢复</Button>}{visibilityNeedsRestore(run) && <Button variant="outline" disabled={busy || !!pendingAction || !!activeRun} onClick={() => void operate('restore')}><RotateCcw className="size-4"/>恢复原配置</Button>}</div></div>
        <p role="status" className="text-sm">当前阶段：{run.stage || '等待开始'}</p>
        {run.stopAt&&<p className="text-xs text-muted-foreground">本轮停止采集时间：{visibilityTime(run.stopAt)}，到时先停止后续步骤并恢复原配置。</p>}
        <p className="text-xs text-muted-foreground">开始：{visibilityTime(run.startedAt)}{run.endedAt ? ` · 结束：${visibilityTime(run.endedAt)}` : ''}</p>
        <p className={`text-sm ${run.restoration === 'FAILED' ? 'font-semibold text-destructive' : run.restoration === 'PENDING' ? 'text-amber-500' : 'text-muted-foreground'}`}>原配置：{{ PENDING: '尚未恢复', RESTORED: '已恢复', FAILED: '恢复失败，停止后续执行', NOT_NEEDED: '未改动，无需恢复' }[run.restoration]}</p>
        {(run.restoration === 'FAILED' || run.status === 'RESTORE_FAILED') && <div role="alert" className="rounded-lg border border-destructive/60 p-3 text-sm text-destructive">原配置恢复失败。请保持手机连接，点击“恢复原配置”处理；恢复完成前不开始新任务。</div>}
        {run.notice && <p className="whitespace-pre-wrap text-sm text-muted-foreground">{run.notice}</p>}
        {!!run.sceneApiSteps?.length && <details><summary>接口场景执行记录（{run.sceneApiSteps.length}）</summary><div className="space-y-2 text-xs">{run.sceneApiSteps.map((s,i)=><div key={i} className="rounded-md border p-2">
          <p>{visibilityTime(s.time)} · {s.phase} · {s.name} · HTTP {s.httpStatus??'未知'} · 业务码 {s.code??'未知'} · {s.verdict}</p>
          {s.elapsedMs!=null&&<p>请求耗时 {s.elapsedMs} ms{s.timeoutMs!=null&&<> · 超时设置 {s.timeoutMs} ms</>}</p>}
          {s.reason&&<p className="break-words">原因 · {s.reason}</p>}
          {s.error&&s.error!==s.reason&&<p className="break-words font-mono">异常 · {s.error}</p>}
          {s.attempt!=null&&<p>连接尝试 {s.attempt}{s.retryPlanned?' · 握手阶段中断，业务请求尚未发送，将重新连接一次':''}</p>}
        </div>)}</div></details>}
        <div className="flex flex-wrap gap-3 text-xs text-muted-foreground"><span>采集完成 {run.results.filter((item) => item.status === 'CAPTURED').length} / {run.selectedCases.length} 组</span><span>人工通过 {run.results.filter((item) => item.verdict === 'PASS').length}</span><span>人工失败 {run.results.filter((item) => item.verdict === 'FAIL').length}</span><span>待判定 / 无法判断 {run.results.filter((item) => item.verdict === 'PENDING' || item.verdict === 'UNKNOWN').length}</span></div>
      </CardContent></Card>
      {run.results.map((item) => <CaseCard key={`${run.id}-${item.id}`} runId={run.id} item={item} locked={reviewLocked} onReview={review} onPreview={setPreview}/>)}
    </>}

    <Dialog open={active && !!preview} onOpenChange={(open) => { if (!open) setPreview(null) }}><DialogContent className="sm:max-w-5xl max-h-[92vh] flex flex-col"><DialogHeader><DialogTitle>{preview?.title || '截图'}</DialogTitle></DialogHeader>{preview && <div className="min-h-0 overflow-auto"><img src={visibilityApi.file(preview.runId, preview.file)} alt={preview.title} className="mx-auto max-h-[75vh] max-w-full object-contain"/><Button className="mt-3" variant="outline" size="sm" asChild><a href={visibilityApi.file(preview.runId, preview.file)} target="_blank" rel="noreferrer"><ExternalLink className="size-3"/>打开原图</a></Button></div>}</DialogContent></Dialog>
  </div>
}

function CaseCard({ runId, item, locked, onReview, onPreview }: { runId: string; item: VisibilityCaseResult; locked: boolean; onReview: (caseId: string, verdict: VisibilityVerdict, note: string) => Promise<boolean>; onPreview: (preview: Preview) => void }) {
  const [verdict, setVerdict] = useState<VisibilityVerdict>(item.verdict)
  const [note, setNote] = useState(item.note ?? '')
  const [dirty, setDirty] = useState(false)
  const [baselineReady, setBaselineReady] = useState(false)
  const [hiddenReady, setHiddenReady] = useState(false)
  useEffect(() => { if (!dirty) { setVerdict(item.verdict); setNote(item.note ?? '') } }, [item.verdict, item.note, dirty])
  const canPass = !!item.baseline?.screenshot && !!item.hidden?.screenshot && baselineReady && hiddenReady
  const save = async () => { if (!locked && (verdict !== 'PASS' || canPass) && await onReview(item.id, verdict, note)) setDirty(false) }
  return <Card data-testid={`visibility-case-${item.id}`}>
    <CardHeader><CardTitle className="flex flex-wrap items-center justify-between gap-2 text-base"><span>{item.name}</span><div className="flex flex-wrap gap-2"><Badge variant={item.status === 'FAILED' ? 'destructive' : 'outline'}>{{ PENDING: '待采集', COLLECTING: '采集中', CAPTURED: '证据已采集', FAILED: '采集失败' }[item.status]}</Badge><Badge variant={item.verdict === 'FAIL' ? 'destructive' : 'outline'}>{visibilityVerdict(item.verdict)}</Badge></div></CardTitle></CardHeader>
    <CardContent className="space-y-4">
      <p className="text-sm text-muted-foreground">{sceneLabel(item.scene)}</p>
      {item.error && <p role="alert" className="whitespace-pre-wrap text-sm text-destructive">{item.error}</p>}
      <div className="grid gap-4 lg:grid-cols-2"><EvidenceView runId={runId} evidence={item.baseline} label="正常显示" caseName={item.name} fields={item.fields} onPreview={onPreview} onReady={setBaselineReady}/><EvidenceView runId={runId} evidence={item.hidden} label="配置隐藏" caseName={item.name} fields={item.fields} onPreview={onPreview} onReady={setHiddenReady}/></div>
      <div className="border-t pt-3 space-y-3"><div className="flex flex-wrap items-center gap-3"><label className="text-sm font-medium" htmlFor={`visibility-verdict-${item.id}`}>人工 UI 判定</label><NativeSelect id={`visibility-verdict-${item.id}`} value={verdict} disabled={locked} onChange={(event) => { setVerdict(event.target.value as VisibilityVerdict); setDirty(true) }} className="rounded-md border p-2 text-sm"><option value="PENDING">待人工判定</option><option value="PASS" disabled={!canPass}>通过</option><option value="FAIL">失败</option><option value="UNKNOWN">无法判断</option></NativeSelect>{dirty && <span className="text-xs text-amber-500">有未保存修改</span>}</div><label className="block space-y-1 text-sm"><span>判定备注</span><textarea value={note} disabled={locked} maxLength={4000} placeholder="记录实际显隐表现、异常或无法判断的原因" onChange={(event) => { setNote(event.target.value); setDirty(true) }} className="min-h-20 w-full rounded-md border bg-transparent px-3 py-2 text-sm"/></label><div className="flex flex-wrap items-center gap-3"><Button size="sm" disabled={locked || !dirty || (verdict === 'PASS' && !canPass)} onClick={() => void save()}><Check className="size-3"/>保存人工判定</Button><span className="text-xs text-muted-foreground">{locked ? '运行、恢复或状态核对完成后可判定。' : !canPass ? '两轮截图完整加载后才能记为通过。' : '请对照两张截图判断，平台不会自动将配置匹配记为 UI 通过。'}</span></div></div>
    </CardContent>
  </Card>
}

function EvidenceView({ runId, evidence, label, caseName, fields, onPreview, onReady }: { runId: string; evidence: VisibilityEvidence | null; label: string; caseName: string; fields: string[]; onPreview: (preview: Preview) => void; onReady: (ready: boolean) => void }) {
  const [failed, setFailed] = useState(false)
  const file = evidence?.screenshot
  useLayoutEffect(() => { setFailed(false); onReady(false) }, [file, onReady])
  return <section className="min-w-0 rounded-lg border p-3 space-y-3" aria-label={`${caseName} ${label}`}>
    <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="font-medium text-sm">{label}</h3>{evidence && <Badge variant={evidence.configStatus === 'MISMATCH' ? 'destructive' : 'outline'}>配置{evidence.configStatus === 'MATCH' ? '匹配' : '不匹配'}</Badge>}</div>
    {file ? <button type="button" className="block w-full overflow-hidden rounded-md border text-center" aria-label={`放大${caseName}的${label}截图`} onClick={() => onPreview({ runId, file, title: `${caseName} · ${label}` })}><img src={visibilityApi.file(runId, file)} alt={`${caseName} ${label}截图`} loading="lazy" className="mx-auto h-72 max-w-full object-contain" onLoad={(event) => { setFailed(false); onReady(event.currentTarget.naturalWidth > 0 && event.currentTarget.naturalHeight > 0) }} onError={() => { setFailed(true); onReady(false) }}/></button> : <div className="flex h-72 items-center justify-center gap-2 rounded-md border text-sm text-muted-foreground"><ImageIcon className="size-4"/>尚无截图</div>}
    {failed && <p role="alert" className="text-xs text-destructive">截图读取失败，请刷新状态后重试或打开原图查看。</p>}
    {evidence && <>
      <p className="text-xs text-muted-foreground">{visibilityTime(evidence.capturedAt)} · {evidence.debugHidden ? '右侧调试栏已隐藏' : '右侧调试栏隐藏未确认'} · {evidence.sceneVerified ? '前置日志已确认' : '前置日志未确认'}</p>
      {evidence.sceneNote && <p className="text-xs text-muted-foreground">{evidence.sceneNote}</p>}
      <div className="overflow-x-auto"><table className="w-full text-xs"><thead><tr className="border-b text-left"><th className="pb-2 pr-3 font-medium">配置字段</th><th className="pb-2 pr-3 font-medium">期望</th><th className="pb-2 font-medium">实际</th></tr></thead><tbody>{fields.map((field) => <tr key={field} className="border-b last:border-0"><td className="break-all py-2 pr-3 font-mono">{field.startsWith('ui.') ? field : `ui.${field}.hide`}</td><td className="py-2 pr-3">{typeof evidence.expected?.[field] === 'boolean' ? String(evidence.expected[field]) : '未提供'}</td><td className={`py-2 ${evidence.actual?.[field] === evidence.expected?.[field] && typeof evidence.actual?.[field] === 'boolean' ? '' : 'text-amber-500'}`}>{typeof evidence.actual?.[field] === 'boolean' ? String(evidence.actual[field]) : '字段缺失'}</td></tr>)}</tbody></table></div>
      {!!evidence.issues?.length && <ul className="list-disc space-y-1 pl-4 text-xs text-amber-500">{evidence.issues.map((issue, index) => <li key={`${index}-${issue}`}>{issue}</li>)}</ul>}
      <div className="flex flex-wrap gap-2">{evidence.configFile && <Button size="sm" variant="outline" asChild><a href={visibilityApi.file(runId, evidence.configFile)} target="_blank" rel="noreferrer">完整配置 JSON<ExternalLink className="size-3"/></a></Button>}{evidence.logFile && <Button size="sm" variant="outline" asChild><a href={visibilityApi.file(runId, evidence.logFile)} target="_blank" rel="noreferrer">本轮配置日志<ExternalLink className="size-3"/></a></Button>}{evidence.sceneLogFile && <Button size="sm" variant="outline" asChild><a href={visibilityApi.file(runId,evidence.sceneLogFile)} target="_blank" rel="noreferrer">本轮场景日志<ExternalLink className="size-3"/></a></Button>}{evidence.extraScreenshots?.map((extra, index) => <Button key={extra} variant="outline" size="sm" onClick={() => onPreview({ runId, file: extra, title: `${caseName} · ${label} · 补充截图 ${index + 1}` })}>补充截图 {index + 1}</Button>)}</div>
    </>}
  </section>
}
