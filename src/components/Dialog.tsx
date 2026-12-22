import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode, type InputHTMLAttributes } from 'react'
import { ShieldAlert, X } from 'lucide-react'
import { t, tError } from '../i18n'
import { checkBounce } from '../bounce'

// Backdrop dim during a drag. ::backdrop doesn't inherit custom props on older iOS Safari, so the drag writes to a shared style rule.
let dimRule: CSSStyleDeclaration | undefined
function setDim(opacity: number | null, speed = '0s', ease = 'ease-out') {
  if (!dimRule) {
    const style = document.head.appendChild(document.createElement('style'))
    const sheet = style.sheet!
    sheet.insertRule('.dialog.dragging-sheet::backdrop {}', 0)
    dimRule = (sheet.cssRules[0] as CSSStyleRule).style
  }
  if (opacity === null) { dimRule.removeProperty('opacity'); dimRule.removeProperty('transition'); return }
  dimRule.setProperty('opacity', String(opacity))
  dimRule.setProperty('transition', `opacity ${speed} ${ease}`)
}

// Pin the page while a sheet is open. iOS Safari ignores overflow: hidden and scrolls when the keyboard opens, so fix the body and restore the scroll after.
let pageLocks = 0
let pageScroll = 0
let stopKeyboard: (() => void) | undefined
function lockPage() {
  if (pageLocks++ > 0) return
  pageScroll = window.scrollY
  // Desktop honors overflow: hidden. Pinning there slid the page under the sticky header.
  if (document.documentElement.dataset.layout === 'desktop') document.documentElement.style.overflow = 'hidden'
  else Object.assign(document.body.style, { position: 'fixed', top: `-${pageScroll}px`, left: '0', right: '0' })
  stopKeyboard = followKeyboard()
  checkBounce()
}
function unlockPage() {
  if (--pageLocks > 0) return
  if (document.body.style.position === 'fixed') {
    Object.assign(document.body.style, { position: '', top: '', left: '', right: '' })
    window.scrollTo(0, pageScroll)
  }
  document.documentElement.style.overflow = ''
  stopKeyboard?.()
  stopKeyboard = undefined
  checkBounce()
}

// A text field in a sheet has the keyboard up.
const typing = () => !!document.activeElement?.closest('dialog[open]') && !!document.activeElement.matches('input:not([type="checkbox"], [type="radio"], [type="button"], [type="submit"]), textarea, [contenteditable]')
/**
 * Phones, while a sheet is open: the keyboard.
 * - The sheet sits on top of the keyboard (--keyboard) and never gets taller than what is left (--viewport), so its main button can be reached with the keyboard up.
 * - Safari paints the strip under the keyboard from theme-color and the root background, those turn to the sheet gray only while a field is being typed in.
 *   Switching them on open made the lock screen and the sides of a phone on its side flash lighter, and the status bar change color, every time a sheet opened or closed.
 */
function followKeyboard() {
  const root = document.documentElement
  const viewport = window.visualViewport
  let frame = 0
  const update = () => {
    frame = 0
    const on = typing()
    root.classList.toggle('sheet-typing', on)
    themeColor()?.setAttribute('content', on ? getComputedStyle(root).getPropertyValue('--surface').trim() || '#101013' : pageTheme)
    if (!viewport || root.dataset.layout !== 'phone') return
    // What the keyboard covers of the layout viewport. Small differences are the browser bars, not a keyboard.
    const covered = Math.round(window.innerHeight - viewport.height - viewport.offsetTop)
    if (on && covered > 80) {
      root.style.setProperty('--keyboard', `${covered}px`)
      root.style.setProperty('--viewport', `${Math.round(viewport.height)}px`)
    } else {
      root.style.removeProperty('--keyboard')
      root.style.removeProperty('--viewport')
    }
  }
  const later = () => { if (!frame) frame = requestAnimationFrame(update) }
  // Focus moves right after a tap, the keyboard size comes in over the next frames.
  const focus = () => { update(); later() }
  document.addEventListener('focusin', focus)
  document.addEventListener('focusout', later)
  viewport?.addEventListener('resize', later)
  viewport?.addEventListener('scroll', later)
  return () => {
    cancelAnimationFrame(frame)
    document.removeEventListener('focusin', focus)
    document.removeEventListener('focusout', later)
    viewport?.removeEventListener('resize', later)
    viewport?.removeEventListener('scroll', later)
    root.classList.remove('sheet-typing')
    root.style.removeProperty('--keyboard')
    root.style.removeProperty('--viewport')
    themeColor()?.setAttribute('content', pageTheme)
  }
}

/** The page under an open sheet changed (unlock lands on Home): it starts at the top once the sheet is gone, not where the old page was scrolled to. */
export function resetPageScroll() {
  pageScroll = 0
  if (document.body.style.position === 'fixed') document.body.style.top = '0px'
}
const phoneLayout = () => document.documentElement.dataset.layout === 'phone'
// Step swaps inside a sheet run at the sheet's own speed (--step: .2s desktop, .26s phone).
const stepTime = (dialog: HTMLElement) => parseFloat(getComputedStyle(dialog).getPropertyValue('--step')) * 1000 || 260

