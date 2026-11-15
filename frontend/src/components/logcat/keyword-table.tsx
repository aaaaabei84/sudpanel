import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { api, req } from '@/lib/api'
import { confirmAction } from '@/lib/confirm-action'
import type { LogcatKeyword } from '@/types'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'

const KEYWORD_COLUMNS = 'grid grid-cols-[32%_minmax(0,1fr)_14rem]'

type Props = { open: boolean; mode: 'manage' | 'select'; currentKeyword: string; rows: LogcatKeyword[]; onRows: (rows: LogcatKeyword[]) => void; onSelect: (keyword: string) => void; onOpenChange: (open: boolean) => void }
export function KeywordTable({ open, mode, currentKeyword, rows, onRows, onSelect, onOpenChange }: Props) {
  const [search, setSearch] = useState('')
  const [editing, setEditing] = useState<number | null>(null)
  const [draft, setDraft] = useState({ keyword: '', note: '' })
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const operation = useRef(false), generation = useRef(0), loadingRef = useRef(false)
  const reload = async () => {
    if (operation.current) return
    const seq = ++generation.current
    loadingRef.current = true
    setLoading(true); setError('')
    try { const values = await api.logcatKeywords(); if (seq === generation.current) onRows(values) }
    catch (e) { if (seq === generation.current) setError((e as Error).message) }
    finally { if (seq === generation.current) { loadingRef.current = false; setLoading(false) } }
  }
  useLayoutEffect(() => {
    if (!open) return
    setSearch(''); setEditing(null); setDraft({ keyword: currentKeyword, note: '' })
    void reload()
    return () => { ++generation.current; loadingRef.current = false }
    // 打开时建立一次草稿，轮询和父级列表更新不能重新初始化编辑。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return rows.filter(row => !q || `${row.keyword}\n${row.note}`.toLowerCase().includes(q))
  }, [rows, search])
  const save = async () => {
    if (operation.current || loadingRef.current || !draft.keyword.trim()) return
    const keyword = draft.keyword.trim()
    if (keyword.length > 200) { setError('关键字最多200个字符，请缩短后再保存'); return }
    if (rows.some(row => row.keyword === keyword && row.id !== editing)) { setError('该关键字已存在，请编辑已有条目'); return }
    ++generation.current
    operation.current = true; setBusy(true); setError('')
    try {
      const result = editing == null
        ? await req<{ ok: boolean; message?: string; items: LogcatKeyword[] }>('/api/logcat/keywords', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...draft, keyword, createOnly: true }) })
        : await req<{ ok: boolean; message?: string; items: LogcatKeyword[] }>(`/api/logcat/keywords/${editing}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...draft, keyword }) })
      if (!result.ok) throw new Error(result.message || '保存失败，请刷新后重试')
      onRows(result.items); setEditing(null); setDraft({ keyword: '', note: '' })
      toast.success('关键字已保存')
    } catch (e) { setError((e as Error).message) }
    finally { operation.current = false; setBusy(false) }
  }
  const remove = async (row: LogcatKeyword) => {
    if (operation.current || loadingRef.current) return
    ++generation.current
    operation.current = true; setBusy(true)
    try {
      if (!await confirmAction(`删除关键字「${row.keyword}」？当前过滤内容和已采集日志不会被清空。`)) return
      const result = await api.logcatKeywordDelete(row.id)
      onRows(result.items)
      if (editing === row.id) { setEditing(null); setDraft({ keyword: '', note: '' }) }
      toast.success(result.ok ? '关键字已删除' : '这条关键字已被删除，列表已刷新')
    } catch (e) { setError((e as Error).message) }
    finally { operation.current = false; setBusy(false) }
  }
  const selectRow = (row: LogcatKeyword) => {
    if (operation.current || loadingRef.current) return
    onSelect(row.keyword); onOpenChange(false)
  }
  return <Dialog open={open} onOpenChange={value => { if (!operation.current) onOpenChange(value) }}>
    <DialogContent className="flex max-h-[85vh] flex-col overflow-hidden sm:max-w-3xl" data-testid="logcat-keyword-menu" data-keyword-loading={loading && !busy ? 'true' : undefined} aria-busy={loading || busy} showCloseButton={!busy}>
      <DialogHeader><DialogTitle>{mode === 'select' ? '选择关键字' : '关键字表'}</DialogTitle><DialogDescription>关键字与备注保存在本机，选择后立即用于过滤；改表不会清空采集日志。</DialogDescription></DialogHeader>
      <div className="flex flex-wrap gap-2"><Input value={search} onChange={e => setSearch(e.target.value)} placeholder="搜索关键字或备注" aria-label="搜索关键字" className="min-w-0 flex-1" /><Button variant="outline" data-keyword-read-lock disabled={busy || loading} onClick={() => void reload()}>刷新</Button><Button variant="outline" data-keyword-read-lock disabled={busy || loading} onClick={() => { setEditing(null); setDraft({ keyword: '', note: '' }) }}>新增</Button></div>
      {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
      {/* 读取状态固定占位，避免每次刷新先撑高居中窗口、随后又收回。 */}
      <p role="status" aria-live="polite" className="h-4 shrink-0 text-xs leading-4 text-muted-foreground">{loading ? '正在读取关键字表…' : ''}</p>
      <div className="min-h-[80px] flex-1 overflow-auto rounded border" data-testid="logcat-keyword-list">
        {/* 普通网格行承载果冻底板，避免tr伪元素生成匿名单元格，扰乱列宽与合成。 */}
        <div role="table" aria-label="关键字表" className="w-full min-w-[36rem] p-1">
          <div role="rowgroup" className="sticky top-0 z-10 bg-background">
            <div role="row" className={`${KEYWORD_COLUMNS} text-left font-bold`} data-testid="logcat-keyword-header">
              <div role="columnheader" className="p-2">关键字</div><div role="columnheader" className="p-2">备注</div><div role="columnheader" className="p-2 pr-10 text-right"><span data-testid="logcat-keyword-actions-title" className={`inline-block text-center ${mode === 'select' ? 'w-44' : 'w-25'}`}>操作</span></div>
            </div>
          </div>
          <div role="rowgroup">{filtered.map(row => <div key={row.id} role="row" tabIndex={busy || loading ? -1 : 0} aria-label={`选择关键字 ${row.keyword}`} aria-disabled={busy || loading} data-liquid-option="keyword-row" data-testid={`logcat-keyword-row-${row.id}`} className={`${KEYWORD_COLUMNS} cursor-pointer items-center border-t text-sm hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring`} onClick={() => selectRow(row)} onKeyDown={event => { if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); selectRow(row) } }}>
            <div role="cell" className="min-w-0 p-2 font-mono"><span className="block truncate" title={row.keyword} data-testid={`logcat-keyword-item-${row.id}`}>{row.keyword}</span></div>
            <div role="cell" className="min-w-0 p-2 text-blue-600 dark:text-blue-400"><span className="block truncate" title={row.note}>{row.note || '—'}</span></div>
            <div role="cell" className="p-2 pr-4"><div className="flex items-center justify-end gap-1 whitespace-nowrap pr-6">
              {mode === 'select' && <Button variant="outline" data-keyword-read-lock className="h-10 min-w-18 shrink-0 px-4" disabled={busy || loading} data-testid={`logcat-keyword-select-${row.id}`} onClick={event => { event.stopPropagation(); selectRow(row) }}>选择</Button>}
              <Button size="sm" variant="ghost" data-keyword-read-lock className="shrink-0" disabled={busy || loading} onClick={event => { event.stopPropagation(); setEditing(row.id); setDraft({ keyword: row.keyword, note: row.note }); setError('') }}>编辑</Button>
              <Button size="sm" variant="ghost" data-keyword-read-lock className="shrink-0" disabled={busy || loading} data-testid={`logcat-keyword-del-${row.id}`} onClick={event => { event.stopPropagation(); void remove(row) }}>删除</Button>
            </div></div>
          </div>)}</div>
        </div>
        {filtered.length === 0 && <p className="p-3 text-xs text-muted-foreground">{loading ? '正在读取关键字…' : search ? '没有匹配的关键字' : '暂无关键字，可在下方新增。'}</p>}
      </div>
      <fieldset disabled={busy || loading} className="grid shrink-0 gap-2 rounded border p-3 sm:grid-cols-2"><div className="space-y-1"><Label htmlFor="keyword-table-name">{editing == null ? '新增关键字' : '编辑关键字'}</Label><Input id="keyword-table-name" data-keyword-read-lock value={draft.keyword} maxLength={200} onChange={e => setDraft(d => ({ ...d, keyword: e.target.value }))} /></div><div className="space-y-1"><Label htmlFor="keyword-table-note">备注（可选）</Label><Input id="keyword-table-note" data-keyword-read-lock value={draft.note} maxLength={200} data-testid="logcat-keyword-note" onChange={e => setDraft(d => ({ ...d, note: e.target.value }))} /></div><div className="flex gap-2 sm:col-span-2"><Button size="sm" data-keyword-read-lock={draft.keyword.trim() ? true : undefined} disabled={!draft.keyword.trim()} data-testid="logcat-keyword-save" onClick={() => void save()}>{busy ? '保存中…' : '保存关键字'}</Button>{editing != null && <Button size="sm" variant="outline" data-keyword-read-lock onClick={() => { setEditing(null); setDraft({ keyword: '', note: '' }) }}>取消编辑</Button>}</div></fieldset>
      <DialogFooter><Button variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>关闭</Button></DialogFooter>
    </DialogContent>
  </Dialog>
}
