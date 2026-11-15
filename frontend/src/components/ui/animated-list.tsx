import { Children, isValidElement, useLayoutEffect, useRef, type ComponentProps } from 'react'
import { cn } from '@/lib/utils'

type Box = { x: number; y: number; width: number; height: number }
const DURATION = 180

/** 只在有序身份变化时做增删/移位过渡；业务数据立即更新，退出副本不可交互。 */
export function AnimatedList({ children, className, appear = false, ...props }: ComponentProps<'div'> & { appear?: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  const previous = useRef(new Map<HTMLElement, Box>())
  const height = useRef(0), mounted = useRef(false)
  const running = useRef(new Set<Animation>()), ghosts = useRef(new Set<HTMLElement>())
  const signature = JSON.stringify(Children.toArray(children).map((child, index) => isValidElement(child) ? child.key ?? index : index))
  useLayoutEffect(() => {
    const root = ref.current
    if (!root) return
    // 连续增删先回收上一轮，避免叠加位移和迟到退出副本。
    for (const animation of running.current) animation.cancel()
    running.current.clear()
    for (const ghost of ghosts.current) ghost.remove()
    ghosts.current.clear()
    const reduced = document.documentElement.dataset.reducedEffects === 'true' || matchMedia('(prefers-reduced-motion: reduce)').matches
    const parent = root.getBoundingClientRect()
    const nodes = Array.from(root.children).filter((node): node is HTMLElement => node instanceof HTMLElement && !node.hasAttribute('data-list-ghost'))
    const next = new Map<HTMLElement, Box>()
    for (const node of nodes) {
      const r = node.getBoundingClientRect()
      next.set(node, { x: r.left - parent.left + root.scrollLeft, y: r.top - parent.top + root.scrollTop, width: r.width, height: r.height })
    }
    const nextHeight = root.getBoundingClientRect().height
    const animate = (node: HTMLElement, frames: Keyframe[], done?: () => void) => {
      const animation = node.animate(frames, { duration: DURATION, easing: 'cubic-bezier(.2,.8,.2,1)' })
      running.current.add(animation)
      const finish = () => { running.current.delete(animation); done?.() }
      animation.onfinish = finish; animation.oncancel = finish
    }
    if ((mounted.current || appear) && !reduced && root.getClientRects().length) {
      for (const [node, box] of next) {
        if (box.y + box.height < root.scrollTop || box.y > root.scrollTop + root.clientHeight) continue
        const old = previous.current.get(node)
        if (!old) animate(node, [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }])
        else if (Math.abs(old.x - box.x) + Math.abs(old.y - box.y) > .5)
          animate(node, [{ transform: `translate(${old.x - box.x}px,${old.y - box.y}px)` }, { transform: 'none' }])
      }
      for (const [node, box] of previous.current) {
        if (next.has(node) || box.y + box.height < root.scrollTop || box.y > root.scrollTop + root.clientHeight) continue
        const ghost = node.cloneNode(true) as HTMLElement
        ghost.setAttribute('data-list-ghost', ''); ghost.setAttribute('aria-hidden', 'true'); ghost.inert = true
        for (const element of [ghost, ...ghost.querySelectorAll<HTMLElement>('*')]) {
          element.removeAttribute('id'); element.removeAttribute('data-testid'); element.removeAttribute('data-liquid-follow'); element.style.removeProperty('--liquid-refraction')
        }
        Object.assign(ghost.style, { position: 'absolute', left: box.x + 'px', top: box.y + 'px', width: box.width + 'px', height: box.height + 'px', margin: '0', pointerEvents: 'none' })
        ghosts.current.add(ghost); root.append(ghost)
        animate(ghost, [{ opacity: 1 }, { opacity: 0, transform: 'translateY(-4px)' }], () => { ghost.remove(); ghosts.current.delete(ghost) })
      }
      if (height.current && Math.abs(height.current - nextHeight) > .5)
        animate(root, [{ height: height.current + 'px' }, { height: nextHeight + 'px' }])
    }
    previous.current = next; height.current = nextHeight; mounted.current = true
  }, [signature, appear])
  useLayoutEffect(() => {
    const stop = () => { for (const animation of running.current) animation.cancel(); for (const ghost of ghosts.current) ghost.remove(); ghosts.current.clear() }
    const media = matchMedia('(prefers-reduced-motion: reduce)')
    const observer = new MutationObserver(() => { if (document.documentElement.dataset.reducedEffects === 'true') stop() })
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-reduced-effects'] })
    media.addEventListener('change', stop)
    return () => { stop(); observer.disconnect(); media.removeEventListener('change', stop) }
  }, [])
  return <div {...props} ref={ref} data-animated-list="true" className={cn('relative', className)}>{children}</div>
}
