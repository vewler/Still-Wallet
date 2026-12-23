import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type FormEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import { Activity, ArrowLeft, ExternalLink, Info, KeyRound, ChartLine, ArrowRight, Check, ChevronDown, ChevronRight, Download, Eye, EyeOff, GripVertical, House, Layers3, LoaderCircle, LockKeyhole, PanelRight, Pencil, Plus, Settings, ShieldAlert, SlidersHorizontal, Trash2, Usb, Wallet, WifiOff, X } from 'lucide-react'
import { Brand } from './components/Icons'
import { setAddressesHidden } from './components/Address'
import { passwordRules } from './passwords'
import { registerSW } from 'virtual:pwa-register'
import { activeNetworks, defaultEndpoint, formatAmount, networks, type NetworkId } from './networks'
import { tokenById } from './tokens'
import { failedUnlocks, forgetVault, lockProtected, maxUnlockAttempts, mayHaveDecoy, normalizeWalletName, saveFailedUnlocks, savedVaultId, walletSaved } from './storage'
import { EmojiPicker } from './components/EmojiPicker'
import { Contacts } from './components/Contacts'
import { WatchedWallets } from './components/Watched'
import { useWatched } from './useWatched'
import { PermissionSheet, PermissionsPage } from './components/Permissions'
import { usePermissions, type Permission } from './usePermissions'
import type { Session } from './vault'
import { forgetOldFaceId } from './passkey'
import { Overview } from './components/Overview'
import { Replace } from './components/Replace'
import { ActivityPage, NetworksPage, RpcDialog, SettingsPage, SlippageDialog } from './components/Pages'
import { ChartsPage, prefetchCharts } from './components/Charts'
import { Landing, discord } from './components/Landing'
import { credits, dataSources, supporters, team } from './credits'
import { ManageCoins } from './components/Manage'
import { ImportToken } from './components/ImportToken'
import { pageHeads, type PageHead } from './pageMeta'
import { CreditsPage, ErrorPage, FaqPage, PrivacyPolicy, TermsPage } from './components/Privacy'
import { edgeScroll } from './edgeScroll'
import { Dialog, ErrorSlot, Notice, PasswordInput, Slot, UnlockNotes, afterSheetBack, closeAnimated, exactHeight, keepOnTop, onSheetEntry, raiseNote, resetPageScroll, rowMotion, sheetBack, sheetEntryTaken, sheetsClosing } from './components/Dialog'
import { useWallet } from './useWallet'
import { PullRefresh } from './components/PullRefresh'
import { ConnectedApps, DappPrompts, useDapps } from './components/Dapps'

// Sheets are tiny, so bundle them up front. No loader flash on open.
import { Access } from './components/Access'
import { RecoveryPhrase } from './components/RecoveryPhrase'
import { ChangePassword } from './components/ChangePassword'
import { ConnectHardware } from './components/Hardware'
import { hardwareNames, type Hardware } from './hw/hardware'
import { AssetDetails, Receive, Send, Swap, swapAssets } from './components/Transfer'
import { DebugSheet } from './components/Debug'
import { t, tError, useLanguage } from './i18n'
import { setTor, subscribeTor, torOn } from './tor'
import { canOpenSidePanel, extension, homeHref, listenForHandoff, openSidePanel, sidePanel } from './extension'
import { useSlide } from './slide'

const navigation = [
  { id: 'overview', label: 'Home', icon: House },
  { id: 'activity', label: 'Activity', icon: Activity },
  { id: 'charts', label: 'Charts', icon: ChartLine },
  { id: 'networks', label: 'Networks', icon: Layers3 },
  { id: 'settings', label: 'Settings', icon: Settings },
] as const
const tabs: string[] = navigation.filter(({ id }) => id !== 'networks').map(({ id }) => id)

/** Where a page was scrolled to: a section plus the offset inside it, or the very bottom. */
type Place = { y: number; bottom: boolean; section: number; offset: number }
const placeSections = (main: HTMLElement | null) => main ? [...main.querySelectorAll<HTMLElement>(':scope > section')] : []
function savePlace(main: HTMLElement | null): Place {
  const y = window.scrollY
  const bottom = y > 0 && y >= document.documentElement.scrollHeight - innerHeight - 2
  const sections = placeSections(main)
  let section = -1
  sections.forEach((element, index) => { if (element.getBoundingClientRect().top <= 1) section = index })
  const offset = section < 0 ? y : y - (sections[section].getBoundingClientRect().top + y)
  return { y, bottom, section, offset }
}
/** Puts the page back where it was, and keeps it there while sections above still settle (coin strip fit, market cards loading). Any touch, wheel or key lets go. */
function holdPlace(place: Place, main: HTMLElement | null) {
  const apply = () => {
    const max = document.documentElement.scrollHeight - innerHeight
    const section = placeSections(main)[place.section]
    const goal = place.bottom ? max : section ? section.getBoundingClientRect().top + scrollY + place.offset : place.y
    window.scrollTo(0, Math.max(0, Math.min(max, goal)))
  }
  apply()
  const observer = new ResizeObserver(apply)
  observer.observe(document.body)
  const stop = () => {
    observer.disconnect()
    clearTimeout(timer)
    for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const) removeEventListener(type, stop)
  }
  const timer = window.setTimeout(stop, 2000)
  for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const) addEventListener(type, stop, { passive: true })
}

type Route = typeof navigation[number]['id'] | 'home' | 'permissions' | 'landing' | 'about' | 'privacy' | 'terms' | 'credits' | 'faq' | 'notfound'
const sheetKeys = new WeakMap<object, number>()
let sheetCount = 0
const sheetKey = (modal: object) => { if (!sheetKeys.has(modal)) sheetKeys.set(modal, ++sheetCount); return sheetKeys.get(modal)! }

type Modal =
  | { type: 'access'; intent?: 'send' | 'receive' | 'swap'; network?: NetworkId; token?: string; start?: { step: 'create' | 'import'; phrase?: string } }
  | { type: 'receive' | 'send' | 'asset'; network?: NetworkId; token?: string }
  | { type: 'rpc'; network: NetworkId }
  | { type: 'swap'; network?: NetworkId; token?: string }
  | { type: 'manage' | 'credits' | 'protect' | 'remove' | 'offline' | 'wallets' | 'contacts' | 'watched' | 'password' | 'phrase' | 'slippage' | 'import' | 'debug' | 'stale' }
  | { type: 'replace'; network: NetworkId; hash: string }
  | { type: 'permission'; permission: Permission }
  | { type: 'leave'; to: 'about' | 'discord' }
  | { type: 'dapps'; link?: string }


// Clean paths (/activity). Old #links get rewritten on load. / is always the landing page, the wallet lives at /wallet.
const pages = ['about', 'privacy', 'terms', 'credits', 'faq']
const isRoute = (name: string) => pages.includes(name) || name === 'permissions' || navigation.some(({ id }) => id === name)
const pathOf = (name: string) => extension ? location.pathname + (name === '' ? '' : name === 'overview' ? '#wallet' : `#${name}`) : name === '' ? '/' : name === 'overview' ? '/wallet' : `/${name}`
function currentRoute(): Route {
  const name = (extension ? location.hash : location.pathname).slice(1).replace(/\/+$/, '')
  if (name === 'about' || name === 'privacy' || name === 'terms' || name === 'credits' || name === 'faq') return name
  // The extension opens straight into the wallet once there is one.
  if (name === '' || name === 'index.html') return extension && walletSaved() ? 'home' : 'landing'
  if (name === 'wallet') return 'home'
  if (name === 'permissions') return name
  return navigation.find(({ id }) => id === name && id !== 'overview')?.id ?? 'notfound'
}
// Per-page title, description and canonical for search (the worker already serves them, this keeps them right on in-app moves).
const pageMeta: Partial<Record<Route, PageHead>> = pageHeads
function applyMeta(route: Route) {
  const meta = pageMeta[route]
  document.title = t((meta ?? pageHeads.landing).title)
  document.querySelector('meta[name="description"]')?.setAttribute('content', t((meta ?? pageHeads.landing).description))
  document.querySelector('link[rel="canonical"]')?.setAttribute('href', `https://stillwallet.net${meta?.path ?? '/'}`)
  // Wallet screens are not for search results.
  let robots = document.querySelector<HTMLMetaElement>('meta[name="robots"]')
  if (meta) robots?.remove()
  else if (!robots) { robots = document.createElement('meta'); robots.name = 'robots'; robots.content = 'noindex'; document.head.append(robots) }
}
function adoptHash() {
  const name = location.hash.slice(1)
  if (isRoute(name)) history.replaceState(null, '', pathOf(name))
}
adoptHash()
// Home screen app opens straight into the wallet, even if it was installed back when / was the wallet.
const standalone = matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true
if (standalone && location.pathname === '/') history.replaceState(null, '', '/wallet' + location.search)
// Apps open the wallet with a WalletConnect link (stillwallet.net/wallet?uri=wc:…). Held until unlock, kept out of the address bar.
let pendingLink = ''
{
  const search = new URLSearchParams(location.search)
  const link = search.get('uri') ?? search.get('wc') ?? ''
  if (link.startsWith('wc:')) {
    pendingLink = link
    search.delete('uri'); search.delete('wc')
    history.replaceState(null, '', location.pathname + (search.size ? `?${search}` : ''))
  }
}

export function go(name: string) {
  afterSheetBack(() => {
    // From inside a sheet (a link in it, Send done -> Activity): the sheet's back entry becomes this page, so back doesn't land on the old page twice.
    if (onSheetEntry()) { history.replaceState(null, '', pathOf(name)); sheetEntryTaken() }
    else history.pushState(null, '', pathOf(name))
    dispatchEvent(new Event('routechange'))
  })
}

