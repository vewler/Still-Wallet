import { useLayoutEffect, useRef, type RefObject } from 'react'

/**
 * Children of `root` slide to their new spot when `key` changes (one is added or removed), instead of jumping.
 * Where they are on screen is read during the render that changes `key`, so a move in the middle of another one carries on from there.
 */
export function useSlide(root: RefObject<HTMLElement | null>, key: string, duration = 260) {
  const shown = useRef<{ key: string; lefts?: Map<Element, number> }>({ key })
  if (shown.current.key !== key) {
    const element = root.current
    shown.current = { key, lefts: element ? new Map([...element.children].map((child) => [child, child.getBoundingClientRect().left])) : undefined }
  }
  useLayoutEffect(() => {
    const { lefts } = shown.current
    shown.current.lefts = undefined
    const element = root.current
    if (!lefts || !element) return
    for (const child of element.children as HTMLCollectionOf<HTMLElement>) {
      const before = lefts.get(child)
      if (before === undefined) continue
      for (const animation of child.getAnimations()) if (animation.id === 'slide') animation.cancel()
      const shift = before - child.getBoundingClientRect().left
      if (Math.abs(shift) < .5) continue
      const move = child.animate([{ translate: `${shift}px 0` }, { translate: '0 0' }], { duration, easing: 'cubic-bezier(.2, .8, .2, 1)', composite: 'add' })
      move.id = 'slide'
    }
  }, [key])
}
