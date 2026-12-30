import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronLeft, ChevronRight, CircleAlert, Download, FileText, Play, RotateCcw, Search, Smartphone, Square, Trash2 } from 'lucide-react'
import { confirmAction } from '@/lib/confirm-action'
import { req } from '@/lib/api'
import { useDevices } from '@/lib/device-context'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { NativeSelect } from '@/components/ui/native-select'
import { cn } from '@/lib/utils'

const suites = [
  { id: 'runtime', name: 'Runtime C# API' },
  { id: 'sud', name: 'SUD 全套' },
  { id: 'sud-api', name: 'SUD · 仅 API' },
  { id: 'sud-ads', name: 'SUD · 广告' },
  { id: 'sud-wallet', name: 'SUD · 测试币' },
]
const suiteName = (id?: string) => suites.find(s => s.id === id)?.name ?? id ?? '未知套件'
const statuses: Record<string, { label: string; tone: string }> = {
  FAIL: { label: '失败', tone: 'text-red-700 dark:text-red-300' },
  BLOCKED: { label: '阻塞', tone: 'text-amber-700 dark:text-amber-300' },
  PASS: { label: '通过', tone: 'text-emerald-700 dark:text-emerald-300' },
  PENDING: { label: '待执行', tone: 'text-muted-foreground' },
  SKIP: { label: '不适用', tone: 'text-muted-foreground' },
}
type Row = { group: string; step: number; name: string; status: string; detail?: string; route?: string[]; expectedLog?: string }
type Run = { id?: string; suite?: string; running?: boolean; state?: string; directory?: string; report?: { results?: Row[] } }
type History = { id: string; suite: string }
const pageSize = 20

