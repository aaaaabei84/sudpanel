import { AnimatedList } from '@/components/ui/animated-list'
import { useDirtyGuard } from '@/lib/navigation-guard'
import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ArrowDown, ArrowUp, Copy, ListChecks, Pencil, Play, Plus, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Checkbox } from '@/components/ui/checkbox'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { apitestApi } from '@/lib/api'
import { AssertionEditor } from './assertion-editor'
import { assertionsBroken, readAssertions } from '@/lib/apitest-workspace'
import { ExtractorEditor } from './request-options-editor'
import { UnsavedChangesNotice } from '@/components/unsaved-changes-notice'
import { draftFingerprint } from '@/lib/draft-state'
import { confirmAction } from '@/lib/confirm-action'
import type { ApiBatch, ApiCase, ApiCaseGroup, ApiEnv, ApiScenario, ApiScenarioStep } from '@/types'
import { NativeSelect } from '@/components/ui/native-select'
import { JsonBlock } from '@/components/json-block'

const selectClass = 'h-9 rounded-md border bg-background/70 backdrop-blur-md px-2 text-sm'
const finalCleanup = (step: ApiScenarioStep) => step.cleanup && step.cleanupAtEnd !== false
const ordered = (steps: ApiScenarioStep[]) => [...steps.filter(s => !finalCleanup(s)), ...steps.filter(finalCleanup)]

