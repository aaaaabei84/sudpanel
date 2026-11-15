import { useLayoutEffect, useRef } from 'react'
import { createSmoothRefractionMap } from '@/lib/smooth-refraction'
import { crispOffset, jellyStep } from '@/lib/jelly-motion'
import { createGlassScrollSpace } from '@/lib/glass-scroll-space'

type Motion = { element: HTMLElement; kind: 'option' | 'surface'; started: number; x: number; y: number; sx: number; sy: number; vx: number; vy: number; vsx: number; vsy: number; tsx: number; tsy: number }
type Geometry = { rect: DOMRect; width: number; height: number; left: number; top: number }
type MaterialBox = { width: number; height: number; radius: number; positionStatic: boolean }
const SURFACE = '[data-slot="card"],[data-slot="dialog-content"],[data-slot="select-content"],[data-slot="sheet-content"],.glass-panel,.glass-card,[role="listbox"],[data-popup-motion]'
const OPTION = '[data-liquid-option],[data-slot="sidebar-menu-button"],[role="tab"],[data-slot="select-item"],[role="option"],[data-slot="dropdown-menu-item"],[data-slot="command-item"],button,[role="button"],summary,[data-slot="button"],input:is([type="checkbox"],[type="radio"]):not([aria-hidden="true"])'
const ROW = '[data-liquid-option="case-row"],[data-liquid-option="case-group"]'
const FLAT_CHECK = '[data-slot="checkbox"],input[type="checkbox"],input[type="radio"]'
const effectsOff = (element: Element | null) => !!element?.closest('[data-liquid-effects="off"]')
const clamp = (n: number, limit: number) => Math.max(-limit, Math.min(limit, n))