// Unmount right when the close animation is done. Waits for the animation itself: a busy main thread
// (e.g. the wallet opening behind) can start it late, and a fixed timer would cut it off halfway.
function afterClose(dialog: HTMLElement, close: () => void) {
  let done = false
  const finish = () => { if (!done) { done = true; close() } }
  const animations = dialog.getAnimations()
  if (!animations.length) { finish(); return }
  void Promise.all(animations.map((animation) => animation.finished)).then(finish, finish)
  window.setTimeout(finish, 1000)
}

/**
 * Toasts and other notes live in the top layer as manual popovers, so they can show above an open sheet (a z-index can't go over a modal dialog).
 * The last element put into the top layer is drawn on top, so a note is put back in when it shows and when a sheet opens over it.
 */
const notes = new Set<HTMLElement>()
const canPop = typeof HTMLElement !== 'undefined' && 'showPopover' in HTMLElement.prototype
export function keepOnTop(element: HTMLElement | null) {
  if (!element || !canPop) return () => {}
  element.setAttribute('popover', 'manual')
  notes.add(element)
  raise(element)
  return () => { notes.delete(element); if (element.matches(':popover-open')) element.hidePopover() }
}
function raise(element: HTMLElement) {
  if (!canPop || !element.isConnected) return
  try {
    if (element.matches(':popover-open')) element.hidePopover()
    element.showPopover()
    // Read the style once, so a fade that starts right after starts from where it is (hidden), not from nothing.
    void getComputedStyle(element).opacity
  } catch { /* Not in the document anymore. */ }
}
/** Put a note on top of every open sheet. */
export function raiseNote(element: HTMLElement | null) { if (element && notes.has(element)) raise(element) }
function raiseNotes() { notes.forEach(raise) }

/**
 * Back (iPhone edge swipe, the browser's back button) closes the top sheet with its normal animation and stays on the page.
 * Each time a sheet opens on a touch device the app adds one history entry with the same address; back takes it off and closes the sheet.
 * A sheet that closes any other way takes its entry back off quietly. Mouse computers keep the plain behaviour.
 */
const SHEET = 'still-sheet'
let sheets = 0
let entry = false
let skipPops = 0
let pushAfterSkip = false
let backTimer = 0
const onEntry = () => (history.state as { sheet?: string } | null)?.sheet === SHEET
const touch = () => document.documentElement.dataset.touch !== undefined
function pushEntry() { history.pushState({ sheet: SHEET }, ''); entry = true }
function sheetOpened() {
  if (sheets++ > 0 || !touch()) return
  // Closed and opened again before the old entry was taken off: keep using it.
  if (backTimer) { clearTimeout(backTimer); backTimer = 0; if (entry && onEntry()) { flushWaiting(); return } }
  if (skipPops) { pushAfterSkip = true; return }
  if (!onEntry()) pushEntry()
  else entry = true
}
function sheetClosed() {
  if (--sheets > 0) return
  if (!entry) return
  backTimer = window.setTimeout(() => {
    backTimer = 0
    if (sheets) { flushWaiting(); return }
    const mine = entry && onEntry()
    entry = false
    if (!mine) { flushWaiting(); return }
    skipPops++
    history.back()
  }, 0)
}
// Page changes asked for while a closed sheet's entry is still being taken off. They wait for that back to land,
// else the late back undid them (About opened from Settings stayed on the /settings address).
const waiting: (() => void)[] = []
function flushWaiting() { waiting.splice(0).forEach((run) => run()) }
/** Runs `change` now, or right after a closed sheet's back entry is gone if that is still on its way. */
export function afterSheetBack(change: () => void) {
  if (!backTimer && !skipPops) { change(); return }
  waiting.push(change)
  // Never held for long, in case the back never lands.
  window.setTimeout(flushWaiting, 600)
}
/** The page address was changed while a sheet's entry is on top: that entry is the page's now, leave it there. */
export function sheetEntryTaken() { entry = false }
/** For a link inside an open sheet: replace the sheet's entry instead of adding one on top of it. */
export function onSheetEntry() { return entry && onEntry() }
/** First thing on every popstate. True when the back belonged to a sheet: the page must stay as it is. */
export function sheetBack() {
  if (skipPops) {
    skipPops--
    if (pushAfterSkip) { pushAfterSkip = false; if (sheets) pushEntry() }
    if (!skipPops) flushWaiting()
    return true
  }
  if (!sheets || !entry) return false
  entry = false
  const open = openSheets()
  const top = open[open.length - 1]
  if (!top) return true
  // A busy sheet (sending, saving) can't close: put the entry back, nothing changes.
  if (top.getAttribute('closedby') === 'none') { pushEntry(); return true }
  top.dispatchEvent(new Event('cancel', { cancelable: true }))
  // Something is still open after that back: a dropdown in the sheet took the back and only the list closed,
  // or a second sheet (a Connected apps request, the settings note) closed over this one. It keeps a back entry of its own.
  if (openSheets().length) pushEntry()
  return true
}
const openSheets = () => [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].filter((dialog) => !dialog.classList.contains('dialog--closing') && !dialog.classList.contains('dialog--leaving') && !dialog.closest('.sheet-under'))
/** Back came while the last sheet is already closing (a second quick back): the page may change, the sheet finishes its own close. */
export function sheetsClosing() { return sheets > 0 && !openSheets().length }