export default function App() {
  const language = useLanguage()
  const [route, setRoute] = useState(currentRoute)
  const [modal, setModal] = useState<Modal>()
  // Whether a toast is a notice (info icon) or a done mark is decided on the English text, or said by the caller for text that is already translated.
  const [toast, setToast] = useState({ text: '', warn: false, top: false, visible: false })
  const [updateReady, setUpdateReady] = useState(false)
  const updateWorker = useRef<ReturnType<typeof registerSW> | null>(null)
  const toastTimer = useRef<number | undefined>(undefined)
  const toastBox = useRef<HTMLDivElement>(null)
  // In the top layer, so a toast shows above an open sheet.
  useEffect(() => keepOnTop(toastBox.current), [])
  const content = useRef<HTMLElement>(null)
  // Header border + shadow once the page scrolls, same as the home page bar.
  const [scrolled, setScrolled] = useState(false)
  useEffect(() => {
    const update = () => { if (document.body.style.position !== 'fixed') setScrolled(scrollY > 8) }
    update()
    addEventListener('scroll', update, { passive: true })
    return () => removeEventListener('scroll', update)
  }, [])
  const close = useCallback(() => setModal(undefined), [])
  // Same slide-down as the X button.
  const closeSheet = useCallback(() => closeAnimated(close), [close])
  // Sheet to sheet: the new one slides up over the old, the old one slides out behind it.
  const [under, setUnder] = useState<{ modal: Modal; fading: boolean }>()
  const [current, setCurrent] = useState(modal)
  if (modal !== current) {
    setCurrent(modal)
    setUnder(current && modal ? { modal: current, fading: false } : undefined)
  }
  useEffect(() => {
    if (!under || under.fading) return
    const fade = window.setTimeout(() => setUnder({ ...under, fading: true }), 280)
    return () => window.clearTimeout(fade)
  }, [under])
  useEffect(() => {
    if (!under?.fading) return
    const done = window.setTimeout(() => setUnder(undefined), 240)
    return () => window.clearTimeout(done)
  }, [under])
  const toastShown = useRef('')
  const notify = useCallback((message: string, warn = message.endsWith('.')) => {
    window.clearTimeout(toastTimer.current)
    const show = () => {
      raiseNote(toastBox.current)
      toastShown.current = message
      // With a sheet open the toast shows at the top of the screen, at the bottom it covered the sheet's main button. Picked when it shows, so it never jumps.
      setToast({ text: message, warn, top: !!document.querySelector('dialog[open]:not(.dialog--closing)'), visible: true })
      // The text and icon stay while the whole toast fades out (.2s), then it empties.
      toastTimer.current = window.setTimeout(() => {
        toastShown.current = ''
        setToast((shown) => ({ ...shown, visible: false }))
        toastTimer.current = window.setTimeout(() => setToast((shown) => ({ ...shown, text: '' })), 250)
      }, 4200)
    }
    // Another message while one shows: the old toast fades out first, so its text never swaps in place.
    if (!toastShown.current || toastShown.current === message) return show()
    toastShown.current = ''
    setToast((shown) => ({ ...shown, visible: false }))
    toastTimer.current = window.setTimeout(show, 220)
  }, [])
  const wallet = useWallet(close, notify)
  // WalletConnect needs a WebSocket, which has no Tor path, so connected apps pause while Tor is on.
  const tor = useSyncExternalStore(subscribeTor, torOn)
  const dapps = useDapps(wallet.mode === 'wallet' && !wallet.preferences.offline && !tor, wallet.preferences.offline ? 'offline' : tor ? 'tor' : false)
  // A pull-to-refresh only grays the Refresh button (the pull arrow spins). Cleared once the arrow has slowed to a stop, so both end together.
  const [pulled, setPulled] = useState(false)
  useEffect(() => {
    if (wallet.refreshing || !pulled) return
    const timer = window.setTimeout(() => setPulled(false), 3000)
    return () => window.clearTimeout(timer)
  }, [wallet.refreshing, pulled])
  const { preferences, mode, session } = wallet
  const watched = useWatched(session, preferences)
  const permissions = usePermissions(session, preferences, wallet.items, `${tor}|${wallet.debug}`, wallet.checkRevokes)
  const hasWallet = mode !== 'none'
  useEffect(() => { forgetOldFaceId() }, [])
  const displayedNetworks = activeNetworks(preferences.environment)
  // A hardware wallet confirms on the device, which the review says while it waits.
  const device = session?.hardware && hardwareNames[session.hardware.kind]
  // Crossed-out wifi in the header while requests are paused, tap to resume. Kept briefly after so it can fade out.
  const [pauseIcon, setPauseIcon] = useState(preferences.offline)
  useEffect(() => {
    if (preferences.offline) { setPauseIcon(true); return }
    const timer = window.setTimeout(() => setPauseIcon(false), 200)
    return () => window.clearTimeout(timer)
  }, [preferences.offline])
  setAddressesHidden(preferences.hideAddresses)
  // When one of those icons comes or goes, the others slide over instead of jumping.
  const headerIcons = useRef<HTMLDivElement>(null)
  useSlide(headerIcons, `${pauseIcon}|${mode}`)
  const landing = route === 'about' || route === 'landing'
  // No wallet on this device yet: /wallet opens the setup screen. In the extension its start page does too, it has no home page.
  const needsSetup = mode === 'none' && (route === 'home' || (extension && route === 'landing'))
  useEffect(() => applyMeta(route), [route, language])
  const page = route === 'home' ? 'overview' : route
  // Spending permissions opens from Settings, so that stays the current one in the menus.
  const section = page === 'permissions' ? 'settings' : page

  // Wallet page switch: the old page fades out where it was while the new one rises in, so the screen is never empty for a moment.
  // The old page is copied while it is still on screen (this render), the copy is shown above the new page and fades away.
  const leftPage = useRef<{ page: string; ghost?: HTMLElement }>({ page })
  if (leftPage.current.page !== page) {
    const main = content.current
    const old = main?.classList.contains('app-main') ? main.querySelector<HTMLElement>(':scope > :is(.home, .page)') : null
    let ghost: HTMLElement | undefined
    if (old) {
      const rect = old.getBoundingClientRect()
      ghost = old.cloneNode(true) as HTMLElement
      ghost.classList.add('page-ghost')
      ghost.setAttribute('aria-hidden', 'true')
      ghost.inert = true
      ghost.removeAttribute('id')
      // Left again while it was still fading in: it goes on from there, not from full strength.
      Object.assign(ghost.style, { top: `${rect.top}px`, left: `${rect.left}px`, width: `${rect.width}px`, opacity: getComputedStyle(old).opacity })
    }
    leftPage.current = { page, ghost }
  }
  useLayoutEffect(() => {
    const ghost = leftPage.current.ghost
    leftPage.current.ghost = undefined
    const main = content.current
    if (!ghost || !main?.classList.contains('app-main')) return
    main.append(ghost)
    const animation = ghost.animate([{ opacity: ghost.style.opacity }, { opacity: 0 }], { duration: 160, easing: 'ease-out', fill: 'forwards' })
    // Another switch in the middle lets this copy finish its fade.
    animation.onfinish = () => ghost.remove()
  }, [page])

  // Lock: the wallet fades out while the padlock closes, then the lock screen fades in.
  const [locking, setLocking] = useState(false)
  useEffect(() => { setLocking(false) }, [mode])

  useEffect(() => {
    const onRoute = (keepClosing = false) => {
      // Old page is still mounted here, save its scroll.
      scrolls.current.set(scrollKey(shownRoute.current), savePlace(content.current))
      setRoute(currentRoute())
      if (!keepClosing) close()
    }
    // Back with a sheet open only closes the sheet (with its animation), the page stays.
    // A second quick back while the sheet is still closing changes the page, the sheet ends its own close instead of being cut.
    const onPop = () => { if (!sheetBack()) onRoute(sheetsClosing()) }
    const routeChange = () => onRoute()
    const onHash = () => { if (isRoute(location.hash.slice(1))) { adoptHash(); onRoute() } }
    // In-app #links become path changes.
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      const href = (event.target as Element).closest?.(`a[href^="#"], a[href="${homeHref}"]`)?.getAttribute('href')
      if (!href) return
      const name = href === homeHref ? '' : href.slice(1)
      if (name && !isRoute(name)) return
      event.preventDefault()
      go(name)
    }
    addEventListener('hashchange', onHash)
    addEventListener('popstate', onPop)
    addEventListener('routechange', routeChange)
    document.addEventListener('click', onClick)
    if (import.meta.env.PROD) updateWorker.current = registerSW()
    // A new SW takes over on download but only shows on next launch. No auto reload, it would close the phone keyboard. The wallet has an Update button.
    const hadWorker = !!navigator.serviceWorker?.controller
    const onTakeover = () => { if (hadWorker) setUpdateReady(true) }
    navigator.serviceWorker?.addEventListener('controllerchange', onTakeover)
    // A part of the app failed to load. After an update the old files are gone from the server, so this tab can only reload.
    // Checked against the server first: with no connection the same error is not a reason to reload.
    let staleAsked = -60_000
    const onLoadError = () => {
      const entry = document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.src
      if (extension || !entry || navigator.onLine === false || performance.now() - staleAsked < 30_000) return
      void fetch(entry, { method: 'HEAD', cache: 'no-store' }).then((reply) => {
        if (reply.ok && /javascript/.test(reply.headers.get('content-type') ?? '')) return
        if (reply.status !== 404 && !reply.ok) return
        staleAsked = performance.now()
        setModal({ type: 'stale' })
      }).catch(() => undefined)
    }
    addEventListener('vite:preloadError', onLoadError)
    return () => {
      removeEventListener('vite:preloadError', onLoadError)
      removeEventListener('hashchange', onHash)
      removeEventListener('popstate', onPop)
      removeEventListener('routechange', routeChange)
      document.removeEventListener('click', onClick)
      navigator.serviceWorker?.removeEventListener('controllerchange', onTakeover)
      clearTimeout(toastTimer.current)
    }
  }, [close, notify])

  // Back from Privacy/Terms/Credits/FAQ restores the scroll position.
  const scrolls = useRef(new Map<string, Place>())
  // / and #about share one saved position.
  const scrollKey = (value: Route) => value === 'about' || value === 'landing' ? 'landing' : value
  const shownRoute = useRef(route)
  const restored = useRef(false)
  useLayoutEffect(() => {
    const from = shownRoute.current
    shownRoute.current = route
    const saved = scrolls.current.get(scrollKey(route))
    if ((from === 'privacy' || from === 'terms' || from === 'credits' || from === 'faq') && saved !== undefined) {
      holdPlace(saved, content.current)
      content.current?.focus({ preventScroll: true })
      restored.current = true
    }
  }, [route])

  useEffect(() => {
    if (restored.current) { restored.current = false; return }
    if (route === 'about') {
      const about = document.getElementById('about')
      about?.focus({ preventScroll: true })
      // Wait a frame for layout, then jump straight there (no glide).
      if (about) requestAnimationFrame(() => {
        const header = document.querySelector<HTMLElement>('.landing-header')?.offsetHeight ?? 0
        window.scrollTo({ top: Math.max(0, about.getBoundingClientRect().top + window.scrollY - header - 16), behavior: 'instant' })
      })
    } else {
      // Every page opens at its top, Home too. With a sheet still open the page is pinned, so the sheet is told as well.
      window.scrollTo(0, 0)
      resetPageScroll()
      if (route !== 'home') content.current?.focus({ preventScroll: true })
    }
  }, [route])

  // Preload the crypto chunk after first paint so Create/Unlock/Send/Receive/Charts never wait on it.
  useEffect(() => {
    const warm = () => {
      // The key code for the saved wallet comes along: a tab that waits on the lock screen while Still is updated can still unlock.
      void import('./vault').then((vault) => vault.prepareUnlock()).catch(() => undefined)
      void import('./rpc')
      void import('qrcode')
    }
    const idle = window.requestIdleCallback ?? ((callback: () => void) => window.setTimeout(callback, 600))
    const handle = idle(warm)
    return () => { if (window.cancelIdleCallback && typeof handle === 'number') window.cancelIdleCallback(handle) }
  }, [])

  // Prefetch every chart range while idle.
  useEffect(() => {
    // Charts only open with a wallet, so visitors on the landing page don't load them.
    if (preferences.offline || !hasWallet) return
    const idle = window.requestIdleCallback ?? ((callback: () => void) => window.setTimeout(callback, 1500))
    const handle = idle(() => void prefetchCharts(preferences.environment, preferences.currency))
    return () => { if (window.cancelIdleCallback && typeof handle === 'number') window.cancelIdleCallback(handle) }
  }, [preferences.offline, preferences.environment, preferences.currency, hasWallet])

  function openWallet() {
    if (mode === 'wallet') go('overview')
    else setModal({ type: 'access' })
  }


  function openTransfer(action: 'send' | 'receive' | 'swap', network?: NetworkId, token?: string) {
    if (mode !== 'wallet') setModal({ type: 'access', intent: action, network, token })
    else if (action !== 'receive' && preferences.offline) setModal({ type: 'offline' })
    // A hardware wallet added for a single coin has nothing to swap it for.
    else if (action === 'swap' && swapAssets().length < 2) notify('This wallet has one coin only, so there’s nothing to swap it for.')
    else setModal(action === 'swap' ? { type: 'swap', network, token } : { type: action, network, token })
  }

  // Unlock and new wallets always open on Home, not the last page.
  function toHome() {
    if (extension || location.pathname !== '/wallet') { history.replaceState(null, '', pathOf('overview')); sheetEntryTaken() }
    setRoute('home')
    window.scrollTo(0, 0)
    resetPageScroll()
  }

  // No wallet left: back to the landing page (the extension's setup screen).
  function toLanding() {
    history.replaceState(null, '', pathOf(''))
    sheetEntryTaken()
    setRoute('landing')
    window.scrollTo(0, 0)
    resetPageScroll()
  }

  function start(value: Session) {
    wallet.start(value)
    toHome()
    if (modal?.type === 'access' && modal.intent) {
      let network = modal.network
      if (network && !network.endsWith(`-${preferences.environment}`)) network = `${networks[network].chain}-${preferences.environment}`
      if (modal.intent !== 'receive' && preferences.offline) setModal({ type: 'offline' })
      else setModal(modal.intent === 'swap' ? { type: 'swap', network, token: modal.token } : { type: modal.intent, network, token: modal.token })
    } else if (pendingLink) {
      setModal({ type: 'dapps', link: pendingLink })
      pendingLink = ''
    } else {
      // Unlock / Wallet ready sheet closes like its X while the wallet opens behind it.
      closeSheet()
    }
    // www has its own storage: a wallet made there is only there.
    if (location.hostname === 'www.stillwallet.net') notify('This wallet is saved on www.stillwallet.net only. Back up your recovery phrase, then add it on stillwallet.net.')
  }


  function lock() {
    wallet.lock()
  }
  function lockAnimated() {
    if (locking) return
    setLocking(true)
    window.setTimeout(lock, 220)
  }

  function assetAmount(network: typeof networks[NetworkId]) {
    if (preferences.hide && mode !== 'locked') return '••••'
    const amount = wallet.balances[network.id]?.amount
    return amount === undefined ? undefined : `${formatAmount(amount, network.decimals)} ${network.symbol}`
  }

  /** What Home shows for a coin or token, in base units: what 25% and 50% in Send and Swap are of. */
  const balanceOf = (asset: string) => tokenById(asset) ? wallet.tokenBalances[asset]?.amount : wallet.balances[asset as NetworkId]?.amount

  function tokenAmount(id: string) {
    const token = tokenById(id)
    if (!token) return undefined
    if (preferences.hide && mode !== 'locked') return '••••'
    const amount = wallet.tokenBalances[id]?.amount
    return amount === undefined ? undefined : `${formatAmount(amount, token.decimals)} ${token.symbol}`
  }


  return <div className="shell">
    <a href="#main-content" className="skip-link" onClick={(event) => { event.preventDefault(); content.current?.focus() }}>{t('Skip to content')}</a>
    {route === 'notfound' ? <ErrorPage mainRef={content} kind="missing" /> : needsSetup ? <SetupScreen mainRef={content} create={(phrase) => setModal({ type: 'access', start: { step: 'create', phrase } })} restore={() => setModal({ type: 'access', start: { step: 'import' } })} /> : mode === 'none' && !landing && !pages.includes(route) ? <ErrorPage mainRef={content} kind="denied" /> : route === 'privacy' ? <PrivacyPolicy mainRef={content} back={mode === 'wallet' ? '#settings' : '/'} /> : route === 'terms' ? <TermsPage mainRef={content} back={mode === 'wallet' ? '#settings' : '/'} /> : route === 'credits' ? <CreditsPage mainRef={content} back={mode === 'wallet' ? '#settings' : '/'} /> : route === 'faq' ? <FaqPage mainRef={content} back={mode === 'wallet' ? '#settings' : '/'} /> : landing ? <Landing mode={mode} mainRef={content} openWallet={openWallet} /> : mode === 'locked' ? <LockScreen mainRef={content} protect={preferences.protect || lockProtected()} preload={wallet.preload} onSession={start} removed={(message) => { wallet.removed(); toLanding(); notify(message) }} /> : <div className={locking ? 'app app--leaving' : 'app'}>
      <aside className="sidebar">
        <a href="#overview" className="sidebar-brand" aria-label={t('Still home')}><Brand /></a>
        <nav className="side-nav" aria-label={t('Wallet sections')}>
          {navigation.filter(({ id }) => id !== 'settings').map(({ id, label, icon: Icon }) => <a href={`#${id}`} aria-current={page === id ? 'page' : undefined} key={id}><Icon size={20} /><span>{t(label)}</span></a>)}
        </nav>
        <nav className="side-nav side-nav--bottom" aria-label={t('Settings')}>
          <a href="#settings" aria-current={section === 'settings' ? 'page' : undefined}><Settings size={20} /><span>{t('Settings')}</span></a>
        </nav>
      </aside>

      <div className="app-body">
      <header className={scrolled ? 'app-header is-scrolled' : 'app-header'}>
        <button type="button" className={modal?.type === 'wallets' ? 'account account--open' : 'account'} onClick={() => setModal({ type: mode === 'wallet' ? 'wallets' : 'access' })} aria-label={mode === 'wallet' ? t('{name}, switch or edit wallets', { name: wallet.name }) : t('Set up wallet')}>
          <span className="avatar">{mode === 'wallet' && wallet.emoji ? <span key={wallet.emoji} className="avatar-emoji text-fade" aria-hidden="true">{wallet.emoji}</span> : <img src="/icons/brand.svg" alt="" width="20" height="20" />}</span>
          <span className="account-text"><strong>{mode === 'none' ? t('No wallet') : wallet.name || t('Wallet')}{mode === 'wallet' && <ChevronDown size={14} className="account-edit" />}</strong>{mode === 'none' && <small>{t('Set up to start')}</small>}</span>
        </button>
        <div className="header-icons" ref={headerIcons}>
          {canOpenSidePanel && <button className="round-button small" onClick={() => openSidePanel(mode === 'wallet' && session ? { vault: session.vault, root: session.root, slot: session.slot } : undefined)} aria-label={t('Open in side panel')}><PanelRight size={20} /></button>}
          {pauseIcon && <button className={preferences.offline ? 'round-button small pause-button' : 'round-button small pause-button leaving'} onClick={() => wallet.update({ offline: false })} aria-label={t('Network requests paused. Tap to turn them back on')} disabled={!preferences.offline}><WifiOff size={20} /></button>}
          <button className="round-button small" onClick={() => wallet.update({ hide: !preferences.hide })} aria-label={preferences.hide ? t('Show balances') : t('Hide balances')}><span key={String(preferences.hide)} className="icon-swap">{preferences.hide ? <EyeOff size={21} /> : <Eye size={21} />}</span></button>
          {mode === 'wallet' ? <button className="round-button small lock-button" onClick={(event) => {
            // Let the padlock close first.
            event.currentTarget.classList.add('locking')
            lockAnimated()
          }} aria-label={t('Lock wallet')}><LockKeyhole size={20} /></button>
            : <button className="button primary pill" onClick={() => setModal({ type: 'access' })}>{t('Set up')}</button>}
        </div>
      </header>

      <main ref={content} id="main-content" className="app-main" tabIndex={-1}>
        <PullRefresh enabled={(page === 'overview' || page === 'activity') && mode === 'wallet' && !preferences.offline} refreshing={wallet.refreshing} refresh={() => { setPulled(true); void wallet.refresh(page === 'activity' ? 'activity' : 'balances') }} settled={() => setPulled(false)} />
        {page === 'overview' && <Overview key={session?.id} mode={mode} preferences={preferences} balances={wallet.balances} refreshing={wallet.refreshing} pulled={pulled} refresh={() => void wallet.refresh('balances')} quotes={wallet.homeQuotes} pricesLoading={wallet.pricesLoading} swap={() => openTransfer('swap')} openTransfer={(action, network) => openTransfer(action, network?.id)} openAsset={(network) => setModal({ type: 'asset', network: network.id })} tokenBalances={wallet.tokenBalances} openToken={(token) => setModal({ type: 'asset', network: token.network, token: token.id })} layout={wallet.layout} manage={() => setModal({ type: 'manage' })} />}
        {page === 'activity' && <ActivityPage mode={mode} items={wallet.items} hidden={preferences.hide} canRefresh={mode === 'wallet' && !preferences.offline} refreshing={wallet.refreshing} pulled={pulled} refresh={() => void wallet.refresh('activity')} open={(item) => setModal({ type: 'replace', network: item.network, hash: item.hash })} />}
        {page === 'networks' && <NetworksPage preferences={preferences} layout={wallet.layout} edit={(network) => setModal({ type: 'rpc', network: network.id })} />}
        {page === 'permissions' && session && <PermissionsPage key={permissions.epoch} store={permissions} preferences={preferences} prices={wallet.prices} open={(permission) => setModal({ type: 'permission', permission })} />}
        {page === 'charts' && <ChartsPage preferences={preferences} />}
        {page === 'settings' && <SettingsPage phrase={() => setModal({ type: 'phrase' })} contacts={wallet.contacts.length} openContacts={() => setModal({ type: 'contacts' })} permissions={permissions.list.length} watched={watched.list.length} openWatched={() => setModal({ type: 'watched' })} importToken={() => setModal({ type: 'import' })} leave={(to) => setModal({ type: 'leave', to })} slippage={() => setModal({ type: 'slippage' })} preferences={preferences} update={wallet.update} mode={mode} lock={lockAnimated} protect={() => preferences.protect ? wallet.update({ protect: false }) : setModal({ type: 'protect' })} setup={() => setModal({ type: 'access' })} remove={() => setModal({ type: 'remove' })} credits={() => setModal({ type: 'credits' })} apps={() => setModal({ type: 'dapps' })} appCount={dapps.sessions.length} toggleTor={() => { if (setTor(!torOn())) wallet.reconnect(); else notify('This browser could not save your preferences.') }}
          languageFailed={() => notify('Couldn’t load that language. Check your connection and try again.')}
          changePassword={() => setModal({ type: 'password' })} debug={wallet.debug} openDebug={() => setModal({ type: 'debug' })} />}
      </main>
      </div>

      <nav className="tabbar" aria-label={t('Wallet navigation')}>
        <span className="tab-pill" aria-hidden="true" style={{ '--i': Math.max(0, tabs.indexOf(section)), opacity: tabs.includes(section) ? 1 : 0 } as CSSProperties} />
        {navigation.filter(({ id }) => id !== 'networks').map(({ id, label, icon: Icon }) => <a href={`#${id}`} aria-current={section === id ? 'page' : undefined} aria-label={t(label)} key={id}><Icon size={23} /><span>{t(label)}</span></a>)}
      </nav>
    </div>}

    {updateReady && <div className="update-banner button secondary" role="status"><Download size={16} /> {t('Reload to update')}</div>}
    <div ref={toastBox} className={`toast ${toast.visible ? 'visible' : ''}${toast.warn ? ' toast--warn' : ''}${toast.top ? ' toast--top' : ''}`} role="status">{toast.text && <>{toast.warn ? <Info size={18} /> : <Check size={18} />}{tError(toast.text)}</>}</div>

    {mode === 'wallet' && session && wallet.settingsNotice && <SettingsNotice notice={wallet.settingsNotice} answer={wallet.answerSettingsNotice} />}
    {mode === 'wallet' && session && !preferences.offline && !tor && <DappPrompts prompts={dapps.prompts} wallet={{ session, name: wallet.name, hideAddresses: preferences.hideAddresses, prepareDapp: wallet.prepareDapp, withEndpoint: wallet.withEndpoint, submit: wallet.submit, rememberGiven: wallet.rememberGiven, notify, stillOpen: wallet.stillOpen, lockedDuringSign: wallet.lockedDuringSign }} />}
    {[under?.modal, modal].map((sheet) => sheet && <div key={sheetKey(sheet)} className={sheet === modal ? (under ? 'sheet-over' : undefined) : under?.fading ? 'sheet-under fading' : 'sheet-under'}>{renderSheet(sheet)}</div>)}
  </div>

  function renderSheet(modal: Modal) {
    const selected = 'network' in modal && modal.network ? networks[modal.network] : undefined
    const transferNetwork = selected && displayedNetworks.some((network) => network.id === selected.id) ? selected : undefined
    return <>
        {modal.type === 'access' && <Access locked={mode === 'locked'} protect={preferences.protect || lockProtected()} intent={modal.intent} start={modal.start} onSession={start} close={close} erased={(message) => { wallet.removed(); closeSheet(); notify(message) }} />}
        {modal.type === 'receive' && session && <Receive addresses={session.addresses} bitcoin={wallet.bitcoinReceive} hideAddresses={preferences.hideAddresses} hardware={session.hardware} networks={displayedNetworks} initial={transferNetwork} initialAsset={modal.token} close={close} />}
        {modal.type === 'swap' && session && <Swap everything={wallet.swapAll} balanceOf={balanceOf} customSlippage={preferences.slippage} from={modal.network ? { network: modal.network, asset: modal.token ?? modal.network } : undefined} close={close} quote={wallet.prepareAnySwap} submit={wallet.submit} device={device} finished={() => { closeSheet(); go('activity') }} />}
        {modal.type === 'send' && session && <Send estimate={wallet.estimateAll} balanceOf={balanceOf} contacts={wallet.contacts} editContact={wallet.editContact} networks={displayedNetworks} initial={transferNetwork} initialAsset={modal.token} close={close} quote={wallet.prepare} submit={wallet.submit} device={device} finished={() => { closeSheet(); go('activity') }} />}
        {modal.type === 'replace' && session && wallet.items.filter((item) => item.hash === modal.hash && item.network === modal.network).map((item) => <Replace key={item.hash} item={item} hidden={preferences.hide} offline={preferences.offline} device={device} prices={wallet.prices} currency={preferences.currency}
          chasing={wallet.chasing.includes(item.hash)} check={wallet.replacements} send={wallet.replace} watch={wallet.watchItem} close={close} />)}
        {modal.type === 'permission' && session && <PermissionSheet permission={modal.permission} another={permissions.list.some((entry) => entry.id !== modal.permission.id && entry.network === modal.permission.network && entry.contract === modal.permission.contract && entry.risk === modal.permission.risk && (entry.name ?? entry.spender) === (modal.permission.name ?? modal.permission.spender))}
          present={permissions.list.some((entry) => entry.id === modal.permission.id)} removal={permissions.removals.get(modal.permission.id)} item={wallet.items.find((item) => item.permission?.id === modal.permission.id)} prices={wallet.prices} preferences={preferences} device={device} quote={wallet.prepareRevoke} submit={wallet.submit} close={close} />}
        {modal.type === 'asset' && selected && <AssetDetails network={selected} token={modal.token ? tokenById(modal.token) : undefined} amount={modal.token ? tokenAmount(modal.token) : assetAmount(selected)} noWallet={mode !== 'wallet'} close={close} send={(id) => openTransfer('send', id, modal.token)} receive={(id) => openTransfer('receive', id, modal.token)} swap={() => openTransfer('swap', selected.id, modal.token && tokenById(modal.token)?.user ? undefined : modal.token)} />}
        {modal.type === 'rpc' && selected && <RpcDialog network={selected} current={preferences.rpc[selected.id]} offline={preferences.offline} close={close} save={(value) => {
          const rpc = { ...preferences.rpc }
          if (value) rpc[selected.id] = value
          else delete rpc[selected.id]
          if (wallet.update({ rpc })) { closeSheet(); notify(value ? 'Custom RPC saved' : 'Default RPC restored') }
        }} test={async (network, endpoint, signal) => (await import('./rpc')).testEndpoint(network, endpoint, signal)} />}
        {modal.type === 'manage' && session && <ManageCoins environment={preferences.environment} layout={wallet.layout} save={wallet.arrange} close={close} imports={{ remove: wallet.removeToken }} />}
        {modal.type === 'import' && session && <Dialog title={t('Import token')} close={close}>
          <ImportToken environment={preferences.environment} cancel={closeSheet} add={(token) => { if (wallet.importToken(token)) { closeSheet(); notify(t('{symbol} imported. Add it from Manage tokens.', { symbol: token.symbol }), true) } }}
            lookup={async (id, address, signal) => {
              if (preferences.offline) throw new Error('Turn on network requests to look up tokens.')
              const network = networks[id]
              return (await import('./discover')).lookupToken(network, preferences.rpc[id] ?? defaultEndpoint(network), address, signal)
            }} />
        </Dialog>}
        {modal.type === 'credits' && <Dialog title={t('Credits')} close={close}>
          <div className="form">
            <p className="dialog-intro"><strong className="credits-title">{t('Still Wallet by ow2')}</strong>{t('Open source under the MIT License.')}</p>
            <ul className="credits-list">{team.map(([name, role]) => <li key={name}><span><strong>{name}</strong><small>{t(role)}</small></span></li>)}</ul>
            <p className="dialog-intro">{t('Supported by')}</p>
            <ul className="credits-list">{supporters.map(([name, role]) => <li key={name}><span><strong>{name}</strong><small>{t(role)}</small></span></li>)}</ul>
            <p className="dialog-intro">{t('Built on these open-source projects:')}</p>
            <ul className="credits-list">
              {credits.map(([name, license, use]) => <li key={name}><span><strong>{name}</strong><small>{use}</small></span><em>{license}</em></li>)}
            </ul>
            <p className="dialog-intro">{t('Data from')}</p>
            <ul className="credits-list">{dataSources.map(([name, kind, use]) => <li key={name}><span><strong>{name}</strong><small>{t(use)}</small></span><em>{t(kind)}</em></li>)}</ul>
            <p className="field-note">{t('Thanks to everyone who maintains these projects.')}</p>
          </div>
        </Dialog>}
        {modal.type === 'leave' && <Dialog title={modal.to === 'discord' ? t('Open Discord?') : t('Leave the wallet?')} close={close}>
          <div className="form"><span className="empty-icon">{modal.to === 'discord' ? <ExternalLink size={24} /> : <Info size={24} />}</span>
            <p className="dialog-intro dialog-intro--center">{modal.to === 'discord' ? t('This opens the ow2 Discord in a new tab, outside Still Wallet.') : t('This takes you to the Still About page.')}</p>
            <div className="two-actions"><button className="button primary" onClick={closeSheet} autoFocus>{t('Cancel')}</button><button className="button secondary" onClick={() => {
              if (modal.to === 'discord') { window.open(discord, '_blank', 'noopener,noreferrer'); closeSheet() }
              else { closeSheet(); window.setTimeout(() => { go('about') }, 280) }
            }}>{modal.to === 'discord' ? t('Open Discord') : t('Continue')}</button></div>
          </div>
        </Dialog>}
        {modal.type === 'protect' && <Dialog title={t('Turn on account protection?')} close={close}>
          <div className="form"><span className="empty-icon"><ShieldAlert size={25} /></span>
            <p className="dialog-intro">{t('After {count} wrong passwords in a row, Still erases this wallet from this browser. You’ll need your recovery phrase to get it back.', { count: maxUnlockAttempts })} {t('It stops someone guessing in this app, a long password is what really keeps the wallet safe.')}</p>
            <div className="two-actions"><button className="button primary" onClick={closeSheet} autoFocus>{t('Cancel')}</button><button className="button secondary" onClick={() => { if (wallet.update({ protect: true })) closeSheet() }}>{t('Turn on')}</button></div>
          </div>
        </Dialog>}
        {modal.type === 'offline' && <Dialog title={t('Network requests paused')} close={close}>
          <p className="dialog-intro">{t('Sending and swapping require a connection to your selected RPC.')}</p>
          <a className="button primary wide" href="#settings" onClick={close}>{t('Open privacy settings')} <ArrowRight size={17} /></a>
        </Dialog>}
        {modal.type === 'stale' && <Dialog title={t('Still was updated')} close={close}>
          <p className="dialog-intro">{t('This tab is still on the old version, so some parts can’t load. Reload to keep going, then unlock again.')}</p>
          <button className="button primary wide" onClick={() => location.reload()} autoFocus>{t('Reload')}</button>
        </Dialog>}
        {modal.type === 'wallets' && session && <WalletSwitcher wallets={wallet.wallets} active={wallet.activeWallet ?? session.id} warm={wallet.warmWallets} close={close} select={(account) => { void wallet.switchWallet(account) }} add={() => { void wallet.addWallet() }} addPhrase={wallet.addPhraseWallet} addHardware={wallet.addHardwareWallet} hideAddresses={preferences.hideAddresses} rename={wallet.rename} setEmoji={wallet.setEmoji} reorder={wallet.orderWallets} remove={wallet.deleteWallet} />}
        {modal.type === 'phrase' && session && <RecoveryPhrase session={session} close={close} />}
        {modal.type === 'contacts' && session && <Contacts contacts={wallet.contacts} edit={wallet.editContact} networks={displayedNetworks} close={close} />}
        {modal.type === 'watched' && session && <WatchedWallets store={watched} prices={wallet.prices} pricesLoading={wallet.pricesLoading} preferences={preferences} close={close} />}
        {modal.type === 'dapps' && session && <ConnectedApps close={close} offline={preferences.offline} tor={tor} address={session.addresses.ethereum} initialLink={modal.link} />}
        {modal.type === 'debug' && session && <DebugSheet stuck={wallet.debugStuck} setStuck={wallet.setDebugStuck} on={wallet.debug} access={wallet.debugAccess} unlock={wallet.unlockDebug} environment={preferences.environment} layout={wallet.layout} prices={wallet.prices} currency={preferences.currency} toggle={wallet.setDebug} setBalance={wallet.setDebugBalance} receive={wallet.debugReceive} close={close} />}
        {modal.type === 'slippage' && <SlippageDialog current={preferences.slippage} close={close} save={(value) => { if (wallet.update({ slippage: value })) { closeSheet(); notify(value ? 'Custom slippage saved' : 'Custom slippage removed') } }} />}
        {modal.type === 'password' && session && <ChangePassword session={session} close={close} createDecoy={wallet.createDecoy} done={(message) => { closeSheet(); notify(message) }} />}
        {modal.type === 'remove' && session && <RemoveWallet session={session} close={close} removed={() => { wallet.removed(); toLanding(); notify('Wallet deleted') }} />}
    </>
  }
}

