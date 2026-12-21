// The browser extension build (npm run build:extension) runs this same app from chrome-extension://.
// It has no server to answer /wallet or /settings, so its pages live in the #hash instead.
declare const __STILL_EXTENSION__: boolean | undefined
export const extension = typeof __STILL_EXTENSION__ === 'boolean' && __STILL_EXTENSION__

/** Where "home" links point. The extension has no "/", its home is the page it runs from, so open in new tab works there too. */
export const homeHref = extension ? location.pathname : '/'

/** The small window under the toolbar icon. popup.html is index.html with this attribute. */
export const popup = extension && document.documentElement.hasAttribute('data-popup')

/** Chrome's side panel (sidepanel.html), the same page with this attribute. Its size is set by the browser, not the page. */
export const sidePanel = extension && document.documentElement.hasAttribute('data-side-panel')

type Stored = Record<string, unknown>
type ExtensionApi = {
  runtime: { getURL: (path: string) => string }
  tabs: { create: (options: { url: string }) => Promise<unknown> }
  windows: { getCurrent: () => Promise<{ id?: number }> }
  sidePanel?: { open: (options: { windowId: number }) => Promise<void> }
  storage?: { session?: {
    get: (key: string) => Promise<Stored>; set: (items: Stored) => Promise<void>; remove: (key: string) => Promise<void>
    onChanged: { addListener: (listener: (changes: Stored) => void) => void; removeListener: (listener: (changes: Stored) => void) => void }
  } }
}
const browserApi = () => (globalThis as unknown as { chrome: ExtensionApi }).chrome

/** Browsers without Chrome's side panel (older Chromium, some forks) don't get the button. */
export const canOpenSidePanel = popup && typeof browserApi()?.sidePanel?.open === 'function'
// The side panel only opens straight from a click, so the window is looked up before that.
let windowId: number | undefined
if (canOpenSidePanel) void browserApi().windows.getCurrent().then((window) => { windowId = window.id }).catch(() => {})

/** An open wallet moving from the popup to the side panel: which one, and its phrase, so the panel opens it without the password. */
export type Handoff = { vault: string; root: string; slot: number }
// Chrome closes the popup the moment the panel takes focus, so the popup can't wait for the panel to ask.
// It leaves the wallet in the extension's session storage: kept in memory only (never on disk), readable only by this extension's own pages,
// gone when the browser closes. The panel takes it out right away, and it's only good for a few seconds.
const handoffKey = 'still.sidePanelHandoff'
const handoffLife = 10_000

/** Same page in the side panel of this window. With a wallet open, the panel gets it handed over and opens unlocked. The popup closes after. */
export function openSidePanel(handoff?: Handoff) {
  const browser = browserApi()
  if (windowId === undefined || !browser.sidePanel) return
  const target = windowId
  // Both are sent in this click, the panel only opens on a click. The browser gets the wallet before the request to open.
  if (handoff) void browser.storage?.session?.set({ [handoffKey]: { ...handoff, window: target, until: Date.now() + handoffLife } }).catch(() => {})
  void browser.sidePanel.open({ windowId: target }).then(() => window.close()).catch(() => {})
}

/** Side panel: takes the wallet the popup hands over, now (a panel just opened) or later (one already open and locked). */
export function listenForHandoff(take: (handoff: Handoff) => void) {
  const store = browserApi().storage?.session
  if (!sidePanel || !store) return () => {}
  let own: number | undefined
  let done = false
  const check = async () => {
    if (done || own === undefined) return
    const item = (await store.get(handoffKey).catch(() => ({} as Stored)))[handoffKey] as (Handoff & { window?: unknown; until?: unknown }) | undefined
    if (done || !item) return
    const fresh = typeof item.until === 'number' && item.until > Date.now() && item.until <= Date.now() + handoffLife
    // Meant for another window's panel: leave it, unless it's old.
    if (fresh && item.window !== own) return
    await store.remove(handoffKey).catch(() => {})
    if (done || !fresh || typeof item.vault !== 'string' || typeof item.root !== 'string' || !Number.isInteger(item.slot)) return
    stop()
    take({ vault: item.vault, root: item.root, slot: item.slot })
  }
  const changed = (changes: Stored) => { if (handoffKey in changes) void check() }
  const stop = () => { done = true; store.onChanged.removeListener(changed) }
  store.onChanged.addListener(changed)
  void browserApi().windows.getCurrent().then((current) => { own = current.id; void check() }).catch(() => {})
  return stop
}

/** Popup: a wallet left for a panel that never took it is cleared next time. */
if (popup) void browserApi().storage?.session?.get(handoffKey).then((items) => {
  const item = items[handoffKey] as { until?: unknown } | undefined
  if (item && !(typeof item.until === 'number' && item.until > Date.now())) void browserApi().storage?.session?.remove(handoffKey)
}).catch(() => {})

/** Same page, full size in its own tab. */
export function openInTab() {
  const browser = browserApi()
  void browser.tabs.create({ url: browser.runtime.getURL('index.html' + location.hash) })
  window.close()
}
