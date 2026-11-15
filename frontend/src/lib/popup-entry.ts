import { useCallback, useLayoutEffect, useState, type Ref } from 'react'

export function finishPopupEntry(element: HTMLElement | null) {
  if (element?.dataset.popupEnter === 'running') element.dataset.popupEnter = 'done'
}

/** 定位完成后才开始入场；所有浮层共用一次性状态，不把动画时间耗在屏幕外。 */
export function usePopupEntry<T extends HTMLElement>(forwardedRef?: Ref<T>) {
  const [element, setElement] = useState<T | null>(null)
  const ref = useCallback((node: T | null) => {
    setElement(node)
    if (typeof forwardedRef === 'function') return forwardedRef(node)
    if (forwardedRef) forwardedRef.current = node
  }, [forwardedRef])

  useLayoutEffect(() => {
    if (!element) return
    let started = false
    const inspect = () => {
      if (!element.isConnected || element.hidden || element.dataset.state === 'closed') {
        started = false; delete element.dataset.popupEnter; return
      }
      if (started) return
      const css = getComputedStyle(element), rect = element.getBoundingClientRect()
      if (css.display === 'none' || css.visibility === 'hidden' || !rect.width || !rect.height ||
        rect.bottom <= 0 || rect.top >= innerHeight || rect.right <= 0 || rect.left >= innerWidth) return
      started = true
      element.dataset.popupEnter = document.documentElement.dataset.reducedEffects === 'true' || matchMedia('(prefers-reduced-motion: reduce)').matches ? 'done' : 'running'
    }
    const finish = () => finishPopupEntry(element)
    const ended = (event: AnimationEvent) => {
      if (event.target === element && event.animationName.startsWith('popup-unfold-')) finish()
    }
    const state = new MutationObserver(inspect)
    state.observe(element, { attributes: true, attributeFilter: ['data-state', 'hidden'] })
    const placement = new MutationObserver(inspect)
    if (element.parentElement) placement.observe(element.parentElement, { attributes: true, attributeFilter: ['style', 'hidden'] })
    const resize = new ResizeObserver(inspect); resize.observe(element)
    element.addEventListener('animationend', ended); element.addEventListener('animationcancel', ended)
    element.addEventListener('pointerdown', finish, true); element.addEventListener('keydown', finish, true)
    element.addEventListener('wheel', finish, { capture: true, passive: true })
    inspect()
    return () => {
      state.disconnect(); placement.disconnect(); resize.disconnect()
      element.removeEventListener('animationend', ended); element.removeEventListener('animationcancel', ended)
      element.removeEventListener('pointerdown', finish, true); element.removeEventListener('keydown', finish, true)
      element.removeEventListener('wheel', finish, true); delete element.dataset.popupEnter
    }
  }, [element])
  return ref
}
