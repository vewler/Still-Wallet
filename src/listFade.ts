import { useLayoutEffect, useRef, type RefObject } from 'react'

type Left = { clone: HTMLElement; parent: HTMLElement | null; chain: HTMLElement[]; top: number; left: number; width: number; height: number }

/**
 * Rows that leave a list fade out where they were, rows that join fade in, instead of snapping.
 * `key` changes when the shown rows change (a search, a removed row). `selector` picks the rows inside `root`.
 * Leaving rows are copied while they are still on screen (this render) and shown in a layer clipped to the list's visible box.
 */
export function useListFade(root: RefObject<HTMLElement | null>, key: string, selector: string, enter = true) {
  const shown = useRef<{ key: string; rows?: Map<Element, Left>; box?: DOMRect }>({ key })
  if (shown.current.key !== key) {
    const element = root.current
    let rows: Map<Element, Left> | undefined
    let box: DOMRect | undefined
    if (element?.getClientRects().length) {
      box = element.getBoundingClientRect()
      rows = new Map()
      for (const row of element.querySelectorAll<HTMLElement>(selector)) {
        const rect = row.getBoundingClientRect()
        // Only rows you can see now need a copy.
        if (!rect.height || rect.bottom < box.top || rect.top > box.bottom) continue
        // The row's parents up to the sheet or page, read now: they may be gone after this render.
        const chain: HTMLElement[] = []
        for (let node = row.parentElement; node && node.tagName !== 'DIALOG' && node !== document.body; node = node.parentElement) chain.unshift(node)
        rows.set(row, { clone: row.cloneNode(true) as HTMLElement, parent: row.parentElement, chain, top: rect.top, left: rect.left, width: rect.width, height: rect.height })
      }
    }
    shown.current = { key, rows, box }
  }
  useLayoutEffect(() => {
    const { rows, box } = shown.current
    shown.current.rows = undefined
    const element = root.current
    if (!rows || !box || !element) return
    const now = new Set(element.querySelectorAll(selector))
    const animations: Animation[] = []
    if (enter) for (const row of now) if (!rows.has(row) && row.getClientRects().length) animations.push(row.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: 'ease-out' }))
    const gone = [...rows].filter(([row]) => !now.has(row))
    if (!gone.length) return () => animations.forEach((animation) => animation.cancel())
    // Layer over the list's old visible box, so copies never show outside a scrolled list or dropdown.
    const host = element.closest('dialog') ?? document.body
    const layer = document.createElement('div')
    layer.className = 'list-fade-layer'
    layer.setAttribute('aria-hidden', 'true')
    layer.inert = true
    Object.assign(layer.style, { top: `${box.top}px`, left: `${box.left}px`, width: `${box.width}px`, height: `${box.height}px` })
    // Empty copies of each row's parents (no boxes of their own) keep the rows' styles, which depend on where they sit.
    const shells = new Map<HTMLElement | null, HTMLElement>()
    const shellFor = ({ parent, chain }: Left) => {
      let inner = shells.get(parent)
      if (inner) return inner
      inner = layer
      for (const node of chain) {
        const shell = node.cloneNode(false) as HTMLElement
        shell.removeAttribute('id')
        shell.style.display = 'contents'
        inner.append(shell)
        inner = shell
      }
      shells.set(parent, inner)
      return inner
    }
    for (const [, row] of gone) {
      Object.assign(row.clone.style, { position: 'absolute', top: `${row.top - box.top}px`, left: `${row.left - box.left}px`, width: `${row.width}px`, height: `${row.height}px`, margin: '0' })
      shellFor(row).append(row.clone)
    }
    // Under the sticky header on pages, over everything in a sheet.
    if (host === document.body) layer.style.zIndex = '1'
    host.append(layer)
    const fade = layer.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 130, easing: 'ease-out', fill: 'forwards' })
    fade.onfinish = () => layer.remove()
    return () => { animations.forEach((animation) => animation.cancel()); fade.cancel(); layer.remove() }
  }, [key])
}