/** Close the top sheet with the same animation as its X. For Cancel/Done buttons inside a sheet. */
export function closeAnimated(close: () => void) {
  const sheets = document.querySelectorAll<HTMLDialogElement>('dialog[open]')
  const top = sheets[sheets.length - 1]
  if (!top) { close(); return }
  if (top.classList.contains('dialog--closing')) return
  top.classList.add('dialog--closing')
  afterClose(top, close)
}

const themeColor = () => document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
const pageTheme = themeColor()?.content ?? '#050505'

/** Modal sheet. When the title/step changes the content slides and the sheet resizes to fit. */
export function Dialog({ title, close, busy = false, step, back = false, lead, className, morph, titleFade = false, anchorBottom = false, exitFade = false, fade, children }: {
  title: string; close: () => void; busy?: boolean; step?: string; back?: boolean; className?: string
  /** Content that changes inside one step (the button stays where it is): when this changes, the old content and title fade out over the new. */
  fade?: string
  /** Step change into or out of this step: the old step fades out under the new one rising in, and the title crossfades. */
  exitFade?: boolean
  /** New title just fades in (no rise). */
  titleFade?: boolean
  /** While resizing, keep the bottom of the content still (sheet grows/shrinks above it). */
  anchorBottom?: boolean
  /** Steps that morph into each other in place instead of sliding. Shared [data-morph] items glide to their new spot. */
  morph?: string[]
  /** Optional header button on the left, opposite the X. */
  lead?: ReactNode; children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const measure = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const size = useRef<HTMLDivElement>(null)
  const paneKey = step ?? title

  // Decided once per step change, so later renders don't restart the pane animation.
  const swap = useRef<{ key: string; morph: boolean; rects?: Map<string, DOMRect>; title?: string; ghost?: HTMLElement; leadIn?: boolean; leadOut?: ReactNode }>({ key: paneKey, morph: false })
  // The button left of the title fades with the step instead of popping in or out.
  const shownLead = useRef<ReactNode>(lead)
  const shownTitle = useRef(title)
  const lastExitFade = useRef(exitFade)
  if (swap.current.key !== paneKey) {
    const morphing = !!morph?.includes(paneKey) && morph.includes(swap.current.key)
    // The old step is still on screen during this render, remember where its shared items sit.
    const rects = morphing ? new Map([...(measure.current?.querySelectorAll<HTMLElement>('[data-morph]') ?? [])].map((element) => [element.dataset.morph!, element.getBoundingClientRect()])) : undefined
    // Every step change that doesn't morph: the old step fades out on top while the new one rises in, so the sheet is never blank for a frame.
    const fading = !morphing
    const old = fading ? measure.current?.querySelector<HTMLElement>(':scope > .dialog-pane:not(.dialog-pane--ghost)') : undefined
    // Phone sheets keep their bottom still while they resize (see the size observer), so the old step stays put from the bottom too.
    const ghost = old ? ghostOf(old, anchorBottom || phoneLayout()) : undefined
    // The old title stays a moment to fade out under the new one.
    swap.current = { key: paneKey, morph: morphing, rects, ghost, title: (morphing || fading) && shownTitle.current !== title ? shownTitle.current : undefined,
      leadIn: !!lead && !shownLead.current, leadOut: !lead ? shownLead.current : undefined }
  }
  // Same step, other content (unlock <-> forgot password in the landing sheet): no pane change, but the old content still fades out on top.
  const shownFade = useRef(fade)
  if (fade !== shownFade.current && swap.current.key === paneKey && !swap.current.morph) {
    const old = measure.current?.querySelector<HTMLElement>(':scope > .dialog-pane:not(.dialog-pane--ghost)')
    swap.current = { ...swap.current, ghost: old ? ghostOf(old, anchorBottom || phoneLayout()) : undefined, title: shownTitle.current !== title ? shownTitle.current : undefined }
  }
  shownFade.current = fade
  shownTitle.current = title
  shownLead.current = lead
  lastExitFade.current = exitFade
  // A step change resizes the sheet once, even by a few pixels: that eases too. Small deltas the rest of the time come from rows that animate themselves.
  const stepAt = useRef(-Infinity)
  const stepping = () => performance.now() - stepAt.current < (ref.current ? stepTime(ref.current) : 260)
  const firstStep = useRef(true)
  useLayoutEffect(() => {
    if (firstStep.current) { firstStep.current = false; return }
    stepAt.current = performance.now()
  }, [paneKey, fade])
  useLayoutEffect(() => {
    const ghost = swap.current.ghost
    if (!ghost) return
    swap.current.ghost = undefined
    measure.current!.append(ghost)
    // The new step's height is known now: start keeping the bottom still before reading where its buttons end up.
    if (size.current) keepBottom(size.current.offsetHeight, measure.current!.offsetHeight)
    const { holds, kept } = phoneLayout() ? holdSameSpot(ghost) : { holds: [], kept: [] }
    const fade = { duration: stepTime(ref.current!) * .55, easing: 'ease-out', fill: 'forwards' } as const
    // A button that is the same in both steps (same spot, same label) stays fully shown in the copy until the new one has faded in over it, so it never dims.
    const fades: Animation[] = []
    const fadeAround = (node: Element) => {
      for (const child of node.children) {
        if (kept.includes(child as HTMLElement)) continue
        if (kept.some((element) => child.contains(element))) fadeAround(child)
        else fades.push(child.animate([{ opacity: 1 }, { opacity: 0 }], fade))
      }
    }
    if (kept.length) fadeAround(ghost)
    else fades.push(ghost.animate([{ opacity: ghost.style.opacity }, { opacity: 0 }], fade))
    const timer = window.setTimeout(() => ghost.remove(), kept.length ? stepTime(ref.current!) + 20 : fade.duration + 20)
    return () => { window.clearTimeout(timer); fades.forEach((animation) => animation.cancel()); ghost.remove(); holds.forEach((hold) => hold.cancel()) }
  }, [paneKey, fade])
  /**
   * Phone: a button that ends on the row where the old step had one (Back, Continue, Cancel at the bottom) only crossfades with it.
   * It cancels the new step's rise (pane-up: 22px, same time and ease), the fade still plays.
   */
  function holdSameSpot(ghost: HTMLElement): { holds: Animation[]; kept: HTMLElement[] } {
    const pane = measure.current?.querySelector<HTMLElement>(':scope > .dialog-pane:not(.dialog-pane--ghost)')
    if (!pane || pane.classList.contains('dialog-pane--morph')) return { holds: [], kept: [] }
    pane.style.setProperty('transform', 'none', 'important')
    const olds = [...ghost.querySelectorAll<HTMLElement>('.button')].map((element) => ({ element, rect: element.getBoundingClientRect() }))
    const same: HTMLElement[] = []
    const kept: HTMLElement[] = []
    for (const element of pane.querySelectorAll<HTMLElement>('.button')) {
      const rect = element.getBoundingClientRect()
      // Same row: same top and height, overlapping sideways (Cancel and Continue side by side can become one wide Done).
      const old = rect.height > 0 && olds.find(({ rect: was }) => Math.abs(was.top - rect.top) < 2 && Math.abs(was.height - rect.height) < 2 && was.left < rect.right && rect.left < was.right)
      if (!old) continue
      same.push(element)
      const match = Math.abs(old.rect.left - rect.left) < 3 && Math.abs(old.rect.width - rect.width) < 3
      if (match && old.element.className === element.className && old.element.textContent === element.textContent) kept.push(old.element)
    }
    pane.style.removeProperty('transform')
    const ease = getComputedStyle(document.documentElement).getPropertyValue('--ease-out').trim() || 'cubic-bezier(.2, .8, .2, 1)'
    return { holds: same.map((element) => element.animate([{ transform: 'translateY(-22px)' }, { transform: 'none' }], { duration: stepTime(ref.current!), easing: ease })), kept }
  }
  /** A copy of the old step, laid over the new one where the old one was (from the bottom when the sheet keeps its bottom still). */
  function ghostOf(old: HTMLElement, fromBottom = false) {
    const ghost = old.cloneNode(true) as HTMLElement
    ghost.className = 'dialog-pane dialog-pane--ghost'
    ghost.setAttribute('aria-hidden', 'true')
    ghost.inert = true
    const box = measure.current!.getBoundingClientRect()
    const rect = old.getBoundingClientRect()
    Object.assign(ghost.style, fromBottom ? { bottom: `${box.bottom - rect.bottom}px`, left: `${rect.left - box.left}px`, width: `${rect.width}px` } : { top: `${rect.top - box.top}px`, left: `${rect.left - box.left}px`, width: `${rect.width}px` })
    // Left again while it was still fading in: it goes on from there, not from full strength.
    ghost.style.opacity = getComputedStyle(old).opacity
    return ghost
  }
  useLayoutEffect(() => {
    const rects = swap.current.rects
    if (!rects) return
    swap.current.rects = undefined
    // Phone: keep the bottom still before reading where the rows end up, else they jump by the height change once the sheet starts resizing.
    if (size.current) keepBottom(size.current.offsetHeight, measure.current!.offsetHeight)
    const animations: Animation[] = []
    for (const element of measure.current!.querySelectorAll<HTMLElement>('[data-morph]')) {
      const from = rects.get(element.dataset.morph!)
      if (!from) continue
      const to = element.getBoundingClientRect()
      // Nested items move relative to their moving parent.
      const parent = element.parentElement?.closest<HTMLElement>('[data-morph]')
      const parentFrom = parent && rects.get(parent.dataset.morph!)
      const parentTo = parent?.getBoundingClientRect()
      const dx = from.left - to.left - (parentFrom && parentTo ? parentFrom.left - parentTo.left : 0)
      const dy = from.top - to.top - (parentFrom && parentTo ? parentFrom.top - parentTo.top : 0)
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue
      animations.push(element.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: stepTime(ref.current!), easing: 'cubic-bezier(.2, .8, .2, 1)' }))
    }
    return () => animations.forEach((animation) => animation.cancel())
  }, [paneKey])

  // A new step starts at its top. A long form scrolled down to its button used to leave the next step scrolled too, with its first rows out of view.
  const firstPane = useRef(true)
  useLayoutEffect(() => {
    if (firstPane.current) { firstPane.current = false; return }
    if (swap.current.morph) return
    size.current!.scrollTop = 0
    ref.current!.scrollTop = 0
  }, [paneKey])

  // Esc and the Android back button can't close a busy sheet. Browsers that know closedby don't even try.
  const busyNow = useRef(busy)
  busyNow.current = busy
  const closeNow = useRef(close)
  closeNow.current = close
  useEffect(() => { ref.current!.setAttribute('closedby', busy ? 'none' : 'closerequest') }, [busy])

  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    // showModal() focuses the X and shows a focus ring, focus the sheet instead.
    if (document.activeElement?.closest('.dialog-head')) dialog.focus({ preventScroll: true })
    lockPage()
    sheetOpened()
    raiseNotes()
    // A heavy first render (QR code, long lists) can use up most of the open animation before the first frame is shown, so the sheet seemed to just appear.
    // Hold the box and the dim at their start until a frame has been painted, then let them run.
    const opening = dialog.getAnimations({ subtree: true }).filter((animation) => !(animation instanceof CSSTransition) && (animation.effect as KeyframeEffect | null)?.target === dialog)
    opening.forEach((animation) => animation.pause())
    const play = () => opening.forEach((animation) => { if (animation.playState === 'paused') animation.play() })
    let hold = 0
    if (document.documentElement.dataset.layout === 'phone') {
      // Phones (WebKit): the sheet's rows only get drawn once it slides into view, and that frame can take 50ms+.
      // The open kept running meanwhile, so the first frame shown was already halfway up and the sheet seemed to just appear.
      // So the first frame after the hold moves at most one 60Hz frame's worth: a slow frame holds the open back instead of skipping ahead.
      // After that, up to two frames' worth, so a phone that draws 30 frames a second (iPhone in Low Power Mode) still opens in the usual time.
      let last = 0
      let shown = 0
      const step = (now: number) => {
        if (last) {
          let done = true
          const most = shown++ < 1 ? 1000 / 60 : 1000 / 30
          for (const animation of opening) {
            if (animation.playState !== 'paused') continue
            const end = Number(animation.effect?.getComputedTiming().endTime ?? 0)
            const next = Math.min(Number(animation.currentTime ?? 0) + Math.min(now - last, most), end)
            if (next >= end) animation.finish()
            else { animation.currentTime = next; done = false }
          }
          if (done) return
        }
        last = now
        hold = requestAnimationFrame(step)
      }
      hold = requestAnimationFrame(() => { hold = requestAnimationFrame(step) })
    } else hold = requestAnimationFrame(() => { hold = requestAnimationFrame(play) })
    // The inside rides with the box: entry animations in the content finish at once, only the box and the dim animate open.
    const opened = performance.now()
    let frame = 0
    const settle = () => {
      for (const animation of dialog.getAnimations({ subtree: true })) {
        if ((animation.effect as KeyframeEffect | null)?.target === dialog || animation instanceof CSSTransition) continue
        if (animation.effect?.getComputedTiming().iterations === Infinity) continue
        animation.finish()
      }
      if (performance.now() - opened < 300) frame = requestAnimationFrame(settle)
    }
    settle()
    // Chrome lets a second Esc (or back) close the sheet without asking. A busy sheet opens again right away, as it was;
    // any other one closes for real, so the app never thinks a sheet is open that isn't.
    const closed = () => {
      if (!busyNow.current) { closeNow.current(); return }
      dialog.classList.add('dialog--kept')
      dialog.showModal()
      dialog.focus({ preventScroll: true })
      for (const animation of dialog.getAnimations({ subtree: true })) {
        if (animation instanceof CSSTransition || animation.effect?.getComputedTiming().iterations === Infinity) continue
        animation.finish()
      }
    }
    dialog.addEventListener('close', closed)
    return () => { dialog.removeEventListener('close', closed); cancelAnimationFrame(frame); cancelAnimationFrame(hold); dialog.close(); unlockPage(); sheetClosed() }
  }, [])

  // Phones: leave the keyboard to the browser. Scrolling to the field ourselves made the sheet overshoot.

  // Animated close for X, Esc and backdrop (slide on phones, fade on desktop).
  const closing = useRef(false)
  function dismiss() {
    const dialog = ref.current!
    if (busy || closing.current || dialog.classList.contains('dialog--closing')) return
    closing.current = true
    dialog.classList.add('dialog--closing')
    // Unmount once the sheet and backdrop are done.
    afterClose(dialog, close)
  }

  // Phones: drag the handle/header down to close. Snaps back on a short pull, closes on a long pull or a flick.
  // The drag only starts once the finger travels 8px, so a slightly shaky tap stays a tap.
  const drag = useRef<{ y: number; time: number; dy: number; v: number } | null>(null)
  const press = useRef<{ x: number; y: number } | null>(null)
  function dragStart(event: ReactPointerEvent) {
    if (busy || document.documentElement.dataset.layout !== 'phone' || (event.target as HTMLElement).closest('button, a, input, textarea, select, label, [role="button"]')) return
    press.current = { x: event.clientX, y: event.clientY }
  }
  function dragMove(event: ReactPointerEvent) {
    if (!drag.current) {
      const start = press.current
      if (!start) return
      const dx = event.clientX - start.x
      const dy = event.clientY - start.y
      if (Math.hypot(dx, dy) < 8) return
      press.current = null
      // Sideways swipes are not a sheet drag.
      if (Math.abs(dx) > Math.abs(dy)) return
      // Start from here so the sheet doesn't jump by the 8px.
      drag.current = { y: event.clientY, time: event.timeStamp, dy: 0, v: 0 }
      ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
      ref.current!.style.transition = 'none'
      ref.current!.classList.add('dragging-sheet')
      setDim(1)
      return
    }
    const state = drag.current
    const raw = event.clientY - state.y
    // Pulled up: stiff rubber band, tops out around 20px.
    const dy = raw > 0 ? raw : -10 * Math.log1p(-raw / 40)
    // Smoothed speed (px/ms) so one jittery sample doesn't decide the release.
    const elapsed = event.timeStamp - state.time
    if (elapsed > 0) state.v = .6 * ((dy - state.dy) / elapsed) + .4 * state.v
    state.dy = dy
    state.time = event.timeStamp
    const dialog = ref.current!
    dialog.style.transform = `translateY(${dy}px)`
    // Backdrop stays fully dim for the first half of the pull.
    const half = dialog.getBoundingClientRect().height / 2
    setDim(Math.min(1, Math.max(0, 2 - Math.max(0, dy) / half)))
  }
  function dragEnd(event: ReactPointerEvent) {
    press.current = null
    const state = drag.current
    if (!state) return
    // Finger held still before letting go: no flick.
    if (event.timeStamp - state.time > 90) state.v = 0
    drag.current = null
    const dialog = ref.current!
    const height = dialog.getBoundingClientRect().height
    // Flick down closes even on a short pull; flick up keeps it open even after a long one.
    const closes = state.v > .5 ? state.dy > 16 : state.v < -.3 ? false : state.dy > height * .3
    if (closes) {
      // Keep the finger's speed: the faster the flick, the quicker it leaves.
      const left = height - state.dy
      const time = Math.round(Math.max(160, Math.min(240, left / Math.max(state.v, 1.2))))
      // The slide starts at the finger's speed and speeds up from there. A fixed ease-out curve started up to 7x faster than the finger,
      // so a slow pull let go jumped 100px+ in its first frame. The dim follows the same curve, ease-out made it jump too.
      const start = Math.min(1, .25 * Math.max(0, state.v) * time / Math.max(left, 1))
      const ease = `cubic-bezier(.25, ${start.toFixed(3)}, .55, 1)`
      dialog.style.transition = `transform ${time}ms ${ease}`
      dialog.style.transform = 'translateY(100%)'
      dialog.classList.add('dialog--leaving')
      setDim(0, `${time}ms`, ease)
      // The dim stays at 0 until the sheet is gone. Clearing it here let the full dim come back for a frame before the sheet unmounted (a dark flash).
      // The next drag sets it again.
      window.setTimeout(close, time)
    } else {
      // Settle back smoothly.
      dialog.style.transition = 'transform .42s cubic-bezier(.22, 1, .36, 1)'
      dialog.style.transform = ''
      setDim(1, '.3s')
      window.setTimeout(() => { dialog.classList.remove('dragging-sheet'); setDim(null) }, 440)
    }
  }

  // Phone sheets sit on the bottom edge: while the height eases, the content keeps its bottom still, so the main button stays put and the sheet grows or shrinks above it.
  // Not when the new content is taller than the sheet can get (it scrolls from its top then).
  const settle = useRef(0)
  function keepBottom(from: number, to: number) {
    const box = size.current
    const dialog = ref.current
    if (!box || !dialog || anchorBottom || !phoneLayout() || from === 0 || (!stepping() && Math.abs(to - from) < 24)) return
    const room = parseFloat(getComputedStyle(dialog).maxHeight) - (dialog.offsetHeight - box.offsetHeight)
    if (to > room) return
    box.classList.add('dialog-size--end')
    window.clearTimeout(settle.current)
    settle.current = window.setTimeout(() => box.classList.remove('dialog-size--end'), stepTime(dialog) + 60)
  }

  // Track content height so the sheet resizes smoothly. Set inside the observer (before paint) so no frame shows the old height.
  useLayoutEffect(() => {
    const element = measure.current!
    const box = size.current!
    let current = element.offsetHeight
    box.style.height = `${current}px`
    const observer = new ResizeObserver(([entry]) => {
      // The exact height, not whole pixels: rounded, the sheet moved in steps while a row in it opened smoothly, and the button under that row trembled.
      const next = entry.borderBoxSize?.[0]?.blockSize ?? element.offsetHeight
      // Small deltas come from a row that is already animating, follow them directly or the sheet lags and bounces.
      // The first real size arrives once showModal() runs (measured 0 before), so the sheet opens at full height instead of growing from 0.
      // A row inside that is animating its own height (Slot, Glide: an emoji picker, an error) is followed frame by frame too,
      // else on a phone its first frames are big steps, the sheet eased after them and left a gap or cut the content.
      const growing = element.getAnimations({ subtree: true }).some((animation) => !(animation instanceof CSSAnimation) && !(animation instanceof CSSTransition) && animation.playState === 'running'
        && !!(animation.effect as KeyframeEffect | null)?.getKeyframes?.().some((frame) => 'height' in frame))
      const instant = current === 0 || growing || (!stepping() && Math.abs(next - current) < 24)
      box.style.transition = instant ? 'none' : ''
      if (!instant) keepBottom(current, next)
      box.style.height = `${next}px`
      current = next
    })
    observer.observe(element)
    // Bounces only when there is something to scroll, like the pages (bounce.ts).
    const scrolls = new ResizeObserver(() => { box.toggleAttribute('data-scrolls', box.scrollHeight > box.clientHeight + 1) })
    scrolls.observe(element)
    scrolls.observe(box)
    return () => { observer.disconnect(); scrolls.disconnect(); window.clearTimeout(settle.current) }
  }, [])

  return <dialog ref={ref} className={className ? `dialog ${className}` : 'dialog'} tabIndex={-1} aria-labelledby={titleId}
    onCancel={(event) => { event.preventDefault(); dismiss() }}
    onClick={(event) => {
      if (event.target !== ref.current || busy) return
      const rect = ref.current!.getBoundingClientRect()
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dismiss()
    }}>
    <div className="dialog-content">
      <div className="sheet-grab" onPointerDown={dragStart} onPointerMove={dragMove} onPointerUp={dragEnd} onPointerCancel={dragEnd}>
      <div className="sheet-handle" />
      <div className="dialog-head">{lead ? <span className={swap.current.leadIn ? 'dialog-lead dialog-lead--in' : 'dialog-lead'}>{lead}</span> : !!swap.current.leadOut && <span key={`lead-out-${paneKey}`} className="dialog-lead dialog-lead--out" aria-hidden="true" inert>{swap.current.leadOut}</span>}{swap.current.title && <span key={`old-${swap.current.title}`} className="dialog-title dialog-title--out" aria-hidden="true">{swap.current.title}</span>}<h2 id={titleId} key={title} className={swap.current.title ? 'dialog-title dialog-title--cross' : titleFade ? 'dialog-title dialog-title--fade' : 'dialog-title'}>{title}</h2><button type="button" className="icon-button" aria-label={t('Close dialog')} onClick={dismiss} disabled={busy}><X size={19} /></button></div>
      </div>
      <div ref={size} className={anchorBottom ? 'dialog-size dialog-size--end' : 'dialog-size'}>
        <div ref={measure} className="dialog-measure">
          <div key={paneKey} className={`dialog-pane${swap.current.morph ? ' dialog-pane--morph' : back ? ' dialog-pane--back' : ''}`}>{children}</div>
        </div>
      </div>
    </div>
  </dialog>
}

