import { useEffect, useRef, useState } from 'react'
import { Check, Palette, RotateCcw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog'
import { APPEARANCE_PRESETS, DEFAULT_APPEARANCE, appearanceBackgroundUrl, sameAppearance, type Appearance, type AppearanceBackgroundChange } from '@/lib/appearance'
import { useTheme } from '@/lib/theme'

type BackgroundDraft = { kind: 'KEEP' } | { kind: 'REMOVE' } | { kind: 'REPLACE'; file: File; url: string }
const aborted = () => new DOMException('图片读取已取消', 'AbortError')
async function localImagePreview(file: File, signal: AbortSignal): Promise<string> {
  if (!['image/png', 'image/jpeg'].includes(file.type)) throw new Error('请选择 PNG 或 JPEG 图片')
  if (!file.size || file.size > 5 * 1024 * 1024) throw new Error('图片不能为空，且不得超过 5 MiB')
  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer())
  const png = [137, 80, 78, 71, 13, 10, 26, 10].every((n, i) => bytes[i] === n)
  const jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
  if ((file.type === 'image/png' && !png) || (file.type === 'image/jpeg' && !jpeg)) throw new Error('图片内容与格式不符，请重新选择 PNG 或 JPEG 文件')
  if (signal.aborted) throw aborted()
  const url = URL.createObjectURL(file)
  try {
    await new Promise<void>((resolve, reject) => {
      const image = new Image()
      const finish = (error?: Error) => {
        signal.removeEventListener('abort', cancel); image.onload = image.onerror = null
        if (error) { image.src = ''; reject(error) } else resolve()
      }
      const cancel = () => finish(aborted())
      image.onload = () => {
        const { naturalWidth: w, naturalHeight: h } = image
        finish(!w || !h || w > 8192 || h > 8192 || w * h > 24_000_000 ? new Error('图片边长不得超过 8192 像素，总像素不得超过 2400 万') : undefined)
      }
      image.onerror = () => finish(new Error('无法读取图片，请选择有效的 PNG 或 JPEG 文件'))
      signal.addEventListener('abort', cancel, { once: true })
      if (signal.aborted) cancel(); else image.src = url
    })
    return url
  } catch (error) { URL.revokeObjectURL(url); throw error }
}
function imageDataUrl(file: File, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    const cancel = () => { reader.abort(); reject(aborted()) }
    const finish = () => { signal.removeEventListener('abort', cancel) }
    reader.onload = () => { finish(); if (typeof reader.result === 'string') resolve(reader.result); else reject(new Error('图片读取失败，请重新选择')) }
    reader.onerror = () => { finish(); reject(new Error('图片读取失败，请重新选择')) }
    reader.onabort = () => { finish(); reject(aborted()) }
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) { finish(); cancel() } else reader.readAsDataURL(file)
  })
}

