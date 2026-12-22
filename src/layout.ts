/** Calls back when the layout switches between phone and desktop while Still is open (main.tsx sets it on <html>). Returns the way to stop. */
export function onLayoutChange(changed: () => void) {
  const root = document.documentElement
  let layout = root.dataset.layout
  const observer = new MutationObserver(() => {
    if (root.dataset.layout === layout) return
    layout = root.dataset.layout
    changed()
  })
  observer.observe(root, { attributeFilter: ['data-layout'] })
  return () => observer.disconnect()
}
