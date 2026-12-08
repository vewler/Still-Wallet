// The browser extension build (npm run build:extension) runs this same app from chrome-extension://.
// It has no server to answer /wallet or /settings, so its pages live in the #hash instead.
declare const __STILL_EXTENSION__: boolean | undefined
export const extension = typeof __STILL_EXTENSION__ === 'boolean' && __STILL_EXTENSION__

/** Where "home" links point. The extension has no "/", its home is the page it runs from, so open in new tab works there too. */
export const homeHref = extension ? location.pathname : '/'

/** The small window under the toolbar icon. popup.html is index.html with this attribute. */
export const popup = extension && document.documentElement.hasAttribute('data-popup')

type ExtensionApi = { runtime: { getURL: (path: string) => string }; tabs: { create: (options: { url: string }) => Promise<unknown> } }

/** Same page, full size in its own tab. */
export function openInTab() {
  const browser = (globalThis as unknown as { chrome: ExtensionApi }).chrome
  void browser.tabs.create({ url: browser.runtime.getURL('index.html' + location.hash) })
  window.close()
}
