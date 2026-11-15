import * as React from 'react'
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from './select'

type Choice = { value: string; text: string; disabled: boolean; hidden: boolean; group?: string }
const textOf = (node: React.ReactNode): string => React.Children.toArray(node).map(child =>
  React.isValidElement<{ children?: React.ReactNode }>(child) ? textOf(child.props.children) : String(child),
).join('')

function choicesOf(children: React.ReactNode, group?: string, disabled = false): Choice[] {
  const result: Choice[] = []
  React.Children.forEach(children, child => {
    if (!React.isValidElement<React.ComponentProps<'option'> & { children?: React.ReactNode; label?: string }>(child)) return
    const p = child.props
    if (child.type === 'option') {
      const text = p.label ?? textOf(p.children)
      result.push({ value: String(p.value ?? text), text, disabled: disabled || !!p.disabled, hidden: !!p.hidden, group })
    } else result.push(...choicesOf(p.children, child.type === 'optgroup' ? p.label : group, disabled || !!p.disabled))
  })
  return result
}

/** 单选下拉的统一玻璃菜单；保留真实select作为原有value/change处理与表单的桥接。 */
export const NativeSelect = React.forwardRef<HTMLSelectElement, React.ComponentPropsWithoutRef<'select'>>(function NativeSelect(
  { children, value, defaultValue, onChange, className, style, id, disabled, multiple, size, ...props }, forwarded,
) {
  const native = React.useRef<HTMLSelectElement>(null)
  const trigger = React.useRef<HTMLButtonElement>(null)
  const choices = choicesOf(children)
  const [local, setLocal] = React.useState(() => String(defaultValue ?? choices[0]?.value ?? ''))
  const selected = String(value ?? local)
  // Radix的空字符串表示清空值；编码后保留平台原有空字符串选项的独立身份。
  const encode = (v: string) => JSON.stringify([v])
  const choice = choices.find(item => item.value === selected) ?? choices[0]
  const groups: Choice[][] = []
  for (const item of choices) {
    if (!groups.length || groups.at(-1)![0].group !== item.group) groups.push([])
    groups.at(-1)!.push(item)
  }
  const data = Object.fromEntries(Object.entries(props).filter(([key]) => key.startsWith('data-')))
  const assign = React.useCallback((node: HTMLSelectElement | null) => {
    native.current = node
    if (typeof forwarded === 'function') forwarded(node)
    else if (forwarded) forwarded.current = node
  }, [forwarded])
  if (multiple || (size != null && size > 1)) return <select {...props} ref={assign} {...{ value, defaultValue, onChange, className, style, id, disabled, multiple, size }}>{children}</select>
  return <>
    <select {...props} ref={assign} value={value} defaultValue={defaultValue} disabled={disabled}
      aria-hidden="true" tabIndex={-1} style={{ display: 'none' }} data-native-select-bridge="true"
      onChange={event => { setLocal(event.currentTarget.value); onChange?.(event) }}
      onInvalid={event => { event.preventDefault(); trigger.current?.focus(); props.onInvalid?.(event) }}>
      {children}
    </select>
    <Select value={choice ? encode(choice.value) : undefined} disabled={disabled} onValueChange={encoded => {
      const next = (JSON.parse(encoded) as [string])[0]
      if (!native.current || native.current.value === next) return
      native.current.value = next
      // 真实DOM事件交给React派发，调用方仍收到select的target/currentTarget，不伪造事件。
      native.current.dispatchEvent(new Event('change', { bubbles: true }))
    }}>
      <SelectTrigger ref={trigger} id={id} className={className} style={style} title={props.title}
        aria-label={props['aria-label']} aria-labelledby={props['aria-labelledby']}
        aria-describedby={props['aria-describedby']} aria-invalid={props['aria-invalid']}
        tabIndex={props.tabIndex} autoFocus={props.autoFocus} {...data}>
        <SelectValue>{choice?.text ?? '请选择'}</SelectValue>
      </SelectTrigger>
      <SelectContent position="popper" align="start" data-native-select-menu="true">
        {groups.map((items, groupIndex) => <SelectGroup key={groupIndex}>
          {items[0].group && <SelectLabel>{items[0].group}</SelectLabel>}
          {items.filter(item => !item.hidden).map((item, index) => <SelectItem key={item.value + ':' + index} value={encode(item.value)} disabled={item.disabled}>{item.text}</SelectItem>)}
        </SelectGroup>)}
      </SelectContent>
    </Select>
  </>
})
