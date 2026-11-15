/** 将壁纸位置分成内容坐标与滚动偏移；滚动只写容器变量，不逐控件读布局。 */
type Channel = { element: HTMLElement; carrier: HTMLElement; x: string; y: string; lastX: number; lastY: number; owners: Set<HTMLElement> }
type Path = { elements: HTMLElement[]; direct: boolean }
type Binding = { parent: HTMLElement | null; generation: number; channels: Channel[]; direct: boolean }

export function createGlassScrollSpace() {
  const prefix = `--glass-scroll-${crypto.randomUUID()}`
  const channels = new Map<HTMLElement, Channel>(), bindings = new Map<HTMLElement, Binding>()
  const directOwners = new Set<HTMLElement>()
  let paths = new WeakMap<HTMLElement, Path>(), sequence = 0, generation = 0
  const write = (channel: Channel) => {
    const { scrollLeft: x, scrollTop: y } = channel.element
    if (x !== channel.lastX) { channel.carrier.style.setProperty(channel.x, `${x}px`); channel.lastX = x }
    if (y !== channel.lastY) { channel.carrier.style.setProperty(channel.y, `${y}px`); channel.lastY = y }
  }
  const release = (channel: Channel, owner: HTMLElement) => {
    channel.owners.delete(owner)
    if (channel.owners.size) return
    channel.carrier.style.removeProperty(channel.x); channel.carrier.style.removeProperty(channel.y)
    channels.delete(channel.element)
  }
  const pathOf = (element: HTMLElement | null): Path => {
    if (!element) return { elements: [], direct: false }
    const cached = paths.get(element); if (cached) return cached
    const style = getComputedStyle(element)
    // fixed以上的滚动不移动该窗口；sticky位置非线性，少量吸顶控件仍直接测量。
    const parent = style.position === 'fixed' ? { elements: [], direct: false } : pathOf(element.parentElement)
    const scrolls = element === document.scrollingElement || /auto|scroll|hidden/.test(style.overflowX + ' ' + style.overflowY)
    const path = { elements: scrolls ? [element, ...parent.elements] : parent.elements, direct: parent.direct || style.position === 'sticky' }
    paths.set(element, path); return path
  }
  const bind = (element: HTMLElement): Binding => {
    const previous = bindings.get(element)
    if (previous?.generation === generation && previous.parent === element.parentElement) return previous
    const position = getComputedStyle(element).position
    const path = position === 'fixed' ? { elements: [], direct: false } : pathOf(element.parentElement)
    const direct = position === 'sticky' || path.direct
    const next = (direct ? [] : path.elements).map(scroller => {
      let channel = channels.get(scroller)
      if (!channel) {
        const id = ++sequence
        // 不改html.style，以免触发外观设置观察器并重新同步全页。
        channel = { element: scroller, carrier: scroller === document.documentElement ? document.body : scroller,
          x: `${prefix}-${id}-x`, y: `${prefix}-${id}-y`, lastX: NaN, lastY: NaN, owners: new Set() }
        channels.set(scroller, channel)
      }
      channel.owners.add(element); write(channel); return channel
    })
    for (const channel of previous?.channels ?? []) if (!next.includes(channel)) release(channel, element)
    if (direct) directOwners.add(element); else directOwners.delete(element)
    const binding = { parent: element.parentElement, generation, channels: next, direct }
    bindings.set(element, binding); return binding
  }
  const forget = (element: HTMLElement) => {
    for (const channel of bindings.get(element)?.channels ?? []) release(channel, element)
    bindings.delete(element); directOwners.delete(element)
  }
  return {
    prepare(elements: Iterable<HTMLElement>) { for (const element of elements) bind(element) },
    position(element: HTMLElement, x: number, y: number, sx = 1, sy = 1) {
      const binding = bind(element)
      if (!binding.channels.length) return `${x}px ${y}px`
      let scrollX = 0, scrollY = 0
      for (const channel of binding.channels) {
        write(channel); scrollX += channel.element.scrollLeft; scrollY += channel.element.scrollTop
      }
      // 当前取景减去当前滚动量，得到稳定内容坐标；之后由CSS补回同一滚动量。
      const axis = (value: number, scroll: number, scale: number, name: 'x' | 'y') =>
        `calc(${(value - scroll / scale).toFixed(4)}px + (${binding.channels.map(c => `var(${c[name]}, 0px)`).join(' + ')}) / ${scale.toFixed(5)})`
      return `${axis(x, scrollX, sx, 'x')} ${axis(y, scrollY, sy, 'y')}`
    },
    update(element: HTMLElement) {
      const channel = channels.get(element)
      if (!channel) return false
      write(channel); return true
    },
    invalidate() { generation++; paths = new WeakMap() },
    directOwners,
    elements() { return bindings.keys() },
    forget,
    prune() { for (const element of bindings.keys()) if (!element.isConnected) forget(element) },
    clear() {
      for (const channel of channels.values()) { channel.carrier.style.removeProperty(channel.x); channel.carrier.style.removeProperty(channel.y) }
      channels.clear(); bindings.clear(); directOwners.clear(); paths = new WeakMap(); generation++
    },
  }
}
