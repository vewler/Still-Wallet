import { useLayoutEffect, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'

// One turn while busy.
const turn = 850
// Last turn: starts at spin speed and slows down to a stop at upright. Half the slow down it had:
// 1.5x the time a steady turn takes (was 2x), start slope 1.5 so it still leaves at spin speed.
const ease = 'cubic-bezier(.33, .5, .6, 1)'
const slowDown = 1.5
// First quarter turn from rest: speeds up and ends at spin speed (end slope 2, so it takes 2x a steady quarter turn).
const easeIn = 'cubic-bezier(.5, 0, .75, .5)'
const speedUp = 2

/** Current angle of the icon, 0 to 360. */
function angleOf(element: HTMLElement) {
  const matrix = getComputedStyle(element).transform
  if (!matrix || matrix === 'none') return 0
  const [a, b] = matrix.slice(matrix.indexOf('(') + 1, -1).split(',').map(Number)
  return (Math.atan2(b, a) * 180 / Math.PI + 360) % 360
}

/** Spins while busy. When done it carries on from where it is and slows down to upright, never snapping back. */
export function RefreshIcon({ spinning, size, stopped }: { spinning: boolean; size: number; stopped?: () => void }) {
  const [phase, setPhase] = useState<'idle' | 'spin' | 'out'>(spinning ? 'spin' : 'idle')
  const ref = useRef<HTMLSpanElement>(null)
  const running = useRef<Animation | null>(null)
  const done = useRef(stopped)
  done.current = stopped

  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const current = running.current
    if (spinning) {
      // Picks up from the angle it is at (also mid slow down), so a new refresh never jumps.
      const from = current ? angleOf(element) : 0
      current?.cancel()
      const spin = (at: number) => element.animate([{ transform: `rotate(${at}deg)` }, { transform: `rotate(${at + 360}deg)` }], { duration: turn, iterations: Infinity })
      if (current) running.current = spin(from)
      else {
        // From rest it speeds up over the first quarter turn instead of jumping straight to full speed.
        const start = element.animate([{ transform: `rotate(${from}deg)` }, { transform: `rotate(${from + 90}deg)` }], { duration: turn / 4 * speedUp, easing: easeIn })
        running.current = start
        start.onfinish = () => { if (running.current === start) running.current = spin(from + 90) }
      }
      setPhase('spin')
      return
    }
    if (!current) return
    const from = angleOf(element)
    current.cancel()
    // Finish this turn, plus one more if it is nearly done, so the slow down is long enough to see.
    let left = 360 - from
    if (left < 150) left += 360
    // Same speed at the start as the spin (the curve starts about 2x its average speed).
    const ending = element.animate([{ transform: `rotate(${from}deg)` }, { transform: `rotate(${from + left}deg)` }], { duration: left / 360 * turn * slowDown, easing: ease })
    running.current = ending
    setPhase('out')
    let finished = false
    const finish = () => {
      if (finished || running.current !== ending) return
      finished = true
      running.current = null
      setPhase('idle')
      done.current?.()
    }
    ending.onfinish = finish
    // Background tabs don't run animations, end anyway.
    const fallback = window.setTimeout(finish, 3000)
    return () => window.clearTimeout(fallback)
  }, [spinning])

  useLayoutEffect(() => () => running.current?.cancel(), [])

  return <span ref={ref} className={`refresh-icon${phase === 'spin' ? ' spinning' : phase === 'out' ? ' spin-out' : ''}`}>
    <RefreshCw size={size} />
  </span>
}