/** After unlock, when the saved settings need a look: custom nodes found on a first check, or the sealed settings copy was removed. Needs a tap. */
function SettingsNotice({ notice, answer }: { notice: { kind: 'custom' | 'reset'; networks: string[] }; answer: (removeNodes: boolean) => void }) {
  const names = notice.networks.join(', ')
  return <Dialog title={notice.kind === 'custom' ? t('Check your custom nodes') : t('Settings were reset')} close={() => answer(false)}>
    <div className="form"><span className="empty-icon"><ShieldAlert size={25} /></span>
      {notice.kind === 'custom' ? <>
        <p className="dialog-intro dialog-intro--center">{t('This wallet uses a custom node for: {networks}. A custom node sees your addresses and can show wrong balances. Remove them if you didn’t set them.', { networks: names })}</p>
        <div className="two-actions"><button className="button primary" onClick={() => closeAnimated(() => answer(true))} autoFocus>{t('Remove')}</button><button className="button secondary" onClick={() => closeAnimated(() => answer(false))}>{t('Keep')}</button></div>
      </> : <>
        <p className="dialog-intro dialog-intro--center">{t('Still’s saved copy of your settings was removed from outside the app, so they could have been changed. Custom nodes were removed, custom slippage, account protection and hiding are off, and network requests are paused. Check Settings, turn Tor back on if you use it, then turn network requests back on.')}</p>
        {names && <p className="dialog-intro dialog-intro--center">{t('Removed custom nodes: {networks}', { networks: names })}</p>}
        <button className="button primary wide" onClick={() => closeAnimated(() => answer(false))} autoFocus>{t('Continue')}</button>
      </>}
    </div>
  </Dialog>
}

