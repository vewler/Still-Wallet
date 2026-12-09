/**
 * Drag to reorder in a list that is taller than its sheet: holding the dragged row near the top or bottom edge scrolls the sheet,
 * faster the closer the finger is to the edge. `scrolled` gets each scrolled distance, so the drag can add it to the row's offset.
 */
export function edgeScroll(from: Element, scrolled: (delta: number) => void) {
  const scroller = scrollParent(from)
  let y = -1
  let frame = 0
  let last = 0
  const zone = 64
  const fastest = .9 // px per ms
  const tick = (now: number) => {
    frame = 0
    if (!scroller || y < 0) return
    const box = scroller.getBoundingClientRect()
    const top = Math.max(box.top, 0)
    const bottom = Math.min(box.bottom, window.visualViewport?.height ?? window.innerHeight)
    const pull = y < top + zone ? -(top + zone - y) / zone : y > bottom - zone ? (y - (bottom - zone)) / zone : 0
    if (!pull) { last = 0; return }
    if (last) {
      const before = scroller.scrollTop
      scroller.scrollTop = before + Math.max(-1, Math.min(1, pull)) * fastest * Math.min(now - last, 50)
      const delta = scroller.scrollTop - before
      if (delta) scrolled(delta)
    }
    last = now
    frame = requestAnimationFrame(tick)
  }
  return {
    /** The finger moved, clientY. */
    move(clientY: number) {
      y = clientY
      if (!frame) frame = requestAnimationFrame(tick)
    },
    stop() {
      cancelAnimationFrame(frame)
      frame = 0
      last = 0
      y = -1
    },
  }
}

function scrollParent(element: Element): HTMLElement | undefined {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node)
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 1) return node
  }
  const page = document.scrollingElement as HTMLElement | null
  return page && page.scrollHeight > page.clientHeight + 1 ? page : undefined
}
