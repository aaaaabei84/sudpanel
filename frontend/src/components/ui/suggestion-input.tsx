import { useContext, useId, useMemo, useRef, useState, type ComponentProps } from 'react'
import { Popover } from 'radix-ui'
import { ChevronDown } from 'lucide-react'
import { Input } from './input'
import { cn } from '@/lib/utils'
import { finishPopupEntry, usePopupEntry } from '@/lib/popup-entry'
import { PageVisibilityContext } from '@/lib/page-visibility'

/** 可自由填写的建议输入框；替代浏览器原生datalist，使展开和键盘行为由应用统一。 */
export function SuggestionInput({ value, onValueChange, suggestions, className, disabled, ...props }: Omit<ComponentProps<typeof Input>, 'value' | 'defaultValue' | 'onChange' | 'list' | 'ref'> & {
  value: string; onValueChange: (value: string) => void; suggestions: string[]
}) {
  const id = useId(), input = useRef<HTMLInputElement>(null), anchor = useRef<HTMLDivElement>(null), menu = useRef<HTMLDivElement>(null)
  const menuRef = usePopupEntry(menu)
  const visible = useContext(PageVisibilityContext)
  const [open, setOpen] = useState(false), [all, setAll] = useState(false), [active, setActive] = useState(-1)
  const choices = useMemo(() => [...new Set(suggestions)].filter(item => all || item.toLowerCase().includes(value.trim().toLowerCase())), [suggestions, value, all])
  const shown = visible && open && !disabled && choices.length > 0
  const pick = (next: string) => { onValueChange(next); setOpen(false); setActive(-1) }
  const focusChoice = (index: number) => {
    setActive(index)
    requestAnimationFrame(() => document.getElementById(`${id}-${index}`)?.scrollIntoView({ block: 'nearest' }))
  }
  return <Popover.Root open={shown} onOpenChange={setOpen}>
    <Popover.Anchor asChild><div ref={anchor} className="relative min-w-0">
      <Input {...props} ref={input} value={value} disabled={disabled} className={cn('pr-8', className)}
        role="combobox" aria-autocomplete="list" aria-haspopup="listbox" aria-expanded={shown}
        aria-controls={shown ? id : undefined} aria-activedescendant={shown && active >= 0 && choices[active] ? `${id}-${active}` : undefined}
        autoComplete="off"
        onChange={event => { onValueChange(event.target.value); setAll(false); setActive(-1); setOpen(true) }}
        onFocus={event => { props.onFocus?.(event); setAll(false); setActive(-1); setOpen(true) }}
        onKeyDown={event => {
          props.onKeyDown?.(event); if (event.defaultPrevented) return
          if (['ArrowDown', 'ArrowUp', 'Enter', 'Escape', 'Tab'].includes(event.key)) finishPopupEntry(menu.current)
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault(); setOpen(true)
            if (choices.length) focusChoice(event.key === 'ArrowDown' ? Math.min(active + 1, choices.length - 1) : active < 0 ? choices.length - 1 : Math.max(0, active - 1))
          } else if (event.key === 'Enter' && shown && active >= 0 && choices[active]) {
            event.preventDefault(); pick(choices[active])
          } else if (event.key === 'Escape' || event.key === 'Tab') setOpen(false)
        }} />
      <button type="button" disabled={disabled || !suggestions.length} aria-label="选择应用包名建议" aria-haspopup="listbox" aria-expanded={shown}
        className="absolute right-1 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground disabled:opacity-40"
        onMouseDown={event => event.preventDefault()}
        onClick={() => { if (shown) setOpen(false); else { input.current?.focus(); setAll(true); setActive(-1); setOpen(true) } }}>
        <ChevronDown className="size-3.5" />
      </button>
    </div></Popover.Anchor>
    <Popover.Portal><Popover.Content ref={menuRef} id={id} role="listbox" aria-label="应用包名建议" data-popup-motion="menu" data-slot="suggestion-content"
      side="bottom" align="start" sideOffset={4}
      className="z-50 max-h-[min(16rem,var(--radix-popover-content-available-height))] w-[var(--radix-popover-trigger-width)] min-w-56 max-w-[calc(100vw-24px)] overflow-y-auto rounded-xl border border-border/80 bg-popover p-2 text-popover-foreground"
      onOpenAutoFocus={event => event.preventDefault()} onCloseAutoFocus={event => event.preventDefault()}
      onInteractOutside={event => { if (event.detail.originalEvent.target instanceof Node && anchor.current?.contains(event.detail.originalEvent.target)) event.preventDefault() }}>
      {choices.map((item, index) => <div key={item} id={`${id}-${index}`} role="option" aria-selected={active === index}
        className={cn('relative my-1 cursor-pointer break-all rounded-lg px-3 py-2 font-mono text-xs', active === index && 'bg-accent text-accent-foreground')}
        onMouseEnter={() => setActive(index)} onMouseDown={event => { event.preventDefault(); pick(item) }}>{item}</div>)}
    </Popover.Content></Popover.Portal>
  </Popover.Root>
}