function RemoveWallet({ session, close, removed }: { session: Session; close: () => void; removed: () => void }) {
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [tries, setTries] = useState(0)
  const [busy, setBusy] = useState(false)
  // Right password first, then one more "are you sure" before anything is deleted.
  const [sure, setSure] = useState(false)
  const [decoy] = useState(() => mayHaveDecoy(session.vault))

  async function check(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    try {
      const { checkPassword } = await import('./vault')
      await checkPassword(session.vault, password)
      setError('')
      setSure(true)
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'The wallet could not be deleted.')
      if (problem instanceof Error && problem.message === 'Incorrect password') setPassword('')
      setTries((value) => value + 1)
    } finally { setBusy(false) }
  }

  async function remove() {
    setBusy(true)
    try {
      const { deleteWallet } = await import('./vault')
      try { await deleteWallet(session, password) } finally { if (!walletSaved()) removed() }
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'The wallet could not be deleted.')
      setTries((value) => value + 1)
    } finally { setBusy(false) }
  }

  if (sure) return <Dialog title={t('Delete wallet?')} step="sure" close={close} busy={busy}>
    <div className="form"><span className="empty-icon"><Trash2 size={24} /></span>
      <p className="dialog-intro dialog-intro--center">{t('Are you sure you want to delete your wallet from Still Wallet on this device? You can only get it back with your recovery phrase.')}</p>
      <ErrorSlot error={error} attempt={tries} />
      <div className="two-actions"><button className="button primary" type="button" onClick={() => closeAnimated(close)} disabled={busy} autoFocus>{t('Cancel')}</button><button className="button secondary" type="button" onClick={() => void remove()} disabled={busy}><span key={String(busy)} className="label-swap">{busy ? t('Deleting…') : t('Delete wallet')}</span></button></div>
    </div>
  </Dialog>

  return <Dialog title={t('Delete wallet?')} step="password" close={close} busy={busy}>
    <form className="form" autoComplete="off" onSubmit={check}>
      <Notice>{t('This deletes every wallet, name, emoji, activity and setting Still saved in this browser. Make sure you have your recovery phrase, it’s the only way to get your funds back.')}{decoy && ` ${t('The decoy is deleted too. Money in it needs the decoy’s own recovery phrase.')}`}</Notice>
      <label className={error ? 'field field--wrong' : 'field'}>{t('Wallet pass⁠word')}<PasswordInput value={password} onChange={(event) => setPassword(event.target.value)} required maxLength={256} /></label>
      <ErrorSlot error={error} attempt={tries} />
      <div className="two-actions"><button className="button primary" type="button" onClick={() => closeAnimated(close)} disabled={busy}>{t('Cancel')}</button><button className="button secondary" type="submit" disabled={busy}><span key={String(busy)} className="label-swap">{busy ? t('Deleting…') : t('Delete wallet')}</span></button></div>
    </form>
  </Dialog>
}