/** 材质常驻可见控件，悬停轻弹、按下强弹；文字只平移，形变留在玻璃底板。 */
export function LiquidGlassEffects() {
  const definitions = useRef<SVGDefsElement>(null)
  useLayoutEffect(() => {
    const media = matchMedia('(prefers-reduced-motion: reduce)')
    const scrollSpace = createGlassScrollSpace()
    const states = new Map<HTMLElement, Motion>()
    const materials = new Map<HTMLElement, { key: string; filter: SVGFilterElement }>()
    const pendingMaterials = new Map<HTMLElement, { key: string; filter: SVGFilterElement; ready?: boolean }>()
    const materialQueue = new Set<HTMLElement>()
    const queuedBoxes = new Map<HTMLElement, MaterialBox>()
    let materialTask = 0, materialCommit = 0
    const materialCohorts = new Set<Set<HTMLElement>>()
    const cohortOf = new Map<HTMLElement, Set<HTMLElement>>()
    const leaveCohort = (element: HTMLElement) => {
      const cohort = cohortOf.get(element)
      cohort?.delete(element); cohortOf.delete(element)
      if (cohort && !cohort.size) materialCohorts.delete(cohort)
    }
    // 一次可见区通知是一批；后续滚动或页面的新成员不扩大已在准备的批次。
    const commitMaterials = () => {
      materialCommit = 0
      if (disposed || disabled()) return
      for (const cohort of materialCohorts) {
        for (const element of cohort) if (!element.isConnected || effectsOff(element) || !(visibleOptions.has(element) || visibleSurfaces.has(element))) {
          pendingMaterials.get(element)?.filter.remove(); pendingMaterials.delete(element); leaveCohort(element)
        }
        if ([...cohort].some(element => materialQueue.has(element) || !pendingMaterials.get(element)?.ready)) continue
        for (const element of cohort) {
          const pending = pendingMaterials.get(element)!
          pendingMaterials.delete(element); cohortOf.delete(element)
          if (!element.isConnected || effectsOff(element) || !(visibleOptions.has(element) || visibleSurfaces.has(element))) { pending.filter.remove(); continue }
          const previous = materials.get(element)?.filter
          materials.set(element, pending)
          setStyle(element, '--liquid-refraction', `url("#${pending.filter.id}")`)
          previous?.remove()
        }
        materialCohorts.delete(cohort)
      }
    }
    const scheduleMaterialCommit = () => { if (!materialCommit && !disposed && !disabled()) materialCommit = requestAnimationFrame(commitMaterials) }
    const watched = new Set<HTMLElement>()
    const placementObservers = new Map<HTMLElement, MutationObserver>()
    const visibleOptions = new Set<HTMLElement>()
    const visibleSurfaces = new Set<HTMLElement>()
    // 相同几何共用法线图及解码；滤镜仍逐控件持有。双上限避免窗口缩放留下无界缓存。
    const maps = new Map<string, { url: string; ready: Promise<void>; bytes: number }>()
    let mapBytes = 0
    const decodeTimers = new Set<number>()
    const normalMap = (key: string, width: number, height: number, radius: number, option: boolean) => {
      let entry = maps.get(key)
      if (entry) { maps.delete(key); maps.set(key, entry); return entry }
      const url = createSmoothRefractionMap(width, height, radius, option ? { bandPx: Math.min(14, height * .28), edgeMask: true } : { edgeMask: true }).pngDataUrl
      const decoded = new Image(); decoded.src = url
      const ready = new Promise<void>((resolve, reject) => {
        const timeout = window.setTimeout(() => { decodeTimers.delete(timeout); reject(new Error('玻璃贴图解码超时')) }, 5000)
        decodeTimers.add(timeout)
        void Promise.resolve().then(() => decoded.decode()).then(resolve, reject).finally(() => { clearTimeout(timeout); decodeTimers.delete(timeout) })
      })
      entry = { url, ready, bytes: url.length * 2 }
      maps.set(key, entry); mapBytes += entry.bytes
      while (maps.size > 256 || mapBytes > 4 * 1024 * 1024) {
        const oldest = maps.keys().next().value!
        mapBytes -= maps.get(oldest)!.bytes; maps.delete(oldest)
      }
      const created = entry
      void entry.ready.catch(() => { if (maps.get(key) === created) { maps.delete(key); mapBytes -= created.bytes } })
      return entry
    }
    const prefix = "liquid-" + crypto.randomUUID()
    let nextFilter = 0
    let wallpaper: HTMLImageElement | null = null, wallpaperSource = '', disposed = false
    // 子选项不能穿过父级backdrop root取景。只复用当前本机壁纸，不截屏、不复制正文。
    const readWallpaper = () => {
      const source = document.documentElement.style.getPropertyValue('--page-background-image').trim()
      if (source === wallpaperSource) return
      wallpaperSource = source
      if (!source.startsWith('url(')) {
        wallpaper = null
        for (const element of watched) delete element.dataset.liquidOptionWallpaper
        geometryDirty = true; schedule(); return
      }
      let url: string
      try {
        url = JSON.parse(source.slice(4, -1))
        if (typeof url !== 'string' || new URL(url, location.href).origin !== location.origin) return
      } catch { return }
      const image = new Image()
      const loaded = () => {
        if (disposed || wallpaperSource !== source || !image.naturalWidth || !image.naturalHeight || wallpaper === image) return
        wallpaper = image
        syncWallpaper([...visibleSurfaces, ...visibleOptions])
      }
      image.onload = loaded
      image.src = url
      if (image.complete) loaded()
    }
    const setStyle = (element: HTMLElement, key: string, value: string) => {
      if (element.style.getPropertyValue(key) !== value) element.style.setProperty(key, value)
    }
    const restScale = (element: HTMLElement) => 1 + Math.min(5 / Math.max(1, element.clientWidth), .06)
    const geometry = (element: HTMLElement): Geometry => ({ rect: element.getBoundingClientRect(), width: element.clientWidth, height: element.clientHeight, left: element.clientLeft, top: element.clientTop })
    const alignWallpaper = (element: HTMLElement, box: Geometry, sx: number, sy: number) => {
      if (!wallpaper) return
      const vw = innerWidth, vh = innerHeight
      const cover = Math.max(vw / wallpaper.naturalWidth, vh / wallpaper.naturalHeight)
      const width = wallpaper.naturalWidth * cover, height = wallpaper.naturalHeight * cover
      // 抵消底板弹性缩放，中心仍与视口壁纸对齐，仅滤镜边带产生透镜变形。
      const left = box.rect.left + box.left + box.width * (1 - sx) / 2
      const top = box.rect.top + box.top + box.height * (1 - sy) / 2
      setStyle(element, '--option-image-size', `${width / sx}px ${height / sy}px`)
      setStyle(element, '--option-image-position', scrollSpace.position(element, ((vw - width) / 2 - left) / sx, ((vh - height) / 2 - top) / sy, sx, sy))
      if (element.dataset.liquidOptionWallpaper !== 'true') element.dataset.liquidOptionWallpaper = 'true'
    }
    const alignSurface = (element: HTMLElement, box: Geometry) => {
      const css = getComputedStyle(element), body = getComputedStyle(document.body)
      setStyle(element, '--scene-color', body.backgroundColor)
      setStyle(element, '--scene-radius', css.borderRadius)
      setStyle(element, '--scene-image', wallpaper ? `url(${JSON.stringify(wallpaper.currentSrc || wallpaper.src)})` : 'none')
      setStyle(element, '--scene-shade', wallpaper ? body.getPropertyValue('--wallpaper-shade').trim() : 'transparent')
      if (wallpaper) {
        const cover = Math.max(innerWidth / wallpaper.naturalWidth, innerHeight / wallpaper.naturalHeight)
        const width = wallpaper.naturalWidth * cover, height = wallpaper.naturalHeight * cover
        setStyle(element, '--scene-size', `${width}px ${height}px`)
        setStyle(element, '--scene-position', scrollSpace.position(element, (innerWidth - width) / 2 - box.rect.left - box.left, (innerHeight - height) / 2 - box.rect.top - box.top))
      }
      element.dataset.liquidScene = 'true'
    }
    const syncWallpaper = (elements: Iterable<HTMLElement>) => {
      const frames = Array.from(elements).filter(element => watched.has(element) && (visibleOptions.has(element) || visibleSurfaces.has(element)) && element.isConnected).map(element => ({ element, box: geometry(element), motion: states.get(element) }))
      scrollSpace.prepare(frames.map(({ element }) => element))
      for (const { element, box, motion } of frames) {
        if (visibleOptions.has(element)) alignWallpaper(element, box, motion?.sx ?? 1 + Math.min(5 / Math.max(1, box.width), .06), motion?.sy ?? 1.06)
        else alignSurface(element, box)
      }
    }
    const materialBox = (element: HTMLElement): MaterialBox => {
      const style = getComputedStyle(element)
      return { width: element.clientWidth, height: element.clientHeight, radius: parseFloat(style.borderTopLeftRadius) || 24, positionStatic: style.position === 'static' }
    }
    const makeFilter = (element: HTMLElement, box = materialBox(element)) => {
      if (!definitions.current || !element.isConnected || effectsOff(element)) return null
      const { width, height, radius } = box
      if (!width || !height) return null
      const option = element.matches(OPTION), key = `${option ? 'option' : 'surface'}:${width}:${height}:${radius}`
      if (materials.get(element)?.key === key) {
        pendingMaterials.get(element)?.filter.remove(); pendingMaterials.delete(element)
        leaveCohort(element); scheduleMaterialCommit()
        return materials.get(element)!.filter
      }
      if (pendingMaterials.get(element)?.key === key) return null
      pendingMaterials.get(element)?.filter.remove()
      const cachedMap = normalMap(key, width, height, radius, option)
      const ns = "http://www.w3.org/2000/svg", filter = document.createElementNS(ns, "filter")
      const id = prefix + "-" + ++nextFilter
      Object.entries({ id, x: "0", y: "0", width: String(width), height: String(height), filterUnits: "userSpaceOnUse", primitiveUnits: "userSpaceOnUse", "color-interpolation-filters": "sRGB" }).forEach(([k,v])=>filter.setAttribute(k,v))
      const map = document.createElementNS(ns,"feImage")
      Object.entries({ href: cachedMap.url, x:"0", y:"0", width:String(width), height:String(height), preserveAspectRatio:"none", result:"normals" }).forEach(([k,v])=>map.setAttribute(k,v))
      const balance = document.createElementNS(ns, 'feComponentTransfer')
      balance.setAttribute('in', 'normals'); balance.setAttribute('result', 'normals')
      for (const channel of ['feFuncR', 'feFuncG']) {
        const transfer = document.createElementNS(ns, channel)
        transfer.setAttribute('type', 'linear'); transfer.setAttribute('slope', '1')
        // PNG的128/255不是精确0.5；所有透镜均须校正，防高对比图案中心亚像素漂移。
        transfer.setAttribute('intercept', String(.5 - 128 / 255)); balance.append(transfer)
      }
      const bend = document.createElementNS(ns,"feDisplacementMap")
      // 边带稍加强；微小控件按短边限幅，避免采样跨过对边。中心继续原图直通。
      const refraction = option ? -Math.min(48, Math.min(width, height) * 1.6) : 44
      Object.entries({ in:"SourceGraphic", in2:"normals", scale:String(refraction), xChannelSelector:"R", yChannelSelector:"G", result: 'bent' }).forEach(([k,v])=>bend.setAttribute(k,v))
      filter.append(map, balance, bend)
      {
        const mask = document.createElementNS(ns, 'feColorMatrix')
        Object.entries({ in: 'normals', type: 'matrix', values: '0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 1 0 0', result: 'edge-mask' }).forEach(([k,v]) => mask.setAttribute(k,v))
        const edge = document.createElementNS(ns, 'feComposite'), center = document.createElementNS(ns, 'feComposite')
        Object.entries({ in: 'bent', in2: 'edge-mask', operator: 'in', result: 'glass-edge' }).forEach(([k,v]) => edge.setAttribute(k,v))
        Object.entries({ in: 'SourceGraphic', in2: 'edge-mask', operator: 'out', result: 'flat-center' }).forEach(([k,v]) => center.setAttribute(k,v))
        // 算术相加保留精确互补Alpha；普通over会把半透明边带再次压暗。
        const join = document.createElementNS(ns, 'feComposite')
        Object.entries({ in: 'flat-center', in2: 'glass-edge', operator: 'arithmetic', k1: '0', k2: '1', k3: '1', k4: '0' }).forEach(([k,v]) => join.setAttribute(k,v))
        filter.append(mask, edge, center, join)
      }
      // 新贴图加载完成再原子切换；先删旧filter会在ResizeObserver连续回调间露出空材质。
      pendingMaterials.set(element, { key, filter })
      // feImage未被filter引用时Chromium不会派发load；先用普通Image解码同一PNG。
      void cachedMap.ready.then(() => {
        if (disposed || disabled() || effectsOff(element) || pendingMaterials.get(element)?.filter !== filter) {
          if (pendingMaterials.get(element)?.filter === filter) { pendingMaterials.delete(element); leaveCohort(element); scheduleMaterialCommit() }
          filter.remove(); return
        }
        if (!element.isConnected || !(option ? visibleOptions : visibleSurfaces).has(element)) {
          pendingMaterials.delete(element); leaveCohort(element); filter.remove(); scheduleMaterialCommit(); return
        }
        pendingMaterials.get(element)!.ready = true
        scheduleMaterialCommit()
      }).catch(() => {
        if (pendingMaterials.get(element)?.filter === filter) { pendingMaterials.delete(element); leaveCohort(element) }
        filter.remove(); scheduleMaterialCommit()
      })
      definitions.current.append(filter)
      return filter
    }
    const cancelMaterialTask = () => {
      cancelAnimationFrame(materialTask)
      materialTask = 0; materialQueue.clear(); queuedBoxes.clear()
      cancelAnimationFrame(materialCommit); materialCommit = 0
      materialCohorts.clear(); cohortOf.clear()
    }
    const flushMaterials = () => {
      materialTask = 0
      if (disposed || disabled()) { materialQueue.clear(); queuedBoxes.clear(); return }
      const started = performance.now()
      let count = 0
      for (const element of materialQueue) if (!element.isConnected || effectsOff(element) || !(visibleOptions.has(element) || visibleSurfaces.has(element))) { materialQueue.delete(element); queuedBoxes.delete(element) }
      // IO/RO已批量读取几何，排队时保留最新值，避免每帧重复强制计算相同样式。
      const batch = Array.from(materialQueue).slice(0, 32).map(element => ({ element, box: queuedBoxes.get(element)! }))
      for (const { element, box } of batch) {
        materialQueue.delete(element); queuedBoxes.delete(element)
        if (!box.width || !box.height) { pendingMaterials.get(element)?.filter.remove(); pendingMaterials.delete(element); leaveCohort(element); continue }
        try { makeFilter(element, box) } catch { leaveCohort(element) /* 保留原材质，等待下次几何更新 */ }
        // 可见材质不等待空闲期；冷图也共用4ms预算，避免一张小图占满一个回调。
        if (++count >= 32 || performance.now() - started >= 4) break
      }
      if (materialQueue.size) scheduleMaterials()
      scheduleMaterialCommit()
    }
    const scheduleMaterials = () => {
      if (materialTask || disposed) return
      materialTask = requestAnimationFrame(flushMaterials)
    }
    const requestMaterial = (element: HTMLElement, box = materialBox(element), cohort = new Set<HTMLElement>()) => {
      // 小勾选框的CSS明确不使用独立滤镜，不能让这些无用任务拖住整行材质。
      if (disposed || disabled() || effectsOff(element) || !box.width || !box.height || element.matches(FLAT_CHECK)) return
      // 布局先变、法线图后解码。旧滤镜的像素边界必须同帧覆盖新尺寸，
      // 否则高级筛选等展开时，新露出的区域会先失去玻璃，再突然补上。
      const currentFilter = materials.get(element)?.filter
      if (currentFilter) {
        for (const node of [currentFilter, currentFilter.querySelector('feImage')]) if (node) {
          if (node.getAttribute('width') !== String(box.width)) node.setAttribute('width', String(box.width))
          if (node.getAttribute('height') !== String(box.height)) node.setAttribute('height', String(box.height))
        }
      }
      const key = `${element.matches(OPTION) ? 'option' : 'surface'}:${box.width}:${box.height}:${box.radius}`
      if (materials.get(element)?.key === key) {
        materialQueue.delete(element); queuedBoxes.delete(element)
        pendingMaterials.get(element)?.filter.remove(); pendingMaterials.delete(element)
        leaveCohort(element); scheduleMaterialCommit()
        return
      }
      if (pendingMaterials.get(element)?.key === key) { materialQueue.delete(element); queuedBoxes.delete(element); return }
      // 初次RO会重复通知已排队节点；更新几何，保留原可见批次。
      queuedBoxes.set(element, box)
      if (materialQueue.has(element)) return
      pendingMaterials.get(element)?.filter.remove(); pendingMaterials.delete(element)
      leaveCohort(element); cohort.add(element); materialCohorts.add(cohort); cohortOf.set(element, cohort)
      materialQueue.add(element)
      scheduleMaterials()
    }
    const entering = new Set<HTMLElement>()
    let frame = 0, last = 0, geometryDirty = false
    let latest: { x: number; y: number; bounce: boolean } | null = null
    let pointer: { x: number; y: number } | null = null
    let hovered: HTMLElement | null = null, current: HTMLElement | null = null
    const disabled = () => media.matches || document.documentElement.dataset.reducedEffects === 'true'
    const hideHighlight = () => {
      if (hovered) { delete hovered.dataset.liquidHover; if (!states.has(hovered)) delete hovered.dataset.liquidMotion }
      if (current) delete current.dataset.liquidOptionActive
      hovered = current = null
    }
    const clearMotion = (s: Motion) => {
      const e = s.element
      if (hovered !== e) delete e.dataset.liquidMotion
      delete e.dataset.liquidFollow; delete e.dataset.liquidOptionMotion
      for (const key of ['x', 'y', 'base-x', 'base-y']) e.style.removeProperty('--jelly-' + key)
      if (s.kind === 'option') {
        setStyle(e, '--option-sx', restScale(e).toFixed(5)); setStyle(e, '--option-sy', '1.06000')
      }
    }
    // 失焦/移出仅收掉高光和运动，不能把常态玻璃切回另一种按钮外观。
    const reset = () => { cancelAnimationFrame(frame); frame = 0; last = 0; states.forEach(clearMotion); states.clear(); latest = pointer = null; hideHighlight(); syncWallpaper(visibleOptions) }
    const spring = (s: Motion, value: 'x' | 'y' | 'sx' | 'sy', velocity: 'vx' | 'vy' | 'vsx' | 'vsy', target: number, dt: number) => {
      const next = jellyStep(s[value], s[velocity], target, dt)
      s[value] = next.value; s[velocity] = next.velocity
      return Math.abs(target - s[value]) + Math.abs(s[velocity]) * .01
    }
    const tick = (now: number) => {
      frame = -1
      if (disabled()) { changed(); return }
      if (latest) { const point = latest; latest = null; update(point.x, point.y, point.bounce) }
      for (const element of entering) if (!element.isConnected || !element.getAnimations().some(a => a.playState === 'running')) entering.delete(element)
      let syncAll = geometryDirty || entering.size > 0
      geometryDirty = false
      const moved = new Set<HTMLElement>()
      // 本帧先读可见性，再集中写位移，最后统一读取取景几何。
      const motionFrames = Array.from(states.values(), s => ({ s, visible: s.element.isConnected && s.element.getClientRects().length > 0 }))
      const dt = (now - (last || now - 16)) / 1000; last = now
      for (const { s, visible } of motionFrames) {
        if (!visible) { clearMotion(s); states.delete(s.element); continue }
        let energy = spring(s, 'x', 'vx', 0, dt) + spring(s, 'y', 'vy', 0, dt)
          + spring(s, 'sx', 'vsx', s.tsx, dt) + spring(s, 'sy', 'vsy', s.tsy, dt)
        if (now - s.started > 1600 || energy <= .002) {
          s.x = s.y = 0; s.sx = s.tsx; s.sy = s.tsy
          s.vx = s.vy = s.vsx = s.vsy = 0; energy = 0
        }
        const e = s.element
        setStyle(e, '--jelly-x', crispOffset(s.x, devicePixelRatio).toFixed(3) + 'px')
        setStyle(e, '--jelly-y', crispOffset(s.y, devicePixelRatio).toFixed(3) + 'px')
        if (s.kind === 'option') {
          setStyle(e, '--option-sx', s.sx.toFixed(5)); setStyle(e, '--option-sy', s.sy.toFixed(5))
          moved.add(e)
        } else moved.add(e)
        if (energy <= .002) { clearMotion(s); states.delete(e) }
      }
      if (!syncAll) for (const element of [...visibleOptions, ...visibleSurfaces]) {
        if ([...moved].some(parent => parent !== element && parent.contains(element))) moved.add(element)
      }
      syncWallpaper(syncAll ? [...visibleOptions, ...visibleSurfaces] : moved)
      if (states.size || latest || geometryDirty || entering.size) frame = requestAnimationFrame(tick)
      else { frame = 0; last = 0 }
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(tick) }
    const kick = (element: HTMLElement, kind: Motion['kind'], strength: number, nx = 0) => {
      if (effectsOff(element)) return
      let s = states.get(element)
      if (!s) {
        const css = getComputedStyle(element), original = css.translate === 'none' ? ['0px', '0px'] : css.translate.split(/\s+/)
        setStyle(element, '--jelly-base-x', original[0]); setStyle(element, '--jelly-base-y', original[1] ?? '0px')
        const sx = kind === 'option' ? restScale(element) : 1, sy = kind === 'option' ? 1.06 : 1
        s = { element, kind, started: 0, x: 0, y: 0, sx, sy, vx: 0, vy: 0, vsx: 0, vsy: 0, tsx: sx, tsy: sy }
        states.set(element, s)
      }
      s.started = performance.now()
      s.vx = kind === 'option' ? nx * 20 * strength : 0
      s.vy = (kind === 'option' ? -75 : -22) * strength
      s.vsx = kind === 'option' ? .8 * strength * Math.min(1, 160 / Math.max(1, element.clientWidth)) : 0; s.vsy = kind === 'option' ? -1.8 * strength : 0
      element.dataset.liquidFollow = kind
      if (kind === 'option') element.dataset.liquidOptionMotion = 'true'
      else element.dataset.liquidMotion = 'true'
      schedule()
    }
    const eligibleOption = (target: Element | null) => {
      if (effectsOff(target)) return null
      const element = target?.closest<HTMLElement>(OPTION)
      if (!element || element.matches(':disabled,[aria-disabled="true"],[data-disabled]')) return null
      // 框和文字属于同一选择行，共用弹簧；框内移动不会重复踢动，也不带动父窗口。
      const row = element.matches('[data-slot="checkbox"],input[type="checkbox"],input[type="radio"]')
        ? element.parentElement?.closest<HTMLElement>('[data-liquid-option="walk-point"],[data-liquid-option="case-row"],[data-liquid-option="game-row"]')
        : null
      return row ?? element
    }
    const update = (x: number, y: number, bounce: boolean) => {
      const target = document.elementFromPoint(x, y), option = eligibleOption(target)
      const panel = effectsOff(target) ? null : target?.closest<HTMLElement>(SURFACE) ?? null
      if (hovered !== panel) {
        if (hovered) { delete hovered.dataset.liquidHover; if (!states.has(hovered)) delete hovered.dataset.liquidMotion }
        hovered = panel
        if (panel) {
          panel.dataset.liquidHover = 'true'
          if (!panel.matches(OPTION)) panel.dataset.liquidMotion = 'true'
          // 悬停窗口只更新高光；显式点击仍轻微回弹，避免内容随鼠标进入上下跳动。
        }
      }
      if (panel) {
        const rect = panel.getBoundingClientRect()
        setStyle(panel, '--liquid-light-x', Math.max(0, Math.min(100, (x - rect.left) / rect.width * 100)).toFixed(1) + '%')
        setStyle(panel, '--liquid-light-y', Math.max(0, Math.min(100, (y - rect.top) / rect.height * 100)).toFixed(1) + '%')
      }
      if (current !== option) {
        if (current) delete current.dataset.liquidOptionActive
        current = option
        if (option) {
          option.dataset.liquidOptionActive = 'true'
          if (bounce) {
            const r = option.getBoundingClientRect()
            kick(option, 'option', .2, clamp((x - r.left) / r.width * 2 - 1, 1))
          }
        }
      }
      if (!option) return
      const rect = option.getBoundingClientRect(), nx = clamp((x - rect.left) / rect.width * 2 - 1, 1), ny = clamp((y - rect.top) / rect.height * 2 - 1, 1)
      setStyle(option, '--option-light-x', ((nx + 1) * 50).toFixed(1) + '%')
      setStyle(option, '--option-light-y', ((ny + 1) * 50).toFixed(1) + '%')
    }
    const move = (event: PointerEvent) => {
      // 系统减动事件与首轮Intersection/解码回调可能交错；交互入口也同步清理，不能只停弹簧。
      if (disabled()) { changed(); return }
      if (effectsOff(event.target instanceof Element ? event.target : null)) { pointer = latest = null; hideHighlight(); return }
      if (event.pointerType !== 'touch') { pointer = { x: event.clientX, y: event.clientY }; latest = { ...pointer, bounce: true }; schedule() }
    }
    const geometryChanged = () => {
      if (disabled()) return
      scrollSpace.invalidate()
      geometryDirty = true
      if (pointer) latest = { ...pointer, bounce: false }
      schedule()
    }
    const scrolled = (event: Event) => {
      if (disabled() || !wallpaper) return
      const root = event.target instanceof HTMLElement ? event.target : document.scrollingElement
      if (!(root instanceof HTMLElement) || effectsOff(root)) return
      // 普通滚动只更新两个容器变量；新滚入的旧底板也自动得到当前偏移。
      if (scrollSpace.update(root)) syncWallpaper([...scrollSpace.directOwners].filter(e => root.contains(e)))
      else {
        scrollSpace.invalidate()
        syncWallpaper([...visibleOptions, ...visibleSurfaces].filter(e => root.contains(e)))
      }
      if (pointer) { latest = { ...pointer, bounce: false }; schedule() }
    }
    const press = (event: PointerEvent) => {
      if (disabled()) { changed(); return }
      if (event.button !== 0) return
      latest = null
      update(event.clientX, event.clientY, false)
      // 选择行按下时不能移动命中框；强回弹等原生click确认后再开始。
      if (current) { if (!current.matches('[data-liquid-option="game-row"]')) kick(current, 'option', 1) }
      else if (hovered && !((event.target as Element)?.closest('input,textarea,[contenteditable="true"]'))) kick(hovered, 'surface', 1)
    }
    const clicked = (event: MouseEvent) => {
      if (disabled() || !event.isTrusted || event.detail === 0 || !(event.target instanceof Element)) return
      const element = eligibleOption(event.target)
      if (element?.matches('[data-liquid-option="game-row"]')) kick(element, 'option', 1)
    }
    const key = (event: KeyboardEvent) => {
      if (disabled()) { changed(); return }
      if (event.repeat || !['Enter', ' '].includes(event.key) || !(event.target instanceof Element)) return
      if (event.target.closest('input:not([type="checkbox"]):not([type="radio"]),textarea,[contenteditable="true"]')) return
      const element = eligibleOption(event.target)
      if (element) kick(element, 'option', 1)
    }
    const leave = (event: PointerEvent) => { if (!event.relatedTarget) { latest = pointer = null; hideHighlight() } }
    const releaseOption = (element: HTMLElement) => {
      if (current === element) { delete element.dataset.liquidOptionActive; current = null }
      const motion = states.get(element)
      if (motion) { clearMotion(motion); states.delete(element) }
      visibleOptions.delete(element)
      // 隐藏/离屏只回收SVG；保留轻量CSS底板，复显不能先退回普通按钮再贴图。
      if (disposed || disabled() || effectsOff(element) || !element.isConnected) {
        delete element.dataset.liquidOptionGlass; delete element.dataset.liquidOptionWallpaper; delete element.dataset.selectClipped
        for (const key of ['sx', 'sy', 'image-size', 'image-position', 'light-x', 'light-y']) element.style.removeProperty('--option-' + key)
      }
      releaseMaterial(element)
    }
    const releaseMaterial = (element: HTMLElement) => {
      materialQueue.delete(element); queuedBoxes.delete(element); leaveCohort(element); scheduleMaterialCommit()
      delete element.dataset.liquidHover
      element.style.removeProperty('--liquid-light-x'); element.style.removeProperty('--liquid-light-y')
      pendingMaterials.get(element)?.filter.remove(); pendingMaterials.delete(element)
      materials.get(element)?.filter.remove(); materials.delete(element)
      element.style.removeProperty('--liquid-refraction')
      if (disposed || disabled() || effectsOff(element) || !element.isConnected) {
        scrollSpace.forget(element)
        delete element.dataset.liquidScene
        for (const key of ['color', 'radius', 'image', 'shade', 'size', 'position']) element.style.removeProperty('--scene-' + key)
      }
    }
    const retainOption = (element: HTMLElement, box = materialBox(element), cohort?: Set<HTMLElement>) => {
      if (disabled() || effectsOff(element)) return
      visibleOptions.add(element)
      if (box.positionStatic) element.dataset.liquidPosition = 'static'
      if (element.dataset.liquidOptionGlass !== 'true') element.dataset.liquidOptionGlass = 'true'
      if (!states.has(element)) {
        setStyle(element, '--option-sx', (1 + Math.min(5 / Math.max(1, box.width), .06)).toFixed(5)); setStyle(element, '--option-sy', '1.06000')
      }
      requestMaterial(element, box, cohort)
    }
    // 仅可见区保留折射资源；鼠标进出不影响材质生命周期，长列表也不创建数百个GPU层。
    const intersection = new IntersectionObserver(entries => {
      const revealingMenus = new Map<HTMLElement, boolean>()
      const frames = entries.filter(entry => watched.has(entry.target as HTMLElement) && entry.target.isConnected).map(entry => {
        const element = entry.target as HTMLElement
        const menu = element.closest<HTMLElement>('[data-popup-motion][data-popup-enter="running"]')
        if (menu && !revealingMenus.has(menu)) revealingMenus.set(menu, menu.getAnimations().some(a => a instanceof CSSAnimation && a.animationName.startsWith('popup-unfold-') && a.playState === 'running'))
        const revealing = !!menu && !!revealingMenus.get(menu)
        // 展开裁剪只负责视觉，不让IO随着动画逐行拆装已经准备好的材质。
        const visible = entry.boundingClientRect.width > 0 && entry.boundingClientRect.height > 0 &&
          (entry.isIntersecting || revealing && (visibleOptions.has(element) || visibleSurfaces.has(element)))
        return { entry, element, visible, revealing }
      })
      const options: HTMLElement[] = [], cohort = new Set<HTMLElement>(), surfaces = new Set<HTMLElement>()
      for (const { entry, element: e, visible, revealing } of frames) {
        if (!watched.has(e) || !e.isConnected) continue
        const owner = e.parentElement?.closest<HTMLElement>('[data-liquid-option="case-row"],[data-liquid-option="case-group"]')
        if (owner && !visibleOptions.has(owner)) continue
        const box = visible && !disabled() ? materialBox(e) : null
        const viewportHeight = e.closest<HTMLElement>('[data-radix-select-viewport]')?.clientHeight ?? 0
        const caseRow = e.matches('[data-liquid-option="case-row"],[data-liquid-option="case-group"]')
        if (caseRow && (!visible || disabled())) {
          for (const child of e.querySelectorAll<HTMLElement>(OPTION)) if (watched.has(child)) {
            releaseOption(child); resize.unobserve(child); intersection.unobserve(child); watched.delete(child)
          }
        }
        if (visible && !disabled()) resize.observe(e)
        else resize.unobserve(e)
        if (e.matches(OPTION)) {
          if (!visible || disabled()) { releaseOption(e); continue }
          retainOption(e, box!, cohort); options.push(e)
          if (caseRow) { const children = [...e.querySelectorAll<HTMLElement>(OPTION)]; children.forEach(watch); prepareVisible(children) }
          // 菜单边界处不足一行的残片不显示成横条；保留布局与键盘焦点，完整滚入即恢复。
          if (!revealing && e.matches('[data-slot="select-item"]')) {
            e.dataset.selectClipped = String(entry.intersectionRatio < .999 && entry.boundingClientRect.height < viewportHeight)
          }
        } else if (visible && !disabled()) {
          visibleSurfaces.add(e)
          if (box!.positionStatic) e.dataset.liquidPosition = 'static'
          alignSurface(e, geometry(e)); requestMaterial(e, box!, surfaces)
        } else { visibleSurfaces.delete(e); releaseMaterial(e) }
      }
      syncWallpaper(options)
    }, { threshold: [0, 1] })
    const resize = new ResizeObserver(entries => {
      if (disabled()) return
      const frames = entries.map(entry => entry.target as HTMLElement).filter(e => visibleOptions.has(e) || visibleSurfaces.has(e)).map(e => ({ e, box: materialBox(e) }))
      const cohort = new Set<HTMLElement>()
      for (const { e, box } of frames) {
        if (visibleOptions.has(e)) retainOption(e, box, cohort)
        else requestMaterial(e, box, cohort)
      }
      if (frames.length) {
        // RO在绘制前交付；同一布局内位移的兄弟和子控件也同步底图，不能再等下一帧。
        scrollSpace.invalidate()
        syncWallpaper([...visibleSurfaces, ...visibleOptions])
      }
    })
    // 局部关闭时完全释放材质、弹簧及观察；不能仅在CSS里隐藏底板。
    const unwatch = (element: HTMLElement) => {
      if (hovered === element) hideHighlight()
      const motion = states.get(element)
      if (motion) { clearMotion(motion); states.delete(element) }
      if (element.matches(OPTION)) releaseOption(element)
      else { visibleSurfaces.delete(element); releaseMaterial(element) }
      resize.unobserve(element); intersection.unobserve(element); watched.delete(element)
      placementObservers.get(element)?.disconnect(); placementObservers.delete(element)
      delete element.dataset.liquidPosition; delete element.dataset.liquidMotion
    }
    const watch = (element: HTMLElement) => {
      if (effectsOff(element)) { if (watched.has(element)) unwatch(element); return }
      if (disabled() || watched.has(element) || element.closest('[data-list-ghost]')) return
      const caseRow = element.closest<HTMLElement>('[data-liquid-option="case-row"],[data-liquid-option="case-group"]')
      if (caseRow && caseRow !== element && !visibleOptions.has(caseRow)) return
      watched.add(element)
      // 第一帧就是统一透明底板，不能等到逐项IO/PNG完成才改变控件外观。
      if (element.matches(OPTION)) element.dataset.liquidOptionGlass = 'true'
      if (element.matches('[data-slot="select-content"]') && element.parentElement) {
        // Radix可能在挂载后的微任务里定位；只观察它的包装层，不监听全页style。
        const observer = new MutationObserver(() => { if (element.isConnected && !disabled()) discover(element) })
        observer.observe(element.parentElement, { attributes: true, attributeFilter: ['style'] })
        placementObservers.set(element, observer)
      }
      intersection.observe(element)
    }
    // 在首次绘制前一次读完可见几何，再写底板；裁剪缓存避免反复测量每行祖先。
    const prepareVisible = (elements: Iterable<HTMLElement>) => {
      if (disabled()) return
      type Clip = { left: number; top: number; right: number; bottom: number; hidden: boolean; quiet: boolean }
      const clips = new Map<Element, Clip>(), styles = new Map<Element, CSSStyleDeclaration>()
      const style = (e: Element) => { if (!styles.has(e)) styles.set(e, getComputedStyle(e)); return styles.get(e)! }
      const clipOf = (e: HTMLElement | null): Clip => {
        if (!e) return { left: 0, top: 0, right: innerWidth, bottom: innerHeight, hidden: false, quiet: false }
        const cached = clips.get(e); if (cached) return cached
        const clip = { ...clipOf(e.parentElement) }, css = style(e)
        clip.hidden ||= Boolean(e.hidden) || css.display === 'none' || css.visibility === 'hidden'
        // 整个窗口的入场透明度不等于其内部按钮不可见。
        clip.quiet ||= !e.matches(SURFACE) && Number(css.opacity) === 0
        if (/hidden|clip|auto|scroll/.test(css.overflowX + ' ' + css.overflowY)) {
          const r = e.getBoundingClientRect(), x = r.left + e.clientLeft, y = r.top + e.clientTop
          if (/hidden|clip|auto|scroll/.test(css.overflowX)) { clip.left = Math.max(clip.left, x); clip.right = Math.min(clip.right, x + e.clientWidth) }
          if (/hidden|clip|auto|scroll/.test(css.overflowY)) { clip.top = Math.max(clip.top, y); clip.bottom = Math.min(clip.bottom, y + e.clientHeight) }
        }
        clips.set(e, clip); return clip
      }
      const frames = [...new Set(elements)].flatMap(element => {
        if (!watched.has(element) || effectsOff(element) || !element.isConnected || element.closest('[hidden]')) return []
        const owner = element.parentElement?.closest<HTMLElement>(ROW)
        if (owner && !visibleOptions.has(owner)) return []
        const box = geometry(element)
        if (!box.width || !box.height || box.rect.bottom <= 0 || box.rect.top >= innerHeight || box.rect.right <= 0 || box.rect.left >= innerWidth) return []
        const clip = clipOf(element.parentElement), css = style(element)
        if (clip.hidden || css.visibility === 'hidden' || box.rect.bottom <= clip.top || box.rect.top >= clip.bottom || box.rect.right <= clip.left || box.rect.left >= clip.right) return []
        return [{ element, box, quiet: clip.quiet || Number(css.opacity) === 0, clipped: box.rect.top < clip.top - .5 || box.rect.bottom > clip.bottom + .5,
          material: { width: box.width, height: box.height, radius: parseFloat(css.borderTopLeftRadius) || 24, positionStatic: css.position === 'static' } }]
      }).sort((a, b) => Number(a.quiet) - Number(b.quiet))
      scrollSpace.prepare(frames.map(({ element }) => element))
      const options = new Set<HTMLElement>(), hiddenActions = new Set<HTMLElement>(), surfaces = new Set<HTMLElement>(), children: HTMLElement[] = []
      for (const { element, box, material, quiet, clipped } of frames) {
        if (element.matches(OPTION)) {
          visibleSurfaces.delete(element); delete element.dataset.liquidScene
          retainOption(element, material, quiet ? hiddenActions : options)
          const motion = states.get(element)
          alignWallpaper(element, box, motion?.sx ?? 1 + Math.min(5 / Math.max(1, box.width), .06), motion?.sy ?? 1.06)
          if (element.matches('[data-slot="select-item"]')) element.dataset.selectClipped = String(clipped)
          if (element.matches(ROW)) children.push(...element.querySelectorAll<HTMLElement>(OPTION))
        } else {
          visibleSurfaces.add(element); alignSurface(element, box)
          if (material.positionStatic) element.dataset.liquidPosition = 'static'
          requestMaterial(element, material, surfaces)
        }
        resize.observe(element)
      }
      if (children.length) { children.forEach(watch); prepareVisible(children) }
    }
    const discover = (root: Element) => {
      const elements = [...(root.matches(SURFACE + ',' + OPTION) ? [root as HTMLElement] : []), ...root.querySelectorAll<HTMLElement>(SURFACE + ',' + OPTION)]
      elements.forEach(watch); prepareVisible(elements)
    }
    const contentObserver = new MutationObserver(records => {
      const removed = new Set<HTMLElement>(), added = new Set<HTMLElement>()
      for (const record of records) {
        if (record.type === 'attributes') {
          geometryChanged()
          const root = record.target as HTMLElement
          if (record.attributeName === 'data-liquid-effects' || !root.hidden && !root.closest('[hidden]')) discover(root)
        }
        for (const node of record.addedNodes) if (node instanceof HTMLElement && !node.closest('[data-list-ghost]')) added.add(node)
        for (const node of record.removedNodes) if (node instanceof HTMLElement && !node.isConnected && !node.hasAttribute('data-list-ghost')) removed.add(node)
      }
      // 图表SVG与文本刷新不触发全控件扫描；只回收实际被移除的HTML子树。
      for (const node of removed) {
        const elements = [node, ...node.querySelectorAll<HTMLElement>(SURFACE + ',' + OPTION)]
        for (const element of elements) if (watched.has(element) && !element.isConnected) {
          if (element.matches(OPTION)) releaseOption(element)
          else { visibleSurfaces.delete(element); releaseMaterial(element) }
          resize.unobserve(element); intersection.unobserve(element); watched.delete(element)
          placementObservers.get(element)?.disconnect(); placementObservers.delete(element)
        }
      }
      if (removed.size) scrollSpace.prune()
      if (hovered && (!hovered.isConnected || hovered.closest('[hidden]'))) hideHighlight()
      if (added.size || removed.size) scrollSpace.invalidate()
      for (const node of added) if (node.isConnected) discover(node)
    })
    contentObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'data-liquid-effects'] })
    discover(document.body)
    let previousDisabled = disabled(), previousRadius = document.documentElement.style.getPropertyValue('--glass-radius')
    const changed = () => {
      const reduced = disabled(), radius = document.documentElement.style.getPropertyValue('--glass-radius')
      const radiusChanged = radius !== previousRadius, enabled = previousDisabled && !reduced
      previousDisabled = reduced; previousRadius = radius
      readWallpaper()
      if (reduced) {
        cancelMaterialTask()
        reset()
        for (const element of [...scrollSpace.elements()]) { if (element.matches(OPTION)) releaseOption(element); else releaseMaterial(element) }
        scrollSpace.clear()
        for (const element of visibleOptions) releaseOption(element)
        for (const element of watched) { if (element.matches(OPTION)) releaseOption(element); else releaseMaterial(element); resize.unobserve(element); intersection.unobserve(element); delete element.dataset.liquidPosition }
        watched.clear(); visibleSurfaces.clear(); maps.clear(); mapBytes = 0
        placementObservers.forEach(observer => observer.disconnect()); placementObservers.clear()
      } else {
        if (enabled) discover(document.body)
        if (radiusChanged) {
          const frames = [...visibleOptions, ...visibleSurfaces].map(e => ({ e, box: materialBox(e) }))
          for (const { e, box } of frames) {
            if (visibleOptions.has(e)) retainOption(e, box)
            else requestMaterial(e, box)
          }
        }
        geometryChanged()
      }
    }
    const rounded = (event: TransitionEvent) => {
      // 首屏/外观圆角可有CSS过渡，尺寸未变不会触发RO；结束或取消时同步最终法线图，不能拖到下次聚焦。
      if (disabled() || !event.propertyName.endsWith('radius') || !(event.target instanceof HTMLElement) || !watched.has(event.target)) return
      if (visibleOptions.has(event.target)) { retainOption(event.target); syncWallpaper([event.target]) }
      else if (visibleSurfaces.has(event.target)) { requestMaterial(event.target); geometryChanged() }
    }
    const popupAnimation = (event: AnimationEvent) => {
      if (!(event.target instanceof HTMLElement) || !event.target.matches('[data-popup-motion],[data-slot="dialog-content"],[data-slot="select-content"]')) return
      // 新展开只改变裁剪，窗口和底图坐标不动，不逐帧重算全页取景。
      if (event.animationName.startsWith('popup-unfold-')) { geometryChanged(); return }
      if (event.type === 'animationstart') entering.add(event.target); else entering.delete(event.target)
      geometryChanged()
    }
    document.addEventListener('animationstart', popupAnimation, true); document.addEventListener('animationend', popupAnimation, true); document.addEventListener('animationcancel', popupAnimation, true)
    const observer = new MutationObserver(changed)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-reduced-effects', 'style'] })
    readWallpaper()
    document.addEventListener('pointermove', move, { passive: true })
    // capture先于Radix的pointerdown打开/替换菜单；无需拦截业务事件。
    document.addEventListener('pointerdown', press, { passive: true, capture: true }); document.addEventListener('click', clicked, true); document.addEventListener('keydown', key, true)
    document.addEventListener('scroll', scrolled, { passive: true, capture: true }); window.addEventListener('resize', geometryChanged)
    document.addEventListener('pointercancel', reset, { passive: true })
    document.addEventListener('transitionend', rounded, true); document.addEventListener('transitioncancel', rounded, true)
    document.addEventListener('pointerout', leave, { passive: true }); window.addEventListener('blur', reset); window.addEventListener('focus', geometryChanged); media.addEventListener('change', changed)
    return () => {
      disposed = true; entering.clear(); document.removeEventListener('animationstart', popupAnimation, true); document.removeEventListener('animationend', popupAnimation, true); document.removeEventListener('animationcancel', popupAnimation, true); reset(); cancelMaterialTask(); contentObserver.disconnect(); resize.disconnect(); intersection.disconnect()
      for (const element of [...scrollSpace.elements()]) { if (element.matches(OPTION)) releaseOption(element); else releaseMaterial(element) }
      scrollSpace.clear()
      placementObservers.forEach(observer => observer.disconnect()); placementObservers.clear()
      for (const element of visibleOptions) releaseOption(element)
      for (const element of watched) { if (element.matches(OPTION)) releaseOption(element); else releaseMaterial(element); delete element.dataset.liquidPosition }
      maps.clear(); mapBytes = 0
      for (const timer of decodeTimers) clearTimeout(timer); decodeTimers.clear()
      document.removeEventListener('transitionend', rounded, true); document.removeEventListener('transitioncancel', rounded, true)
      observer.disconnect(); document.removeEventListener('pointermove', move); document.removeEventListener('pointerdown', press, true); document.removeEventListener('click', clicked, true); document.removeEventListener('keydown', key, true); document.removeEventListener('scroll', scrolled, true); window.removeEventListener('resize', geometryChanged); document.removeEventListener('pointercancel', reset); document.removeEventListener('pointerout', leave); window.removeEventListener('blur', reset); window.removeEventListener('focus', geometryChanged); media.removeEventListener('change', changed)
    }
  }, [])
  return <svg width="0" height="0" aria-hidden="true" className="pointer-events-none fixed" focusable="false"><defs ref={definitions} /></svg>
}
