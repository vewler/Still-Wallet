import { createRoot } from 'react-dom/client'
import '@fontsource-variable/inter/wght.css'
import './styles.css'
import App from './App'
import { languageReady, t } from './i18n'
import { installTor } from './tor'
import { VAULT_KEY } from './storage'
import { watchBounce } from './bounce'

// Before anything can make a request: with Tor on, every request goes through it.
installTor()

// Tab icon: just the mark, no square. White on dark, black on light so it never disappears. The HTML keeps the full black squares, Google's search result circle crop needs those (no swap for bots).
if (!/bot|crawl|spider|google|lighthouse/i.test(navigator.userAgent)) {
  const light = matchMedia('(prefers-color-scheme: light)')
  const paintTabIcon = () => {
    for (const link of document.querySelectorAll<HTMLLinkElement>('link[rel="icon"]')) {
      const size = link.getAttribute('sizes')?.split('x')[0] ?? '48'
      link.type = 'image/png'
      link.href = `/icons/still-mark-${light.matches ? 'black' : 'white'}-${size === '96' || size === '192' ? size : '48'}.png`
    }
  }
  paintTabIcon()
  light.addEventListener('change', paintTabIcon)
}

// Phones = phone layout. Mouse/trackpad = desktop at 590px+, phone below that (switches live on resize).
// Tablets (touch, 700px+ wide and 600px+ tall) get the desktop layout too, a stretched phone column looked empty there. data-touch keeps hover effects off on them.
// ?view=phone or ?view=desktop forces one.
const forced = new URLSearchParams(location.search).get('view')
const pointer = matchMedia('(hover: hover) and (pointer: fine)')
const wide = matchMedia('(min-width: 590px)')
const tablet = matchMedia('(pointer: coarse) and (min-width: 700px) and (min-height: 600px)')
const applyLayout = () => {
  const root = document.documentElement
  root.dataset.layout = forced === 'phone' || forced === 'desktop' ? forced : (pointer.matches && wide.matches) || tablet.matches ? 'desktop' : 'phone'
  if (pointer.matches) delete root.dataset.touch
  else root.dataset.touch = ''
}
applyLayout()
pointer.addEventListener('change', applyLayout)
wide.addEventListener('change', applyLayout)
tablet.addEventListener('change', applyLayout)
// Page bounce only while the page really scrolls (src/bounce.ts).
watchBounce()

// iPhone/iPad zoom into fields under 16px on focus and stay zoomed. maximum-scale stops that, iOS still allows pinch zoom.
if (/iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)) {
  const viewport = document.querySelector<HTMLMetaElement>('meta[name="viewport"]')
  if (viewport && !viewport.content.includes('maximum-scale')) viewport.content += ', maximum-scale=1'
}

// Touch: a long press on a link, picture or button opened the browser's own menu (Open in new tab, Download image, a link preview). In an app that looks broken.
// Fields and addresses keep theirs, for paste and copy. A mouse right click is left alone.
document.addEventListener('contextmenu', (event) => {
  const type = (event as PointerEvent).pointerType
  if (type === 'mouse' || (!type && document.documentElement.dataset.touch === undefined)) return
  if ((event.target as Element | null)?.closest?.('input, textarea, [contenteditable], .mono')) return
  event.preventDefault()
})