// Locked: only the unlock form, no balances or names.
/** What /wallet and the extension open on with no wallet yet: make one or bring one in. */
function SetupScreen({ mainRef, create, restore }: { mainRef: RefObject<HTMLElement | null>; create: (phrase: string) => void; restore: () => void }) {
  return <main ref={mainRef} id="main-content" className="lock-screen" tabIndex={-1}>
    <div className="lock-top"><Brand name="Still Wallet" stacked /></div>
    <div className="lock-card form setup-card">
      <h1>{t('Set up Still')}</h1>
      <p className="dialog-intro">{t('Twelve words, made on this device. Nobody else ever sees them.')}</p>
      <button type="button" className="button primary wide" onClick={() => { void import('./vault').then(({ newPhrase }) => create(newPhrase())) }}><Wallet size={17} /> {t('Create a wallet')}</button>
      <button type="button" className="button text-button wide" onClick={restore}><Download size={16} /> {t('I already have a wallet')}</button>
    </div>
  </main>
}

function LockScreen({ mainRef, protect, preload, onSession, removed }: { mainRef: RefObject<HTMLElement | null>; protect: boolean; preload: (session: Session) => Promise<void>; onSession: (session: Session) => void; removed: (message: string) => void }) {
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [unlocked, setUnlocked] = useState(false)
  // Last 200ms before the wallet opens: the lock screen fades out instead of cutting to the wallet.
  const [leaving, setLeaving] = useState(false)
  const [forgot, setForgot] = useState<false | 'menu' | 'phrase' | 'password'>(false)
  // Forgot password steps slide like sheet steps. Logo stays put.
  // Lock form <-> forgot menu: blue button stays and only its label fades, the rest comes in from above and below.
  const cameBack = useRef(false)
  const [goingBack, setGoingBack] = useState(false)
  const [swapIn, setSwapIn] = useState(false)
  const fadeLabel = useRef(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  // Side panel opened from the popup: the popup hands its open wallet over. The logo shows a loading sign meanwhile, the password card only if nothing comes.
  const [handoff, setHandoff] = useState(sidePanel)
  useEffect(() => {
    if (!sidePanel) return
    let over = false
    const askPassword = () => { over = true; setBusy(false); setHandoff(false) }
    let giveUp = window.setTimeout(() => setHandoff(false), 800)
    const stop = listenForHandoff(async ({ vault, root, slot }) => {
      window.clearTimeout(giveUp)
      // Balances get 8s at most (preload). Anything still going after 15s is stuck, the password works then.
      giveUp = window.setTimeout(askPassword, 15_000)
      setBusy(true)
      try {
        const { resumeSession } = await import('./vault')
        await finish(await resumeSession(vault, root, slot), () => over)
      } catch {
        askPassword()
      }
      window.clearTimeout(giveUp)
    })
    return () => { stop(); window.clearTimeout(giveUp) }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    if (!swapIn) return
    const timer = window.setTimeout(() => setSwapIn(false), 420)
    return () => window.clearTimeout(timer)
  }, [swapIn])
  // Step change (password, forgot menu, recovery phrase, new password): the old card fades out where it was while the new one comes in, never a blank frame.
  const shownStep = useRef<{ step: string; ghost?: HTMLElement }>({ step: String(forgot) })
  if (shownStep.current.step !== String(forgot)) {
    const main = mainRef.current
    const old = main?.querySelector<HTMLElement>(':scope > .lock-card')
    let ghost: HTMLElement | undefined
    if (main && old) {
      const box = main.getBoundingClientRect(), rect = old.getBoundingClientRect()
      ghost = old.cloneNode(true) as HTMLElement
      ghost.classList.add('lock-card--ghost')
      ghost.setAttribute('aria-hidden', 'true')
      ghost.inert = true
      Object.assign(ghost.style, { top: `${rect.top - box.top}px`, left: `${rect.left - box.left}px`, width: `${rect.width}px`, opacity: getComputedStyle(old).opacity })
    }
    shownStep.current = { step: String(forgot), ghost }
  }
  useLayoutEffect(() => {
    const ghost = shownStep.current.ghost
    shownStep.current.ghost = undefined
    const main = mainRef.current
    if (!ghost || !main) return
    main.append(ghost)
    const animation = ghost.animate([{ opacity: ghost.style.opacity }, { opacity: 0 }], { duration: 190, easing: 'ease-out', fill: 'forwards' })
    animation.onfinish = () => ghost.remove()
    // Password <-> forgot menu: the blue button stays where it is. Going from dim (no password typed) to bright or back, it fades
    // like a button that gets enabled, instead of the bright one showing through the old dim one on the first frame.
    const fresh = main.querySelector<HTMLElement>(':scope > .lock-card--quiet:not(.lock-card--ghost) > .button.primary')
    const old = ghost.querySelector<HTMLElement>(':scope > .button.primary')
    let dim: Animation | undefined
    if (fresh && old) {
      const from = getComputedStyle(old).opacity
      const to = getComputedStyle(fresh).opacity
      if (from !== to) {
        old.style.visibility = 'hidden'
        dim = fresh.animate([{ opacity: from }, { opacity: to }], { duration: 200, easing: 'ease' })
      }
    }
    return () => { animation.cancel(); dim?.cancel(); ghost.remove() }
  }, [forgot])
  const [phrase, setPhrase] = useState('')
  const [next, setNext] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const changeForgot = (step: 'menu' | 'phrase' | 'password') => {
    const order = ['menu', 'phrase', 'password']
    setGoingBack(order.indexOf(step) < order.indexOf(forgot || 'menu'))
    setSwapIn(false)
    setError('')
    setNext('')
    setConfirmation('')
    if (step === 'menu') setPhrase('')
    setForgot(step)
  }
  const [tries, setTries] = useState(0)
  // A saved count past the limit (only something outside the app writes that) still reads as the last try.
  const [failures, setFailures] = useState(() => Math.min(failedUnlocks(), maxUnlockAttempts - 1))
  // Wrong password error fades after a few seconds.
  useEffect(() => {
    if (!error || busy) return
    const timer = window.setTimeout(() => setError(''), 6000)
    return () => window.clearTimeout(timer)
  }, [error, tries, busy])

  /** `wrong`: account protection, after too many wrong passwords. Otherwise Delete wallet, which takes everything. */
  async function reset(wrong = false) {
    setError('')
    setBusy(true)
    try {
      const { eraseLocked, removeVault } = await import('./vault')
      const id = savedVaultId() ?? ''
      if (wrong) {
        await eraseLocked(id)
        // Account protection was turned off in another tab meanwhile: nothing was erased.
        if (walletSaved()) { setBusy(false); return false }
      } else {
        await removeVault(id)
        try { forgetVault() } catch { /* The wallet is gone, leftovers open nothing. */ }
      }
      removed(wrong ? 'Too many wrong passwords. Wallet erased' : 'Wallet deleted')
      return true
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'The local wallet could not be removed.')
      setBusy(false)
      return false
    }
  }

  async function checkPhrase(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    // Old error stays up while checking, so a 2nd wrong phrase only shakes it.
    setBusy(true)
    try {
      const { checkRecoveryPhrase } = await import('./vault')
      await checkRecoveryPhrase(phrase)
      changeForgot('password')
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'This recovery phrase doesn’t match this wallet.')
      setTries((value) => value + 1)
    } finally { setBusy(false) }
  }

  async function savePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fail = (message: string) => { setError(message); setTries((value) => value + 1) }
    if (!passwordRules.every((rule) => rule.test(next))) return fail('Your new password doesn’t meet all the requirements yet.')
    if (next !== confirmation) return fail('The passwords do not match.')
    setBusy(true)
    try {
      const { resetPassword } = await import('./vault')
      const session = await resetPassword(phrase, next)
      setPhrase('')
      setNext('')
      setConfirmation('')
      setFailures(0)
      await finish(session)
    } catch (problem) {
      fail(problem instanceof Error ? problem.message : 'The password could not be changed. Nothing was changed.')
      setBusy(false)
    }
  }

  if (forgot) return <main ref={mainRef} id="main-content" className={leaving ? 'lock-screen lock-screen--leaving' : 'lock-screen'} tabIndex={-1}>
    <div className="lock-top"><Brand name="Still Wallet" stacked /></div>
    {forgot === 'menu' && <div key="menu" className={goingBack ? 'lock-card form lock-card--swap lock-card--back' : swapIn ? 'lock-card form lock-card--quiet lock-card--in' : 'lock-card form lock-card--quiet'}>
      <h1>{t('Forgot your password?')}</h1>
      <p className="dialog-intro lock-intro">{t('Your recovery phrase sets a new password, nothing is lost. Deleting is final.')}</p>
      <ErrorSlot error={error} />
      <button type="button" className="button primary wide" disabled={busy} onClick={() => changeForgot('phrase')} autoFocus><span className="label-swap label-fade"><KeyRound size={17} />{t('Use recovery phrase')}</span></button>
      <div className="two-actions"><button type="button" className="button secondary" disabled={busy} onClick={() => { cameBack.current = true; fadeLabel.current = true; setSwapIn(true); setPhrase(''); setError(''); setForgot(false) }}>{t('Cancel')}</button><button type="button" className="button secondary" disabled={busy} onClick={() => { setError(''); setConfirmDelete(true) }}>{t('Delete wallet')}</button></div>
      {confirmDelete && <Dialog title={t('Delete wallet?')} close={() => setConfirmDelete(false)} busy={busy}>
        <div className="form"><span className="empty-icon"><Trash2 size={24} /></span>
          <p className="dialog-intro dialog-intro--center">{t('Are you sure you want to delete your wallet from Still Wallet on this device? You can only get it back with your recovery phrase.')}</p>
          <div className="two-actions"><button type="button" className="button primary" onClick={() => closeAnimated(() => setConfirmDelete(false))} disabled={busy} autoFocus>{t('Cancel')}</button><button type="button" className="button secondary" onClick={async () => { if (!(await reset())) closeAnimated(() => setConfirmDelete(false)) }} disabled={busy}><span key={String(busy)} className="label-swap">{busy ? t('Deleting…') : t('Delete wallet')}</span></button></div>
        </div>
      </Dialog>}
    </div>}
    {forgot === 'phrase' && <form key="phrase" autoComplete="off" className={goingBack ? 'lock-card form lock-card--swap lock-card--back' : 'lock-card form lock-card--swap'} onSubmit={checkPhrase}>
      <h1>{t('Enter your recovery phrase')}</h1>
      <p className="dialog-intro">{t('Type the words of this wallet in order. They stay on this device.')}</p>
      <label className={error ? 'field field--wrong' : 'field'}><textarea aria-label={t('Recovery phrase')} aria-invalid={!!error} value={phrase} onChange={(event) => setPhrase(event.target.value)} name="recovery-phrase" autoFocus required rows={4} maxLength={320} autoComplete="off" spellCheck={false} autoCapitalize="none" autoCorrect="off" data-1p-ignore data-lpignore="true" data-bwignore="true" data-form-type="other" /></label>
      <ErrorSlot error={error} attempt={tries} />
      <button type="submit" className="button primary wide" disabled={busy || !phrase.trim()}><span key={String(busy)} className="label-swap">{busy ? <LoaderCircle size={17} className="spin" /> : null}{busy ? t('Checking…') : t('Continue')}</span></button>
      <button type="button" className="button text-button wide" disabled={busy} onClick={() => changeForgot('menu')}><ArrowLeft size={16} /> {t('Back')}</button>
    </form>}
    {forgot === 'password' && <form key="password" autoComplete="off" className={goingBack ? 'lock-card form lock-card--swap lock-card--back' : 'lock-card form lock-card--swap'} onSubmit={savePassword}>
      <h1>{t('Pick a new password')}</h1>
      <label className="field">{t('New pass\u2060word')}<PasswordInput value={next} onChange={(event) => setNext(event.target.value)} autoFocus required maxLength={256} aria-describedby="reset-password-rules" /></label>
      <ul className="password-rules" id="reset-password-rules" aria-live="polite">
        {passwordRules.map((rule) => { const met = rule.test(next); return <li key={rule.label} className={met ? 'met' : ''}>{met ? <Check size={14} /> : <X size={14} />}{t(rule.label)}</li> })}
      </ul>
      <label className="field">{t('Confirm pass\u2060word')}<PasswordInput value={confirmation} onChange={(event) => setConfirmation(event.target.value)} required maxLength={256} /></label>
      <ErrorSlot error={error} attempt={tries} />
      <button type="submit" className="button primary wide" disabled={busy}>
        <span key={unlocked ? 'open' : String(busy)} className="label-swap">{unlocked ? <LockKeyhole size={17} className="unlocking" /> : busy ? <LoaderCircle size={17} className="spin" /> : <LockKeyhole size={17} />}{unlocked ? t('Unlocked') : busy ? t('Saving…') : t('Save password')}</span>
      </button>
      <button type="button" className="button text-button wide" disabled={busy} onClick={() => changeForgot('phrase')}><ArrowLeft size={16} /> {t('Back')}</button>
    </form>}
  </main>

  async function finish(session: Session, dropped = () => false) {
    try { saveFailedUnlocks(0) } catch { /* Counter reset is best effort. */ }
    // Unlock ok: load balances while still on this screen, so the wallet opens filled in.
    try { await preload(session) } catch { /* The wallet retries on its own. */ }
    if (dropped()) return
    // Then open the padlock, then the wallet.
    setUnlocked(true)
    const { vaultSaved } = await import('./vault')
    const fade = window.setTimeout(() => { if (vaultSaved(session.vault)) setLeaving(true) }, 450)
    // Another tab may have deleted or replaced the wallet in the meantime.
    window.setTimeout(() => {
      if (vaultSaved(session.vault)) { onSession(session); return }
      // Replaced by another wallet meanwhile: back to a lock screen that works.
      window.clearTimeout(fade)
      setLeaving(false)
      setUnlocked(false)
      setBusy(false)
      setHandoff(false)
      setPassword('')
      setError('The saved wallet changed. Try again.')
    }, 650)
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    // Keep the old error up while checking so a 2nd wrong try does not flicker it.
    fadeLabel.current = false
    setBusy(true)
    try {
      const { unlockVault } = await import('./vault')
      await finish(await unlockVault(password))
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'The local wallet could not be opened.')
      setTries((value) => value + 1)
      setBusy(false)
      if (problem instanceof Error && problem.message === 'Incorrect password') setPassword('')
      // Only real wrong passwords count. Re-read storage so other tabs can't each get their own 5 tries.
      if (!protect || !(problem instanceof Error && problem.message === 'Incorrect password')) return
      const count = failedUnlocks() + 1
      try { saveFailedUnlocks(count) } catch { /* Still enforce within this session. */ }
      setFailures(Math.min(count, maxUnlockAttempts - 1))
      if (count >= maxUnlockAttempts) await reset(true)
    }
  }

  const top = <div className="lock-top">
    <Brand name="Still Wallet" stacked />
    {sidePanel && <p className={handoff ? 'lock-wait' : 'lock-wait lock-wait--done'} role="status" aria-hidden={!handoff}><LoaderCircle size={17} className="spin" />{t('Loading…')}</p>}
  </div>
  if (handoff) return <main ref={mainRef} id="main-content" className={leaving ? 'lock-screen lock-screen--leaving' : 'lock-screen'} tabIndex={-1}>
    {top}
  </main>

  return <main ref={mainRef} id="main-content" className={leaving ? 'lock-screen lock-screen--leaving' : 'lock-screen'} tabIndex={-1}>
    {top}
    <form autoComplete="off" className={cameBack.current ? swapIn ? 'lock-card form lock-card--quiet lock-card--in' : 'lock-card form lock-card--quiet' : 'lock-card form'} onSubmit={submit}>
      <h1>{t('Enter your password')}</h1>
      <label className={error ? 'field field--wrong' : 'field'}><PasswordInput aria-label={t('Wallet key')} aria-invalid={!!error} value={password} onChange={(event) => setPassword(event.target.value)} placeholder={t('Password')} required maxLength={256} autoFocus /></label>
      <UnlockNotes left={protect && failures > 0 ? maxUnlockAttempts - failures : undefined} error={error} attempt={tries} />
      <button type="submit" className="button primary wide" disabled={busy || !password}>
        <span key={unlocked ? 'open' : String(busy)} className={fadeLabel.current ? 'label-swap label-fade' : 'label-swap'}>{unlocked ? <LockKeyhole size={17} className="unlocking" /> : busy ? <LoaderCircle size={17} className="spin" /> : <LockKeyhole size={17} />}{unlocked ? t('Unlocked') : busy ? t('Unlocking…') : t('Unlock')}</span>
      </button>
      <button type="button" className="button text-button wide" onClick={() => { setError(''); setGoingBack(false); setSwapIn(true); setForgot('menu') }}>{t('Forgot password?')}</button>
    </form>
  </main>
}

