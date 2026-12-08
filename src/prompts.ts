/** Browser prompts the app opens itself (camera permission, Face ID) take the window's focus for a moment.
 *  Auto-lock "Instant" locks on a lost focus, so it waits for them instead of locking in the middle of what you asked for. */
let open = 0
const done = new Set<() => void>()

export const prompting = () => open > 0

export async function duringPrompt<T>(task: () => Promise<T>): Promise<T> {
  open++
  try { return await task() } finally {
    // The focus comes back a moment after the prompt is gone.
    window.setTimeout(() => { if (--open === 0) done.forEach((listener) => listener()) }, 1000)
  }
}

/** Runs once the last prompt is gone. */
export function afterPrompts(listener: () => void) {
  done.add(listener)
  return () => { done.delete(listener) }
}
