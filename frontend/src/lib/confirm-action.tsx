import { useSyncExternalStore } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'

type Confirmation = { id: number; message: string; resolve: (accepted: boolean) => void }
let sequence = 0
let queue: Confirmation[] = []
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
const snapshot = () => queue[0] ?? null
const notify = () => listeners.forEach(listener => listener())

/** 异步确认保持平台内的焦点和居中位置，不调用浏览器原生确认框。 */
export function confirmAction(message: string): Promise<boolean> {
  return new Promise(resolve => {
    queue = [...queue, { id: ++sequence, message, resolve }]
    notify()
  })
}

export function ConfirmActionHost() {
  const current = useSyncExternalStore(subscribe, snapshot, () => null)
  const finish = (accepted: boolean) => {
    if (!current || queue[0]?.id !== current.id) return
    queue = queue.slice(1)
    current.resolve(accepted)
    notify()
  }
  return <Dialog open={current != null} onOpenChange={open => { if (!open) finish(false) }}>
    <DialogContent key={current?.id} className="max-h-[85vh] overflow-y-auto sm:max-w-md" data-testid="action-confirmation">
      <DialogHeader><DialogTitle>请确认</DialogTitle><DialogDescription className="whitespace-pre-wrap break-words">{current?.message}</DialogDescription></DialogHeader>
      <DialogFooter><Button autoFocus variant="outline" onClick={() => finish(false)}>取消</Button><Button onClick={() => finish(true)}>确认</Button></DialogFooter>
    </DialogContent>
  </Dialog>
}
