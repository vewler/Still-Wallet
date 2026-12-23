import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { activeNetworks, addressFor, defaultEndpoint, formatAmount, holdOnly, networks, parseAmount, tokenExplorers, type Network, type NetworkId } from './networks'
import { afterDevice, deviceOpen, firstHardwareSlot, hardwareHolds, hardwareNames, type Hardware } from './hw/hardware'
import { contractKey, setUserTokens, showsItself, tokenById, tokens, tokensFor, userTokenId, type UserToken } from './tokens'
import { bigFeeValue, sendAll, sendEverything } from './fees'
import { allAssets, defaultLayout, type AssetLayout } from './assets'
import { VAULT_KEY, SETTINGS_KEY, activitySaved, forgetActivity, forgetWalletData, openWalletData, loadActivity, readBitcoinList, saveBitcoinList, readActivity, readAssetLayout, readHeld, readUserTokens, saveHeld, saveAssetLayout, saveUserTokens, savedVaultId, walletSaved, mayHaveDecoy, saveAccounts, forgetWallet, nextAccount, nextOwnPhraseSlot, nextHardwareSlot, saveWalletEmoji, saveWalletName, walletEmoji, walletIds, walletName, readPreferences, refreshPreferences, saveActivity, changeActivity, followActivity, isActivityKey, savePreferences, openGuard, sealGuard, sameSettings, isGuardKey, walletDataSaved, forgetContacts, loadContacts, saveContacts, type ActivityItem, type Try, type Contact, type GuardedSettings, type Preferences, saveGiven, type GivenPermission } from './storage'
import type { Session } from './vault'
import { deriveSession, stopDeriving } from './derive'
import type { Found, Prices, Quote } from './rpc'
import type { Permission } from './permissions'
import type { Options, Replacement } from './replace'
import { cancelSent, isOpen, isWaiting, placeTaken } from './pending'
import type { Balance } from './components/Overview'
import { t } from './i18n'
import { TOR_KEY, setTor, torOn, torSaved } from './tor'
import { afterPrompts, prompting } from './prompts'
import { closeDebug, debugOn, debugOptions, debugReceive, debugReplace, debugRevoke, debugSend, debugStuck, debugState, debugSubmit, debugSwap, debugWallet, isDebugQuote, isDebugReplacement, openDebug, setDebug, setDebugBalance, setDebugHidden, setDebugStuck, setDebugWallet, subscribeDebug } from './debug'
import { onLayoutChange } from './layout'
import { checkDebugPasscode, validDebugToken } from './debugAccess'
import { bitcoinReceiveAddress, checkBitcoinReceive, closeBitcoin, nextBitcoinAddress, openBitcoin, ownBitcoinAddress, subscribeBitcoin } from './bitcoin'
import { SPARE_KEY, isSpare, scoped, settingsOf } from './scope'
import { showApps } from './walletconnect'
import { watchArrivals } from './arrivals'
import { playSound, readySounds } from './sounds'

type Quotes = { currency: string; prices: Prices; changes: Prices; failed?: boolean }
const noPrices: { prices: Prices; changes: Prices } = { prices: {}, changes: {} }
const PRICE_CACHE = 'still.prices.v1'
function readPriceCache(currency: string): { prices: Prices; changes: Prices } {
  try {
    const value = JSON.parse(localStorage.getItem(PRICE_CACHE) ?? 'null') as { currency?: string; prices?: Prices; changes?: Prices } | null
    if (value && value.currency === currency && value.prices && value.changes) return { prices: value.prices, changes: value.changes }
  } catch { /* Start empty. */ }
  return noPrices
}

const monero = 'monero-main'
const bitcoin = 'bitcoin-main'
let moneroUsed = false


const putBackNote = 'Settings were changed outside Still, so they were put back.'
/** Set and removed at once: only the storage event it makes in the other tabs matters. */
const PUT_BACK_KEY = 'still.note.v1'

const lockedNote = 'Still locked before the hardware wallet answered. Nothing was sent.'

