/**
 * Page bounce only where the page really scrolls.
 * iOS rubber-bands the document even when nothing is taller than the screen, so with overscroll contain on html/body the lock screen,
 * 404, short wallet pages, the popup and the page behind an open sheet all bounced. html/body are none by default (styles.css),
 * data-scrolls on <html> turns the eased bounce back on while the page is taller than the screen and not pinned by a sheet.
 * clientHeight (not innerHeight) so the Safari toolbar folding away mid scroll doesn't flip it.
 * Never switched during a touch, changing it mid gesture can cut a fling. The lock screen is handled in CSS (:has(.lock-screen)).
 */
const root = document.documentElement
let frame = 0
let touching = 0

function check() {
  frame = 0
  if (touching) return
  const pinned = document.body.style.position === 'fixed' || root.style.overflow === 'hidden'
  const scrolls = !pinned && root.scrollHeight > root.clientHeight + 1
  if (scrolls !== root.hasAttribute('data-scrolls')) root.toggleAttribute('data-scrolls', scrolls)
}

/** Re-check next frame (page pinned or released, content changed). */
export function checkBounce() {
  if (!frame) frame = requestAnimationFrame(check)
}

export function watchBounce() {
  check()
  const sizes = new ResizeObserver(checkBounce)
  sizes.observe(root)
  sizes.observe(document.body)
  addEventListener('resize', checkBounce)
  addEventListener('touchstart', (event) => { touching = event.touches.length }, { passive: true, capture: true })
  const lift = (event: TouchEvent) => { touching = event.touches.length; if (!touching) checkBounce() }
  addEventListener('touchend', lift, { passive: true, capture: true })
  addEventListener('touchcancel', lift, { passive: true, capture: true })
}
