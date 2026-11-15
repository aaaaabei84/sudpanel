import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Plus, Save, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { walkthroughApi, walkDirection } from '@/lib/walkthrough-api'
import type { Direction, TestPoint } from '@/types'
import { NativeSelect } from '@/components/ui/native-select'

interface Row { key: string; point: TestPoint; original: string; isNew: boolean; customKeyword: boolean }
const textarea = 'block w-full min-w-0 min-h-20 resize-y rounded-md border bg-transparent p-2 text-sm'
const fingerprint = (point: TestPoint) => JSON.stringify(point)
// 展开状态只在加载/保存后派生，编辑中独立保存，避免同值或清空时吞掉输入。
const savedRow = (point: TestPoint): Row => ({ key: `point-${point.id}`, point, original: fingerprint(point), isNew: false, customKeyword: !!point.keyword?.trim() && point.keyword !== point.stateName })
export function WalkthroughPoints({ open, onOpenChange, onChanged }: { open: boolean; onOpenChange: (value: boolean) => void; onChanged: () => void }) {
  const [rows, setRows] = useState<Row[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [remove, setRemove] = useState<string | null>(null)
  const [warnClose, setWarnClose] = useState(false)
  const [direction, setDirection] = useState<Direction | 'ALL'>('ALL')
  const [query, setQuery] = useState('')
  const operation = useRef<symbol | null>(null)
  const generation = useRef(0)
  const dirty = rows.some((row) => fingerprint(row.point) !== row.original)
  const load = useCallback(async () => {
    const version = ++generation.current
    setLoading(true); setError('')
    try {
      const points = await walkthroughApi.points(true)
      if (generation.current !== version) return
      setRows(points.map(savedRow))
    } catch (e) { if (generation.current === version) setError((e as Error).message) }
    finally { if (generation.current === version) setLoading(false) }
  }, [])
  useEffect(() => { if (open) { setWarnClose(false); setRemove(null); void load() } return () => { ++generation.current } }, [open, load])
  const patch = (key: string, changes: Partial<TestPoint>) => { if (operation.current) return; setRows((old) => old.map((row) => row.key === key ? { ...row, point: { ...row.point, ...changes } } : row)) }
  const changeState = (key: string, stateName: string) => {
    if (operation.current) return
    setRows((old) => old.map((row) => row.key === key ? { ...row, point: { ...row.point, stateName, ...(!row.customKeyword ? { keyword: stateName } : {}) } } : row))
  }
  const toggleKeyword = (key: string, customKeyword: boolean) => {
    if (operation.current) return
    setRows((old) => old.map((row) => row.key === key ? { ...row, customKeyword, point: customKeyword ? row.point : { ...row.point, keyword: row.point.stateName } } : row))
  }
  const close = (value: boolean) => {
    if (!value && operation.current) return
    if (!value && dirty) { setWarnClose(true); return }
    onOpenChange(value)
  }
  const add = () => {
    const point: TestPoint = { id: 0, direction: direction === 'ALL' ? 'MGTOAPP' : direction, group: direction === 'APPTOMG' ? 'apptomg' : 'mgtoapp_game', seq: 0, stateName: '', description: '', keyword: '', prompt: '', dataSchema: '', triggerType: 'MANUAL', judgeMode: 'MANUAL', autoPass: false, enabled: true, tapCount: 1 }
    setRows((old) => [...old, { key: crypto.randomUUID(), point, original: '', isNew: true, customKeyword: false }])
  }
  const write = async (row: Row, deleting = false) => {
    if (operation.current) return
    if (!deleting && (!row.point.stateName.trim() || !row.point.description?.trim())) { toast.error('请填写 state 和测试点名称'); return }
    const owner = Symbol(); operation.current = owner; setBusy(row.key)
    const version = generation.current
    try {
      if (deleting) {
        if (!row.isNew) await walkthroughApi.deletePoint(row.point.id)
        if (generation.current === version) setRows((old) => old.filter((item) => item.key !== row.key))
      } else {
        const point = row.isNew ? await walkthroughApi.createPoint(row.point) : await walkthroughApi.updatePoint(row.point)
        if (generation.current === version) setRows((old) => old.map((item) => item.key === row.key ? savedRow(point) : item))
      }
      if (generation.current === version) { setRemove(null); onChanged(); toast.success(deleting ? '测试点已删除；已有走查快照保留' : '测试点已保存；仅影响新走查') }
    } catch (e) { if (generation.current === version) toast.error((e as Error).message) }
    finally { if (operation.current === owner) { operation.current = null; setBusy(null) } }
  }
  const visible = rows.filter((row) => (direction === 'ALL' || row.point.direction === direction) && `${row.point.stateName} ${row.point.description} ${row.point.prompt}`.toLowerCase().includes(query.trim().toLowerCase()))
  return <Dialog open={open} onOpenChange={close}><DialogContent data-testid="walk-points-dialog" className="sm:max-w-[96vw] w-[min(1440px,96vw)] h-[min(860px,92dvh)] max-h-[92dvh] min-h-0 min-w-0 overflow-hidden flex flex-col"><DialogHeader data-testid="walk-points-header" className="shrink-0 pr-8"><DialogTitle>统一测试点管理</DialogTitle></DialogHeader>
    <p className="shrink-0 text-sm text-muted-foreground">游戏态、玩家态及 APP→MG 测试点统一维护。保存按行生效，历史与正在执行的快照保持原样。</p>
    <div className="shrink-0 min-w-0 flex flex-wrap items-center gap-2"><NativeSelect aria-label="管理方向" value={direction} onChange={(e) => setDirection(e.target.value as Direction | 'ALL')} className="rounded-md border p-2"><option value="ALL">全部方向</option><option value="APPTOMG">APP→MG</option><option value="MGTOAPP">MG→APP</option></NativeSelect><Input placeholder="搜索测试点" value={query} onChange={(e) => setQuery(e.target.value)} className="max-w-sm"/><Button onClick={add} disabled={loading || !!busy}><Plus className="size-4"/>新增测试点</Button></div>
    {error && <div role="alert" className="shrink-0 text-destructive">加载失败：{error} <Button variant="outline" onClick={() => void load()}>重试</Button></div>}
    {/* fieldset 仅承载禁用语义，普通 div 负责两轴滚动，避免原生匿名盒截断滚动。 */}
    <div data-testid="walk-points-scroll" className="min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain rounded-lg border">{loading ? <p className="p-5">正在加载测试点…</p> : <fieldset disabled={!!busy} className="m-0 min-w-0 w-full border-0 p-0 disabled:opacity-70 [&>[data-slot=table-container]]:overflow-visible"><Table className="min-w-[1240px] table-fixed"><colgroup><col className="w-[12%]"/><col className="w-[18%]"/><col className="w-[16%]"/><col className="w-[20%]"/><col className="w-[19%]"/><col className="w-[15%]"/></colgroup><TableHeader><TableRow><TableHead>方向 / 分组</TableHead><TableHead>状态名（state）</TableHead><TableHead>测试点名称</TableHead><TableHead>前置条件与操作说明</TableHead><TableHead>预期字段 / 值</TableHead><TableHead>启用 / 操作</TableHead></TableRow></TableHeader><TableBody>{visible.map((row) => <TableRow key={row.key} data-testid={`walk-manage-point-${row.point.id}`} data-new={row.isNew ? 'true' : undefined}>
      <TableCell className="whitespace-normal align-top break-words">{row.isNew ? <div className="flex min-w-0 flex-col gap-2"><NativeSelect aria-label="新增方向" value={row.point.direction} onChange={(e) => patch(row.key, { direction: e.target.value as Direction, group: e.target.value === 'APPTOMG' ? 'apptomg' : 'mgtoapp_game' })} className="w-full rounded border p-2"><option value="APPTOMG">APP→MG</option><option value="MGTOAPP">MG→APP</option></NativeSelect><Input aria-label="新增分组" value={row.point.group} onChange={(e) => patch(row.key, { group: e.target.value })}/></div> : <><p>{walkDirection(row.point.direction)}</p><p className="text-xs text-muted-foreground">{row.point.group === 'mgtoapp_game' ? '游戏态' : row.point.group === 'mgtoapp_player' ? '玩家态' : row.point.group}</p></>}</TableCell>
      <TableCell className="whitespace-normal align-top"><div className="flex min-w-0 flex-col gap-2"><Input value={row.point.stateName} onChange={(e) => changeState(row.key, e.target.value)} aria-label="state"/><label className="flex items-center gap-2 text-xs text-muted-foreground"><Checkbox aria-label="自定义日志关键字" checked={row.customKeyword} onCheckedChange={(checked) => toggleKeyword(row.key, checked === true)}/>自定义日志关键字</label>{row.customKeyword ? <><Input aria-label="自定义日志关键字内容" placeholder="留空时按状态名匹配" value={row.point.keyword ?? ''} onChange={(e) => patch(row.key, { keyword: e.target.value })}/><p className="text-xs text-muted-foreground">仅用此关键字匹配日志；留空则使用状态名。</p></> : <p className="text-xs text-muted-foreground">默认按状态名匹配日志</p>}</div></TableCell>
      <TableCell className="whitespace-normal align-top"><Input aria-label="测试点名称" value={row.point.description ?? ''} onChange={(e) => patch(row.key, { description: e.target.value })}/></TableCell>
      <TableCell className="whitespace-normal align-top"><textarea aria-label="前置条件与操作说明" className={textarea} value={row.point.prompt ?? ''} onChange={(e) => patch(row.key, { prompt: e.target.value })}/></TableCell>
      <TableCell className="whitespace-normal align-top"><textarea aria-label="预期字段和值" className={textarea} placeholder="例如 data.isIn=true；也可填写人工核对说明" value={row.point.dataSchema ?? ''} onChange={(e) => patch(row.key, { dataSchema: e.target.value })}/></TableCell>
      <TableCell className="whitespace-normal align-top"><label className="mb-2 flex gap-2 items-center"><Checkbox checked={row.point.enabled} onCheckedChange={(enabled) => patch(row.key, { enabled: enabled === true })}/>启用</label><div className="flex flex-wrap gap-2"><Button size="sm" disabled={!!busy || fingerprint(row.point) === row.original} onClick={() => void write(row)}><Save className="size-3"/>{busy === row.key ? '保存中…' : '保存'}</Button>{remove === row.key ? <><Button size="sm" variant="destructive" disabled={!!busy} onClick={() => void write(row, true)}>确认删除</Button><Button size="sm" variant="outline" disabled={!!busy} onClick={() => setRemove(null)}>取消</Button></> : <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => setRemove(row.key)}><Trash2 className="size-3"/>删除</Button>}</div></TableCell>
    </TableRow>)}</TableBody></Table>{!visible.length && <p className="p-5 text-muted-foreground">没有匹配的测试点。</p>}</fieldset>}</div>
    {warnClose && <div role="alert" className="shrink-0 rounded border border-amber-500/40 p-3 text-sm">有未保存的内容。<Button variant="outline" size="sm" className="ml-2" onClick={() => setWarnClose(false)}>继续编辑</Button><Button variant="destructive" size="sm" className="ml-2" onClick={() => { setWarnClose(false); onOpenChange(false) }}>放弃并关闭</Button></div>}
    <DialogFooter data-testid="walk-points-footer" className="shrink-0"><Button variant="outline" disabled={!!busy} onClick={() => close(false)}>关闭</Button></DialogFooter>
  </DialogContent></Dialog>
}