function runTime(id: string) {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(id)
  return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}` : id
}

function Results({ run, locked, retry }: { run: Run; locked: boolean; retry: () => void }) {
  const [filter, setFilter] = useState('')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const listTop = useRef<HTMLDivElement>(null)
  function changePage(next: number) {
    setPage(next)
    listTop.current?.scrollIntoView({ block: 'start' })
  }
  const rows = run.report?.results ?? []
  const counts = new Map<string, number>()
  for (const row of rows) counts.set(row.status, (counts.get(row.status) ?? 0) + 1)
  const needle = query.trim().toLowerCase()
  const filtered = rows.filter(row => (!filter || row.status === filter) && (!needle ||
    [row.name, row.group, ...(row.route ?? []), row.detail].some(v => v?.toLowerCase().includes(needle))))
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize))
  const current = Math.min(page, pages - 1)
  const retryable = !run.running && run.suite !== 'sud-wallet' &&
    rows.some(r => ['FAIL', 'BLOCKED', 'PENDING'].includes(r.status) && r.group !== 'virtual-pay')

  return <div className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <div className="flex flex-wrap items-center gap-2"><h3 className="font-semibold">{suiteName(run.suite)}</h3>
          <span className="rounded-md bg-muted px-2 py-0.5 text-xs">{run.state}</span></div>
        <p className="mt-1 text-xs tabular-nums text-muted-foreground">{runTime(run.id!)}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {retryable && <Button size="sm" variant="outline" disabled={locked} onClick={retry}><RotateCcw/>重跑未通过分组</Button>}
        {run.report && <Button size="sm" variant="outline" asChild><a href={'/api/android-demo/runs/'+run.id+'/report'} download><Download/>下载报告</a></Button>}
      </div>
    </div>
    {rows.length > 0 ? <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="按状态筛选">
          {['', ...Object.keys(statuses), ...[...counts.keys()].filter(k => !(k in statuses))].map(k =>
            <button type="button" key={k} aria-pressed={k===filter}
              className={cn('rounded-md border px-2.5 py-1 text-sm focus-visible:outline-2', k===filter ? 'border-primary bg-primary/10 font-semibold' : 'border-border bg-background/40', statuses[k]?.tone)}
              onClick={()=>{setFilter(k); setPage(0)}}>{k ? statuses[k]?.label ?? k : '全部'} <span className="tabular-nums">{k ? counts.get(k) ?? 0 : rows.length}</span></button>)}
        </div>
        <div className="relative w-full sm:w-56"><Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground"/>
          <Input aria-label="搜索检查点、分组或判定依据" placeholder="搜索检查点、分组或依据" value={query} onChange={e=>{setQuery(e.target.value);setPage(0)}} className="h-9 pl-9"/></div>
      </div>
      <div ref={listTop} className="scroll-mt-3 divide-y overflow-hidden rounded-lg border bg-background/35" data-liquid-effects="off">
        {filtered.slice(current * pageSize, (current + 1) * pageSize).map((row, i) =>
          <details key={row.group+'-'+row.step+'-'+row.name+'-'+i} className="group">
            <summary className="flex cursor-pointer list-none items-center gap-3 px-3 py-2.5 hover:bg-muted/50 focus-visible:outline-offset-[-2px] [&::-webkit-details-marker]:hidden">
              <span className={cn('w-14 shrink-0 text-sm font-semibold', statuses[row.status]?.tone)}>{statuses[row.status]?.label ?? row.status}</span>
              <span className="min-w-0 flex-1"><span className="block break-words text-sm font-medium">{row.name}</span>
                <span className="block break-all text-xs text-muted-foreground">{row.route?.length ? row.route.join(' / ') : row.group} · 步骤 {row.step}</span>
                {row.detail && (row.status === 'FAIL' || row.status === 'BLOCKED') && <span className="mt-1 block truncate text-xs">{row.detail}</span>}</span>
              <ChevronDown className="size-4 shrink-0 text-muted-foreground group-open:rotate-180"/>
            </summary>
            <div className="space-y-2 border-t bg-muted/30 p-3 text-sm">
              <div className="break-all text-xs text-muted-foreground">分组　{row.group}</div>
              {row.expectedLog && <div className="break-all text-xs">预期日志　{row.expectedLog}</div>}
              <div className="font-medium">判定依据</div><pre className="whitespace-pre-wrap break-all font-mono text-xs leading-relaxed">{row.detail || '暂无判定依据'}</pre>
            </div>
          </details>)}
        {!filtered.length && <p role="status" className="p-5 text-center text-sm text-muted-foreground">没有匹配的检查点</p>}
      </div>
      {pages > 1 && <div className="flex items-center justify-end gap-3 text-sm"><Button size="sm" variant="outline" disabled={current===0} onClick={()=>changePage(current-1)}><ChevronLeft/>上一页</Button>
        <span className="tabular-nums">{current+1} / {pages}</span><Button size="sm" variant="outline" disabled={current+1===pages} onClick={()=>changePage(current+1)}>下一页<ChevronRight/></Button></div>}
    </> : <p className="py-3 text-sm text-muted-foreground">{run.running ? '等待首批检查结果…' : '暂无检查点结果'}</p>}
    {run.directory && <details className="text-xs text-muted-foreground"><summary className="cursor-pointer">本机报告目录</summary><p className="mt-2 select-all break-all font-mono">{run.directory}</p></details>}
  </div>
}

export default function AndroidDemoPage({ serial }: { serial: string | null }) {
  const { devices } = useDevices()
  const [suite, setSuite] = useState('runtime')
  const [latest, setLatest] = useState<Run | null>(null)
  const [historical, setHistorical] = useState<Run | null>(null)
  const [history, setHistory] = useState<History[]>([])
  const [picked, setPicked] = useState('')
  const [multi, setMulti] = useState(false)
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [historyMessage, setHistoryMessage] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [pending, setPending] = useState(false)
  const [readError, setReadError] = useState('')
  const [error, setError] = useState('')
  const actionLock = useRef(false)
  const generation = useRef(0)

  useEffect(() => {
    const controller = new AbortController()
    const opts = { signal: controller.signal }
    const epoch = ++generation.current
    const current = () => !controller.signal.aborted && generation.current === epoch
    let timer: ReturnType<typeof setTimeout>
    let historyFor: string | undefined
    let historyReadAt = 0
    let loadedHistory = false
    const poll = async () => {
      let delay = 6000
      try {
        const active = await req<Run>('/api/android-demo/latest', undefined, opts)
        if (!current()) return
        setLatest(active)
        delay = active.running ? 1800 : 6000
        if (historyFor !== (active.id ?? '') || Date.now() - historyReadAt >= 12000) {
          const items = await req<History[]>('/api/android-demo/runs', undefined, opts)
          if (!current()) return
          setHistory(items)
          historyFor = active.id ?? ''
          historyReadAt = Date.now()
          if (picked && picked !== active.id && !items.some(item => item.id === picked)) {
            setPicked('')
            setHistorical(null)
            return
          }
        }
        if (picked && picked !== active.id && !loadedHistory) {
          const record = await req<Run>('/api/android-demo/runs/'+picked, undefined, opts)
          if (!current()) return
          setHistorical(record)
          loadedHistory = !record.running
        }
        setReadError('')
      } catch (e) { if (current()) setReadError(e instanceof Error ? e.message : String(e)) }
      if (current()) timer = setTimeout(poll, delay)
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [picked, refresh])

  const shown = !picked || picked === latest?.id ? latest : historical?.id === picked ? historical : null
  const locked = pending || latest === null || !!latest.running || !!readError || !serial
  async function act(kind: 'start' | 'stop' | 'retry') {
    if (actionLock.current || (kind !== 'stop' && locked)) return
    if (kind === 'stop' && !latest?.running || kind === 'retry' && !shown?.id) return
    actionLock.current = true
    setPending(true)
    setError('')
    ++generation.current
    try {
      const path = kind === 'start' ? '' : '/'+(kind === 'stop' ? latest!.id : shown!.id)+'/'+kind
      await req('/api/android-demo/runs'+path, kind === 'stop' ? {method:'POST'} : {
        method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(kind === 'start' ? {suite, serial} : {serial}),
      })
      setPicked('')
      setHistorical(null)
      setLatest(null)
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); setReadError('正在核对运行状态…') }
    finally { actionLock.current = false; setPending(false); setRefresh(v=>v+1) }
  }

  const activeId = latest?.running ? latest.id : undefined
  const eligible = history.filter(record => record.id !== activeId)
  const selected = eligible.filter(record => checked.has(record.id))
  const allSelected = eligible.length > 0 && selected.length === eligible.length

  function toggleMulti() {
    setMulti(!multi)
    setChecked(new Set())
    setHistoryMessage('')
  }

  async function deleteRecords(records: History[]) {
    if (!records.length || actionLock.current || records.some(record => record.id === activeId)) return
    const first = records[0]
    const target = records.length === 1
      ? `${runTime(first.id)} 的「${suiteName(first.suite)}」运行记录`
      : `选中的 ${records.length} 条运行记录`
    actionLock.current = true
    setPending(true)
    try {
      if (!await confirmAction(`删除${target}？对应报告、日志及截图将一并删除，无法撤销。`)) return
      ++generation.current
      setHistoryMessage('')
      setError('')
      const removed = new Set<string>()
      let failure = ''
      for (const record of records) {
        try {
          await req('/api/android-demo/runs/'+encodeURIComponent(record.id), { method: 'DELETE' })
          removed.add(record.id)
        } catch (e) {
          failure = `${runTime(record.id)} · ${suiteName(record.suite)}：${e instanceof Error ? e.message : String(e)}`
          break
        }
      }
      setHistory(items => items.filter(item => !removed.has(item.id)))
      setChecked(previous => new Set([...previous].filter(id => !removed.has(id))))
      setLatest(previous => previous?.id && removed.has(previous.id) ? null : previous)
      if (picked && removed.has(picked)) {
        setPicked('')
        setHistorical(null)
      }
      setHistoryMessage(failure
        ? `已删除 ${removed.size} / ${records.length} 条，删除中止。${failure}`
        : `已删除 ${removed.size} 条运行记录`)
      setRefresh(v => v + 1)
    } finally {
      actionLock.current = false
      setPending(false)
    }
  }

  const wallet = suite === 'sud' || suite === 'sud-wallet'
  return <div className="w-full min-w-0 shrink-0 space-y-4 pb-4">
    <Card><CardContent className="space-y-4 p-4 md:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="font-semibold">运行套件</h2>
        <span className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground"><Smartphone className="size-4 shrink-0"/>{serial ? devices.find(d=>d.serial===serial)?.model || serial : '未选择设备'}</span></div>
      <fieldset disabled={pending} className="grid min-w-0 grid-cols-2 gap-2 lg:grid-cols-5" aria-label="测试套件">
        {suites.map(item=><label key={item.id} className="relative cursor-pointer">
          <input type="radio" name="android-demo-suite" value={item.id} checked={suite===item.id} onChange={()=>setSuite(item.id)} className="peer sr-only"/>
          <span className="flex min-h-11 items-center justify-between gap-2 rounded-lg border border-border bg-background/40 px-3 text-sm font-medium peer-checked:border-primary peer-checked:bg-primary/10 peer-focus-visible:ring-2 peer-focus-visible:ring-primary">
            {item.name}{suite===item.id && <Check className="size-4 shrink-0 text-primary"/>}</span>
        </label>)}
      </fieldset>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
        <div className="space-y-1 text-sm">
          <p>{latest?.running ? suiteName(latest.suite)+' · '+latest.state : serial ? (suite === 'runtime' ? '请先在手机上打开要测的 Runtime Demo 首页' : '运行前需打开 测试宿主') : '开始运行需要在侧栏选择设备'}</p>
          {wallet && <p className="flex items-center gap-1.5 text-xs text-amber-700 dark:text-amber-300"><CircleAlert className="size-4 shrink-0"/>仅限测试账号：赠 100、扣 3、退 3 测试币</p>}
        </div>
        {latest?.running ? <Button disabled={pending || latest.state==='停止中'} variant="destructive" onClick={()=>void act('stop')}><Square/>{latest.state==='停止中'?'停止中…':'停止当前任务'}</Button>
          : <Button disabled={locked} onClick={()=>void act('start')}><Play/>{pending?'提交中…':'开始运行'}</Button>}
      </div>
      {(error || readError) && <p role="alert" className="break-words text-sm text-destructive">{[error, readError].filter(Boolean).join(' · ')}</p>}
    </CardContent></Card>
    <Card><CardContent className="space-y-4 p-4 md:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b pb-3">
        <h2 className="flex items-center gap-2 font-semibold"><FileText className="size-4 text-primary"/>运行记录</h2>
        <div className="flex max-w-full flex-wrap items-center gap-2">
          {!multi && <>
            <NativeSelect aria-label="选择运行记录" className="max-w-full rounded-md border px-3 py-2 text-sm" value={picked} disabled={pending}
              onChange={e=>{setPicked(e.target.value);setError('');setHistoryMessage('')}}>
              <option value="">最近一次</option>
              {history.map(item=><option key={item.id} value={item.id}>{runTime(item.id)} · {suiteName(item.suite)} · {item.id.slice(-4)}</option>)}
            </NativeSelect>
            <Button variant="outline" size="sm" disabled={pending || !shown?.id || shown.running}
              onClick={()=>shown?.id && void deleteRecords([{id: shown.id, suite: shown.suite ?? ''}])} className="text-destructive">
              <Trash2/>删除记录
            </Button>
          </>}
          <Button variant="outline" size="sm" aria-pressed={multi} disabled={pending || (!multi && !eligible.length)} onClick={toggleMulti}>
            {multi ? '退出多选' : '多选'}
          </Button>
        </div>
      </div>
      {historyMessage && <p role="status" className="text-sm">{historyMessage}</p>}
      {multi ? <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="flex items-center gap-2 text-sm">
            <Checkbox disabled={pending || !eligible.length} checked={allSelected || (selected.length > 0 ? 'indeterminate' : false)}
              onCheckedChange={value => setChecked(value === true ? new Set(eligible.map(record => record.id)) : new Set())}/>
            全选当前列表
          </label>
          <Button size="sm" variant="outline" className="text-destructive" disabled={pending || !selected.length}
            onClick={()=>void deleteRecords(selected)}><Trash2/>删除所选（{selected.length}）</Button>
        </div>
        <div className="max-h-96 divide-y overflow-y-auto rounded-lg border" data-liquid-effects="off">
          {history.map(record => <label key={record.id} className="flex items-center gap-3 px-3 py-2 text-sm">
            <Checkbox disabled={pending || record.id === activeId} checked={record.id !== activeId && checked.has(record.id)}
              onCheckedChange={value => setChecked(previous => {
                const next = new Set(previous)
                if (value === true) next.add(record.id)
                else next.delete(record.id)
                return next
              })}/>
            <span className="flex-1">{suiteName(record.suite)}</span>
            <span className="text-xs tabular-nums text-muted-foreground">{runTime(record.id)} · {record.id.slice(-4)}</span>
            {record.id === activeId && <span className="text-xs text-primary">{latest?.state}</span>}
          </label>)}
          {!history.length && <p className="p-3 text-sm text-muted-foreground">暂无运行记录</p>}
        </div>
      </div> : shown?.id ? <Results key={shown.id} run={shown} locked={locked} retry={()=>void act('retry')}/>
        : <p className="py-4 text-sm text-muted-foreground">{!latest || picked ? '正在读取运行记录…' : '暂无运行记录'}</p>}
    </CardContent></Card>
  </div>
}