export function useWallet(close: () => void, notify: (message: string, warn?: boolean) => void) {
  const [preferences, setPreferences] = useState(readPreferences)
  const [saved, setSaved] = useState(walletSaved)
  const [session, setSession] = useState<Session>()
  const [name, setName] = useState(() => { const id = savedVaultId(); return id ? walletName(id) : '' })
  const [wallets, setWallets] = useState<{ id: string; account: number; name: string; emoji: string }[]>([])
  const [balances, setBalances] = useState<Partial<Record<NetworkId, Balance>>>({})
  const [items, setItems] = useState<ActivityItem[]>([])
  const [layout, setLayout] = useState<AssetLayout>(defaultLayout)
  const [refreshing, setRefreshing] = useState(false)
  /** The transaction whose speed up / cancel sheet is open: it shows the outcome itself, no toast on top. */
  const watched = useRef<string | undefined>(undefined)
  /** Sped up or cancelled transactions Still is looking after right now. */
  const [chasing, setChasing] = useState<string[]>([])
  const chased = useRef(new Set<string>())
  // Last prices are cached locally so totals show instantly on open.
  const [quotes, setQuotes] = useState<Quotes>(() => { const { currency } = readPreferences(); return { currency, ...readPriceCache(currency) } })
  const quoted = quotes.currency === preferences.currency
  const prices = quoted ? quotes.prices : noPrices.prices
  /** On their way for this currency. Home keeps the ones in the old currency until then, they never mix. */
  const pricesLoading = !preferences.offline && (quoted ? !quotes.failed && !Object.keys(quotes.prices).length : true)
  const homeQuotes: Quotes = quoted || pricesLoading ? quotes : { currency: preferences.currency, ...noPrices }
  const [tokenBalances, setTokenBalances] = useState<Record<string, Balance>>({})
  const [userTokens, setUserTokenState] = useState<UserToken[]>([])
  const [contacts, setContacts] = useState<Contact[]>([])
  const lastDiscovery = useRef(new Map<string, number>())
  // When prices last came from the server in this visit. The ones cached on this device are only for showing totals early.
  const pricesAt = useRef(0)
  const active = useRef<Session | undefined>(undefined)
  const preloaded = useRef<Session | undefined>(undefined)
  const currentPreferences = useRef(preferences)
  const connection = useRef<AbortController | null>(null)
  const refreshRequest = useRef<AbortController | null>(null)
  /** The session a send is being signed for. A lock ends that session, so a new one can start after unlock. */
  const submitting = useRef<Session | undefined>(undefined)
  /** A lock cut a signing short (the device answered after it): told once the wallet is open again. */
  const cutShort = useRef(false)
  // While unlocked: opened wallets by list place, and each wallet's last balances, so switching back is instant. Memory only.
  const sessions = useRef(new Map<number, Promise<Session>>())
  const arrivals = useRef(watchArrivals())
  /** Wallets whose tokens were all looked up once since the unlock: one found after that is new money. */
  const searched = useRef(new Set<string>())
  const seen = useRef(new Map<string, { balances: Partial<Record<NetworkId, Balance>>; tokens: Record<string, Balance> }>())
  const target = useRef<number | undefined>(undefined)
  const [switching, setSwitching] = useState<string>()
  // Whether debug mode is on is part of the sealed settings copy. The vault whose made up money is open, per unlock.
  const debugSealed = useRef(false)
  // The server's signature from the debug mode passcode, also sealed, checked against this vault on every unlock. State too, so Settings shows the right sheet.
  const debugToken = useRef('')
  const [debugUnlocked, setDebugUnlocked] = useState(false)
  /** Only a signature the server made for this vault counts. Without one debug mode can't be on. */
  const setDebugAccess = (token: string, vault = active.current?.vault ?? '') => {
    const valid = validDebugToken(token, vault)
    debugToken.current = valid ? token : ''
    setDebugUnlocked(valid)
    if (!valid) debugSealed.current = false
    return valid
  }
  const debugOpened = useRef<string | undefined>(undefined)
  // Something about the saved settings needs a tap from the user, see checkSettings.
  const [settingsNotice, setSettingsNotice] = useState<{ kind: 'custom' | 'reset'; networks: string[] }>()
  // Custom nodes found on a first run wait for the user's answer. Until then this tab makes no requests and seals nothing: what to go back to.
  const held = useRef<{ settings: GuardedSettings; reset: boolean } | undefined>(undefined)
  const following = useRef(0)
  // Debug mode swaps in made up balances and activity, each wallet its own. The real ones stay untouched underneath.
  const debug = useSyncExternalStore(subscribeDebug, debugState)
  const bitcoinAccount = session?.addresses.bitcoinAccount
  const bitcoinAddress = useSyncExternalStore(subscribeBitcoin, () => bitcoinAccount ? bitcoinReceiveAddress(bitcoinAccount) : '')
  const fakeMoney = debug && session ? debugWallet(session.id) : undefined
  const shown = useMemo(() => {
    if (!fakeMoney) return { balances, tokenBalances, items }
    const amount = (id: string) => ({ amount: BigInt(fakeMoney.balances[id] ?? '0') })
    return {
      balances: Object.fromEntries(Object.keys(networks).map((id) => [id, amount(id)])) as Partial<Record<NetworkId, Balance>>,
      tokenBalances: Object.fromEntries(tokens.map((token) => [token.id, amount(token.id)])) as Record<string, Balance>,
      items: fakeMoney.activity,
    }
  // userTokens: imported tokens join the token list.
  }, [fakeMoney, balances, tokenBalances, items, userTokens])
  // Fake money that lands on a coin not on Home shows it there, like real money does. Only while debug mode is on:
  // the saved Home list and the list of coins this wallet holds are for real money and stay as they are.
  const fakeExtras = useMemo(() => fakeMoney
    ? Object.keys(fakeMoney.balances).filter((id) => BigInt(fakeMoney.balances[id]) > 0n && !layout.shown.includes(id) && !fakeMoney.hidden?.includes(id))
    : [], [fakeMoney, layout])
  const shownLayout = useMemo(() => {
    if (!fakeExtras.length) return layout
    const onHome = (id: string) => layout.shown.includes(id) || fakeExtras.includes(id)
    // New ones go under the coins already on Home, ones the user moved keep their place.
    return { shown: [...layout.shown, ...fakeExtras], order: [...layout.order.filter(onHome), ...fakeExtras.filter((id) => !layout.order.includes(id)), ...layout.order.filter((id) => !onHome(id))] }
  }, [layout, fakeExtras])
  const toldExtras = useRef<{ wallet?: string; ids: string[] }>({ ids: [] })
  useEffect(() => {
    const before = toldExtras.current
    toldExtras.current = { wallet: fakeMoney ? session?.id : undefined, ids: fakeExtras }
    // Only money that lands while you watch gets the toast, not what was there when the wallet opened.
    if (!fakeMoney || before.wallet !== session?.id) return
    const arrived = fakeExtras.filter((id) => !before.ids.includes(id))
    if (!arrived.length) return
    const symbol = allAssets(currentPreferences.current.environment).find((asset) => asset.id === arrived[0])?.symbol
    notify(arrived.length === 1 && symbol ? t('Found {symbol} in your wallet', { symbol }) : t('Found {count} tokens in your wallet', { count: arrived.length }), false)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fakeExtras])

  // A made up cancel tells how it ended like a real one does (see settle).
  const fakeCancels = useRef<string[]>([])
  useEffect(() => {
    const open = (fakeMoney?.activity ?? []).filter((item) => isWaiting(item) && cancelSent(item)).map((item) => item.hash)
    const ended = fakeMoney?.activity.find((item) => fakeCancels.current.includes(item.hash) && item.status === 'cancelled')
    fakeCancels.current = open
    if (ended && watched.current !== ended.hash) notify(t('Transaction cancelled'), false)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fakeMoney])

  // Made up money that lands sounds like real money does.
  const fakeComing = useRef<{ wallet?: string; hashes: string[] }>({ hashes: [] })
  useEffect(() => {
    const before = fakeComing.current
    const coming = (item: ActivityItem) => item.kind === 'receive' || item.kind === 'swap'
    fakeComing.current = { wallet: session?.id, hashes: (fakeMoney?.activity ?? []).filter((item) => coming(item) && isWaiting(item)).map((item) => item.hash) }
    if (before.wallet === session?.id && fakeMoney?.activity.some((item) => before.hashes.includes(item.hash) && item.status === 'confirmed')) void playSound('receive')
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fakeMoney])

  /** Coins came in while the wallet is open. */
  function hearArrivals(wallet: Session, amounts: Record<string, bigint>, fromZero = false) {
    if (arrivals.current.note(wallet.id, amounts, fromZero).length && active.current === wallet && !debugOn()) void playSound('receive')
  }

  useEffect(() => session && readySounds(), [session])

  /** Another vault's settings are in use now: a decoy opened, or closed again. Each vault has its own, the lock screen goes by the first one's. */
  const takeSettings = useCallback(() => {
    const previous = currentPreferences.current
    const next = readPreferences()
    currentPreferences.current = next
    setTor(torSaved())
    if (next.currency !== previous.currency) {
      pricesAt.current = 0
      // Another vault's wallet never shows a total in this one's currency, not even until its own prices are in.
      setQuotes({ currency: next.currency, ...readPriceCache(next.currency) })
    }
    setPreferences(next)
  }, [])

  /** Before anything of a wallet is read or requested: use its vault's settings and connected apps. */
  function enter(value: Session) {
    showApps(value.vault)
    if (settingsOf(value.vault)) takeSettings()
  }

  const resetRequests = useCallback(() => {
    connection.current?.abort()
    connection.current = new AbortController()
    refreshRequest.current?.abort()
    setRefreshing(false)
  }, [])

  const lock = useCallback(() => {
    if (moneroUsed) void import('./moneroWallet').then((monero) => monero.closeMonero())
    active.current = undefined
    closeDebug()
    debugSealed.current = false
    setDebugAccess('')
    debugOpened.current = undefined
    setSettingsNotice(undefined)
    following.current++
    if (settingsOf()) { held.current = undefined; takeSettings() }
    if (held.current) {
      // The question was never answered: nothing was saved, so the next unlock asks again.
      held.current = undefined
      currentPreferences.current = readPreferences()
      setPreferences(currentPreferences.current)
    }
    target.current = undefined
    holdOnly()
    sessions.current.clear()
    seen.current.clear()
    arrivals.current.clear()
    searched.current.clear()
    stopDeriving()
    setSwitching(undefined)
    forgetActivity()
    forgetWalletData()
    closeBitcoin()
    forgetContacts()
    setContacts([])
    resetRequests()
    setSession(undefined)
    setBalances({})
    setTokenBalances({})
    applyTokens([])
    setItems([])
    close()
  }, [close, resetRequests, takeSettings])

  useEffect(refreshPreferences, [])

  useEffect(() => {
    const syncVault = (event: StorageEvent) => {
      // Settings changed in another tab (pause requests, hide balances, a custom node): this tab follows, so it doesn't keep going on the old ones or write them back later.
      // While unlocked a change only counts once the tab that made it has sealed it, see followSettings.
      if (event.key === scoped(SETTINGS_KEY) || (active.current && isGuardKey(event.key, active.current.vault))) { void followSettings(); return }
      // Another tab put settings back after a change from outside: the note shows here too, whichever tab the user is looking at.
      if (event.key === scoped(PUT_BACK_KEY)) { if (event.newValue && active.current) notify(putBackNote); return }
      const wallet = active.current
      if (wallet && isActivityKey(event.key, wallet.id)) { followActivity(wallet.id, (items) => { if (active.current === wallet) setItems(items) }); return }
      // A decoy that's open here was deleted in another tab. A change to one that isn't open is none of this tab's business.
      if (event.key === SPARE_KEY && active.current && isSpare(active.current.vault)) {
        const open = active.current.vault
        void import('./vault').then((vault) => { if (active.current?.vault === open && !vault.vaultSaved(open)) lock() })
        return
      }
      if (event.key !== VAULT_KEY && event.key !== null) return
      // The first vault changed, which says nothing about an open decoy.
      if (event.key === VAULT_KEY && event.newValue && active.current && isSpare(active.current.vault)) return
      lock()
      setSaved(walletSaved())
    }
    window.addEventListener('storage', syncVault)
    return () => window.removeEventListener('storage', syncVault)
  }, [lock])

  useEffect(() => {
    if (!session) return
    // Phones keep a picture of the app for the app switcher and show it first when you come back, before the page can lock.
    // So the wallet is covered (plain background) as soon as it goes to the background. Coming back it uncovers at once,
    // or, when the auto-lock time is up, only once the lock screen has replaced it.
    const root = document.documentElement
    const cover = () => { if (root.dataset.touch !== undefined) root.classList.add('app-covered') }
    const uncover = () => root.classList.remove('app-covered')
    if (preferences.autoLock === 0) {
      // Instant: lock on hide or blur. A prompt the app opened itself (camera) takes the focus too: wait for it, then lock if the window really is away.
      const blur = () => { if (!prompting()) lock() }
      const visibility = () => {
        if (document.visibilityState !== 'hidden') { uncover(); return }
        if (prompting()) return
        cover()
        lock()
      }
      const settled = afterPrompts(() => { if (document.visibilityState === 'hidden' || !document.hasFocus()) lock() })
      window.addEventListener('blur', blur)
      document.addEventListener('visibilitychange', visibility)
      return () => { settled(); uncover(); window.removeEventListener('blur', blur); document.removeEventListener('visibilitychange', visibility) }
    }
    const duration = preferences.autoLock * 60_000
    let deadline = Date.now() + duration
    // A hardware wallet waiting for its button counts as use: the time starts again once it has answered.
    // Only for so long: a prompt left open on the device (or the browser's device picker) doesn't keep Still open for hours.
    const longest = Math.max(5 * 60_000, duration)
    const due = () => Date.now() >= deadline && (!deviceOpen() || Date.now() >= deadline + longest)
    let waiting: (() => void) | undefined
    const expire = () => {
      if (due()) { lock(); return }
      clearTimeout(timer)
      timer = setTimeout(expire, Math.max(1_000, deadline + longest - Date.now()))
      waiting ??= afterDevice(() => { waiting = undefined; restart() })
    }
    let timer = setTimeout(expire, duration)
    function restart() {
      deadline = Date.now() + duration
      clearTimeout(timer)
      timer = setTimeout(expire, duration)
    }
    function activity() {
      if (due()) { lock(); return }
      restart()
    }
    function visibility() {
      if (due()) { cover(); lock(); return }
      if (document.visibilityState === 'hidden') cover()
      else uncover()
    }
    window.addEventListener('pointerdown', activity, { passive: true })
    window.addEventListener('keydown', activity)
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pageshow', visibility)
    return () => {
      clearTimeout(timer)
      waiting?.()
      uncover()
      window.removeEventListener('pointerdown', activity)
      window.removeEventListener('keydown', activity)
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('pageshow', visibility)
    }
  }, [lock, session, preferences.autoLock])

  /** Load balances behind the lock screen, so the wallet opens with them already there. */
  async function preload(value: Session) {
    active.current = value
    enter(value)
    scope(value)
    setDebugWallet(value.id)
    resetRequests()
    setBalances({})
    setTokenBalances({})
    await openWalletData(value.id, value.activityKey).catch(() => {})
    if (active.current !== value) return
    applyTokens(readUserTokens(value.id))
    openAddresses(value)
    // Settings put back: start() loads balances again over the right route.
    if (await checkSettings(value).catch(() => false) || active.current !== value || currentPreferences.current.offline) return
    preloaded.current = value
    await Promise.race([refresh('balances', true), new Promise((done) => setTimeout(done, 8000))])
  }

  // Remember what each wallet showed, for when you switch back to it.
  useEffect(() => {
    if (session) seen.current.set(session.id, { balances, tokens: tokenBalances })
  }, [session, balances, tokenBalances])

  /** Bitcoin goes on with the addresses this device knows about. A hardware wallet has just the one. */
  function openAddresses(value: Session) {
    openBitcoin(value.addresses.bitcoinAccount, readBitcoinList(value.id), (state) => saveBitcoinList(value.id, structuredClone(state)))
  }

  /** Makes sure the Bitcoin address in use was never paid. Offline or without an answer it stays the last known one, which still works. */
  async function checkBitcoinAddress(stop?: AbortSignal) {
    const wallet = active.current
    const prefs = currentPreferences.current
    const signal = connection.current?.signal
    if (!wallet?.addresses.bitcoinAccount || !signal || prefs.offline) return
    const request = stop ? AbortSignal.any([signal, stop]) : signal
    const network = networks[bitcoin]
    try {
      await checkBitcoinReceive(wallet.addresses.bitcoinAccount, prefs.rpc[bitcoin] ?? defaultEndpoint(network), (await import('./rpc')).privateFetch(request), request)
    } catch { /* The last known one is shown. */ }
  }

  /** This wallet's addresses for a swap: Bitcoin that arrives or comes back lands on an address that was never paid. */
  async function swapAddresses(wallet: Session, signal: AbortSignal, ...assets: string[]) {
    const account = wallet.addresses.bitcoinAccount
    if (!account || !assets.includes(bitcoin)) return wallet.addresses
    await checkBitcoinAddress(signal)
    return { ...wallet.addresses, bitcoin: bitcoinReceiveAddress(account) }
  }

  /** A hardware wallet's lists only have the networks its device was read for. */
  function scope(value: Session) {
    const hardware = value.hardware
    holdOnly(hardware ? (network) => hardwareHolds(hardware, network) : undefined)
  }

  function start(value: Session) {
    const ready = preloaded.current === value
    preloaded.current = undefined
    active.current = value
    enter(value)
    if (cutShort.current) { cutShort.current = false; notify(lockedNote) }
    scope(value)
    setDebugWallet(value.id)
    target.current = undefined
    setSwitching(undefined)
    sessions.current.set(value.slot, Promise.resolve(value))
    if (!ready) resetRequests()
    setSaved(true)
    setSession(value)
    setName(walletName(value.id))
    setItems([])
    applyTokens(readUserTokens(value.id))
    // Token lists and Home layouts are encrypted: already open after unlock, a quick decrypt on switch.
    const opened = openWalletData(value.id, value.activityKey).catch(() => {}).then(() => checkSettings(value).catch(() => false)).then(() => {
      if (active.current !== value) return false
      applyTokens(readUserTokens(value.id))
      openAddresses(value)
      setLayout(readAssetLayout(value.id, defaultLayout))
      return true
    })
    const history = loadActivity(value.id, value.activityKey).then((items) => {
      if (active.current !== value) return
      setItems(items)
      // Saved by another tab while this one was reading.
      followActivity(value.id, (items) => { if (active.current === value) setItems(items) })
    }, () => {})
    void loadContacts(value.vault, value.activityKey).then((items) => { if (active.current === value) setContacts(items) }, () => {})
    setLayout(readAssetLayout(value.id, defaultLayout))
    loadWallets(value.vault)
    // A speed up or cancel from before the lock that hadn't settled: keep looking, once the network settings are checked.
    void Promise.all([opened, history]).then(([current]) => {
      if (current && !currentPreferences.current.offline && !debugOn()) for (const item of readActivity(value.id)) if (isWaiting(item) && item.tries?.length) void follow(value, item)
    })
    if (ready) return
    // A wallet opened before shows its last balances while new ones load.
    const last = seen.current.get(value.id)
    setBalances(last?.balances ?? {})
    setTokenBalances(last?.tokens ?? {})
    // Load balances right after unlock/switch, once the token list is open and the network settings are checked.
    void opened.then((current) => { if (current && !currentPreferences.current.offline) void refresh('balances', true) })
  }

  /** Save shown coins and their order. */
  function arrange(next: AssetLayout) {
    const wallet = active.current
    // Coins that are on Home only for fake money aren't saved to the real list. Hiding one is kept with the fake money.
    if (fakeMoney) {
      const funded = Object.keys(fakeMoney.balances).filter((id) => BigInt(fakeMoney.balances[id]) > 0n)
      const fake = funded.filter((id) => !layout.shown.includes(id))
      setDebugHidden(funded.filter((id) => !next.shown.includes(id)))
      next = { order: next.order, shown: next.shown.filter((id) => !fake.includes(id)) }
    }
    if (next.shown.includes(monero) && !layout.shown.includes(monero) && wallet && !currentPreferences.current.offline) loadMonero(wallet, connection.current?.signal)
    setLayout(next)
    if (wallet) try { saveAssetLayout(wallet.id, next) } catch { notify('This browser could not save your token list.') }
    // Only Home's tokens load with the balances, so a token just turned on loads its own now.
    const added = next.shown.filter((id) => !layout.shown.includes(id))
    if (wallet && added.length) void loadTokens(wallet, added)
  }

  // Phone and desktop keep separate Homes. A window dragged across the phone width switches the layout live, and Home with it.
  const relayout = useRef(() => {})
  relayout.current = () => {
    const wallet = active.current
    if (!wallet) return
    const next = readAssetLayout(wallet.id, defaultLayout)
    const added = next.shown.filter((id) => !layout.shown.includes(id))
    if (added.includes(monero) && !currentPreferences.current.offline) loadMonero(wallet, connection.current?.signal)
    setLayout(next)
    if (added.length) void loadTokens(wallet, added)
  }
  useEffect(() => onLayoutChange(() => relayout.current()), [])

  async function loadTokens(wallet: Session, ids: string[]) {
    const prefs = currentPreferences.current
    const list = tokensFor(prefs.environment).filter((token) => ids.includes(token.id))
    if (!list.length || prefs.offline) return
    const rpc = await import('./rpc')
    const signal = connection.current?.signal ?? new AbortController().signal
    const byNetwork = [...new Set(list.map((token) => token.network))]
    const results = await Promise.allSettled(byNetwork.map((id) => {
      const network = networks[id]
      return rpc.getTokenBalances(network, prefs.rpc[id] ?? defaultEndpoint(network), wallet.addresses, list.filter((token) => token.network === id), signal)
    }))
    if (active.current !== wallet || signal.aborted) return
    const loaded: Record<string, Balance> = {}
    results.forEach((entry, index) => list.filter((token) => token.network === byNetwork[index]).forEach((token) => {
      loaded[token.id] = entry.status === 'fulfilled' && entry.value[token.id] !== undefined ? { amount: entry.value[token.id] } : { unavailable: true }
    }))
    setTokenBalances((current) => ({ ...current, ...loaded }))
  }

  /** This wallet's imported and found tokens join the asset list. */
  function applyTokens(list: UserToken[]) {
    setUserTokens(list)
    setUserTokenState(list)
  }

  /** Add tokens to this wallet and show them on Home. */
  /** Found tokens show on Home right away, imported ones wait in Manage tokens > Add tokens. */
  function addTokens(wallet: Session, added: UserToken[], show = true) {
    const same = (a: UserToken, b: UserToken) => a.network === b.network && contractKey(a.network, a.contract) === contractKey(b.network, b.contract)
    const next = [...readUserTokens(wallet.id).filter((entry) => !added.some((token) => same(entry, token))), ...added]
    saveUserTokens(wallet.id, next)
    applyTokens(next)
    if (!show) return
    const ids = added.map((token) => userTokenId(token.network, token.contract))
    const current = readAssetLayout(wallet.id, defaultLayout)
    const shown = [...current.shown.filter((id) => !ids.includes(id)), ...ids]
    const nextLayout = { order: [...shown, ...current.order.filter((id) => !shown.includes(id))], shown }
    setLayout(nextLayout)
    saveAssetLayout(wallet.id, nextLayout)
  }

  /**
   * Money arrived on a coin or token that isn't on Home: show it. Only built-in coins and tokens and ones discovery
   * already passed as real (no spam airdrops). One the user hides stays hidden until it's back to zero and gets paid again.
   */
  function showReceived(wallet: Session, amounts: Record<string, bigint>) {
    if (active.current !== wallet) return
    const held = readHeld(wallet.id) ?? []
    const layout = readAssetLayout(wallet.id, defaultLayout)
    const quiet = new Set(tokens.filter((token) => token.user && !showsItself(token)).map((token) => token.id))
    const arrived = Object.keys(amounts).filter((id) => amounts[id] > 0n && !held.includes(id) && !layout.shown.includes(id) && !quiet.has(id))
    const next = [...held.filter((id) => amounts[id] !== 0n), ...Object.keys(amounts).filter((id) => amounts[id] > 0n && !held.includes(id))]
    if (next.length !== held.length || next.some((id, index) => id !== held[index])) try { saveHeld(wallet.id, next) } catch { return }
    if (!arrived.length) return
    const shown = [...layout.shown, ...arrived]
    const nextLayout = { order: [...shown, ...layout.order.filter((id) => !shown.includes(id))], shown }
    setLayout(nextLayout)
    try { saveAssetLayout(wallet.id, nextLayout) } catch { /* Shows until the next lock. */ }
    const symbol = allAssets(currentPreferences.current.environment).find((asset) => asset.id === arrived[0])?.symbol
    notify(arrived.length === 1 && symbol ? t('Found {symbol} in your wallet', { symbol }) : t('Found {count} tokens in your wallet', { count: arrived.length }), false)
  }

  /** Paste-an-address import from Settings. */
  function importToken(token: UserToken) {
    const wallet = active.current
    if (!wallet) return false
    try { addTokens(wallet, [token], false) } catch { notify('This browser could not save the token.'); return false }
    // Imported tokens wait in Manage tokens: a balance it already has doesn't pull it onto Home.
    const id = userTokenId(token.network, token.contract)
    const held = readHeld(wallet.id) ?? []
    if (!held.includes(id)) try { saveHeld(wallet.id, [...held, id]) } catch { /* It may show on Home. */ }
    void loadPrices(currentPreferences.current.currency, true)
    void refresh('balances', true)
    return true
  }

  /** Imported tokens can be removed again, built-in ones only hidden. */
  function removeToken(id: string) {
    const wallet = active.current
    if (!wallet) return
    const next = readUserTokens(wallet.id).filter((token) => userTokenId(token.network, token.contract) !== id)
    try { saveUserTokens(wallet.id, next) } catch { notify('This browser could not save your token list.'); return }
    applyTokens(next)
    const current = readAssetLayout(wallet.id, defaultLayout)
    const nextLayout = { order: current.order.filter((entry) => entry !== id), shown: current.shown.filter((entry) => entry !== id) }
    setLayout(nextLayout)
    try { saveAssetLayout(wallet.id, nextLayout) } catch { /* Gone from the list anyway. */ }
  }

  /** Look for tokens the wallet holds that Still doesn't list yet. At most every 10 min per wallet. */
  async function discover(wallet: Session, signal: AbortSignal) {
    const prefs = currentPreferences.current
    if (Date.now() - (lastDiscovery.current.get(wallet.id) ?? 0) < 10 * 60_000) return
    lastDiscovery.current.set(wallet.id, Date.now())
    try {
      const { discoverTokens } = await import('./discover')
      const list = activeNetworks(prefs.environment).filter((network) => network.chain === 'solana' || tokenExplorers[network.id])
      const known: Record<string, bigint> = {}
      const results = await Promise.allSettled(list.map((network) => discoverTokens(network, prefs.rpc[network.id] ?? defaultEndpoint(network), wallet.addresses, signal, known)))
      if (signal.aborted || active.current !== wallet) { lastDiscovery.current.delete(wallet.id); return }
      // Built-in tokens aren't loaded while hidden, so discovery is what brings one onto Home when it arrives.
      if (Object.keys(known).length) {
        setTokenBalances((current) => ({ ...current, ...Object.fromEntries(Object.entries(known).map(([id, amount]) => [id, { amount }])) }))
        showReceived(wallet, known)
      }
      const before = searched.current.has(wallet.id)
      if (results.every((entry) => entry.status === 'fulfilled')) searched.current.add(wallet.id)
      // A failed network gets another look on the next refresh.
      if (results.some((entry) => entry.status === 'rejected')) lastDiscovery.current.set(wallet.id, Date.now() - 8 * 60_000)
      const saved = readUserTokens(wallet.id)
      const found = results.flatMap((entry) => entry.status === 'fulfilled' ? entry.value : [])
        .filter(({ token }) => !saved.some((entry) => entry.network === token.network && contractKey(token.network, entry.contract) === contractKey(token.network, token.contract)))
      const news = found.filter((entry) => showsItself(entry.token)).map(({ token, amount }) => [userTokenId(token.network, token.contract), amount] as const)
      hearArrivals(wallet, { ...known, ...Object.fromEntries(news) }, before)
      if (!found.length) return
      // Only tokens that pass as real show on Home by themselves. The others are saved too, but wait in Manage tokens.
      const shown = found.filter((entry) => showsItself(entry.token))
      const waiting = found.filter((entry) => !showsItself(entry.token))
      if (waiting.length) addTokens(wallet, waiting.map((entry) => entry.token), false)
      if (shown.length) addTokens(wallet, shown.map((entry) => entry.token))
      const held = readHeld(wallet.id) ?? []
      try { saveHeld(wallet.id, [...held, ...found.map(({ token }) => userTokenId(token.network, token.contract)).filter((id) => !held.includes(id))]) } catch { /* Shown already. */ }
      setTokenBalances((current) => ({ ...current, ...Object.fromEntries(found.map(({ token, amount }) => [userTokenId(token.network, token.contract), { amount }])) }))
      void loadPrices(prefs.currency, true)
      if (shown.length) notify(shown.length === 1 ? t('Found {symbol} in your wallet', { symbol: shown[0].token.symbol }) : t('Found {count} tokens in your wallet', { count: shown.length }), false)
    } catch { /* Discovery is best effort. */ }
  }

  /** XMR scans separately (and only while shown), it can take much longer than the other balances. */
  function loadMonero(wallet: Session, signal?: AbortSignal) {
    if (wallet.hardware) return
    const network = networks[monero]
    moneroUsed = true
    void import('./moneroWallet').then((xmr) => xmr.moneroBalance(wallet, currentPreferences.current.rpc[monero] ?? defaultEndpoint(network))).then(
      (amount) => {
        if (active.current !== wallet || signal?.aborted) return
        setBalances((current) => ({ ...current, [monero]: { amount } }))
        hearArrivals(wallet, { [monero]: amount })
      },
      () => { if (active.current === wallet && !signal?.aborted) setBalances((current) => ({ ...current, [monero]: { unavailable: true } })) },
    )
  }

  function loadWallets(vault: string) {
    setWallets(walletIds(vault).map(({ id, account }) => ({ id, account, name: walletName(id), emoji: walletEmoji(id) })))
  }

  /** A wallet's session, made once per unlock. */
  function openSlot(wallet: Session, slot: number) {
    const saved = sessions.current.get(slot)
    if (saved) return saved
    // A hardware wallet has no keys to make, only saved addresses to read.
    const next = slot >= firstHardwareSlot ? import('./vault').then((vault) => vault.accountSession(wallet, slot))
      : import('./vault').then((vault) => vault.walletSource(wallet, slot)).then((source) => deriveSession({ vault: wallet.vault, root: wallet.root, slot, ...source }))
    sessions.current.set(slot, next)
    next.catch(() => { if (sessions.current.get(slot) === next) sessions.current.delete(slot) })
    return next
  }

  /** Make the listed wallets ready in the background while the Wallets sheet is open. */
  async function warmWallets() {
    const wallet = active.current
    if (!wallet) return
    for (const { account } of walletIds(wallet.vault).slice(0, 20)) {
      if (active.current?.vault !== wallet.vault) return
      if (!sessions.current.has(account)) await openSlot(wallet, account).catch(() => {})
    }
  }

  /** The tapped wallet shows as open right away; its balances follow. */
  async function switchWallet(account: number) {
    const wallet = active.current
    if (!wallet) return
    target.current = account
    if (account === wallet.slot) { setSwitching(undefined); return }
    setSwitching(account ? `${wallet.vault}:${account}` : wallet.vault)
    const next = await openSlot(wallet, account).catch(() => undefined)
    if (target.current !== account || active.current?.vault !== wallet.vault) return
    if (!next) { target.current = undefined; setSwitching(undefined); return }
    try { saveAccounts(wallet.vault, { active: account }) } catch { /* Still switch for this session. */ }
    start(next)
  }

  async function addWallet() {
    const wallet = active.current
    if (!wallet) return
    const account = nextAccount(wallet.vault)
    if (account === undefined) { notify('You can add up to 100 wallets.'); return }
    const order = [...walletIds(wallet.vault).map((entry) => entry.account), account]
    try { saveAccounts(wallet.vault, { count: Math.max(...order.filter((entry) => entry < 100)) + 1, order }) } catch { notify('This browser could not save the new wallet.'); return }
    loadWallets(wallet.vault)
    notify('Wallet added')
  }

  /** Add a wallet with its own recovery phrase. Throws a message for the form. */
  async function addPhraseWallet(phrase: string) {
    const wallet = active.current
    if (!wallet) throw new Error('The wallet is unavailable. Unlock and try again.')
    const slot = nextOwnPhraseSlot(wallet.vault)
    if (slot === undefined) throw new Error('You can add up to 100 wallets.')
    await (await import('./vault')).addOwnPhrase(wallet, phrase, slot)
    if (active.current !== wallet) return
    try { saveAccounts(wallet.vault, { order: [...walletIds(wallet.vault).map((entry) => entry.account), slot] }) } catch { throw new Error('This browser could not save the new wallet.') }
    loadWallets(wallet.vault)
    notify('Wallet added')
  }

  /** Add a hardware wallet from what was read off the device. Throws a message for the sheet. */
  async function addHardwareWallet(hardware: Hardware) {
    const wallet = active.current
    if (!wallet) throw new Error('The wallet is unavailable. Unlock and try again.')
    const slot = nextHardwareSlot(wallet.vault)
    if (slot === undefined) throw new Error('You can add up to 100 wallets.')
    await (await import('./vault')).addHardware(wallet, hardware, slot)
    if (active.current !== wallet) return
    try { saveAccounts(wallet.vault, { order: [...walletIds(wallet.vault).map((entry) => entry.account), slot] }) } catch { throw new Error('This browser could not save the new wallet.') }
    // Named after the device, so it's told apart from the wallets whose keys are in Still.
    const taken = new Set(walletIds(wallet.vault).filter((entry) => entry.account !== slot).map((entry) => walletName(entry.id)))
    const device = hardwareNames[hardware.kind]
    let name = device
    for (let count = 2; taken.has(name); count++) name = `${device} ${count}`
    try { saveWalletName(`${wallet.vault}:${slot}`, name) } catch { /* Keeps the usual "Wallet N". */ }
    loadWallets(wallet.vault)
    notify('Wallet added')
  }

  /** New wallet order on the Wallets sheet. */
  function orderWallets(order: number[]) {
    const wallet = active.current
    if (!wallet) return
    try { saveAccounts(wallet.vault, { order }) } catch { notify('This browser could not save the order.') }
    loadWallets(wallet.vault)
  }

  /** Removes a wallet from this device. Deleting the open one switches to the top wallet. */
  async function deleteWallet(account: number) {
    const wallet = active.current
    if (!wallet) return false
    const list = walletIds(wallet.vault)
    const entry = list.find((item) => item.account === account)
    const rest = list.filter((item) => item.account !== account)
    if (!entry || !rest.length) return false
    if (account === wallet.slot) {
      // The wallet that opens next has to open, or the list would be left without an open wallet.
      const next = await openSlot(wallet, rest[0].account).catch(() => undefined)
      if (active.current !== wallet) return false
      if (!next) { notify('This browser could not delete the wallet.'); return false }
      try { saveAccounts(wallet.vault, { order: rest.map((item) => item.account), active: rest[0].account }) } catch { notify('This browser could not delete the wallet.'); return false }
      start(next)
    } else {
      try { saveAccounts(wallet.vault, { order: rest.map((item) => item.account) }) } catch { notify('This browser could not delete the wallet.'); return false }
    }
    try { forgetWallet(entry.id) } catch { /* Leftovers are harmless, the wallet is gone from the list. */ }
    sessions.current.delete(account)
    seen.current.delete(entry.id)
    if (account >= firstHardwareSlot) await (await import('./vault')).removeHardware(wallet, account).catch(() => {})
    else if (account >= 100) await (await import('./vault')).removeOwnPhrase(wallet, account).catch(() => {})
    loadWallets(wallet.vault)
    notify('Wallet deleted')
    return true
  }

  function rename(value: string, id = active.current?.id) {
    const wallet = active.current
    if (!wallet || !id) return false
    try {
      const saved = saveWalletName(id, value)
      if (id === wallet.id) setName(saved)
      loadWallets(wallet.vault)
      return true
    }
    catch (problem) { notify(problem instanceof Error && problem.message === 'Enter a wallet name.' ? problem.message : 'This browser could not save the name.'); return false }
  }

  function setEmoji(id: string, emoji: string) {
    const wallet = active.current
    if (!wallet) return
    try { saveWalletEmoji(id, emoji); loadWallets(wallet.vault) } catch { notify('This browser could not save the emoji.') }
  }

  /** The settings a sealed copy is kept of, as they are in this tab. */
  const guarded = (): GuardedSettings => {
    const prefs = currentPreferences.current
    return { rpc: prefs.rpc, offline: prefs.offline, tor: torOn(), slippage: prefs.slippage ?? 0, autoLock: prefs.autoLock, protect: prefs.protect, hide: prefs.hide, hideAddresses: prefs.hideAddresses, debug: debugSealed.current, debugToken: debugToken.current }
  }

  /** Makes a decoy with today's settings, see vault.createDecoy. Returns its words. */
  async function createDecoy(current: string, password: string) {
    const wallet = active.current
    if (!wallet) throw new Error('The saved wallet changed. Try again.')
    return (await import('./vault')).createDecoy(wallet, current, password, { preferences: currentPreferences.current, settings: guarded(), torKey: TOR_KEY })
  }

  /** Makes this tab and the saved settings match `value`. */
  function applySettings(value: GuardedSettings) {
    const { tor, debug: _debug, debugToken: _token, slippage, ...rest } = value
    if (tor !== torOn() || tor !== torSaved()) {
      setTor(tor)
      if (moneroUsed) void import('./moneroWallet').then((xmr) => xmr.closeMonero())
    }
    // Drops what's in flight and the balances it loaded, the caller loads them again.
    update({ ...rest, slippage: slippage || undefined }, false)
  }

  /**
   * After unlock: compares the settings with the copy sealed with the wallet key and puts back what was changed outside the app
   * while locked. Also decides if debug mode is on, which only the sealed copy can say. True when settings were put back.
   */
  async function checkSettings(value: Session) {
    const vault = await import('./vault')
    // What's saved, not what this tab remembers: another tab of Still may have changed and sealed settings meanwhile.
    const stored = readPreferences()
    const saved: GuardedSettings = { rpc: stored.rpc, offline: stored.offline, tor: torSaved(), slippage: stored.slippage ?? 0, autoLock: stored.autoLock, protect: stored.protect, hide: stored.hide, hideAddresses: stored.hideAddresses, debug: false, debugToken: '' }
    const marker = await vault.settingsMarker(value.vault, value.root).catch(() => 'unknown' as const)
    // A wallet from before settings were sealed in full: the plain ones are all there is to go by, once.
    const legacy = marker === 'first' || (marker === 'unknown' && vault.firstRunsOpen())
    const sealed = await openGuard(value.vault, value.activityKey, saved, legacy).catch(() => undefined)
    if (active.current !== value) return false
    let changed = false
    // A first run has no sealed copy to compare with, so nothing vouches for what's set. Custom slippage and a long auto-lock
    // go back to default (the user is told), custom nodes are asked about before any request goes out.
    const firstRun = (settings: GuardedSettings) => legacy && (settings.slippage > 0 || settings.autoLock > 5)
      ? { settings: { ...settings, slippage: 0, autoLock: Math.min(settings.autoLock, 5) }, reset: true } : { settings, reset: false }
    const resetNote = 'Custom slippage and auto-lock were reset. Set them again in Settings.'
    if (sealed) {
      const { partial, ...copy } = sealed
      // An older Still sealed fewer settings: the ones it left out are as untested as on a first run.
      const first = partial ? firstRun(copy) : { settings: copy, reset: false }
      debugSealed.current = copy.debug
      // Debug mode on without a valid signature (an old build, a copied flag, an old passcode): off, and its made up money goes.
      setDebugAccess(copy.debugToken, value.vault)
      const tampered = !sameSettings(copy, saved)
      if (tampered || first.reset || !sameSettings(first.settings, guarded())) applySettings(first.settings)
      if (tampered) {
        changed = true
        const network = JSON.stringify([copy.rpc, copy.offline, copy.tor]) !== JSON.stringify([saved.rpc, saved.offline, saved.tor])
        notify(network ? 'Network settings were changed outside Still, so they were put back.' : 'Settings were changed outside Still, so they were put back.')
      } else if (first.reset) notify(resetNote)
      // Also seals the settings an older copy didn't hold yet.
      sealGuard(value.vault, guarded())
    } else if (marker === 'new' || marker === 'first') {
      // A wallet made in this visit, or one from before the sealed copy existed.
      debugSealed.current = false
      setDebugAccess('')
      const first = firstRun(saved)
      const custom = Object.keys(saved.rpc) as NetworkId[]
      if (custom.length) {
        // Until the user has answered, this tab is paused and knows no custom node. Nothing is saved or sealed: a closed tab asks again.
        held.current = first
        if (first.settings.tor !== torOn()) setTor(first.settings.tor)
        const paused = { ...stored, rpc: {}, offline: true }
        currentPreferences.current = paused
        seen.current.clear()
        resetRequests()
        setBalances({})
        setTokenBalances({})
        setPreferences(paused)
        changed = true
        setSettingsNotice({ kind: 'custom', networks: custom.map((id) => networks[id].name) })
      } else {
        if (first.reset || !sameSettings(first.settings, guarded())) applySettings(first.settings)
        sealGuard(value.vault, guarded())
        if (first.reset) notify(resetNote)
      }
    } else {
      // The sealed copy is gone though this wallet had one, so none of the plain settings can be trusted: back to the safe side.
      // Tor stays on when it's on. When it's off nobody can say whether it was, so the dialog asks the user to look before requests go out again.
      debugSealed.current = false
      setDebugAccess('')
      const safe: GuardedSettings = { rpc: {}, offline: true, tor: saved.tor, slippage: 0, autoLock: saved.autoLock > 5 ? 5 : saved.autoLock, protect: false, hide: false, hideAddresses: false, debug: false, debugToken: '' }
      applySettings(safe)
      sealGuard(value.vault, guarded())
      changed = true
      setSettingsNotice({ kind: 'reset', networks: (Object.keys(saved.rpc) as NetworkId[]).map((id) => networks[id].name) })
    }
    if (debugOpened.current !== value.vault) {
      await openDebug(value.vault, value.activityKey, debugSealed.current)
      // Locked or replaced meanwhile: nothing made up stays open. A switch inside the same vault keeps it.
      if (active.current?.vault !== value.vault) { closeDebug(); return changed }
      debugOpened.current = value.vault
    }
    // From now on a missing sealed copy means someone removed it. Only once it's really saved, and not while it waits for an answer.
    if (!held.current && marker !== 'sealed') void walletDataSaved().then(() => {
      if (active.current?.vault !== value.vault) return
      vault.settingsSealed(value.vault)
      return vault.markSettingsSealed(value.vault, value.root)
    }).catch(() => {})
    return changed
  }

  /** The user's answer to the custom nodes question: only now the settings are saved, sealed and used. */
  function answerSettingsNotice(removeNodes: boolean) {
    const wallet = active.current
    const pending = held.current
    held.current = undefined
    if (settingsNotice?.kind === 'custom' && pending && wallet) {
      const { settings } = pending
      if (update({ rpc: removeNodes ? {} : settings.rpc, offline: settings.offline, slippage: settings.slippage || undefined, autoLock: settings.autoLock })) {
        if (pending.reset) notify('Custom slippage and auto-lock were reset. Set them again in Settings.')
        void walletDataSaved().then(async () => {
          if (active.current?.vault !== wallet.vault) return
          const vault = await import('./vault')
          vault.settingsSealed(wallet.vault)
          return vault.markSettingsSealed(wallet.vault, wallet.root)
        }).catch(() => {})
      }
    }
    setSettingsNotice(undefined)
  }

  /** Debug mode on or off, from Settings. The sealed settings copy remembers it. */
  function toggleDebug(on: boolean) {
    const wallet = active.current
    if (!wallet || (on && !validDebugToken(debugToken.current, wallet.vault) && !import.meta.env.DEV)) return
    debugSealed.current = on
    setDebug(on)
    sealGuard(wallet.vault, guarded())
  }

  /** Debug mode passcode, from Settings. Checked by the Still server; once right, this vault on this device remembers it (sealed). */
  async function unlockDebug(code: string, cleared?: () => void) {
    const wallet = active.current
    if (!wallet) return
    // Paused means no requests, this one too.
    if (currentPreferences.current.offline) throw new Error('Network requests are paused in Settings.')
    const token = await checkDebugPasscode(code, wallet.vault)
    if (active.current?.vault !== wallet.vault) return
    // The sheet empties its field first, so the passcode isn't left in the page once the form is gone.
    cleared?.()
    setDebugAccess(token, wallet.vault)
    sealGuard(wallet.vault, guarded())
  }

  function update(change: Partial<Preferences>, reload = true) {
    const previous = currentPreferences.current
    const next = { ...previous, ...change }
    try { savePreferences(next) } catch { notify('This browser could not save your preferences.'); return false }
    currentPreferences.current = next
    if (active.current) sealGuard(active.current.vault, guarded())
    if (active.current && next.protect !== previous.protect && mayHaveDecoy(active.current.vault)) {
      const wallet = active.current
      void import('./vault').then((vault) => vault.matchProtection(wallet)).catch(() => undefined)
    }
    // Pausing network requests stops the XMR scan too.
    if (change.offline && !previous.offline && moneroUsed) void import('./moneroWallet').then((xmr) => xmr.closeMonero())
    if (change.environment || change.rpc || change.offline !== undefined) {
      seen.current.clear()
      resetRequests()
      setBalances({})
      setTokenBalances({})
      // Load them again with the new settings, or Home sits at zero until a manual refresh.
      if (reload && !next.offline && active.current) void refresh('balances', true)
    }
    if (change.currency && change.currency !== previous.currency) pricesAt.current = 0
    setPreferences(next)
    return true
  }

  /** Takes over settings another tab saved, the same way a change made here is applied. */
  function followPreferences(next: Preferences, rerouted = false) {
    const previous = currentPreferences.current
    if (!rerouted && JSON.stringify(previous) === JSON.stringify(next)) return
    currentPreferences.current = next
    if (next.offline && !previous.offline && moneroUsed) void import('./moneroWallet').then((xmr) => xmr.closeMonero())
    if (rerouted || next.offline !== previous.offline || JSON.stringify(next.rpc) !== JSON.stringify(previous.rpc)) {
      seen.current.clear()
      resetRequests()
      setBalances({})
      setTokenBalances({})
      if (!next.offline && active.current) void refresh('balances', true)
    }
    if (next.currency !== previous.currency) pricesAt.current = 0
    setPreferences(next)
  }

  /**
   * The saved settings changed in another tab. Locked, this tab takes them as they are, like on page load: the check after the next unlock
   * sorts out what's real. Unlocked, it only follows a change that the other tab also sealed with the wallet key, which a tab of Still does
   * a moment after saving. Anything else was written from outside the app: it is not used, and the settings this tab has are put back.
   */
  async function followSettings() {
    const wallet = active.current
    if (!wallet) { followPreferences(readPreferences()); return }
    if (held.current) return
    const run = ++following.current
    for (const wait of [0, 200, 600, 1500]) {
      if (wait) await new Promise((done) => setTimeout(done, wait))
      if (run !== following.current || active.current !== wallet || held.current) return
      const stored = readPreferences()
      const saved: GuardedSettings = { rpc: stored.rpc, offline: stored.offline, tor: torSaved(), slippage: stored.slippage ?? 0, autoLock: stored.autoLock, protect: stored.protect, hide: stored.hide, hideAddresses: stored.hideAddresses, debug: false, debugToken: '' }
      const sealed = await openGuard(wallet.vault, wallet.activityKey, saved, false, true).catch(() => undefined)
      if (run !== following.current || active.current !== wallet || held.current) return
      if (!sealed || !sameSettings(sealed, saved)) continue
      // Sealed by a tab that has the wallet open: follow it, Tor and the debug switch included, so this tab seals the same next time.
      debugSealed.current = sealed.debug
      setDebugAccess(sealed.debugToken, wallet.vault)
      const rerouted = sealed.tor !== torOn()
      if (rerouted) {
        setTor(sealed.tor)
        if (moneroUsed) void import('./moneroWallet').then((xmr) => xmr.closeMonero())
      }
      followPreferences(stored, rerouted)
      return
    }
    // The currency isn't a guarded setting, it follows either way.
    const mine = { ...currentPreferences.current, currency: readPreferences().currency }
    followPreferences(mine)
    try { savePreferences(mine) } catch { /* This tab keeps going on its own settings. */ }
    setTor(torOn())
    sealGuard(wallet.vault, guarded())
    notify(putBackNote)
    try { localStorage.setItem(scoped(PUT_BACK_KEY), '1'); localStorage.removeItem(scoped(PUT_BACK_KEY)) } catch { /* The other tabs go without the note. */ }
  }

  /** Tor turned on or off: drop what's in flight and load again over the new route. */
  function reconnect() {
    if (active.current) sealGuard(active.current.vault, guarded())
    if (moneroUsed) void import('./moneroWallet').then((xmr) => xmr.closeMonero())
    seen.current.clear()
    resetRequests()
    setBalances({})
    setTokenBalances({})
    if (currentPreferences.current.offline) return
    void loadPrices(currentPreferences.current.currency)
    if (active.current) void refresh('balances', true)
  }

  async function refresh(kind: 'balances' | 'activity', quiet = false) {
    const wallet = active.current
    const prefs = currentPreferences.current
    if (!wallet || prefs.offline) return
    refreshRequest.current?.abort()
    const request = new AbortController()
    refreshRequest.current = request
    setRefreshing(true)
    try {
      const rpc = await import('./rpc')
      if (request.signal.aborted) return
      if (kind === 'balances') {
        if (prefs.environment === 'main') void loadPrices(prefs.currency)
        const networkList = activeNetworks(prefs.environment).filter((network) => network.id !== monero)
        if (readAssetLayout(wallet.id, defaultLayout).shown.includes(monero)) loadMonero(wallet, request.signal)
        // Every network's own coin (cheap, one call each), the tokens on Home, and hidden tokens that held money last time,
        // so the total stays right. New hidden ones show up through discovery when they arrive.
        const shown = new Set(readAssetLayout(wallet.id, defaultLayout).shown)
        const held = new Set(readHeld(wallet.id) ?? [])
        const tokenList = tokensFor(prefs.environment).filter((token) => shown.has(token.id) || held.has(token.id))
        // Public providers drop the odd call, so each network gets one more try before it shows as failed.
        const retry = async <T,>(load: () => Promise<T>) => {
          try { return await load() } catch (error) {
            if (request.signal.aborted) throw error
            await new Promise((done) => setTimeout(done, 700))
            if (request.signal.aborted) throw error
            return load()
          }
        }
        const [result, tokenResult] = await Promise.all([
          Promise.allSettled(networkList.map((network) => retry(() => rpc.getBalance(network, prefs.rpc[network.id] ?? defaultEndpoint(network), wallet.addresses, request.signal)))),
          Promise.allSettled(networkList.map((network) => retry(() => rpc.getTokenBalances(network, prefs.rpc[network.id] ?? defaultEndpoint(network), wallet.addresses, tokenList.filter((token) => token.network === network.id), request.signal)))),
        ])
        if (request.signal.aborted) return
        setBalances((current) => ({ ...current, ...Object.fromEntries(result.map((entry, index) => [networkList[index].id, entry.status === 'fulfilled' ? { amount: entry.value } : { unavailable: true }])) }))
        const loaded: Record<string, Balance> = {}
        tokenResult.forEach((entry, index) => tokenList.filter((token) => token.network === networkList[index].id).forEach((token) => {
          loaded[token.id] = entry.status === 'fulfilled' && entry.value[token.id] !== undefined ? { amount: entry.value[token.id] } : { unavailable: true }
        }))
        setTokenBalances((current) => ({ ...current, ...loaded }))
        const amounts: Record<string, bigint> = {}
        result.forEach((entry, index) => { if (entry.status === 'fulfilled') amounts[networkList[index].id] = entry.value })
        for (const [id, balance] of Object.entries(loaded)) if (balance.amount !== undefined) amounts[id] = balance.amount
        showReceived(wallet, amounts)
        hearArrivals(wallet, amounts)
        // Only what's on Home counts: a hidden network that fails shouldn't warn about coins you can't see.
        const failedIds = [
          ...networkList.filter((_, index) => result[index].status === 'rejected').map((network) => network.id),
          ...Object.entries(loaded).filter(([, balance]) => balance.unavailable).map(([id]) => id),
        ]
        if (failedIds.length) console.info('Still: balances unavailable for', failedIds.join(', '))
        const failed = failedIds.some((id) => shown.has(id))
        // Background loads stay silent. Coins that failed show as unavailable.
        if (!quiet) notify(failed ? 'Some RPCs could not load balances.' : 'Balances refreshed')
        if (prefs.environment === 'main') void discover(wallet, request.signal)
      } else {
        // Expired and failed EVM sends get another look for a day: a node that lost one, or called it failed too early, can find it again.
        const pending = readActivity(wallet.id).filter((item) => item.status === 'submitted' || item.status === 'unknown' ||
          ((item.status === 'expired' || item.status === 'failed') && networks[item.network].chainId !== undefined && Date.now() - item.created < 86_400_000)).slice(0, 30)
        const result = await Promise.allSettled(pending.map((item) => {
          const network = networks[item.network]
          const endpoint = prefs.rpc[network.id] ?? defaultEndpoint(network)
          return network.chainId !== undefined ? rpc.checkEvm(item, network, endpoint, request.signal)
            : rpc.checkTransaction(item, network, endpoint, request.signal).then((status) => ({ status }))
        }))
        if (request.signal.aborted) return
        let told = false
        result.forEach((entry, index) => { if (entry.status === 'fulfilled' && settle(wallet, pending[index], entry.value)) told = true })
        // Swaps between networks: the deposit landing is half of it. Ask the swap service how the other half went.
        const swaps = readActivity(wallet.id).filter((item) => item.kind === 'swap' && item.swap?.state === 'pending' && item.status === 'confirmed' && Date.now() - item.created < 3 * 86_400_000).slice(0, 20)
        const progress = swaps.length ? await import('./swap').then(({ swapProgress, moneroSwapProgress }) => Promise.allSettled(swaps.map((item) => item.swap?.trade
          ? moneroSwapProgress(item.swap.trade, request.signal) : swapProgress(item.to, item.swap?.memo, request.signal)))) : []
        if (request.signal.aborted) return
        progress.forEach((entry, index) => {
          const item = swaps[index]
          if (entry.status === 'fulfilled' && entry.value !== 'pending') { const state = entry.value; changeActivity(wallet.id, item, (current) => ({ ...current, swap: { ...current.swap, state } })) }
        })
        setItems(readActivity(wallet.id))
        // The outcome of a cancel is the news, it doesn't get replaced by the usual line.
        if (!told) notify([...result, ...progress].some((entry) => entry.status === 'rejected') ? 'Some transaction statuses could not be checked.' : 'Activity refreshed')
      }
    } catch {
      if (!request.signal.aborted) notify('Still could not refresh. Try again.')
    } finally {
      if (!request.signal.aborted) setRefreshing(false)
    }
  }

  // Unlock asks for prices twice within a moment (the price timer and the balance load). The second one rides along with the first.
  const priceLoad = useRef<{ currency: string; signal: AbortSignal; at: number; done: Promise<void> } | undefined>(undefined)
  function loadPrices(currency: string, fresh = false) {
    const signal = connection.current?.signal ?? new AbortController().signal
    const last = priceLoad.current
    if (!fresh && last && last.currency === currency && last.signal === signal && !signal.aborted && Date.now() - last.at < 5000) return last.done
    const done = fetchPrices(currency, signal)
    priceLoad.current = { currency, signal, at: Date.now(), done }
    return done
  }

  async function fetchPrices(currency: string, signal: AbortSignal) {
    try {
      const [base, extra] = await Promise.all([
        (await import('./rpc')).getPrices(currency, signal),
        tokens.some((token) => token.user) ? (await import('./discover')).userTokenPrices(tokens, currency, signal) : { prices: {}, changes: {} },
      ])
      const next = { prices: { ...base.prices, ...extra.prices }, changes: { ...base.changes, ...extra.changes } }
      if (!signal.aborted && currentPreferences.current.currency === currency) {
        pricesAt.current = Date.now()
        setQuotes({ currency, ...next, failed: !Object.keys(next.prices).length })
        // Imported tokens are left out: their price ids name the contracts the wallet holds.
        const general = (list: Prices) => Object.fromEntries(Object.entries(list).filter(([id]) => !id.startsWith('contract:')))
        try { localStorage.setItem(PRICE_CACHE, JSON.stringify({ currency, prices: general(next.prices), changes: general(next.changes) })) } catch { /* Live prices still show. */ }
      }
    } catch {
      // Fiat values fall back to token amounts, unless there are older prices in this currency.
      if (!signal.aborted && currentPreferences.current.currency === currency) setQuotes((now) => now.currency === currency && Object.keys(now.prices).length ? now : { currency, ...noPrices, failed: true })
    }
  }

  // Prices load on open (and again on unlock, since locking aborts requests),
  // then every 2 min because of CoinGecko's rate limit.
  useEffect(() => {
    if (preferences.offline) return
    let loaded = 0
    const load = () => { loaded = Date.now(); void loadPrices(preferences.currency) }
    load()
    // Nobody reads prices in a hidden tab or a pocketed phone: skip those rounds and catch up when Still is back.
    const timer = window.setInterval(() => { if (!document.hidden) load() }, 120_000)
    const back = () => { if (!document.hidden && Date.now() - loaded >= 120_000) load() }
    document.addEventListener('visibilitychange', back)
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', back) }
  }, [preferences.offline, preferences.currency, session])

  /**
   * Prices good enough to judge a swap rate or a fee by: loaded from the server in this visit and a few minutes old at most.
   * The cache on this device is plain, so someone with access to it could make a bad rate look fine.
   */
  const checkPrices = (): Prices => Date.now() - pricesAt.current < 5 * 60_000 ? prices : {}

  /** One rule for every chain: a fee worth a lot, or worth as much as what's being sent (tokens too), gets a red note and a second tap. */
  function flagFee(quote: Quote) {
    const known = checkPrices()
    const price = known[quote.network.priceId]
    const fee = Number(quote.fee)
    if (!Number.isFinite(fee) || fee <= 0) return quote
    // The network's own coin is being sent: fee and amount are the same coin, so this one needs no price.
    const own = !quote.asset && (quote.kind === undefined || quote.kind === 'swap') ? Number(quote.value) : 0
    if (own > 0 && fee >= own) quote.highFee = true
    if (!price) return quote
    // The line is in dollars, USDC's price turns it into the user's currency (50 yen would flag every fee).
    const dollar = currentPreferences.current.currency === 'usd' ? 1 : known['usd-coin']
    if (dollar && fee * price >= bigFeeValue * dollar) quote.bigFee = true
    const sentPrice = known[tokenById(quote.asset ?? '')?.priceId ?? quote.network.priceId]
    const sent = quote.kind === undefined || quote.kind === 'swap' ? Number(quote.value) * (sentPrice ?? 0) : 0
    if (sent > 0 && fee * price >= sent) quote.highFee = true
    return quote
  }

  async function prepareQuote(network: Network, signal: AbortSignal, quote: (endpoint: string, wallet: Session, signal: AbortSignal) => Promise<Quote>) {
    const wallet = active.current
    const prefs = currentPreferences.current
    const connectionSignal = connection.current?.signal
    if (!wallet || !connectionSignal || prefs.offline || !network.id.endsWith(`-${prefs.environment}`)) throw new Error('Open your wallet and enable network requests first.')
    const request = AbortSignal.any([signal, connectionSignal])
    request.throwIfAborted()
    return flagFee(await quote(prefs.rpc[network.id] ?? defaultEndpoint(network), wallet, request))
  }

  function prepare(network: Network, to: string, amount: string, signal: AbortSignal, asset?: string, tag?: string) {
    // Debug mode refuses the addresses a real send refuses, wrong checksums included.
    if (debugOn()) return import('./recipient').then(({ checkRecipient }) => checkRecipient(network, to)).then(() => {
      const account = active.current?.addresses.bitcoinAccount
      if (network.id === bitcoin && account && ownBitcoinAddress(account, to)) throw new Error('Enter an address other than your own.')
    }).then(() => fake((wallet) => debugSend(network, wallet.addresses, to, amount, asset, tag)))
    if (network.chain === 'monero') moneroUsed = true
    return prepareQuote(network, signal, async (endpoint, wallet, request) => network.chain === 'monero'
      ? (await import('./moneroWallet')).quoteMonero(network, endpoint, wallet, to, amount, request)
      : (await import('./rpc')).quoteTransfer(network, endpoint, wallet.addresses, to, amount, request, asset, tag))
  }

  /**
   * Max before review: all of the coin's own balance that a send can move, fee and reserve left over. Without a recipient yet
   * (or for a swap) it's worked out against this wallet's own address. The quote behind it is never signed.
   */
  async function estimateAll(network: Network, signal: AbortSignal, to?: string, tag?: string): Promise<{ value: string; fee: string }> {
    const quote = debugOn()
      ? await fake((wallet) => debugSend(network, wallet.addresses, to?.trim() || addressFor(network, wallet.addresses), sendAll, undefined, tag, true))
      : await prepareQuote(network, signal, async (endpoint, wallet, request) => {
        const recipient = to?.trim() || addressFor(network, wallet.addresses)
        if (network.chain === 'monero') moneroUsed = true
        return network.chain === 'monero'
          ? (await import('./moneroWallet')).quoteMonero(network, endpoint, wallet, recipient, sendAll, request, true)
          : (await import('./rpc')).quoteTransfer(network, endpoint, wallet.addresses, recipient, sendAll, request, undefined, tag, true)
      })
    return { value: quote.value, fee: quote.fee }
  }

  /**
   * Max for a swap that pays with a network's own coin. Uniswap works it out from the swap itself (its fee is bigger than a send's)
   * and returns that quote. Swaps through a deposit address leave a quarter of the send fee spare, so the deposit still goes out if the fee moves a little.
   */
  async function swapAll(sell: string, buy: string, signal: AbortSignal, slippage = 0): Promise<{ amount: string; quote?: Quote }> {
    const swap = await import('./swap')
    const from = swap.assetNetwork(sell)
    if (!from || tokenById(sell)) throw new Error('Pick a coin to pay with.')
    if (!debugOn() && from.id === swap.assetNetwork(buy)?.id && swap.swapNetworks.includes(from.id as never)) {
      const sent = await estimateAll(from, signal)
      const quote = await sendEverything(parseAmount(sent.value, from.decimals) + parseAmount(sent.fee, from.decimals), from.decimals, from.symbol,
        (value) => prepareSwap(from, sell, buy, value, signal, slippage))
      return { amount: quote.value, quote }
    }
    const sent = await estimateAll(from, signal)
    const value = parseAmount(sent.value, from.decimals) - parseAmount(sent.fee, from.decimals) / 4n
    if (value <= 0n) throw new Error(`Insufficient ${from.symbol} to cover the amount and network fee.`)
    return { amount: formatAmount(value, from.decimals) }
  }

  function prepareSwap(network: Network, sell: string, buy: string, amount: string, signal: AbortSignal, slippage?: number) {
    if (debugOn()) return fake((wallet) => debugSwap(wallet.addresses, sell, buy, amount, slippage ?? 0, prices))
    return prepareQuote(network, signal, async (endpoint, wallet, request) =>
      (await import('./swap')).quoteSwap(network, endpoint, wallet.addresses.ethereum, sell, buy, amount, request, slippage, checkPrices()))
  }

  /** Swap between any two coins. Same-network swaps on Ethereum/Base use Uniswap, swaps with Monero Exolix, everything else NEAR Intents. */
  async function prepareAnySwap(sell: string, buy: string, amount: string, signal: AbortSignal, slippage = 0): Promise<Quote> {
    // Max: worked out again right before review, so it fits the balance and fee of this moment.
    if (amount === sendAll) {
      const all = await swapAll(sell, buy, signal, slippage)
      return all.quote ?? prepareAnySwap(sell, buy, all.amount, signal, slippage)
    }
    if (debugOn()) return fake((wallet) => debugSwap(wallet.addresses, sell, buy, amount, slippage, prices))
    const swap = await import('./swap')
    const from = swap.assetNetwork(sell)
    if (!from) throw new Error('Pick a coin to pay with.')
    if (from && from.id === swap.assetNetwork(buy)?.id && swap.swapNetworks.includes(from.id as never)) return prepareSwap(from, sell, buy, amount, signal, slippage)
    if (sell === swap.moneroSwapNetwork || buy === swap.moneroSwapNetwork) return prepareQuote(from, signal, async (_endpoint, wallet, request) =>
      swap.quoteMoneroSwap(await swapAddresses(wallet, request, sell, buy), sell, buy, amount, request, (network, to, value, asset, tag) => prepare(network, to, value, request, asset, tag), checkPrices()))
    return prepareQuote(from, signal, async (_endpoint, wallet, request) =>
      swap.quoteCrossSwap(await swapAddresses(wallet, request, sell, buy), sell, buy, amount, request, slippage, (network, to, value, asset, tag) => prepare(network, to, value, request, asset, tag), checkPrices()))
  }

  /** Transactions from connected apps (WalletConnect). */
  function prepareDapp(network: Network, from: string, call: { to?: string; value?: string; data?: `0x${string}` }, app: string, signal: AbortSignal) {
    if (debugOn()) return Promise.reject(new Error('Connected apps are paused while debug mode is on.'))
    return prepareQuote(network, signal, async (endpoint, _wallet, request) => (await import('./rpc')).quoteDapp(network, endpoint, from, call, app, request))
  }

  /** Takes one spending permission back. */
  function prepareRevoke(permission: Permission, signal: AbortSignal) {
    const network = networks[permission.network]
    if (debugOn()) return fake(() => debugRevoke(permission))
    return prepareQuote(network, signal, async (endpoint, wallet, request) => (await import('./rpc')).quoteRevoke(network, endpoint, wallet.addresses, permission, request))
  }

  /** Permissions being taken back: asks the network whether they went through. Quiet, for while the page is open. */
  async function checkRevokes(signal: AbortSignal) {
    const wallet = active.current
    const prefs = currentPreferences.current
    const connectionSignal = connection.current?.signal
    if (!wallet || !connectionSignal || prefs.offline || debugOn()) return
    const request = AbortSignal.any([signal, connectionSignal])
    const rpc = await import('./rpc')
    await Promise.allSettled(readActivity(wallet.id).filter((item) => item.kind === 'revoke' && (item.status === 'submitted' || item.status === 'unknown')).slice(0, 20).map(async (item) => {
      const network = networks[item.network]
      const endpoint = prefs.rpc[network.id] ?? defaultEndpoint(network)
      const found = network.chainId !== undefined ? await rpc.checkEvm(item, network, endpoint, request) : { status: await rpc.checkTransaction(item, network, endpoint, request) }
      if (!request.aborted) settle(wallet, item, found)
    }))
  }

  /** A connected app was given a permission: kept, so the Spending permissions page finds it on every network. */
  function rememberGiven(value: Session, given: GivenPermission[]) {
    if (active.current !== value || debugOn()) return
    try { saveGiven(value.id, given) } catch { /* The page still looks for it. */ }
  }

  /** Signing for connected apps, with the RPC the user picked. */
  async function withEndpoint<T>(network: Network, signal: AbortSignal, task: (endpoint: string, wallet: Session, signal: AbortSignal) => Promise<T>) {
    const wallet = active.current
    const prefs = currentPreferences.current
    const connectionSignal = connection.current?.signal
    if (debugOn()) throw new Error('Connected apps are paused while debug mode is on.')
    if (!wallet || !connectionSignal || prefs.offline) throw new Error('Open your wallet and enable network requests first.')
    return task(prefs.rpc[network.id] ?? defaultEndpoint(network), wallet, AbortSignal.any([signal, connectionSignal]))
  }

  /** Debug mode quotes: made up on this device, no network calls. */
  async function fake(make: (wallet: Session) => Quote) {
    const wallet = active.current
    if (!wallet) throw new Error('Open your wallet and enable network requests first.')
    await new Promise((done) => setTimeout(done, 500))
    return make(wallet)
  }

  /** A swap's incoming coin joins Home if it isn't there yet. */
  function showBought(quote: Quote) {
    const wallet = active.current
    if (!wallet || quote.kind !== 'swap' || !quote.buy) return
    const current = readAssetLayout(wallet.id, defaultLayout)
    if (current.shown.includes(quote.buy) || !allAssets(currentPreferences.current.environment).some((asset) => asset.id === quote.buy)) return
    const shown = [...current.shown, quote.buy]
    const nextLayout = { order: [...shown, ...current.order.filter((id) => !shown.includes(id))], shown }
    setLayout(nextLayout)
    try { saveAssetLayout(wallet.id, nextLayout) } catch { /* Shows until the next lock. */ }
    void loadTokens(wallet, [quote.buy])
  }

  async function submit(quote: Quote) {
    const account = active.current?.addresses.bitcoinAccount
    const item = await submitQuote(quote)
    showBought(quote)
    // The swap has this wallet's Bitcoin address now, for the coins or a refund. The next payment gets another one.
    if (account && quote.kind === 'swap' && (quote.network.id === bitcoin || quote.buy === bitcoin)) nextBitcoinAddress(account)
    return item
  }

  async function submitQuote(quote: Quote) {
    // Debug mode never signs: fake quotes go to the fake store, real ones are refused.
    if (isDebugQuote(quote)) return debugSubmit(quote)
    if (debugOn()) throw new Error('The wallet or network settings changed. Open a new transfer.')
    const wallet = active.current
    const signal = connection.current?.signal
    if (!wallet || !signal || submitting.current === wallet) throw new Error('The wallet is unavailable. Unlock and try again.')
    const perform = async () => {
      const prefs = currentPreferences.current
      if (active.current !== wallet || signal.aborted || prefs.offline || !quote.network.id.endsWith(`-${prefs.environment}`)) throw new Error('The wallet or network settings changed. Open a new transfer.')
      if (Date.now() > quote.expires) throw new Error('The fee quote expired. Edit the transfer to request a new one.')
      // Not found or refused, but its place in line isn't used up and this one would take a later one: both could go through.
      const lostTrack = (item: ActivityItem) => (item.status === 'expired' || item.status === 'failed') && !item.landed && !item.replaced && quote.kind !== 'approval' && quote.kind !== 'revoke' &&
        item.nonce !== undefined && !!item.from && quote.nonce !== undefined && quote.nonce > item.nonce && Date.now() - item.created < 86_400_000
      const related = readActivity(wallet.id).filter((item) => item.network === quote.network.id && item.to === quote.to &&
        item.asset === quote.asset && item.kind === quote.kind && item.destinationTag === quote.destinationTag && item.permission?.id === quote.permission?.id &&
        (item.value === quote.value || quote.kind === 'approval') && item.receive?.symbol === quote.receive?.symbol &&
        // A cancel that hasn't settled: the first payment can still land, so the same one doesn't go out again yet.
        (item.status === 'unknown' || (item.status === 'submitted' && (quote.kind === 'approval' || cancelSent(item))) || lostTrack(item)))
      if (related.length) {
        const rpc = await import('./rpc')
        const endpoint = prefs.rpc[quote.network.id] ?? defaultEndpoint(quote.network)
        for (const item of related) {
          const found = quote.network.chainId !== undefined ? await rpc.checkEvm(item, quote.network, endpoint, signal) : { status: await rpc.checkTransaction(item, quote.network, endpoint, signal) }
          const status = found.status
          signal.throwIfAborted()
          if (status === 'unknown' || status === 'submitted' || (lostTrack({ ...item, ...found }) && !await rpc.placeUsed(item, quote.network, endpoint, signal))) throw new Error('A related transaction is pending or unverified. Check Activity before trying again.')
          settle(wallet, item, found, false)
          if (status === 'confirmed' && quote.kind !== 'approval') throw new Error('A matching transaction was confirmed. Check Activity before sending again.')
        }
        if (quote.kind === 'approval') throw new Error('Your token approval changed. Request a fresh swap quote.')
      }
      if (debugOn() || isDebugQuote(quote)) throw new Error('The wallet or network settings changed. Open a new transfer.')
      if (wallet.hardware && !hardwareHolds(wallet.hardware, quote.network)) throw new Error('This wallet has no address on that network.')
      const signed = await quote.sign(wallet)
      if (signal.aborted) { if (wallet.hardware) lockedDuringSign(); signal.throwIfAborted() }
      const item: ActivityItem = {
        hash: signed.hash, to: quote.to, value: quote.value, network: quote.network.id, created: Date.now(), status: 'unknown',
        lastValidBlockHeight: signed.lastValidBlockHeight, lastLedgerSequence: signed.lastLedgerSequence, from: signed.from,
        asset: quote.asset, destinationTag: quote.destinationTag, kind: quote.kind, receive: quote.receive, app: quote.app, permission: quote.permission,
        nonce: signed.nonce, raw: signed.raw && signed.raw.length <= 20_000 ? signed.raw : undefined, swap: quote.deposit ? { memo: quote.deposit.memo, trade: quote.deposit.trade, state: 'pending' } : undefined,
      }
      // Save the tx id before broadcasting so a timeout can be recovered.
      const pending = saveActivity(wallet.id, item)
      if (active.current === wallet) setItems(pending)
      await activitySaved()
      // A plain "no" from the network is final: it shows as Failed and the form says why. Anything else is ambiguous until checked by hash.
      let refused: Error | undefined
      try { await signed.broadcast(); item.status = 'submitted' } catch (problem) {
        if (problem instanceof Error && (problem as { refused?: boolean }).refused) { item.status = 'failed'; refused = problem }
      }
      if (walletSaved() && readActivity(wallet.id).some((entry) => entry.hash === item.hash)) {
        try {
          const updated = saveActivity(wallet.id, item)
          if (active.current === wallet) setItems(updated)
        } catch { /* The pre-broadcast entry remains available. */ }
      }
      if (refused) throw refused
      return item
    }

    submitting.current = wallet
    try {
      return await (navigator.locks ? navigator.locks.request(`still.send.${wallet.id}`, perform) : perform())
    } finally {
      if (submitting.current === wallet) submitting.current = undefined
    }
  }

  /**
   * Saves what a check found. Only for the versions it looked at: with one added since, the answer is out of date and the next check counts.
   * True when it told the user how a cancel ended.
   */
  function settle(wallet: Session, checked: ActivityItem, found: Found, tell = true) {
    if (active.current !== wallet) return false
    let done = false
    changeActivity(wallet.id, checked, (item) => {
      const listed = (entry: Try) => !entry.seen && !!found.seen?.includes(entry.hash)
      if ((item.tries?.length ?? 0) !== (checked.tries?.length ?? 0) || (item.status === found.status && item.landed === found.landed && !item.tries?.some(listed))) return item
      done = isWaiting(item) && cancelSent(item) && !!found.landed
      const { raw, ...rest } = item
      // The signed transactions are only needed while something can still be sent in their place.
      const bare = ({ raw, ...entry }: Try): Try => entry
      const tries = found.landed ? item.tries?.map(bare) : item.tries?.map((entry) => listed(entry) ? { ...bare(entry), seen: true } : entry)
      return { ...(found.landed ? rest : item), ...(tries && { tries }), status: found.status, landed: found.landed, replaced: found.replaced }
    })
    setItems(readActivity(wallet.id))
    if (!done || !tell || watched.current === checked.hash) return false
    notify(found.status === 'cancelled' ? t('Transaction cancelled') : found.status === 'failed' ? t('Not cancelled, the original failed on chain') : t('Not cancelled, the original went through'), found.status !== 'cancelled')
    return true
  }

  /** Notes on a saved version whether a node took it. Its signed copy isn't needed after that. */
  function markTry(wallet: Session, item: ActivityItem, hash: string, mark: Pick<Try, 'seen' | 'refused'>) {
    if (active.current !== wallet) return
    changeActivity(wallet.id, item, (current) => ({ ...current, tries: current.tries?.map(({ raw, ...entry }) => entry.hash === hash ? { ...entry, ...mark } : { ...entry, ...(raw && { raw }) }) }))
    setItems(readActivity(wallet.id))
  }
  const whyNot = (problem: unknown): Pick<Try, 'refused'> | undefined => {
    const { refused, low, lost } = problem as { refused?: boolean; low?: boolean; lost?: boolean }
    return refused ? { refused: low ? 'low' : 'no' } : lost ? { refused: 'lost' } : undefined
  }

  /** After a speed up or cancel: looks again for some minutes until one version has landed. */
  async function follow(wallet: Session, start: ActivityItem) {
    const signal = connection.current?.signal
    const key = wallet.id + start.hash
    if (!signal || chased.current.has(key)) return
    chased.current.add(key)
    setChasing((list) => [...list, start.hash])
    try {
      const rpc = await import('./rpc')
      let versions = -1
      let rounds = 24
      for (let round = 0; round < rounds; round++) {
        await new Promise((done) => setTimeout(done, round < 4 ? 4000 : round < 10 ? 8000 : 20_000))
        if (signal.aborted || active.current !== wallet) return
        const item = readActivity(wallet.id).find((entry) => entry.hash === start.hash && entry.network === start.network)
        if (!item || !isWaiting(item)) return
        // One more version since: start the clock again.
        const count = item.tries?.length ?? 0
        if (versions >= 0 && count !== versions) round = 0
        versions = count
        const network = networks[item.network]
        const endpoint = currentPreferences.current.rpc[network.id] ?? defaultEndpoint(network)
        // Signed and saved, but the app was closed or locked before it was sent: send it now. Too long ago, its fee may be off by now.
        const last = item.tries?.at(-1)
        if (last?.raw && !last.seen && !last.refused) {
          if (Date.now() - last.created > 10 * 60_000) markTry(wallet, item, last.hash, { refused: 'lost' })
          else await (await import('./replace')).deliverAgain(network, endpoint, last, signal).then(() => markTry(wallet, item, last.hash, { seen: true }), (problem: unknown) => {
            // No answer: the next round tries again.
            const mark = whyNot(problem)
            if (mark && mark.refused !== 'lost') markTry(wallet, item, last.hash, mark)
          })
          if (signal.aborted || active.current !== wallet) return
        }
        const found = await rpc.checkEvm(item, network, endpoint, signal).catch(() => undefined)
        if (found) settle(wallet, item, found)
        // In a block already: stay with it until it's deep enough, about 13 minutes on Ethereum Classic.
        if (found?.settling) rounds = 90
      }
    } finally {
      chased.current.delete(key)
      setChasing((list) => list.filter((hash) => hash !== start.hash))
    }
  }

  /** What can be done about a waiting transaction right now, with fees. */
  async function replacements(row: ActivityItem, signal: AbortSignal): Promise<Options> {
    if (debugOn()) { await new Promise((done) => setTimeout(done, 700)); return debugOptions(row.hash) }
    const wallet = active.current
    const prefs = currentPreferences.current
    const connectionSignal = connection.current?.signal
    if (!wallet || !connectionSignal || prefs.offline) throw new Error('Open your wallet and enable network requests first.')
    const item = readActivity(wallet.id).find((entry) => entry.hash === row.hash && entry.network === row.network)
    if (!item) throw new Error('The wallet or network settings changed. Open a new transfer.')
    if (placeTaken(item, readActivity(wallet.id))) throw new Error('The wallet or network settings changed. Open a new transfer.')
    const network = networks[item.network]
    const request = AbortSignal.any([signal, connectionSignal])
    const options = await (await import('./replace')).openReplacement(network, prefs.rpc[network.id] ?? defaultEndpoint(network), item, wallet.addresses.ethereum, request)
    request.throwIfAborted()
    settle(wallet, item, options)
    if (options.state === 'waiting') for (const option of [options.speed, options.cancel]) {
      if (typeof option === 'string') continue
      const { highFee, bigFee } = flagFee({ network, fee: option.fee, value: option.cancel ? '0' : item.value, asset: item.asset, kind: item.kind } as Quote)
      // Ten times the fee before is worth a second look, also when there's no price to tell what it's worth.
      Object.assign(option, { highFee, bigFee: bigFee || Number(option.fee) >= Number(option.before) * 10 })
    }
    return options
  }

  /** Signs and sends a speed up or a cancel. Same lock as a send, and saved before it goes out. */
  async function replace(row: ActivityItem, option: Replacement) {
    if (isDebugReplacement(option)) return debugReplace(row.hash, option)
    if (debugOn()) throw new Error('The wallet or network settings changed. Open a new transfer.')
    const wallet = active.current
    const signal = connection.current?.signal
    if (!wallet || !signal || submitting.current === wallet) throw new Error('The wallet is unavailable. Unlock and try again.')
    const perform = async () => {
      if (active.current !== wallet || signal.aborted || currentPreferences.current.offline) throw new Error('The wallet or network settings changed. Open a new transfer.')
      const find = () => readActivity(wallet.id).find((entry) => entry.hash === row.hash && entry.network === row.network)
      const item = find()
      if (!item) throw new Error('The wallet or network settings changed. Open a new transfer.')
      if (!isOpen(item)) throw (await import('./replace')).landedMeanwhile()
      if (placeTaken(item, readActivity(wallet.id))) throw new Error('The wallet or network settings changed. Open a new transfer.')
      // Worked out for the versions there were then. With another one out since, the fee would be off.
      if ((item.tries?.length ?? 0) !== option.versions) throw new Error('The fee quote expired. Request another quote.')
      if (wallet.hardware && !hardwareHolds(wallet.hardware, option.network)) throw new Error('This wallet has no address on that network.')
      const { broadcast, ...signed } = await option.sign(wallet)
      if (signal.aborted) { if (wallet.hardware) lockedDuringSign(); signal.throwIfAborted() }
      const entry = { ...signed, cancel: option.cancel || undefined, fee: option.fee, created: Date.now() }
      const saved = changeActivity(wallet.id, item, (current) => ({ ...current, status: current.status === 'expired' ? 'submitted' : current.status, tries: [...current.tries ?? [], entry] }))
      if (!saved) throw new Error('The wallet or network settings changed. Open a new transfer.')
      setItems(readActivity(wallet.id))
      // Not saved means not sent: a version that's out but not in the row would end up as Failed.
      try { await activitySaved() } catch (problem) { markTry(wallet, item, entry.hash, { refused: 'no' }); throw problem }
      try {
        await broadcast()
        markTry(wallet, item, entry.hash, { seen: true })
      } catch (problem) {
        // Locked while it went out: the row keeps the signed copy and it's sent after the next unlock.
        const mark = signal.aborted && active.current !== wallet ? undefined : whyNot(problem)
        if (mark) markTry(wallet, item, entry.hash, mark)
        throw problem
      } finally { if (!signal.aborted) void follow(wallet, item) }
    }
    submitting.current = wallet
    try {
      await (navigator.locks ? navigator.locks.request(`still.send.${wallet.id}`, perform) : perform())
    } finally {
      if (submitting.current === wallet) submitting.current = undefined
    }
  }

  /** Still locked while a device waited for its button: whatever it signed was dropped. Say so now, or right after the next unlock. */
  function lockedDuringSign() {
    if (active.current) notify(lockedNote)
    else cutShort.current = true
  }

  /** For app requests: true while the session that asked is still the open one. */
  const stillOpen = (value: Session) => active.current === value

  function removed() {
    lock()
    setSaved(false)
    setName('')
    setWallets([])
    // Delete resets settings too, reload them.
    currentPreferences.current = readPreferences()
    setPreferences(currentPreferences.current)
  }

  /** Add, change or remove (null) a contact. Returns false if the browser could not save it. */
  async function editContact(contact: Contact, remove = false) {
    const wallet = active.current
    if (!wallet) return false
    const next = remove ? contacts.filter((entry) => entry.id !== contact.id)
      : contacts.some((entry) => entry.id === contact.id) ? contacts.map((entry) => entry.id === contact.id ? contact : entry) : [...contacts, contact]
    try { setContacts([...await saveContacts(wallet.vault, next)]) } catch { notify('This browser could not save your contacts.'); return false }
    return true
  }

  return {
    contacts, editContact,
    preferences, balances: shown.balances, tokenBalances: shown.tokenBalances, layout: shownLayout, arrange, userTokens, importToken, removeToken, items: shown.items, refreshing,
    debug: !!debug, debugAccess: import.meta.env.DEV || debugUnlocked, unlockDebug, setDebug: toggleDebug, setDebugBalance, debugReceive: (asset: string, amount: string) => {
      const own = active.current?.addresses
      debugReceive(asset, amount, own && bitcoinAccount ? { ...own, bitcoin: bitcoinReceiveAddress(bitcoinAccount) } : own)
      // Paid, so Receive moves on like after a real payment.
      if (asset === bitcoin && bitcoinAccount) nextBitcoinAddress(bitcoinAccount)
    },
    bitcoinReceive: bitcoinAccount ? { address: bitcoinAddress, /** Gives the address back when it was shown before. */
      next: () => nextBitcoinAddress(bitcoinAccount) ? bitcoinReceiveAddress(bitcoinAccount) : undefined, check: checkBitcoinAddress } : undefined, settingsNotice, answerSettingsNotice, session, wallets, prices, homeQuotes, pricesLoading,
    name: wallets.find((entry) => entry.id === switching)?.name ?? name,
    emoji: wallets.find((entry) => entry.id === (switching ?? session?.id))?.emoji,
    activeWallet: switching ?? session?.id, warmWallets,
    mode: session ? 'wallet' as const : saved ? 'locked' as const : 'none' as const,
    lock, start, preload, update, reconnect, refresh, prepare, prepareSwap, prepareAnySwap, estimateAll, swapAll, prepareDapp, prepareRevoke, checkRevokes, rememberGiven, withEndpoint, submit, createDecoy, replacements, replace, chasing, watchItem: (hash?: string) => { watched.current = hash }, debugStuck: debugStuck(), setDebugStuck, stillOpen, lockedDuringSign, removed, rename, setEmoji, switchWallet, addWallet, addPhraseWallet, addHardwareWallet, orderWallets, deleteWallet,
  }
}