// Swap native "Please fill out this field" bubbles for our inline error.
// The message (.field[data-error]::after) opens and closes its own height, so the rows below and the sheet glide instead of snapping.
const errorMotion = new WeakMap<HTMLElement, () => void>()
// Height of the field as shown now (mid motion too), then stop any running motion.
function shownHeight(box: HTMLElement) {
  const height = box.getBoundingClientRect().height
  errorMotion.get(box)?.()
  errorMotion.delete(box)
  return height
}
// Same height motion as the animated rows in sheets (Slot), so the sheet follows it frame by frame.
function glideField(box: HTMLElement, from: number, to: number, done?: () => void) {
  if (Math.abs(from - to) < 1) { done?.(); return }
  // Clipped up and down only: the message's sideways shake and the field's focus ring stay whole.
  box.style.overflowY = 'clip'
  box.style.setProperty('overflow-clip-margin', '4px')
  const motion = box.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration: 300, easing: 'cubic-bezier(.2, .8, .2, 1)' })
  const clean = () => { box.style.overflowY = ''; box.style.removeProperty('overflow-clip-margin') }
  errorMotion.set(box, () => { motion.onfinish = null; motion.cancel(); clean() })
  motion.onfinish = () => { errorMotion.delete(box); clean(); done?.() }
}
document.addEventListener('invalid', (event) => {
  const field = event.target as HTMLInputElement
  event.preventDefault()
  const box = field.closest('.field') as HTMLElement | null
  if (!box) return
  const message = field.validity.valueMissing ? t('This field is required.') : field.validity.tooShort ? t('Enter at least {count} characters.', { count: field.minLength }) : field.validationMessage
  // Same message again: it stays fully visible and only shakes again (two shake copies, swapping restarts it).
  // A new message fades in like the first one.
  if (!box.hasAttribute('data-error-out') && box.getAttribute('data-error') === message) {
    const again = box.classList.contains('field--shake-a') ? 'field--shake-b' : 'field--shake-a'
    box.classList.remove('field--shake-a', 'field--shake-b')
    box.classList.add(again)
  } else {
    const from = shownHeight(box)
    box.removeAttribute('data-error-out')
    box.classList.remove('field--shake-a', 'field--shake-b')
    box.removeAttribute('data-error')
    void box.offsetWidth
    box.setAttribute('data-error', message)
    glideField(box, from, box.offsetHeight)
  }
  if (!field.form?.querySelector('.field[data-error] :is(input, textarea):focus')) field.focus()
}, true)
// Typing hides the message: it fades out while its row closes, then it's gone.
document.addEventListener('input', (event) => {
  const box = (event.target as HTMLElement).closest?.('.field[data-error]:not([data-error-out])') as HTMLElement | null
  if (!box) return
  box.classList.remove('field--shake-a', 'field--shake-b')
  const from = shownHeight(box)
  box.setAttribute('data-error-out', 'measure')
  const to = box.offsetHeight
  box.setAttribute('data-error-out', '')
  glideField(box, from, to, () => { box.removeAttribute('data-error-out'); box.removeAttribute('data-error') })
}, true)

// Touch: the keyboard only opens on a real tap. Programmatic focus (autofocus, jump to error) is dropped.
const touchScreen = matchMedia('(pointer: coarse)')
let lastPress: EventTarget | null = null
document.addEventListener('pointerdown', (event) => { lastPress = event.target }, true)
// Tablets with a keyboard: Tab into a field is as real as a tap.
let lastTab = -1000
document.addEventListener('keydown', (event) => { if (event.key === 'Tab') lastTab = performance.now() }, true)
document.addEventListener('focusin', (event) => {
  const field = event.target as HTMLElement
  if (!touchScreen.matches || !field.matches?.('input:not([readonly]), textarea:not([readonly])')) return
  const tapped = lastPress instanceof Node && (field === lastPress || field.closest('label')?.contains(lastPress))
  // The keyboard's Next key counts as a real tap.
  const from = (event as FocusEvent).relatedTarget
  const fromField = from instanceof HTMLElement && from.matches('input, textarea')
  const tabbed = performance.now() - lastTab < 100
  if (!tapped && !fromField && !tabbed) field.blur()
}, true)

