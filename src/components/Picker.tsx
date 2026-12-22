import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown } from 'lucide-react'
import { useListFade } from '../listFade'

export type PickerOption<T extends string | number> = { value: T; label: string; sub?: string; icon?: ReactNode }

/** Top and bottom of the screen area a list may cover: on a page between the top bar and the tab bar, in a sheet clear of an iPhone's clock and home line. */
function freeArea(button: HTMLElement) {
  const root = getComputedStyle(document.documentElement)
  const area = { top: parseFloat(root.getPropertyValue('--safe-top')) || 0, bottom: window.innerHeight - (parseFloat(root.getPropertyValue('--safe-bottom')) || 0) }
  if (button.closest('dialog')) return area
  const header = document.querySelector('.app-header')?.getBoundingClientRect()
  const tabs = document.querySelector('.tabbar')?.getBoundingClientRect()
  if (header?.height) area.top = Math.max(area.top, header.bottom)
  if (tabs?.height) area.bottom = Math.min(area.bottom, tabs.top)
  return area
}

/** Custom <select>. The list floats over the content. */
/** `search`: placeholder for a filter box at the top of the list, for long lists (more than 8 options).
 *  `priority`: with a search, only these (plus the selected one) show until you type, then `more` sits under them. */
export function Picker<T extends string | number>({ value, options, onChange, label, compact = false, search: searchLabel, empty = 'Nothing found', priority, more }: {
  value: T; options: PickerOption<T>[]; onChange: (value: T) => void; label: string; compact?: boolean; search?: string; empty?: string; priority?: T[]; more?: string
}) {
  const search = options.length > 8 ? searchLabel : undefined
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const field = useRef<HTMLInputElement>(null)
  const float = useRef<HTMLDivElement>(null)
  // Every word must match the name or the line under it, so "usdc sol" finds USDC on Solana.
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  // Exact name matches first, then names that start with a term, then the rest, each in list order.
  const rank = (option: PickerOption<T>) => { const name = option.label.toLowerCase(); return terms.includes(name) ? 0 : terms.some((term) => name.startsWith(term)) ? 1 : 2 }
  const shownOptions = terms.length ? options.filter((option) => terms.every((term) => `${option.label} ${option.sub ?? ''}`.toLowerCase().includes(term)))
    .map((option, index) => ({ option, index, rank: rank(option) })).sort((left, right) => left.rank - right.rank || left.index - right.index).map(({ option }) => option) : shortList()
  // No search yet: the selected one (if it isn't a priority coin) on top, then the priority coins in their order.
  function shortList() {
    if (!search || !priority) return options
    const short = [...options.filter((option) => option.value === value && !priority.includes(option.value)),
      ...priority.flatMap((id) => options.filter((option) => option.value === id))]
    return short.length < options.length ? short : options
  }
  const hidden = !terms.length && shownOptions.length < options.length
  const [active, setActive] = useState(0)
  // Only arrow keys highlight, touch has no hover.
  const [keyed, setKeyed] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLUListElement>(null)
  // Search results fade in and out as you type instead of snapping.
  useListFade(list, search && open ? `${shownOptions.map((option) => String(option.value)).join('|')}#${hidden}` : '', ':scope > li', !!search)
  const id = useId()
  const button = useRef<HTMLButtonElement>(null)
  const [place, setPlace] = useState<CSSProperties>()
  // Stay mounted briefly so it can fade out.
  const [shown, setShown] = useState(false)
  useEffect(() => {
    if (open) { setShown(true); return }
    const timer = window.setTimeout(() => setShown(false), 150)
    return () => window.clearTimeout(timer)
  }, [open])
  // While it fades out the list rides along with its button. Picking can resize the sheet (Bitcoin -> Ethereum adds Asset),
  // and a list left behind showed the sheet sliding around under it.
  useLayoutEffect(() => {
    const box = float.current, anchor = button.current
    if (open || !box || !anchor) return
    const start = anchor.getBoundingClientRect().top, until = performance.now() + 400
    let frame = requestAnimationFrame(function follow(now) {
      box.style.translate = `0 ${anchor.getBoundingClientRect().top - start}px`
      if (now < until && box.isConnected) frame = requestAnimationFrame(follow)
    })
    return () => { cancelAnimationFrame(frame); box.style.translate = '' }
  }, [open])
  const selected = options.find((option) => option.value === value) ?? options[0]

  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => {
      const target = event.target as Node
      if (!root.current?.contains(target) && !float.current?.contains(target)) setOpen(false)
    }
    // Position is computed once, so close on scroll/resize. Not while typing a search: a phone keyboard resizes and scrolls.
    const dismiss = (event: Event) => { if (!float.current?.contains(event.target as Node) && document.activeElement !== field.current) setOpen(false) }
    document.addEventListener('pointerdown', outside)
    window.addEventListener('scroll', dismiss, true)
    window.addEventListener('resize', dismiss)
    return () => {
      document.removeEventListener('pointerdown', outside)
      window.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('resize', dismiss)
    }
  }, [open])

  // Keys work wherever the focus is while the list is open. Safari on Mac doesn't focus a clicked button, so Esc used to close the whole sheet.
  // Same for the Android back button: it closes the list first, not the sheet under it.
  const onKeys = useRef<(event: globalThis.KeyboardEvent) => void>(() => {})
  useEffect(() => {
    if (!open) return
    const sheet = button.current?.closest('dialog')
    const key = (event: globalThis.KeyboardEvent) => {
      const target = event.target as Node
      if (button.current?.contains(target) || target === field.current) return
      if (['Escape', 'ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) onKeys.current(event)
    }
    const cancel = (event: Event) => { event.preventDefault(); event.stopImmediatePropagation(); setOpen(false) }
    document.addEventListener('keydown', key, true)
    sheet?.addEventListener('cancel', cancel, true)
    return () => {
      document.removeEventListener('keydown', key, true)
      sheet?.removeEventListener('cancel', cancel, true)
    }
  }, [open])

  // Scrolling inside the open list never moves the page behind it. A list that scrolls keeps it to itself (overscroll-behavior: contain) and bounces at its ends,
  // anything else in the box (or a list with nothing to scroll) is stopped here.
  useEffect(() => {
    const box = float.current
    if (!open || !box) return
    const stop = (event: Event) => {
      const element = list.current
      const scrolls = !!element && element.contains(event.target as Node) && element.scrollHeight > element.clientHeight
      if (!scrolls && event.cancelable) event.preventDefault()
    }
    box.addEventListener('wheel', stop, { passive: false })
    box.addEventListener('touchmove', stop, { passive: false })
    return () => {
      box.removeEventListener('wheel', stop)
      box.removeEventListener('touchmove', stop)
    }
  }, [open])

  // An open list that ends half way over a button under it (a blue strip with half a label sticking out) stops just above that button instead.
  function clearOf(top: number, height: number) {
    const sheet = button.current?.closest('dialog')
    if (!sheet) return height
    const bottom = top + height
    let fit = height
    for (const other of sheet.querySelectorAll<HTMLElement>('.button')) {
      const box = other.getBoundingClientRect()
      if (!box.height || box.top < top || float.current?.contains(other)) continue
      if (bottom > box.top - 8 && bottom < box.bottom + 8) fit = Math.min(fit, box.top - 8 - top)
    }
    return fit >= 120 ? fit : height
  }

  // Portaled (into the open sheet, since sheets are top layer) so nothing clips it. Opens below, or above if there's no room, clamped to the screen.
  useLayoutEffect(() => {
    if (!open || !button.current) return
    const rect = button.current.getBoundingClientRect()
    const width = Math.max(rect.width, 140)
    // Full height incl. border so a list that fits never scrolls by a pixel.
    const extra = search ? 56 : 0
    const height = (list.current ? list.current.scrollHeight + list.current.offsetHeight - list.current.clientHeight : options.length * 48 + 14) + extra
    const edges = freeArea(button.current)
    const room = { below: edges.bottom - rect.bottom - 14, above: rect.top - edges.top - 14 }
    // Below if it fits or has more room, otherwise hang above from the button's top edge.
    const below = room.below >= height || room.below >= room.above
    const fits = Math.min(height, below ? room.below : room.above)
    setPlace({
      position: 'fixed',
      ...(below ? { top: rect.bottom + 6 } : { bottom: window.innerHeight - rect.top + 6 }),
      left: Math.min(Math.max(8, rect.right - width), window.innerWidth - width - 8),
      width,
      ['--picker-max' as string]: `${Math.max(120, (below ? clearOf(rect.bottom + 6, fits) : fits) - extra)}px`,
    })
  }, [open, options.length, search])

  // With a search, the list shrinks to fit the results (rows keep their size, stacked from the top) and grows back, animated.
  const fitted = useRef(false)
  useLayoutEffect(() => {
    const element = list.current
    if (!open || !search || !place || !element) { fitted.current = false; return }
    // No results: keep the last size, the empty note sits in the middle of it.
    if (!shownOptions.length) return
    const rows = [...element.children] as HTMLElement[]
    const gap = parseFloat(getComputedStyle(element).rowGap) || 0
    const content = rows.reduce((sum, row) => sum + row.offsetHeight, 0) + gap * Math.max(0, rows.length - 1)
    const max = parseFloat(String((place as Record<string, unknown>)['--picker-max'])) || content
    element.style.transition = fitted.current ? '' : 'none'
    // Fewer results make the list shorter: it still never ends half way over a button.
    const top = typeof place.top === 'number' ? place.top : undefined
    const shown = Math.min(content, max)
    element.style.height = `${top === undefined ? shown : Math.min(shown, clearOf(top, shown + 56) - 56)}px`
    fitted.current = true
  }, [open, search, place, shownOptions.length])

  // Focus the search on desktop once the list is placed (hidden until then). On touch it would pop the keyboard over the list.
  const placed = Boolean(place)
  useEffect(() => {
    if (open && placed && search && window.matchMedia('(pointer: fine)').matches) field.current?.focus({ preventScroll: true })
  }, [open, placed, search])

  useEffect(() => {
    if (open) list.current?.children[active]?.scrollIntoView({ block: 'nearest' })
  }, [open, active])

  function show() {
    setQuery('')
    setActive(Math.max(0, shortList().findIndex((option) => option.value === value)))
    setKeyed(false)
    setOpen(true)
  }
  function choose(index: number) {
    const option = shownOptions[index]
    if (!option) return
    onChange(option.value)
    setOpen(false)
    if (document.activeElement === field.current) button.current?.focus({ preventScroll: true })
  }
  onKeys.current = keys
  function keys(event: KeyboardEvent | globalThis.KeyboardEvent) {
    if (event.key === 'Escape' && open) { event.preventDefault(); event.stopPropagation(); setOpen(false); button.current?.focus({ preventScroll: true }); return }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open) { show(); setKeyed(true); return }
      setKeyed(true)
      if (!shownOptions.length) return
      setActive((index) => (index + (event.key === 'ArrowDown' ? 1 : -1) + shownOptions.length) % shownOptions.length)
    } else if ((event.key === 'Enter' || (event.key === ' ' && event.target !== field.current)) && open) {
      event.preventDefault()
      choose(active)
    } else if (event.key === 'Tab') setOpen(false)
  }

  return <div ref={root} className={`picker${compact ? ' picker--compact' : ''}${open ? ' open' : ''}`}>
    <button ref={button} type="button" className="picker-button" aria-label={`${label}: ${selected.label}`} aria-haspopup="listbox" aria-expanded={open} aria-controls={id}
      onClick={() => open ? setOpen(false) : show()} onKeyDown={keys}>
      {selected.icon}<span className="picker-text"><strong>{selected.label}</strong>{selected.sub && !compact && <small>{selected.sub}</small>}</span>
      <ChevronDown size={compact ? 15 : 18} className="picker-chevron" />
    </button>
    {(open || shown) && createPortal(<div ref={float} className={`picker-float${compact ? ' picker--compact' : ''}${search ? ' picker-float--search' : ''}${open ? '' : ' closing'}`} style={place ?? { position: 'fixed', visibility: 'hidden' }}>
      {search && <input ref={field} className="picker-search" type="search" placeholder={search} aria-label={search} aria-controls={id} value={query} onKeyDown={keys}
        onChange={(event) => { setQuery(event.target.value); setActive(0); setKeyed(event.target.value.trim() !== '') }} autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} enterKeyHint="go" />}
      {menuList()}
    </div>, button.current?.closest('dialog') ?? document.body)}
  </div>

  function menuList() {
    return <ul ref={list} id={id} className="picker-list" style={search && !shownOptions.length ? { alignContent: 'center' } : undefined} role="listbox" aria-label={label} tabIndex={-1}>
      {shownOptions.map((option, index) => <li key={String(option.value)} role="option" aria-selected={option.value === value}
        className={keyed && index === active ? 'active' : undefined} onClick={() => choose(index)}>
        {option.icon}<span className="picker-text"><strong>{option.label}</strong>{option.sub && <small>{option.sub}</small>}</span>
        {option.value === value && <Check size={16} className="picker-check" />}
      </li>)}
      {search && !shownOptions.length && <li className="picker-empty" role="presentation">{empty}</li>}
      {hidden && more && <li className="picker-more" role="presentation">{more}</li>}
    </ul>
  }
}