export function ScenarioManager({ cases, envs, groups, ungroupedEnvId, pickedIds, running, onRun }: {
  cases: ApiCase[]; envs: ApiEnv[]; groups: ApiCaseGroup[]; pickedIds: number[]
  ungroupedEnvId?: number | null
  running: boolean; onRun: (batch: ApiBatch) => void
}) {
  const [scenarios, setScenarios] = useState<ApiScenario[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [open, setOpen] = useState(false)
  const [editingId, setEditingId] = useState<number | null>(null)
  const [name, setName] = useState('')
  const [steps, setSteps] = useState<ApiScenarioStep[]>([])
  const [addCaseId, setAddCaseId] = useState('')
  /*
   * 「添加步骤」改成**两级选择**（2026-10-22 使用者要求）：
   * 先在下拉里选分组，再选该分组下的用例。
   *
   * <p>原来是一个平铺全部用例的下拉：用例一多（现在 189 条）就得在长列表里靠肉眼找，
   * 而且同名用例分属不同分组时分不清该选哪个。分组先收窄一遍，剩下的候选通常只剩几条。
   */
  const [addGroupId, setAddGroupId] = useState('')
  const [busy, setBusy] = useState(false)
  const [repeat, setRepeat] = useState(1)
  const [interval, setInterval] = useState(0)
  const [stepInterval, setStepInterval] = useState(0)
  const [forever, setForever] = useState(false)
  const editorBaseline = useRef('')
  const [discardPending, setDiscardPending] = useState(false)
  const [legacyCopyPending, setLegacyCopyPending] = useState(false)
  useDirtyGuard({ label: '请求链', dirty: open && draftFingerprint({ name, steps: ordered(steps) }) !== editorBaseline.current, locked: busy, discard: () => { setDiscardPending(false); setOpen(false); setName(''); setSteps([]) } })
  const closeEditor = () => {
    if (busy) return
    if (draftFingerprint({ name, steps: ordered(steps) }) !== editorBaseline.current) setDiscardPending(true)
    else setOpen(false)
  }
  const load = async () => {
    setLoading(true); setError('')
    try { setScenarios(await apitestApi.scenarios()) }
    catch (e) { setError((e as Error).message) }
    finally { setLoading(false) }
  }
  useEffect(() => { void load() }, [])
  const inheritedEnvironment = (source?: Pick<ApiCase, 'groupId'> | null) => {
    const inheritedId = source?.groupId == null ? ungroupedEnvId : groups.find(g => g.id === source.groupId)?.envId
    return envs.find(e => e.id === inheritedId) ?? envs.find(e => e.isDefault)
  }
  const copyCase = (source: ApiCase) => ({ caseId: source.id, caseSnapshot: structuredClone(source), name: source.name, envId: inheritedEnvironment(source)?.id ?? null, extractors: structuredClone(source.options?.extractors ?? []) })
  const newStep = (caseId: number): ApiScenarioStep => {
    const source = cases.find(c => c.id === caseId)
    return { key: crypto.randomUUID(), name: source?.name ?? '', caseId, envId: null, onFailure: 'STOP', independent: false, cleanup: false, cleanupAtEnd: true, extractors: [], ...(source ? copyCase(source) : {}) }
  }
  const edit = (scenario?: ApiScenario) => {
    const initialName = scenario?.name ?? ''
    const initialSteps = scenario ? scenario.steps.map(s => {
      const step = structuredClone(s)
      const source = step.caseSnapshot ?? cases.find(c => c.id === step.caseId)
      return { ...step, caseSnapshot: source ? structuredClone(source) : null, envId: step.envId ?? inheritedEnvironment(source)?.id ?? null, extractors: structuredClone(step.extractors ?? source?.options?.extractors ?? []) }
    }) : pickedIds.map(newStep)
    editorBaseline.current = draftFingerprint({ name: initialName, steps: ordered(initialSteps) })
    setDiscardPending(false)
    setLegacyCopyPending(scenario?.steps.some(s => s.caseSnapshot == null) ?? false)
    setEditingId(scenario?.id ?? null); setName(initialName)
    setSteps(initialSteps)
    setAddCaseId(''); setOpen(true)
  }
  const patch = (key: string, p: Partial<ApiScenarioStep>) => setSteps(prev => prev.map(s => s.key === key ? { ...s, ...p } : s))
  const patchSnapshot = (key: string, changes: Partial<ApiCase>) => setSteps(prev => prev.map(s => s.key === key && s.caseSnapshot ? { ...s, caseSnapshot: { ...s.caseSnapshot, ...changes } } : s))
  const replaceSource = async (step: ApiScenarioStep, caseId: number) => {
    const source = cases.find(c => c.id === caseId)
    if (!source) return
    if (step.caseSnapshot && !await confirmAction('重新复制会替换本步骤的模板、断言、提取规则和环境选择。继续？')) return
    patch(step.key, copyCase(source))
  }

  /** 用例按分组归堆；key 用字符串，未分组统一记作 'ungrouped'。 */
  const casesByGroup = useMemo(() => {
    const m = new Map<string, ApiCase[]>()
    for (const c of cases) {
      const key = c.groupId == null ? 'ungrouped' : String(c.groupId)
      const arr = m.get(key)
      if (arr) arr.push(c)
      else m.set(key, [c])
    }
    return m
  }, [cases])

  /** 分组下拉的选项：真实分组（按传入顺序）+ 有未分组用例时的「未分组」。 */
  const groupOptions = useMemo(() => {
    const opts = groups.map(g => ({ key: String(g.id), label: g.name }))
    if (casesByGroup.has('ungrouped')) opts.push({ key: 'ungrouped', label: '未分组' })
    return opts
  }, [groups, casesByGroup])
  const move = (key: string, delta: number) => setSteps(prev => {
    const next = ordered(prev); const i = next.findIndex(s => s.key === key); const j = i + delta
    if (j < 0 || j >= next.length || finalCleanup(next[i]) !== finalCleanup(next[j])) return prev
    ;[next[i], next[j]] = [next[j], next[i]]
    return next
  })
  const save = async () => {
    if (!name.trim() || steps.length === 0) { toast.error('请填写场景名称并添加步骤'); return }
    if (steps.some(s => !s.caseSnapshot)) { toast.error('部分旧步骤没有可用副本，来源用例已不存在，请重新选择'); return }
    if (steps.some(s => assertionsBroken(s.caseSnapshot?.asserts) || assertionsBroken(s.poll?.untilAsserts))) { toast.error('部分步骤的断言配置无法解析，请先明确修复'); return }
    setBusy(true)
    try {
      const payload = { name: name.trim(), steps: ordered(steps) }
      if (editingId == null) await apitestApi.createScenario(payload)
      else await apitestApi.updateScenario(editingId, payload)
      setOpen(false); await load(); toast.success('场景已保存')
    } catch (e) { toast.error(`保存场景失败：${(e as Error).message}`) }
    finally { setBusy(false) }
  }
  const remove = async (scenario: ApiScenario) => {
    if (!await confirmAction(`删除场景「${scenario.name}」？用例与历史结果会保留。`)) return
    setBusy(true)
    try { await apitestApi.deleteScenario(scenario.id); await load() }
    catch (e) { toast.error(`删除场景失败：${(e as Error).message}`) }
    finally { setBusy(false) }
  }
  const duplicate = async (scenario: ApiScenario) => {
    setBusy(true)
    try { await apitestApi.createScenario({ name: `${scenario.name} 副本`, steps: scenario.steps.map(s => ({ ...structuredClone(s), key: crypto.randomUUID() })) }); await load() }
    catch (e) { toast.error(`复制场景失败：${(e as Error).message}`) }
    finally { setBusy(false) }
  }
  const run = async (scenario: ApiScenario) => {
    setBusy(true)
    try { onRun(await apitestApi.runScenario(scenario.id, forever ? -1 : repeat, interval, stepInterval)) }
    catch (e) { toast.error(`启动场景失败：${(e as Error).message}`) }
    finally { setBusy(false) }
  }
  return <>
    <Card>
      <CardHeader className="flex-row items-center justify-between gap-3"><CardTitle className="flex items-center gap-2 text-base"><ListChecks className="size-4" />请求链场景</CardTitle><Button type="button" size="sm" variant="outline" disabled={busy || running} data-testid="scenario-create" onClick={() => edit()}><Plus className="size-3.5" />{pickedIds.length ? '从已选顺序创建' : '新建场景'}</Button></CardHeader>
      <CardContent className="space-y-3">
        <p className="text-xs text-muted-foreground">每个步骤保存独立的用例副本，可单独修改断言，不影响公共用例或其它步骤。变量只在本轮对应环境内流转，下一轮从空值重新开始。</p>
        <div className="flex flex-wrap items-center gap-2 text-xs"><Label>轮数</Label><Input aria-label="场景重复轮数" disabled={forever || busy || running} className="h-8 w-20" type="number" min={1} value={repeat} onChange={e => setRepeat(Math.max(1, Math.floor(Number(e.target.value) || 1)))} /><Label>场景轮间隔（秒）</Label><Input aria-label="场景轮间隔" disabled={busy || running} className="h-8 w-20" type="number" min={0} value={interval} onChange={e => setInterval(Math.max(0, Math.floor(Number(e.target.value) || 0)))} /><Label>普通步骤间隔（秒）</Label><Input aria-label="场景普通步骤间隔" disabled={busy || running} className="h-8 w-20" type="number" min={0} max={3600} value={stepInterval} onChange={e => setStepInterval(Math.min(3600, Math.max(0, Math.floor(Number(e.target.value) || 0))))} /><label className="flex items-center gap-1"><Checkbox checked={forever} disabled={busy || running} onCheckedChange={v => setForever(v === true)} />持续运行直到停止</label></div>
        <p className="text-xs text-muted-foreground">场景轮间隔：整条请求链（含清理）结束后，到下一轮第一步前的等待。普通步骤间隔：本轮一个普通步骤完成后，到下一个实际执行的普通步骤前的等待；原位清理按普通步骤处理，末尾兜底清理不等待。步骤内的轮询间隔不变，单步“发送前等待”额外叠加。0 秒表示不等待。</p>
        {loading && <p className="text-xs text-muted-foreground">加载场景…</p>}
        {error && <div className="flex items-center gap-2 text-xs text-red-600">{error}<Button type="button" size="sm" variant="outline" onClick={() => void load()}>重试</Button></div>}
        {!loading && !error && scenarios.length === 0 && <p className="text-xs text-muted-foreground">尚无场景。勾选用例后可沿当前顺序创建。</p>}
        <AnimatedList className="space-y-3">{scenarios.map(s => <div key={s.id} className="flex flex-wrap items-center gap-2 rounded border p-2"><div className="min-w-40 flex-1"><p className="text-sm font-medium">{s.name}</p><p className="text-xs text-muted-foreground">{s.steps.filter(step => !finalCleanup(step)).length} 个顺序步骤（含原位清理） · {s.steps.filter(finalCleanup).length} 个末尾兜底</p></div><Button aria-label={`编辑场景 ${s.name}`} type="button" size="icon" variant="ghost" disabled={busy || running} onClick={() => edit(s)}><Pencil className="size-3.5" /></Button><Button aria-label={`复制场景 ${s.name}`} type="button" size="icon" variant="ghost" disabled={busy || running} onClick={() => void duplicate(s)}><Copy className="size-3.5" /></Button><Button aria-label={`删除场景 ${s.name}`} type="button" size="icon" variant="ghost" disabled={busy || running} onClick={() => void remove(s)}><Trash2 className="size-3.5" /></Button><Button type="button" size="sm" disabled={busy || running} onClick={() => void run(s)}><Play className="size-3.5" />运行</Button></div>)}</AnimatedList>
      </CardContent>
    </Card>
    <Dialog open={open} onOpenChange={value => { if (value && !busy) setOpen(true); else if (!value) closeEditor() }}>
      <DialogContent className="flex h-[85vh] max-h-[92vh] flex-col overflow-hidden sm:max-w-6xl"><DialogHeader><DialogTitle>{editingId == null ? '新建请求链' : '编辑请求链'}</DialogTitle></DialogHeader>
        {discardPending && <UnsavedChangesNotice testId="scenario-unsaved-changes" onContinue={() => setDiscardPending(false)} onDiscard={() => { setDiscardPending(false); setOpen(false) }} />}
        <fieldset disabled={busy || discardPending} className="flex min-h-0 min-w-0 flex-1 flex-col gap-3"><Input aria-label="场景名称" placeholder="场景名称" value={name} onChange={e => setName(e.target.value)} />
        <p className="text-xs text-muted-foreground">添加用例会复制完整模板及断言到本步骤；此处修改只影响该副本。环境只保存所选引用，运行时仍读取该环境当前的变量、密钥和鉴权配置。提取值按环境隔离。末尾清理在前置失败或主动停止后仍会尝试；原位清理按顺序及普通失败、停止策略执行，不会在末尾重复。</p>
        {legacyCopyPending && <p role="status" className="text-xs text-muted-foreground">旧场景的可用来源已复制到当前草稿；点击“保存场景”后才固定，取消不改原场景。来源已删除且没有副本的步骤需重新选择。</p>}
        <div className="flex flex-wrap gap-2">
          {/* 两级选择：先分组、再用例。加完一条后**保留分组**，同组的后续用例不用再选一次。 */}
          <NativeSelect aria-label="添加场景用例分组" className={`${selectClass} min-w-0 flex-1`} value={addGroupId} onChange={e => { setAddGroupId(e.target.value); setAddCaseId('') }}><option value="">选择分组</option>{groupOptions.map(g => <option key={g.key} value={g.key}>{g.label}（{(casesByGroup.get(g.key) ?? []).length}）</option>)}</NativeSelect>
          <NativeSelect aria-label="添加场景用例" className={`${selectClass} min-w-0 flex-1`} value={addCaseId} disabled={!addGroupId} onChange={e => setAddCaseId(e.target.value)}><option value="">{addGroupId ? '选择该分组下的用例' : '请先选择分组'}</option>{(addGroupId ? casesByGroup.get(addGroupId) ?? [] : []).map(c => <option key={c.id} value={c.id}>{c.name}{c.enabled ? '' : '（未启用）'}</option>)}</NativeSelect>
          <Button type="button" variant="outline" disabled={!addCaseId} onClick={() => { setSteps(prev => [...prev, newStep(Number(addCaseId))]); setAddCaseId('') }}><Plus className="size-3.5" />添加步骤</Button>
        </div>
        <AnimatedList className="min-h-0 flex-1 space-y-3 overflow-y-auto p-1">
          {ordered(steps).map((s, i, orderedSteps) => {
            const c = cases.find(c => c.id === s.caseId)
            const snapshot = s.caseSnapshot
            const copiedEnv = envs.find(e => e.id === s.envId)
            const atEnd = finalCleanup(s)
            return <div key={s.key} data-testid={`scenario-step-${s.key}`} className={`space-y-3 rounded-lg border p-3 ${s.cleanup ? 'border-amber-500/30 bg-amber-500/5' : ''}`}>
              {(i === 0 || finalCleanup(orderedSteps[i - 1]) !== atEnd) && <p className="text-xs font-medium text-muted-foreground">{atEnd ? '清理步骤 · 本轮末尾兜底' : '顺序步骤 · 含原位清理'}</p>}
              <div className="flex items-center gap-2"><span className="text-xs text-muted-foreground">{i + 1}</span><Input aria-label={`步骤名称 ${i + 1}`} className="flex-1" value={s.name} onChange={e => patch(s.key, { name: e.target.value })} /><Button type="button" size="icon" variant="ghost" aria-label={`步骤 ${i + 1} 上移`} disabled={i === 0 || atEnd !== finalCleanup(orderedSteps[i - 1])} onClick={() => move(s.key, -1)}><ArrowUp className="size-3.5" /></Button><Button type="button" size="icon" variant="ghost" aria-label={`步骤 ${i + 1} 下移`} disabled={i === orderedSteps.length - 1 || atEnd !== finalCleanup(orderedSteps[i + 1])} onClick={() => move(s.key, 1)}><ArrowDown className="size-3.5" /></Button><Button type="button" size="icon" variant="ghost" aria-label={`删除步骤 ${i + 1}`} onClick={() => setSteps(prev => prev.filter(step => step.key !== s.key))}><Trash2 className="size-3.5" /></Button></div>
              <div className="grid gap-2 sm:grid-cols-3"><NativeSelect aria-label={`步骤用例 ${i + 1}`} className={selectClass} value={s.caseId ?? ''} onChange={e => { void replaceSource(s, Number(e.target.value)) }}>{!c && <option value={s.caseId ?? ''}>{s.caseId == null ? '独立副本（无公共来源）' : `来源 #${s.caseId} 已删除`}{snapshot ? ' · 使用已存副本' : ' · 请重新选择'}</option>}{groupOptions.map(g => <optgroup key={g.key} label={g.label}>{(casesByGroup.get(g.key) ?? []).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</optgroup>)}</NativeSelect><NativeSelect aria-label={`步骤环境 ${i + 1}`} className={selectClass} value={s.envId ?? ''} onChange={e => patch(s.key, { envId: e.target.value ? Number(e.target.value) : null })}>{!copiedEnv && <option value={s.envId ?? ''}>{s.envId == null ? '请选择执行环境' : `环境 #${s.envId} 已删除，请重新选择`}</option>}{envs.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}</NativeSelect><NativeSelect aria-label={`步骤失败策略 ${i + 1}`} className={selectClass} value={s.onFailure} onChange={e => patch(s.key, { onFailure: e.target.value as 'STOP' | 'CONTINUE' })}><option value="STOP">失败：停止本轮普通步骤</option><option value="CONTINUE">失败：继续后续步骤</option></NativeSelect></div>
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"><span>{snapshot ? `私有副本：${snapshot.name} · ${snapshot.method}` : '当前步骤尚无私有副本'}{s.caseId != null ? ` · 来源 #${s.caseId}` : ' · 无公共来源'}</span>{c && <Button type="button" size="sm" variant="outline" onClick={() => void replaceSource(s, c.id)}><Copy className="size-3.5" />重新从原用例复制</Button>}</div>
              {snapshot && <details open={assertionsBroken(snapshot.asserts) || undefined} className="space-y-3 rounded border p-3 text-xs" data-testid={`scenario-step-assertions-${s.key}`}><summary className="cursor-pointer font-medium">本步骤副本断言 · {assertionsBroken(snapshot.asserts) ? '配置损坏，需修复' : `${readAssertions(snapshot.asserts).length} 条`}</summary><p className="text-muted-foreground">仅修改本步骤，公共原用例及其它场景、步骤保持不变。源用例后续修改不会自动同步到该副本。</p><div className="grid gap-2 sm:grid-cols-2"><label className="space-y-1">期望 HTTP 状态码<Input aria-label={`步骤 ${i + 1} 期望 HTTP 状态码`} placeholder="空=不校验" value={snapshot.expectStatus ?? ''} onChange={e => patchSnapshot(s.key, { expectStatus: e.target.value })} /></label><label className="space-y-1">期望业务码<Input aria-label={`步骤 ${i + 1} 期望业务码`} placeholder="空=不校验" value={snapshot.expectCode ?? ''} onChange={e => patchSnapshot(s.key, { expectCode: e.target.value })} /></label></div>{assertionsBroken(snapshot.asserts) ? <div role="alert" className="space-y-2"><p>原断言配置无法解析，原文仍保留；明确修复前不能保存场景。</p><JsonBlock text={snapshot.asserts} empty="空" title="损坏的步骤断言" /><Button type="button" variant="outline" onClick={() => patchSnapshot(s.key, { asserts: null })}>清空损坏配置并重新编辑</Button></div> : <AssertionEditor rows={readAssertions(snapshot.asserts)} onChange={rows => patchSnapshot(s.key, { asserts: rows.length ? JSON.stringify(rows) : null })} />}</details>}
              <label className="flex items-center gap-2 text-xs"><Checkbox checked={s.independent ?? false} onCheckedChange={v => patch(s.key, { independent: v === true })} />前置失败后仍执行（独立步骤）</label>
              <label className="flex items-center gap-2 text-xs"><Checkbox checked={s.cleanup} onCheckedChange={v => patch(s.key, { cleanup: v === true, cleanupAtEnd: s.cleanupAtEnd ?? true })} />这是清理步骤</label>
              {s.cleanup && <div className="space-y-2 text-xs"><NativeSelect aria-label={`步骤 ${i + 1} 清理位置`} className={selectClass} value={s.cleanupAtEnd === false ? 'IN_PLACE' : 'AT_END'} onChange={e => patch(s.key, { cleanupAtEnd: e.target.value !== 'IN_PLACE' })}><option value="AT_END">末尾兜底（默认）</option><option value="IN_PLACE">原位执行（不下沉）</option></NativeSelect><p className="text-muted-foreground">{atEnd ? '自动排列在本轮末尾；前置失败或主动停止后仍尽力执行，实际结果以执行记录为准。' : '保留当前顺序，可上下移动；遵循本步骤失败策略、独立选项及主动停止，不在末尾再次执行。'}</p></div>}
              <div className="grid gap-3 rounded border p-3 text-xs sm:grid-cols-2">
                <label className="space-y-1">发送前等待（毫秒）<Input aria-label={`步骤 ${i + 1} 等待毫秒`} type="number" min={0} max={3600000} value={s.delayMs ?? 0} onChange={e => patch(s.key, { delayMs: Number(e.target.value) })} /></label>
                <label className="flex items-center gap-2"><Checkbox checked={s.poll != null} onCheckedChange={value => patch(s.key, { poll: value === true ? { maxAttempts: 5, intervalMs: 1000, timeoutMs: 30000, untilAsserts: '[]' } : null })} />重复查询直到条件满足</label>
                {s.poll && <div className="space-y-3 sm:col-span-2"><p className="text-muted-foreground">每次都会真正发送并留痕。仅对适合重复执行的请求启用；达到次数或总时限后失败，末尾兜底清理仍会尝试。</p><div className="grid gap-2 sm:grid-cols-3">
                  <label>最多尝试次数<Input aria-label={`步骤 ${i + 1} 轮询次数`} type="number" min={1} max={100} value={s.poll.maxAttempts} onChange={e => patch(s.key, { poll: { ...s.poll!, maxAttempts: Number(e.target.value) } })} /></label>
                  <label>间隔（毫秒）<Input aria-label={`步骤 ${i + 1} 轮询间隔`} type="number" min={0} max={60000} value={s.poll.intervalMs} onChange={e => patch(s.key, { poll: { ...s.poll!, intervalMs: Number(e.target.value) } })} /></label>
                  <label>总时限（毫秒）<Input aria-label={`步骤 ${i + 1} 轮询时限`} type="number" min={1} max={3600000} value={s.poll.timeoutMs} onChange={e => patch(s.key, { poll: { ...s.poll!, timeoutMs: Number(e.target.value) } })} /></label>
                </div><p className="font-medium">结束轮询条件</p>{assertionsBroken(s.poll.untilAsserts) ? <div role="alert" className="space-y-2"><p>原轮询断言无法解析，原文仍保留；明确修复前不能保存场景。</p><JsonBlock text={s.poll.untilAsserts} empty="空" title="损坏的轮询断言" /><Button type="button" variant="outline" onClick={() => patch(s.key, { poll: { ...s.poll!, untilAsserts: '[]' } })}>清空损坏轮询配置并重新编辑</Button></div> : <AssertionEditor rows={readAssertions(s.poll.untilAsserts)} onChange={rules => patch(s.key, { poll: { ...s.poll!, untilAsserts: JSON.stringify(rules) } })} />}</div>}
              </div>
              <ExtractorEditor rows={s.extractors ?? []} onChange={extractors => patch(s.key, { extractors })} />
            </div>
          })}
          {steps.length === 0 && <p className="p-6 text-center text-sm text-muted-foreground">请添加至少一个步骤。</p>}
        </AnimatedList>
        </fieldset>
        <DialogFooter><Button type="button" variant="outline" disabled={busy || discardPending} onClick={closeEditor}>取消</Button><Button type="button" disabled={busy || discardPending} onClick={() => void save()}>保存场景</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  </>
}