type WalletEntry = { id: string; account: number; name: string; emoji: string }

function WalletSwitcher({ wallets, active, warm, close, select, add, addPhrase, addHardware, hideAddresses, rename, setEmoji, reorder, remove }: {
  wallets: WalletEntry[]; active: string; warm: () => Promise<void>; close: () => void; select: (account: number) => void; add: () => void; addPhrase: (phrase: string) => Promise<void>
  addHardware: (hardware: Hardware) => Promise<void>; hideAddresses: boolean
  rename: (value: string, id: string) => boolean; setEmoji: (id: string, emoji: string) => void
  reorder: (order: number[]) => void; remove: (account: number) => Promise<boolean>
}) {
  const [editing, setEditing] = useState<string>()
  const [value, setValue] = useState('')
  const [managing, setManaging] = useState(false)
  const [removing, setRemoving] = useState<WalletEntry>()
  const [busy, setBusy] = useState(false)
  const [back, setBack] = useState(false)
  const [importing, setImporting] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [phrase, setPhrase] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [tries, setTries] = useState(0)
  const entry = wallets.find((item) => item.id === editing)
  // Drop typed words from memory when the sheet goes.
  useEffect(() => () => setPhrase(''), [])
  // A wallet added while the list is open: the list opens its height for it, in step with the choices folding back. It used to push the sheet up by a whole row at once.
  const list = useRef<HTMLUListElement>(null)
  const listed = useRef({ count: wallets.length, height: 0 })
  // The list is still as it was during this render, remember how tall.
  if (listed.current.count !== wallets.length) listed.current = { count: wallets.length, height: list.current ? exactHeight(list.current) : 0 }
  useLayoutEffect(() => {
    const element = list.current
    const from = listed.current.height
    listed.current.height = 0
    if (!element || !from) return
    const to = exactHeight(element)
    if (to > from) element.animate([{ height: `${from}px`, overflow: 'clip' }, { height: `${to}px`, overflow: 'clip' }], rowMotion)
  }, [wallets.length])
  // Get the other wallets ready while the list is open, so a tap switches at once.
  useEffect(() => { void warm() }, [])

  if (importing) {
    const leave = () => { setPhrase(''); setError(''); setBack(true); setImporting(false) }
    const save = async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      setBusy(true)
      try { await addPhrase(phrase); leave() } catch (problem) {
        setError(problem instanceof Error ? problem.message : 'This browser could not save the new wallet.')
        setTries((value) => value + 1)
      } finally { setBusy(false) }
    }
    return <Dialog title={t('Add seed phrase')} step="phrase" close={close} busy={busy}>
      <form className="form" autoComplete="off" onSubmit={(event) => void save(event)}>
        <p className="dialog-intro">{t('Enter the recovery phrase of the wallet you want to add. It stays encrypted on this device.')}</p>
        <label className={error ? 'field field--wrong' : 'field'}><textarea aria-label={t('Recovery phrase')} aria-invalid={!!error} value={phrase} onChange={(event) => setPhrase(event.target.value)} name="wallet-phrase" autoFocus required rows={4} maxLength={320} autoComplete="off" spellCheck={false} autoCapitalize="none" autoCorrect="off" data-1p-ignore data-lpignore="true" data-bwignore="true" data-form-type="other" /></label>
        <ErrorSlot error={error} attempt={tries} />
        <button type="submit" className="button primary wide" disabled={busy || !phrase.trim()}><span key={String(busy)} className="label-swap">{busy ? <LoaderCircle size={17} className="spin" /> : null}{busy ? t('Checking…') : t('Add wallet')}</span></button>
        <button type="button" className="button text-button wide" disabled={busy} onClick={leave}><ArrowLeft size={16} /> {t('Back')}</button>
      </form>
    </Dialog>
  }

  if (connecting) return <ConnectHardware add={addHardware} hideAddresses={hideAddresses} close={close} leave={() => { setBack(true); setConnecting(false) }} />

  if (removing) {
    // Wallets added with their own phrase lose that phrase on this device too, so they need the password.
    const ownPhrase = removing.account >= 100 && removing.account < 200
    // A hardware wallet's keys were never here, only its addresses.
    const hardware = removing.account >= 200
    const cancel = () => { setPassword(''); setError(''); setBack(true); setRemoving(undefined) }
    const confirm = async () => {
      setBusy(true)
      if (ownPhrase) {
        try {
          const { checkPassword } = await import('./vault')
          await checkPassword(active.split(':')[0], password)
        } catch (problem) {
          setBusy(false)
          setPassword('')
          setError(problem instanceof Error && problem.message.length < 120 ? problem.message : 'Incorrect password')
          setTries((count) => count + 1)
          return
        }
      }
      const ok = await remove(removing.account).catch(() => false)
      setBusy(false)
      if (ok) cancel()
    }
    return <Dialog title={t('Delete wallet?')} step="delete" close={close} busy={busy}>
      <form className="form" autoComplete="off" onSubmit={(event) => { event.preventDefault(); void confirm() }}><span className="empty-icon"><Trash2 size={24} /></span>
        <p className="dialog-intro dialog-intro--center">{ownPhrase
          ? t('This removes {name} and its own recovery phrase from this device. Make sure that phrase is written down, or its coins are lost.', { name: removing.name })
          : hardware ? t('This removes {name} from Still Wallet on this device. Its coins stay on your hardware wallet.', { name: removing.name })
          : t('This removes {name} from Still Wallet on this device. Its coins stay safe on your recovery phrase.', { name: removing.name })}</p>
        {ownPhrase && <label className={error ? 'field field--wrong' : 'field'}>{t('Wallet pass⁠word')}<PasswordInput value={password} onChange={(event) => { setPassword(event.target.value); setError('') }} required maxLength={256} /></label>}
        {ownPhrase && <ErrorSlot error={error} attempt={tries} />}
        <div className="two-actions"><button type="button" className="button primary" onClick={cancel} disabled={busy} autoFocus>{t('Cancel')}</button><button type="submit" className="button secondary" disabled={busy || (ownPhrase && !password)}>{t('Delete')}</button></div>
      </form>
    </Dialog>
  }

  if (managing) return <Dialog title={t('Manage wallets')} step="manage" morph={walletSteps} back={back} close={close}>
    <ManageWallets wallets={wallets} reorder={reorder} remove={(item) => { setBack(false); setRemoving(item) }} />
    <button type="button" className="button primary wide" onClick={() => { setBack(true); setManaging(false) }}>{t('Done')}</button>
  </Dialog>

  if (entry) {
    const name = normalizeWalletName(value)
    return <Dialog title={t('Edit wallet')} close={close}>
      <form className="form" onSubmit={(event) => { event.preventDefault(); if (name && (name === entry.name || rename(name, entry.id))) setEditing(undefined) }}>
        <span key={entry.emoji} className="wallet-emoji wallet-emoji--large" aria-hidden="true">{entry.emoji}</span>
        <EmojiPicker current={entry.emoji} pick={(emoji) => setEmoji(entry.id, emoji)} />
        <label className="field">{t('Na\u2060me')}<input value={value} onChange={(event) => setValue(event.target.value)} maxLength={24} name="wallet-label" autoComplete="off" autoCorrect="off" spellCheck={false} data-1p-ignore data-lpignore="true" placeholder={entry.name} /></label>
        <button className="button primary wide" type="submit" disabled={!name}>{t('Done')}</button>
        <button type="button" className="button text-button wide" onClick={() => setEditing(undefined)}><ArrowLeft size={16} /> {t('Back')}</button>
      </form>
    </Dialog>
  }

  return <Dialog title={t('Wallets')} step="list" morph={walletSteps} back={back} close={close} lead={<button type="button" className="icon-button" aria-label={t('Manage wallets')} onClick={() => { setBack(false); setManaging(true) }}><SlidersHorizontal size={18} /></button>}>
    <ul className="wallet-list" ref={list}>
      {wallets.map((item) => <li key={item.id} className={item.id === active ? 'active' : ''} data-morph={item.id}>
        <button type="button" className="wallet-pick" onClick={() => select(item.account)} aria-current={item.id === active ? 'true' : undefined}>
          <span className="wallet-emoji" aria-hidden="true" data-morph={`${item.id}-emoji`}>{item.emoji}</span><strong data-morph={`${item.id}-name`}>{item.name}</strong>{item.id === active && <Check size={17} />}
        </button>
        <button type="button" className="round-button" aria-label={t('Edit {name}', { name: item.name })} onClick={() => { setValue(item.name); setEditing(item.id) }}><Pencil size={16} /></button>
      </li>)}
    </ul>
    <AddWalletMenu create={add} importPhrase={() => { setBack(false); setError(''); setImporting(true) }} connect={() => { setBack(false); setConnecting(true) }} />
  </Dialog>
}