// Phones, lock screen: while a field is typed in, the logo area gets smaller (.lock-screen--typing) so the logo and the field both fit above the keyboard.
// iPhone centers the focused field in what the keyboard leaves, with the big logo that pushed the logo up under the status bar.
// The layout switches at once (iOS works out its scroll from it right away), what moved glides from where it was.
const typingField = (node: EventTarget | null): node is HTMLElement => node instanceof HTMLElement && !!node.closest('.lock-screen') && node.matches('input:not([type="checkbox"], [type="radio"]), textarea')
function lockTyping(screen: HTMLElement, on: boolean) {
  if (screen.classList.contains('lock-screen--typing') === on) return
  const parts = [screen.querySelector<HTMLElement>('.lock-top .brand'), screen.querySelector<HTMLElement>('.lock-card:not(.lock-card--ghost)')].filter((part): part is HTMLElement => !!part)
  const before = parts.map((part) => part.getBoundingClientRect())
  screen.classList.toggle('lock-screen--typing', on)
  parts.forEach((part, index) => {
    const from = before[index]
    const to = part.getBoundingClientRect()
    const scale = to.width ? from.width / to.width : 1
    const dy = from.top - to.top
    if (Math.abs(dy) < 1 && Math.abs(scale - 1) < .01) return
    part.animate([{ transform: `translateY(${dy}px) scale(${scale})`, transformOrigin: 'center top' }, { transform: 'none', transformOrigin: 'center top' }], { duration: 300, easing: 'cubic-bezier(.2, .8, .2, 1)' })
  })
}
document.addEventListener('focusin', (event) => {
  const field = event.target
  if (document.documentElement.dataset.layout !== 'phone' || !touchScreen.matches || !typingField(field) || document.activeElement !== field) return
  lockTyping(field.closest<HTMLElement>('.lock-screen')!, true)
})
document.addEventListener('focusout', (event) => {
  const field = event.target
  if (!typingField(field)) return
  const screen = field.closest<HTMLElement>('.lock-screen')!
  // Next/previous field on the same screen keeps it small.
  if (typingField(event.relatedTarget) && screen.contains(event.relatedTarget)) return
  lockTyping(screen, false)
})

// Focus rings only after a real key (not Cmd/Ctrl/Alt shortcuts or a lone modifier), gone again on the next mouse or touch press.
const modifiers = new Set(['Shift', 'Meta', 'Control', 'Alt', 'AltGraph', 'CapsLock', 'Fn'])
document.addEventListener('keydown', (event) => { if (!event.metaKey && !event.ctrlKey && !event.altKey && !modifiers.has(event.key)) document.documentElement.dataset.keys = '' }, true)
document.addEventListener('pointerdown', () => { delete document.documentElement.dataset.keys }, true)

// Action tiles and the manage button replay their icon animation on every tap.
// Only a real tap: a press that moves 10px or more (scroll, pull to refresh, drag) never plays it.
let press: { icon: Element, id: number, x: number, y: number } | null = null
document.addEventListener('pointerdown', (event) => {
  const icon = (event.target as Element).closest?.('.action:not(:disabled), .round-button')?.querySelector('.action svg:not(.lucide-refresh-cw), svg.lucide-sliders-horizontal')
  press = icon ? { icon, id: event.pointerId, x: event.clientX, y: event.clientY } : null
}, { passive: true })
document.addEventListener('pointermove', (event) => {
  if (press && event.pointerId === press.id && Math.hypot(event.clientX - press.x, event.clientY - press.y) >= 10) press = null
}, { passive: true })
document.addEventListener('pointercancel', () => { press = null }, { passive: true })
document.addEventListener('pointerup', (event) => {
  if (!press || event.pointerId !== press.id) return
  const { icon, x, y } = press
  press = null
  if (Math.hypot(event.clientX - x, event.clientY - y) >= 10) return
  icon.classList.remove('tap')
  void (icon as SVGElement).getBoundingClientRect() // restart the animation
  icon.classList.add('tap')
}, { passive: true })
// Only the icon's own animationend clears the tap.
document.addEventListener('animationend', (event) => { const target = event.target as Element; if (target instanceof SVGSVGElement) target.classList.remove('tap') })

// www keeps its own storage, so a wallet made on stillwallet.net doesn't exist there. With nothing saved on www, go to the one home.
// A wallet that was made on www stays reachable there, the app says where to move it.
function leaveWww() {
  if (location.hostname !== 'www.stillwallet.net') return false
  try { if (localStorage.getItem(VAULT_KEY)) return false } catch { /* No storage, no wallet. */ }
  location.replace(`https://stillwallet.net${location.pathname}${location.search}${location.hash}`)
  return true
}

// Load the saved or device language first so the first paint is already translated.
if (!leaveWww()) void languageReady.then(() => createRoot(document.getElementById('root')!).render(<App />))