export function AppearanceSettings() {
  const { snapshot, loaded, loading, saving: themeSaving, error: readError, reload, beginPreview, preview, cancelPreview, save } = useTheme()
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [readingImage, setReadingImage] = useState(false)
  const [draft, setDraft] = useState<Appearance>({ ...DEFAULT_APPEARANCE })
  const draftRef = useRef(draft)
  const [background, setBackground] = useState<BackgroundDraft>({ kind: 'KEEP' })
  const backgroundRef = useRef(background)
  const fileInput = useRef<HTMLInputElement>(null), imageTask = useRef<AbortController | null>(null)
  const [error, setError] = useState<string | null>(null)
  const initialized = useRef(false), saving = useRef(false), session = useRef(0), dialogOpen = useRef(false)
  const updateDraft = (value: Appearance) => { draftRef.current = value; setDraft(value) }
  const updateBackground = (value: BackgroundDraft) => { backgroundRef.current = value; setBackground(value) }
  const savedBackground = appearanceBackgroundUrl(snapshot.background)
  const backgroundUrl = background.kind === 'REPLACE' ? background.url : background.kind === 'REMOVE' ? null : savedBackground
  useEffect(() => {
    if (open && loaded && !loading && !initialized.current) {
      initialized.current = true; draftRef.current = { ...snapshot.settings }; setDraft(draftRef.current); beginPreview()
    }
  }, [open, loaded, loading, snapshot.settings, beginPreview])
  // Blob只属于本次草稿，不写localStorage；更换、关闭或卸载均释放。
  useEffect(() => () => { if (background.kind === 'REPLACE') URL.revokeObjectURL(background.url) }, [background])
  useEffect(() => () => { ++session.current; dialogOpen.current = false; imageTask.current?.abort(); cancelPreview() }, [cancelPreview])
  const stopImageTask = () => { imageTask.current?.abort(); imageTask.current = null; setReadingImage(false) }
  const changeOpen = (next: boolean) => {
    if (saving.current || (next && themeSaving)) return
    ++session.current; dialogOpen.current = next
    if (!next) { initialized.current = false; stopImageTask(); cancelPreview(); updateBackground({ kind: 'KEEP' }); setError(null) }
    setOpen(next)
  }
  const change = (next: Appearance) => { updateDraft(next); preview(next); setError(null) }
  const chooseImage = async (file?: File) => {
    if (!file || saving.current || !dialogOpen.current) return
    stopImageTask()
    const controller = new AbortController(), token = session.current
    imageTask.current = controller; setReadingImage(true); setError(null)
    let url: string | undefined, accepted = false
    try {
      url = await localImagePreview(file, controller.signal)
      if (controller.signal.aborted || token !== session.current) return
      updateBackground({ kind: 'REPLACE', file, url }); preview(draftRef.current, url); accepted = true
    } catch (e) {
      if (!controller.signal.aborted && token === session.current) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (url && !accepted) URL.revokeObjectURL(url)
      if (imageTask.current === controller) { imageTask.current = null; setReadingImage(false) }
    }
  }
  const removeImage = () => { stopImageTask(); updateBackground({ kind: 'REMOVE' }); preview(draftRef.current, null); setError(null) }
  const restoreDefaults = () => { removeImage(); change({ ...DEFAULT_APPEARANCE }) }
  const reread = async () => {
    if (saving.current) return
    stopImageTask()
    const token = session.current
    setError(null)
    try {
      const next = await reload()
      if (token !== session.current) return
      updateDraft({ ...next.settings }); updateBackground({ kind: 'KEEP' }); initialized.current = true
      preview(next.settings, appearanceBackgroundUrl(next.background))
    } catch (e) { if (token === session.current) setError(e instanceof Error ? e.message : String(e)) }
  }
  const commit = async () => {
    if (saving.current || readingImage || imageTask.current) return
    saving.current = true; setBusy(true); setError(null)
    const controller = new AbortController(), token = session.current
    imageTask.current = controller
    try {
      const selected = backgroundRef.current
      let backgroundChange: AppearanceBackgroundChange | undefined
      if (selected.kind === 'REMOVE') backgroundChange = { action: 'REMOVE' }
      if (selected.kind === 'REPLACE') backgroundChange = { action: 'REPLACE', dataUrl: await imageDataUrl(selected.file, controller.signal) }
      if (controller.signal.aborted || token !== session.current) return
      await save(draftRef.current, backgroundChange)
      if (token !== session.current) return
      initialized.current = false; dialogOpen.current = false; updateBackground({ kind: 'KEEP' }); setOpen(false); toast.success('外观设置已保存')
    } catch (e) { if (!controller.signal.aborted && token === session.current) setError(e instanceof Error ? e.message : String(e)) }
    finally { if (imageTask.current === controller) imageTask.current = null; saving.current = false; if (token === session.current) setBusy(false) }
  }
  const preset = APPEARANCE_PRESETS.find(item => sameAppearance({ ...item.values, mode: draft.mode }, draft))?.name || '自定义'
  return <>
    <Button variant="outline" size="sm" disabled={themeSaving} onClick={() => changeOpen(true)} title="外观设置" aria-label="外观设置" className="gap-1.5">
      <Palette className="h-4 w-4" /><span className="hidden sm:inline">外观</span>
    </Button>
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent className="flex max-h-[90svh] flex-col overflow-hidden sm:max-w-2xl" showCloseButton={!busy} data-testid="appearance-dialog">
        <DialogHeader className="shrink-0 pr-6">
          <DialogTitle>外观设置</DialogTitle>
          <DialogDescription>调整后立即预览，保存后下次打开仍生效。取消会还原；已保存的外观随完整数据备份迁移。</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-1">
          {(readError || error || snapshot.warning) && <div role="alert" className="rounded-xl border border-amber-500/40 bg-background p-3 text-sm">
            <p>{error || readError || snapshot.warning}</p>
            <Button className="mt-2" size="sm" variant="outline" disabled={busy || loading} onClick={() => void reread()}>重新加载已保存外观</Button>
          </div>}
          {!loaded && <p role="status" className="py-6 text-center text-muted-foreground">{loading ? '正在读取外观设置…' : '读取后即可调整；当前显示安全默认外观。'}</p>}
          <fieldset disabled={!loaded || loading || busy} className="min-w-0 space-y-5 disabled:opacity-60">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {([{ value: 'light', label: '浅色' }, { value: 'dark', label: '深色' }, { value: 'system', label: '跟随系统' }] as const).map(mode => <Button key={mode.value} type="button" variant={draft.mode === mode.value ? 'default' : 'outline'} aria-pressed={draft.mode === mode.value} onClick={() => change({ ...draft, mode: mode.value })}>{mode.label}</Button>)}
            </div>
            <div>
              <div className="mb-2 flex items-center justify-between text-sm"><span className="font-medium">效果预设</span><span className="text-xs text-muted-foreground" data-testid="appearance-preset">{preset}</span></div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">{APPEARANCE_PRESETS.map(item => <Button key={item.name} type="button" size="sm" variant={preset === item.name ? 'secondary' : 'outline'} aria-pressed={preset === item.name} onClick={() => change({ ...item.values, mode: draft.mode })}>{preset === item.name && <Check className="mr-1 h-3 w-3" />}{item.name}</Button>)}</div>
            </div>
            <section className="space-y-3 rounded-xl border bg-background/70 p-3" aria-label="背景图片">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-medium">背景图片</span>
                <div className="flex gap-2">
                  <Button type="button" size="sm" variant="outline" onClick={() => fileInput.current?.click()}>{backgroundUrl ? '更换图片' : '选择图片'}</Button>
                  <Button type="button" size="sm" variant="outline" disabled={!backgroundUrl && !readingImage} onClick={removeImage}>移除图片</Button>
                </div>
              </div>
              <input ref={fileInput} type="file" accept="image/png,image/jpeg" aria-label="选择背景图片" data-testid="appearance-background-input" className="hidden" onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; void chooseImage(file) }} />
              {backgroundUrl ? <img src={backgroundUrl} alt="背景图片预览" data-testid="appearance-background-preview" className="h-28 w-full rounded-lg border object-cover" /> : <div className="rounded-lg border border-dashed p-5 text-center text-sm text-muted-foreground" data-testid="appearance-background-empty">未设置图片，使用纯色背景</div>}
              <p className="text-xs leading-relaxed text-muted-foreground">PNG / JPEG，最大 5 MiB；边长不超过 8192 像素，总像素不超过 2400 万。选图只在本机预览，点击“保存外观”后保存到本机服务；取消会还原。</p>
              {readingImage && <p role="status" className="text-xs text-muted-foreground">正在读取图片…</p>}
              {draft.reducedEffects && backgroundUrl && <p className="text-xs text-muted-foreground">减少特效已暂时隐藏页面背景图，关闭后恢复。</p>}
            </section>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              {([{ key: 'backgroundA', label: '背景主色' }, { key: 'backgroundB', label: '背景辅色' }, { key: 'accent', label: '强调色' }] as const).map(item => <label key={item.key} className="rounded-xl border bg-background/70 p-3 text-sm"><span className="block font-medium">{item.label}</span><div className="mt-2 flex items-center gap-2"><input aria-label={item.label} type="color" value={draft[item.key]} onChange={e => change({ ...draft, [item.key]: e.target.value })} className="h-9 w-12 cursor-pointer rounded-md border bg-transparent p-0.5" /><span className="font-mono text-xs text-muted-foreground">{draft[item.key].toUpperCase()}</span></div></label>)}
            </div>
            <div className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
              {([{ key: 'surfaceOpacity', label: '面板不透明度', min: 0, max: 100, unit: '%' }, { key: 'controlOpacity', label: '交互控件不透明度', min: 0, max: 100, unit: '%' }, { key: 'blur', label: '模糊强度', min: 0, max: 24, unit: 'px' }, { key: 'radius', label: '卡片圆角', min: 12, max: 28, unit: 'px' }, { key: 'shadow', label: '阴影强度', min: 0, max: 100, unit: '%' }] as const).map(item => <label key={item.key} className="block text-sm"><span className="mb-2 flex items-center justify-between gap-2"><span>{item.label}</span><output className="font-mono text-xs tabular-nums text-muted-foreground">{draft[item.key]} {item.unit}</output></span><input className="w-full accent-primary" aria-label={item.label} type="range" min={item.min} max={item.max} step={1} value={draft[item.key]} onChange={e => change({ ...draft, [item.key]: Number(e.target.value) })} /></label>)}
            </div>
            <label className="flex cursor-pointer items-start gap-2 rounded-xl border bg-background/70 p-3 text-sm"><input type="checkbox" className="mt-1 accent-primary" checked={draft.reducedEffects} onChange={e => change({ ...draft, reducedEffects: e.target.checked })} /><span><span className="block font-medium">减少特效</span><span className="text-xs text-muted-foreground">关闭背景模糊和装饰动效，提高面板不透明度；采样与图表刷新频率保持原设置。</span></span></label>
            <p className="text-xs leading-relaxed text-muted-foreground">交互控件不透明度单独控制按钮、页签、选项和输入框的底色：0% 保持清透玻璃，100% 为实色底板，文字与果冻回弹不受影响。面板不透明度只控制大面板和弹窗。强调色按明暗模式校正文字对比度。</p>
          </fieldset>
        </div>
        <DialogFooter className="shrink-0 sm:justify-between">
          <Button variant="ghost" disabled={!loaded || loading || busy} onClick={restoreDefaults}><RotateCcw className="mr-1 h-3.5 w-3.5" />恢复默认</Button>
          <div className="flex gap-2"><Button variant="outline" disabled={busy} onClick={() => changeOpen(false)}>取消</Button><Button disabled={!loaded || loading || busy || readingImage} onClick={() => void commit()}>{busy ? '正在保存…' : '保存外观'}</Button></div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>
}