const walletSteps = ['list', 'manage']

/** "Add wallet" opens its choices right above it, inside the sheet: another wallet on the same phrase, one with its own phrase, or a hardware wallet. */
function AddWalletMenu({ create, importPhrase, connect }: { create: () => void; importPhrase: () => void; connect: () => void }) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const choices = useRef<HTMLDivElement>(null)
  // The label only fades once the button was used, not when the sheet opens.
  const toggled = useRef(false)

  useEffect(() => {
    if (!open) return
    // A tap anywhere else in the sheet folds the choices back into the button.
    const outside = (event: PointerEvent) => { const target = event.target as Node; if (!button.current?.contains(target) && !choices.current?.contains(target)) setOpen(false) }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setOpen(false); button.current?.focus({ preventScroll: true }) } }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape, true)
    }
  }, [open])

  const items = [
    { label: t('Create new wallet'), icon: <Plus size={20} className="choice-mark" />, run: create },
    { label: t('Add seed phrase'), icon: <KeyRound size={20} className="choice-mark" />, run: importPhrase },
    { label: t('Connect hardware wallet'), icon: <Usb size={20} className="choice-mark" />, run: connect },
  ]
  const choose = (run: () => void) => { setOpen(false); run() }

  return <>
    <Slot open={open} className="add-wallet-slot">
      <div ref={choices} id="add-wallet-choices" className="add-wallet-choices" role="group" aria-label={t('Add wallet')}>
        {items.map((item) => <button key={item.label} type="button" className="choice" onClick={() => choose(item.run)}>
          {item.icon}<span><strong>{item.label}</strong></span><ChevronRight size={18} />
        </button>)}
      </div>
    </Slot>
    <button ref={button} type="button" className="button secondary wide" aria-expanded={open} aria-controls="add-wallet-choices" onClick={() => { toggled.current = true; setOpen((value) => !value) }}>
      <span key={String(open)} className={`label-swap ${toggled.current ? 'label-fade' : 'label-still'}`}>{open ? <><X size={17} />{t('Cancel')}</> : <><Plus size={17} />{t('Add wallet')}</>}</span>
    </button>
  </>
}

