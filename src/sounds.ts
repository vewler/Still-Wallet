export type Sound = 'send' | 'receive' | 'swap' | 'failed'

// A copy of the code without the sound files (their license doesn't let them travel on their own) builds the same and stays silent.
const files = import.meta.glob<string>('./sounds/*.mp3', { query: '?url&no-inline', import: 'default', eager: true })
const bytes = new Map<Sound, Promise<ArrayBuffer>>()
const decoded = new Map<Sound, Promise<AudioBuffer>>()
let context: AudioContext | undefined
let rest: ReturnType<typeof setTimeout> | undefined

/** The audio hardware sleeps again once nothing plays. */
function restSoon(seconds: number) {
  clearTimeout(rest)
  rest = setTimeout(() => { if (context?.state === 'running') void context.suspend().catch(() => {}) }, seconds * 1000 + 300)
}

function load(sound: Sound) {
  const url = files[`./sounds/${sound}.mp3`]
  if (!url) return undefined
  let file = bytes.get(sound)
  if (!file) {
    file = fetch(url).then((response) => { if (!response.ok) throw new Error('Sound missing'); return response.arrayBuffer() })
    file.catch(() => bytes.delete(sound))
    bytes.set(sound, file)
  }
  return file
}

function decode(sound: Sound, audio: AudioContext) {
  const ready = decoded.get(sound)
  if (ready) return ready
  const file = load(sound)
  if (!file) return undefined
  // Decoding empties the buffer it gets, so it gets a copy.
  const next = file.then((data) => audio.decodeAudioData(data.slice(0)))
  next.catch(() => decoded.delete(sound))
  decoded.set(sound, next)
  return next
}

/** Browsers only let a page make sound after a tap or key press, iPhones only when the audio starts inside one. */
function wake() {
  if (context && context.state !== ('interrupted' as AudioContextState)) return
  try {
    if (!context) {
      // Mixes with music that's playing instead of stopping it, and stays quiet when the iPhone is on silent.
      const session = (navigator as { audioSession?: { type: string } }).audioSession
      if (session) session.type = 'ambient'
      context = new AudioContext()
      for (const sound of ['send', 'receive', 'swap', 'failed'] as const) decode(sound, context)?.catch(() => {})
    }
    void context.resume().catch(() => {})
    restSoon(0)
  } catch { context = undefined }
}

/** While a wallet is open: the sounds are here before they're needed. */
export function readySounds() {
  for (const sound of ['send', 'receive', 'swap', 'failed'] as const) load(sound)?.catch(() => {})
  const events = ['pointerup', 'click', 'keydown'] as const
  for (const event of events) window.addEventListener(event, wake, { capture: true, passive: true })
  return () => { for (const event of events) window.removeEventListener(event, wake, { capture: true }) }
}

export async function playSound(sound: Sound) {
  const audio = context
  if (!audio || document.visibilityState === 'hidden') return
  const asked = performance.now()
  try {
    clearTimeout(rest)
    const [buffer] = await Promise.all([decode(sound, audio), audio.resume()])
    // Late is worse than never: a sound the browser held back doesn't belong to anything any more.
    if (!buffer || performance.now() - asked > 1500) { restSoon(0); return }
    const source = audio.createBufferSource()
    source.buffer = buffer
    source.connect(audio.destination)
    source.start()
    restSoon(buffer.duration)
  } catch { restSoon(0) }
}