export function Notice({ children, error = false, shake }: { children: ReactNode; error?: boolean; shake?: number }) {
  return <p className={error ? 'notice notice--error' : 'notice'} role={error ? 'alert' : undefined}>{error ? <span key={shake}>{children}</span> : children}</p>
}

// Rows that open and close start soft and end soft. The curve before this did half the way in the first two or three frames, so a tall row made the sheet jump up.
export const rowMotion = { duration: 300, easing: 'cubic-bezier(.25, .1, .25, 1)' }
/** Laid out height with its fractions, not changed by a transform on the sheet. */
export const exactHeight = (element: HTMLElement) => parseFloat(getComputedStyle(element).height) || element.offsetHeight

/** Row that animates its height in and out. */
export function Slot({ open, children, className = '' }: { open: boolean; children: ReactNode; className?: string }) {
  const last = useRef(children)
  if (open) last.current = children
  const ref = useRef<HTMLDivElement>(null)
  const mounted = useRef(false)
  // Where the row was when it got turned around halfway.
  const halfway = useRef<Keyframe>(undefined)
  // Same animation both ways, reversed.
  useLayoutEffect(() => {
    if (!mounted.current) { mounted.current = true; return }
    const element = ref.current!
    // The row's own height with its content, not the inner box: a negative margin inside (the lock screen error) made it grow 4px too far, then snap back.
    element.style.height = 'auto'
    const full = { height: `${exactHeight(element)}px`, marginTop: '0px', opacity: 1 }
    element.style.height = ''
    const empty = { height: '0px', marginTop: 'var(--slot-gap, -14px)', opacity: 0 }
    const animation = element.animate([halfway.current ?? (open ? empty : full), open ? full : empty], rowMotion)
    halfway.current = undefined
    return () => {
      if (animation.playState === 'running') {
        const { height, marginTop, opacity } = getComputedStyle(element)
        halfway.current = { height, marginTop, opacity }
      }
      animation.cancel()
    }
  }, [open])
  return <div ref={ref} className={`slot ${className}${open ? ' open' : ''}`} aria-hidden={!open} inert={!open}><div>{last.current}</div></div>
}