/** Drag wallets by the grip to reorder, trash to delete. The last wallet can't be deleted. */
function ManageWallets({ wallets, reorder, remove }: { wallets: WalletEntry[]; reorder: (order: number[]) => void; remove: (item: WalletEntry) => void }) {
  const [drag, setDrag] = useState<{ id: string; from: number; startY: number; dy: number; step: number; moved: boolean; y: number; scrolled: number }>()
  const list = useRef<HTMLUListElement>(null)
  // A long list scrolls while the dragged row is held near the sheet's top or bottom edge.
  const edge = useRef<ReturnType<typeof edgeScroll>>(undefined)
  const clampDrag = <T extends { from: number; step: number; startY: number; y: number; scrolled: number }>(value: T) =>
    ({ ...value, dy: Math.max(-value.from * value.step, Math.min((wallets.length - 1 - value.from) * value.step, value.y - value.startY + value.scrolled)) })
  const target = drag?.moved ? Math.max(0, Math.min(wallets.length - 1, drag.from + Math.round(drag.dy / drag.step))) : drag?.from ?? -1

  const commit = (from: number, to: number) => {
    if (from === to || to < 0 || to >= wallets.length) return
    const next = wallets.map((item) => item.account)
    const [moved] = next.splice(from, 1)
    next.splice(to, 0, moved)
    reorder(next)
  }
  function startDrag(event: ReactPointerEvent<HTMLButtonElement>, id: string) {
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    const rows = [...(list.current?.children ?? [])] as HTMLElement[]
    const step = rows.length > 1 ? rows[1].getBoundingClientRect().top - rows[0].getBoundingClientRect().top : rows[0]?.offsetHeight ?? 70
    setDrag({ id, from: wallets.findIndex((item) => item.id === id), startY: event.clientY, dy: 0, step: step || 70, moved: false, y: event.clientY, scrolled: 0 })
    edge.current?.stop()
    edge.current = edgeScroll(event.currentTarget, (delta) => setDrag((current) => current?.moved ? clampDrag({ ...current, scrolled: current.scrolled + delta }) : current))
    // Lifts right away on grab, like the coin lists.
    document.documentElement.classList.add('is-reordering')
  }
  function moveDrag(event: ReactPointerEvent<HTMLButtonElement>) {
    if (!drag) return
    event.preventDefault()
    const dy = event.clientY - drag.startY
    // A tap never drags, it starts after 8px.
    if (!drag.moved && Math.abs(dy) < 8) return
    setDrag((current) => current && clampDrag({ ...current, moved: true, y: event.clientY }))
    edge.current?.move(event.clientY)
  }
  function endDrag() {
    document.documentElement.classList.remove('is-reordering')
    edge.current?.stop()
    edge.current = undefined
    if (!drag) return
    setDrag(undefined)
    if (drag.moved) commit(drag.from, target)
  }
  const shift = (index: number) => {
    if (!drag?.moved || index === drag.from) return 0
    if (drag.from < target && index > drag.from && index <= target) return -drag.step
    if (drag.from > target && index >= target && index < drag.from) return drag.step
    return 0
  }

  return <ul className="wallet-list wallet-list--manage" ref={list}>
    {wallets.map((item, index) => <li key={item.id} className={`manage-row${drag?.id === item.id ? ' is-dragging' : ''}${drag ? ' is-sorting' : ''}`}
      style={drag ? { transform: drag.id === item.id ? `translateY(${drag.dy}px) scale(1.02)` : `translateY(${shift(index)}px)` } : undefined} data-morph={item.id}>
      <button type="button" className="grip" aria-label={t('Drag to reorder {symbol}. Arrow keys move it.', { symbol: item.name })} onKeyDown={(event) => {
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') { event.preventDefault(); commit(index, index + (event.key === 'ArrowUp' ? -1 : 1)) }
      }} onPointerDown={(event) => startDrag(event, item.id)} onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={endDrag}><GripVertical size={18} /></button>
      <span className="wallet-emoji" aria-hidden="true" data-morph={`${item.id}-emoji`}>{item.emoji}</span><strong className="wallet-manage-name" data-morph={`${item.id}-name`}>{item.name}</strong>
      {wallets.length > 1 && <button type="button" className="round-button" aria-label={t('Delete {name}', { name: item.name })} onClick={() => remove(item)}><Trash2 size={16} /></button>}
    </li>)}
  </ul>
}
