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
document.addEventListener('invalid', (event) => {
  const field = event.target as HTMLInputElement
  event.preventDefault()
  const box = field.closest('.field') as HTMLElement | null
  if (!box) return
  const message = field.validity.valueMissing ? t('This field is required.') : field.validity.tooShort ? t('Enter at least {count} characters.', { count: field.minLength }) : field.validationMessage
  // Same message again: it stays fully visible and only shakes again (two shake copies, swapping restarts it).
  // A new message fades in like the first one.
  if (box.getAttribute('data-error') === message) {
    const again = box.classList.contains('field--shake-a') ? 'field--shake-b' : 'field--shake-a'
    box.classList.remove('field--shake-a', 'field--shake-b')
    box.classList.add(again)
  } else {
    box.classList.remove('field--shake-a', 'field--shake-b')
    box.removeAttribute('data-error')
    void box.offsetWidth
    box.setAttribute('data-error', message)
  }
  if (!field.form?.querySelector('.field[data-error] :is(input, textarea):focus')) field.focus()
}, true)
document.addEventListener('input', (event) => {
  const box = (event.target as HTMLElement).closest?.('.field[data-error]')
  if (!box) return
  box.removeAttribute('data-error')
  box.classList.remove('field--shake-a', 'field--shake-b')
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