/** Text whose height animates when its length changes. */
export function Glide({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = ref.current!
    const inner = element.firstElementChild as HTMLElement
    let current = inner.offsetHeight
    const observer = new ResizeObserver(([entry]) => {
      const next = entry.borderBoxSize?.[0]?.blockSize ?? inner.offsetHeight
      // In a sheet that isn't shown yet it measures 0. That first real size is not a change: animating it made the sheet open too short and cut off its last button.
      if (current !== 0 && Math.abs(next - current) >= 1) element.animate([{ height: `${current}px` }, { height: `${next}px` }], rowMotion)
      current = next
    })
    observer.observe(inner)
    return () => observer.disconnect()
  }, [])
  return <div ref={ref} className="glide"><div>{children}</div></div>
}

/** Lock screen with account protection: tries left after a wrong password. Opens its height and glides between the line and the Last try box, so the button below never snaps. */
export function TriesLeft({ left }: { left: number | undefined }) {
  const shown = left !== undefined && left > 0
  // Keyed so each change mounts fresh: the Last try box pops in, a new count fades in place.
  const last = useRef<{ left?: number; next: boolean }>({ left, next: false })
  if (last.current.left !== left) last.current = { left, next: last.current.left !== undefined && last.current.left > 1 && left !== undefined }
  return <Slot open={shown} className="tries-slot"><Glide>{shown && (left === 1
    ? <p key="last" className="last-try" role="alert"><ShieldAlert size={18} /><span><strong>{t('Last try')}</strong>{t('One more wrong password erases this wallet.')}</span></p>
    : <p key={left} className={last.current.next ? 'attempts-left attempts-left--next' : 'attempts-left'}>{t('{count} tries left before this wallet is erased', { count: left })}</p>)}</Glide></Slot>
}

