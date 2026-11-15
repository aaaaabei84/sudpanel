import { useEffect, useState } from 'react'
import { ArrowLeft, ChevronLeft, ChevronRight, RefreshCw, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { PerfLiveMonitor } from '@/components/perf/perf-live-monitor'
import { confirmAction } from '@/lib/confirm-action'
import { monitorApi, monitorExportUrl, type MonitorRecord, type MonitorRecordDetail, type MonitorRecordPage, type MonitorState } from '@/lib/monitor'

export const monitorTime = (value?: string | null) => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—'
export const monitorDuration = (ms = 0) => `${Math.floor(ms / 3600000)}小时 ${Math.floor(ms / 60000) % 60}分 ${Math.floor(ms / 1000) % 60}秒`

/** 列表50条、曲线300点分页；后台存储保留整次采样，关闭弹窗不改变监测。 */
export function MonitorRecords({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [page, setPage] = useState<MonitorRecordPage | null>(null)
  const [offset, setOffset] = useState(0)
  const [selected, setSelected] = useState<string | null>(null)
  const [sampleOffset, setSampleOffset] = useState(0)
  const [detail, setDetail] = useState<MonitorRecordDetail | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [deleting, setDeleting] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    setLoading(true); setError(''); setDetail(null)
    const request = selected ? monitorApi.record(selected, sampleOffset, controller.signal) : monitorApi.records(offset, controller.signal)
    void request.then(value => {
      if (controller.signal.aborted) return
      if ('record' in value) setDetail(value)
      else {
        if (value.total > 0 && value.records.length === 0 && offset > 0) setOffset(Math.max(0, offset - 50))
        else setPage(value)
      }
    }).catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [open, offset, selected, sampleOffset, revision])

  const remove = async (record: MonitorRecord) => {
    if (deleting || !await confirmAction(`删除“${record.gameName}”的这次已保存监测记录？该记录的全部采样将一并删除。`)) return
    setDeleting(record.id); setError('')
    try { await monitorApi.deleteRecord(record.id); setRevision(value => value + 1) }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { setDeleting(null) }
  }
  const viewed: MonitorState | null = detail ? {
    sessionId: detail.record.id, status: 'STOPPED', device: detail.record.device,
    packageName: detail.record.packageName, pid: (detail.liveSampling.samples.at(-1)?.sample.quality as { pid?: number | null } | null)?.pid ?? null,
    sampleIntervalMs: detail.record.sampleIntervalMs, startedAt: detail.record.startedAt, updatedAt: detail.record.endedAt,
    message: '', liveSampling: detail.liveSampling,
  } : null
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="flex max-h-[90dvh] flex-col overflow-hidden sm:max-w-6xl" data-testid="monitor-records-dialog">
      <DialogHeader><DialogTitle>监测历史记录</DialogTitle></DialogHeader>
      <div className="flex flex-wrap items-center gap-2">
        {selected && <Button size="sm" variant="outline" onClick={() => { setSelected(null); setDetail(null) }}><ArrowLeft className="mr-1 h-3.5 w-3.5" />返回记录列表</Button>}
        <Button size="sm" variant="outline" disabled={loading} onClick={() => setRevision(value => value + 1)}><RefreshCw className="mr-1 h-3.5 w-3.5" />刷新</Button>
        <span className="text-xs text-muted-foreground">记录保存在本机，重启后仍可查看，完整数据备份会一并保留。</span>
      </div>
      {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
      {loading && <p role="status" className="text-sm text-muted-foreground">正在读取监测记录…</p>}
      <div className="min-h-0 flex-1 overflow-y-auto pr-1">
        {!selected && page && <div className="space-y-3" data-testid="monitor-record-list">
          {page.records.length === 0 && <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">还没有监测记录。开始监测后会自动保存，也可以命名保存一个快照。</p>}
          {page.records.map(record => <div key={record.id} className="flex flex-wrap items-center gap-3 rounded-xl border p-3" data-testid="monitor-record-row">
            <div className="min-w-0 flex-1 space-y-1">
              <p className="break-words font-semibold">{record.autoSaved ? `自动监测 · ${monitorTime(record.startedAt)}` : record.gameName}</p>
              <p className="text-xs text-muted-foreground">监测 {monitorTime(record.startedAt)} 至 {monitorTime(record.endedAt)} · {monitorDuration(record.durationMs)} · {record.sampleCount.toLocaleString()} 点</p>
              <p className="break-all text-xs text-muted-foreground">{record.packageName} · 目标间隔 {record.sampleIntervalMs}ms · 保存于 {monitorTime(record.savedAt)}</p>
              {record.autoSaved && <p className="text-xs text-muted-foreground">自动保存 · {record.captureState === 'RUNNING' ? '采集中' : record.captureState === 'WAIT_DEVICE' || record.captureState === 'WAIT_APP' ? '等待恢复' : record.captureState === 'ERROR' ? '异常停止' : '已保存'}{record.stopReason ? ` · ${record.stopReason}` : ''}</p>}
              {record.note && <p className="whitespace-pre-wrap break-words text-sm">备注：{record.note}</p>}
            </div>
            <Button size="sm" disabled={record.sampleCount === 0} onClick={() => { setSelected(record.id); setSampleOffset(0) }} data-testid="monitor-record-view">查看曲线</Button>
            <Button asChild size="sm" variant="outline"><a href={monitorExportUrl(record.id, true)} data-testid="monitor-record-export-csv">导出CSV</a></Button>
            <Button asChild size="sm" variant="outline"><a href={monitorExportUrl(record.id, true, 'zip')}>结果包</a></Button>
              <Button asChild size="sm" variant="outline"><a href={monitorExportUrl(record.id, true, 'html')} data-testid="monitor-record-export-html">导出 HTML</a></Button>
            <Button size="sm" variant="ghost" disabled={deleting != null} onClick={() => void remove(record)} aria-label={`删除${record.gameName}的监测记录`}><Trash2 className="h-4 w-4" /></Button>
          </div>)}
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>共 {page.total} 条，当前 {page.records.length ? page.offset + 1 : 0}–{page.offset + page.records.length} 条</span>
            <div className="flex gap-2"><Button variant="outline" size="sm" disabled={loading || offset === 0} onClick={() => setOffset(Math.max(0, offset - 50))}>上一页</Button><Button variant="outline" size="sm" disabled={loading || offset + 50 >= page.total} onClick={() => setOffset(offset + 50)}>下一页</Button></div>
          </div>
        </div>}
        {detail && <div className="space-y-3" data-testid="monitor-record-detail">
          <div className="space-y-1 rounded-xl border p-3"><p className="font-semibold">{detail.record.gameName}</p><p className="text-xs text-muted-foreground">监测 {monitorTime(detail.record.startedAt)} 至 {monitorTime(detail.record.endedAt)} · {monitorDuration(detail.record.durationMs)} · 共 {detail.record.sampleCount.toLocaleString()} 点</p>{detail.record.note && <p className="whitespace-pre-wrap break-words text-sm">备注：{detail.record.note}</p>}</div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Button asChild variant="outline" size="sm"><a href={monitorExportUrl(detail.record.id, true)}>导出整次CSV</a></Button>
            <Button asChild variant="outline" size="sm"><a href={monitorExportUrl(detail.record.id, true, 'zip')}>完整结果包</a></Button>
              <Button asChild variant="outline" size="sm"><a href={monitorExportUrl(detail.record.id, true, 'html')} data-testid="monitor-record-export-html-detail">导出 HTML</a></Button>
            <Button variant="outline" size="sm" disabled={loading || sampleOffset === 0} onClick={() => setSampleOffset(Math.max(0, sampleOffset - 300))}><ChevronLeft className="mr-1 h-3.5 w-3.5" />上一片段</Button>
            <span>第 {sampleOffset + 1}–{sampleOffset + detail.liveSampling.samples.length} 点 / {detail.record.sampleCount} 点</span>
            <Button variant="outline" size="sm" disabled={loading || sampleOffset + 300 >= detail.record.sampleCount} onClick={() => setSampleOffset(sampleOffset + 300)}>下一片段<ChevronRight className="ml-1 h-3.5 w-3.5" /></Button>
            <Button variant="ghost" size="sm" disabled={loading || sampleOffset === 0} onClick={() => setSampleOffset(0)}>最早片段</Button>
            <Button variant="ghost" size="sm" disabled={loading || sampleOffset === Math.floor((detail.record.sampleCount - 1) / 300) * 300} onClick={() => setSampleOffset(Math.floor((detail.record.sampleCount - 1) / 300) * 300)}>最后片段</Button>
          </div>
          <PerfLiveMonitor key={detail.liveSampling.streamId} monitor={viewed} active={open} historical />
        </div>}
      </div>
    </DialogContent>
  </Dialog>
}