/**
 * Unlock form notes: tries left, then the error. One grid row (a closed row in a grid still keeps its gap), a flex column inside:
 * a closed tries row takes its gap back, so the form looks exactly as before until a wrong password, then it opens smoothly.
 */
export function UnlockNotes({ left, error, attempt }: { left: number | undefined; error: string; attempt: number }) {
  return <div className="notes-stack"><TriesLeft left={left} /><ErrorSlot error={error} attempt={attempt} /></div>
}

/** Animated error message. */
/** `attempt` bumps on every failure so the same message shakes again. */
export function ErrorSlot({ error, attempt = 0 }: { error: string; attempt?: number }) {
  const last = useRef(error)
  if (error) last.current = error
  // A repeat error keeps the same box and only re-shakes the text, so it never flashes.
  return <Slot open={!!error} className="error-slot">{last.current && <Notice error={!!error} shake={attempt}>{tError(last.current)}</Notice>}</Slot>
}

/** Password field with fading dots. The real input keeps focus, caret and autofill; its glyphs are hidden and bullets drawn on top. */
export function PasswordInput(props: Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'autoComplete'> & { value: string }) {
  // Deleted dots linger so they can shrink out.
  const length = Array.from(props.value).length
  // Only drop the count once deleting pauses, so a dot never remounts mid-shrink.
  const [shown, setShown] = useState(length)
  // Backspace shrink is 90ms, 70ms when held (<200ms apart).
  const [held, setHeld] = useState(false)
  const last = useRef({ length, time: 0 })
  useLayoutEffect(() => {
    if (length >= last.current.length) { last.current = { length, time: 0 }; return }
    const now = performance.now()
    setHeld(now - last.current.time < 200)
    last.current = { length, time: now }
  }, [length])
  useLayoutEffect(() => {
    if (length >= shown) { setShown(length); return }
    const timer = window.setTimeout(() => setShown(length), held ? 70 : 90)
    return () => window.clearTimeout(timer)
  }, [length, shown, held])
  // Caret only when empty.
  return <span className={props.value ? 'pw-input pw-input--filled' : 'pw-input'}>
    {/* Plain text input masked with CSS so browsers and password managers never save or fill it. Copy is blocked. */}
    <input {...props} type="text" name="vault-key" autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} data-1p-ignore data-lpignore="true" data-bwignore="true" data-form-type="other"
      onCopy={(event) => event.preventDefault()} onCut={(event) => event.preventDefault()} onDragStart={(event) => event.preventDefault()} />
    <span className="pw-dots" aria-hidden="true" style={{ '--dot-out': held ? '.07s' : '.09s' } as CSSProperties}>{Array.from({ length: Math.max(length, shown) }, (_, index) => <span key={index} className={index >= length ? 'pw-out' : undefined}>•</span>)}</span>
  </span>
}

/** Delay `open` a bit after a tile tap so the icon animation starts first. Short: 300 ms made Receive/Send/Swap feel stiff next to the coin sheet, which opens on the tap. */
export function afterTap(open: () => void) {
  window.setTimeout(open, 120)
}
