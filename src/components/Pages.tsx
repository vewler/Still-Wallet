import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from 'react'
import { ChevronLeft, ChevronRight, ExternalLink, Search, X } from 'lucide-react'
import { activeNetworks, defaultEndpoint, explorerUrl, networks, validateEndpoint, type Network } from '../networks'
import { currencies, customSlippageRange, validCustomSlippage, type ActivityItem, type Currency, type Preferences } from '../storage'
import { RefreshIcon } from './Spinner'
import { Coin } from './Icons'
import { Picker } from './Picker'
import { Dialog, ErrorSlot, Glide, Notice, Slot } from './Dialog'
import { shortAddress } from './Contacts'
import { useAddressesHidden } from './Address'
import { isDebugItem } from '../debug'
import { tokenById } from '../tokens'
import { arrangeAssets, popularAssets, type AssetLayout } from '../assets'
import { dateLocale, deviceLanguage, languageChoice, languages, setLanguage, t, type Language } from '../i18n'
import { subscribeTor, torStatus } from '../tor'
import { useListFade } from '../listFade'

export function Heading({ title, action }: { title: string; action?: ReactNode }) {
  return <div className="page-title"><h1>{t(title)}</h1>{action}</div>
}

export function ActivityPage({ mode, items, hidden, canRefresh, refreshing, pulled = false, refresh }: {
  mode: 'none' | 'locked' | 'wallet'; items: ActivityItem[]; hidden: boolean; canRefresh: boolean; refreshing: boolean; pulled?: boolean; refresh: () => void
}) {
  const hideAddresses = useAddressesHidden()
  const labels = { confirmed: 'Confirmed', submitted: 'Pending', failed: 'Failed', unknown: 'Unverified', expired: 'Expired' }
  const when = (created: number) => new Date(created).toLocaleString(dateLocale(), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  return <div className="page">
    <Heading title="Activity" action={mode === 'wallet' && <button className={pulled ? 'round-button refresh-button--pulled' : 'round-button'} aria-label={t('Check transaction status')} disabled={!canRefresh || refreshing || pulled} onClick={refresh}><RefreshIcon size={18} spinning={refreshing && !pulled} /></button>} />
    {mode === 'wallet' && items.length > 0 && <div className="token-list activity-list">{items.map((item) => {
      const network = networks[item.network]
      const token = tokenById(item.asset ?? '')
      const symbol = token?.symbol ?? network.symbol
      const amount = `${hidden ? '••••' : item.value} ${symbol}`
      const empty = /^0(\.0*)?$/.test(item.value)
      // Says what happened in plain words: "Sent 0.01 BTC to bc1q…".
      const title = item.kind === 'receive' ? item.from && !hideAddresses ? t('Received {amount} from {address}', { amount, address: shortAddress(item.from).replace('…', '…\u2060') }) : t('Received {amount}', { amount })
        : item.kind === 'dapp' ? item.app || t('App transaction')
        : item.kind === 'approval' ? t('Token permission')
        : item.kind === 'swap' ? t('Swapped {amount} for {symbol}', { amount, symbol: item.receive?.symbol ?? t('token') })
        // The joiner after the dots keeps a narrow screen from wrapping the line in the middle of the address.
        : hideAddresses ? t('Sent {amount}', { amount }) : t('Sent {amount} to {address}', { amount, address: shortAddress(item.to).replace('…', '…\u2060') })
      // A swap between networks isn't done when its deposit confirms: it shows Swapping until the coins arrive, or Refunded if they came back.
      const swapState = item.kind === 'swap' && item.status === 'confirmed' ? item.swap?.state : undefined
      const status = swapState === 'pending' ? 'submitted' : swapState === 'refunded' || swapState === 'failed' ? 'failed' : item.status
      const statusLabel = swapState === 'pending' ? 'Swapping' : swapState === 'refunded' ? 'Refunded' : labels[status]
      const row = <>
        <Coin chain={network.chain} />
        <span className="token-name"><strong>{title}</strong><small>{item.kind === 'dapp' ? !empty && `${amount} · ` : (token || item.kind === 'approval') && `${network.name} · `}{when(item.created)} · <span key={statusLabel} className={`tx-status tx-status--${status}`}>{t(statusLabel)}</span>{item.swap?.trade && <> · {t('{service} ID {id}', { id: item.swap.trade, service: 'Exolix' })}</>}</small></span>
      </>
      // Debug mode transfers never happened: same row, it just doesn't open the explorer.
      return <a href={explorerUrl(network, 'tx', item.hash)} target="_blank" rel="noreferrer" className="token" key={item.network + item.hash} onClick={(event) => { if (isDebugItem(item)) event.preventDefault() }}>{row}</a>
    })}</div>}
    {(mode !== 'wallet' || items.length === 0) && <div className="empty-state">
      <p>{mode === 'locked' ? t('Your activity shows up after you unlock Still.') : mode === 'none' ? t('Set up a wallet to send and receive.') : t('Nothing sent yet. Received coins show up on Home, not here.')}</p>
    </div>}
  </div>
}

type Health = { state: 'checking' } | { state: 'ok'; ms: number } | { state: 'down' } | { state: 'paused' }

export function NetworksPage({ preferences, layout, edit }: {
  preferences: Preferences; layout: AssetLayout; edit: (network: Network) => void
}) {
  const list = activeNetworks(preferences.environment)
  const [query, setQuery] = useState('')
  const needle = query.trim().toLowerCase()
  // Without a search: networks of the Home coins, ones with a custom RPC, then popular ones. Search finds the rest.
  const relevant = [...new Set([
    ...arrangeAssets(preferences.environment, layout).filter((entry) => entry.shown).map((entry) => entry.asset.network),
    ...list.filter((network) => preferences.rpc[network.id]).map((network) => network.id),
    ...popularAssets.map((id) => id.split(':')[0]),
  ])]
  const shownNetworks = needle
    ? list.filter((network) => [network.name, network.symbol, network.label].some((text) => text.toLowerCase().includes(needle)))
    : relevant.map((id) => list.find((network) => network.id === id)).filter((network): network is Network => !!network)
  const [health, setHealth] = useState<Partial<Record<string, Health>>>({})
  const [round, setRound] = useState(0)
  const page = useRef<HTMLDivElement>(null)

  // Ping the providers of the networks on screen, on open, on refresh and as search shows more.
  const pinging = useRef<{ controller: AbortController; checked: Set<string> }>(null)
  useEffect(() => {
    const current = { controller: new AbortController(), checked: new Set<string>() }
    pinging.current = current
    setHealth({})
    return () => current.controller.abort()
  }, [preferences.offline, preferences.rpc, round])
  const shownKey = shownNetworks.map((network) => network.id).join(',')
  useEffect(() => {
    const current = pinging.current
    if (preferences.offline || !current) return
    const fresh = shownNetworks.filter((network) => !current.checked.has(network.id))
    if (!fresh.length) return
    fresh.forEach((network) => current.checked.add(network.id))
    const { signal } = current.controller
    setHealth((value) => ({ ...value, ...Object.fromEntries(fresh.map((network) => [network.id, { state: 'checking' }])) }))
    void import('../rpc').then(({ testEndpoint }) => fresh.forEach((network) => {
      const start = performance.now()
      testEndpoint(network, preferences.rpc[network.id] ?? defaultEndpoint(network), signal)
        .then(() => ({ state: 'ok', ms: Math.round(performance.now() - start) }) as const, () => ({ state: 'down' }) as const)
        .then((result) => { if (!signal.aborted) setHealth((value) => ({ ...value, [network.id]: result })) })
    }))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownKey, preferences.offline, preferences.rpc, round])

  const checking = Object.values(health).some((entry) => entry?.state === 'checking')
  // Rows and labels fade in and out while searching instead of snapping.
  useListFade(page, `${needle ? 1 : 0}|${shownKey}`, '.group > .row, :scope > .group-label, :scope > .manage-none, :scope > .manage-more')
  return <div className="page" ref={page}>
    <a className="back-link" href="#settings"><ChevronLeft size={18} />{t('Settings')}</a>
    <Heading title="Networks" action={!preferences.offline && <button className="round-button" aria-label={t('Check all networks again')} disabled={checking} onClick={() => setRound((value) => value + 1)}><RefreshIcon size={18} spinning={checking} /></button>} />
    <label className="field manage-search">
      <Search size={18} aria-hidden="true" />
      <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t('Search networks')} aria-label={t('Search networks')} name="network-search" type="text" inputMode="search" enterKeyHint="search"
        autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} maxLength={40} data-1p-ignore data-lpignore="true" data-bwignore="true" data-form-type="other" onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur() }} />
      {query && <button type="button" className="manage-search-clear" aria-label={t('Clear search')} onClick={() => setQuery('')}><X size={16} /></button>}
    </label>
    {needle && !shownNetworks.length ? <p className="manage-none">{t('No networks found')}</p> : <>
    <p className="group-label">{t('RPC providers')}</p>
    <div className="group">
      {shownNetworks.map((network) => {
        const custom = preferences.rpc[network.id]
        const status: Health = preferences.offline ? { state: 'paused' } : health[network.id] ?? { state: 'checking' }
        return <button key={network.id} className="row network-row" onClick={() => edit(network)}>
          <Coin chain={network.chain} />
          <span className="row-text">
            <strong>{network.name}</strong>
            <small>{custom ? `${t('Custom')} · ${new URL(custom).host}` : t('Still gateway')}</small>
          </span>
          <span key={status.state} className={`network-status network-status--${status.state} text-fade`}>
            {status.state === 'ok' ? `${status.ms} ms` : status.state === 'down' ? t('Offline') : status.state === 'paused' ? t('Paused') : t('Checking')}
          </span>
          <ChevronRight size={18} className="row-chevron" />
        </button>
      })}
    </div>
    </>}
    {!needle && <p className="manage-more">{t('Search to find more networks')}</p>}
    <div className="network-note"><p>{t('The Still gateway and its chain provider can see your network requests. A custom RPC connects straight from your browser to the provider you choose. Tap a network to change it.')}</p></div>
  </div>
}

export function RpcDialog({ network, current, offline, close, save, test }: {
  network: Network; current?: string; offline: boolean; close: () => void; save: (value?: string) => void;
  test: (network: Network, value: string, signal: AbortSignal) => Promise<void>
}) {
  const [endpoint, setEndpoint] = useState(current ?? '')
  const [result, setResult] = useState('')
  const [error, setError] = useState('')
  const [testing, setTesting] = useState(false)
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])

  async function testConnection() {
    setResult('')
    setTesting(true)
    const controller = new AbortController()
    request.current = controller
    try {
      await test(network, endpoint.trim() ? validateEndpoint(endpoint.trim(), network.chain) : defaultEndpoint(network), controller.signal)
      if (!controller.signal.aborted) setError('')
      if (!controller.signal.aborted) setResult(t('Connected to {network}.', { network: `${network.name} ${network.label}` }))
    } catch (problem) {
      if (!controller.signal.aborted) setError(problem instanceof Error && problem.message.startsWith('Monero') ? problem.message : 'Connection failed. Check the URL, browser CORS access, and network.')
    } finally {
      if (!controller.signal.aborted) setTesting(false)
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    try { save(endpoint.trim() ? validateEndpoint(endpoint.trim(), network.chain) : undefined) }
    catch (problem) { setError(problem instanceof Error && problem.message.startsWith('Monero') ? problem.message : 'Enter a valid HTTPS RPC URL or a local HTTP endpoint.') }
  }

  return <Dialog title={`${network.name} RPC`} close={close}>
    <form className="form form--flow" onSubmit={submit}>
      <p className="dialog-intro">{t('Set a browser-accessible {api} for {network}. Leave it blank to use the Still gateway.', { api: network.chain === 'stacks' ? 'Stacks API (Hiro-compatible)' : network.chain === 'filecoin' ? t('Lotus JSON-RPC endpoint') : network.chain === 'tezos' ? t('Tezos node RPC') : network.chain === 'ton' ? 'toncenter-style API (/api)' : network.chain === 'hypercore' ? 'Hyperliquid API' : network.chain === 'cardano' ? 'Koios API' : network.chain === 'stellar' ? 'Horizon API' : network.chain === 'multiversx' ? 'MultiversX gateway API' : network.chain === 'algorand' ? 'Algorand node (algod) API' : ['cosmos', 'celestia', 'kava', 'axelar', 'injective'].includes(network.chain) ? 'Cosmos REST (LCD) API' : network.chain === 'bitcoin' || network.chain === 'litecoin' || network.chain === 'dogecoin' ? 'Esplora API' : network.chain === 'tron' ? 'Tron HTTP API (java-tron /wallet)' : network.chain === 'monero' ? t('Monero daemon (monerod) RPC') : network.chain === 'sui' ? t('Sui GraphQL endpoint') : network.chain === 'aptos' ? 'Aptos REST API (/v1)' : t('JSON-RPC endpoint'), network: `${network.name} ${network.label}` })}</p>
      <label className="field">{t('Custom RPC URL')}<input value={endpoint} placeholder={network.rpc} maxLength={2048} inputMode="url" autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} onChange={(event) => { request.current?.abort(); setTesting(false); setEndpoint(event.target.value); setResult('') }} /></label>
      <Slot open={offline}><Notice>{t('Network requests are paused in Settings.')}</Notice></Slot>
      <ErrorSlot error={error} />
      <Slot open={!!result}><p className="success" role="status">{result}</p></Slot>
      <div className="two-actions"><button type="button" className="button secondary" onClick={() => void testConnection()} disabled={offline || testing}><span key={String(testing)} className="label-swap">{testing ? t('Connecting…') : t('Test connection')}</span></button><button className="button primary" type="submit">{t('Save endpoint')}</button></div>
    </form>
  </Dialog>
}

function Setting({ title, detail, live, children }: { title: string; detail?: string; live?: boolean; children: ReactNode }) {
  // live: the text changes while you look (Tor connecting), so it fades and the row grows smoothly instead of jumping.
  return <div className="row"><span className="row-text"><strong>{t(title)}</strong>{detail && (live ? <Glide><small key={detail} className="text-fade">{t(detail)}</small></Glide> : <small>{t(detail)}</small>)}</span>{children}</div>
}

/** A row that opens something. The value, when there is one, sits on the right. */
function Link({ title, value, detail, danger, external, href, open }: { title: string; value?: string; detail?: string; danger?: boolean; external?: boolean; href?: string; open?: () => void }) {
  const body = <><span className="row-text"><strong className={danger ? 'danger-text' : undefined}>{title}</strong>{detail && <small>{detail}</small>}</span>{value && <span key={value} className="row-value text-fade">{value}</span>}{external ? <ExternalLink size={16} className="row-chevron" /> : <ChevronRight size={18} className="row-chevron" />}</>
  return href ? <a className="row" href={href}>{body}</a> : <button className="row" onClick={open}>{body}</button>
}

export function SettingsPage({ languageFailed, contacts, openContacts, importToken, phrase, slippage, preferences, update, mode, lock, remove, setup, protect, credits, leave, changePassword, apps, appCount = 0, toggleTor, debug, openDebug }: {
  /** Debug mode: fake balances and transfers. */
  debug: boolean; openDebug: () => void
  /** The picked language's file didn't load. */
  languageFailed: () => void
  /** Opens the custom slippage dialog. */
  slippage: () => void
  /** Import a token by its contract address. */
  importToken: () => void
  /** Connected apps (WalletConnect). */
  apps?: () => void; appCount?: number; preferences: Preferences; update: (value: Partial<Preferences>) => boolean; mode: 'none' | 'locked' | 'wallet'; lock: () => void;
  remove: () => void; setup: () => void; protect: () => void; credits: () => void
  contacts: number; openContacts: () => void
  /** Show the recovery phrase, after the password. */
  phrase: () => void
  changePassword: () => void
  toggleTor: () => void
  /** Confirm before leaving for the Still About page or Discord. */
  leave: (to: 'about' | 'discord') => void
}) {
  const tor = useSyncExternalStore(subscribeTor, torStatus)
  return <div className="page settings-page">
    <Heading title="Settings" />
    <p className="group-label">{t('Privacy')}</p>
    <div className="group">
      <Setting title="Hide balances">
        <button className="toggle" type="button" role="switch" aria-label={t('Hide balances')} aria-checked={preferences.hide} onClick={() => update({ hide: !preferences.hide })}><span /></button>
      </Setting>
      <Setting title="Hide addresses">
        <button className="toggle" type="button" role="switch" aria-label={t('Hide addresses')} aria-checked={preferences.hideAddresses} onClick={() => update({ hideAddresses: !preferences.hideAddresses })}><span /></button>
      </Setting>
      <Setting title="Pause network requests" detail="Receive addresses stay available">
        <button className="toggle" type="button" role="switch" aria-label={t('Pause network requests')} aria-checked={preferences.offline} onClick={() => update({ offline: !preferences.offline })}><span /></button>
      </Setting>
      <Setting title="Route through Tor" live detail={tor === 'connecting' ? 'Connecting to Tor…' : tor === 'on' ? 'Every request goes through Tor' : tor === 'failed' ? 'Can’t reach Tor, requests wait until it connects' : 'Hide your IP from every server'}>
        <button className="toggle" type="button" role="switch" aria-label={t('Route through Tor')} aria-checked={tor !== 'off'} onClick={toggleTor}><span /></button>
      </Setting>
      <Setting title="Account protection" detail="Erase this wallet after 5 wrong passwords">
        <button className="toggle" type="button" role="switch" aria-label={t('Account protection')} aria-checked={preferences.protect} onClick={protect}><span /></button>
      </Setting>
      <Setting title="Currency">
        <Picker compact label={t('Display currency')} value={preferences.currency} onChange={(currency: Currency) => update({ currency })}
          options={currencies.map((code) => ({ value: code, label: code.toUpperCase() }))} />
      </Setting>
      <Setting title="Language">
        <Picker compact label={t('Language')} value={languageChoice()} onChange={(value: Language | 'auto') => void setLanguage(value).catch(languageFailed)}
          options={[{ value: 'auto' as const, label: t('Auto'), sub: languages.find(([code]) => code === deviceLanguage())![1] }, ...languages.map(([value, label]) => ({ value, label }))]} />
      </Setting>
      <Setting title="Auto-lock">
        <Picker compact label={t('Auto-lock interval')} value={preferences.autoLock} onChange={(autoLock: number) => update({ autoLock })}
          options={[0, 1, 5, 15, 30].map((value) => ({ value, label: value ? t('{count} min', { count: value }) : t('Instant') }))} />
      </Setting>
    </div>
    <p className="group-label">{t('Tools')}</p>
    <div className="group">
      {mode === 'wallet' && <Link title={t('Address book')} value={contacts === 1 ? t('1 contact') : contacts ? t('{count} contacts', { count: contacts }) : undefined} open={openContacts} />}
      {mode === 'wallet' && <Link title={t('Import token')} open={importToken} />}
      <Link title={t('Custom slippage')} value={preferences.slippage ? slippagePercent(preferences.slippage) : t('Not set')} open={slippage} />
      {mode === 'wallet' && apps && <Link title={t('Connected apps')} value={appCount ? t('{count} connected', { count: appCount }) : 'WalletConnect'} open={apps} />}
      <Link title={t('Networks')} href="#networks" />
      {mode === 'wallet' && <Link title={t('Debug mode')} value={debug ? t('On') : undefined} open={openDebug} />}
    </div>
    <p className="group-label">{t('This device')}</p>
    <div className="group">
      <Link title={mode === 'none' ? t('Set up wallet') : mode === 'locked' ? t('Unlock wallet') : t('Lock wallet')} open={mode === 'wallet' ? lock : setup} />
      {mode === 'wallet' && <Link title={t('Change pass⁠word')} open={changePassword} />}
      {mode === 'wallet' && <Link title={t('Recovery phrase')} open={phrase} />}
      {mode === 'wallet' && <Link title={t('Delete wallet')} detail={t('Erase all wallets and data from this browser')} danger open={remove} />}
    </div>
    <p className="group-label">{t('About')}</p>
    <div className="group">
      <Link title={t('About Still')} external open={() => leave('about')} />
      <Link title="Discord" external open={() => leave('discord')} />
      <Link title="FAQ" href="#faq" />
      <Link title={t('Privacy Policy')} href="#privacy" />
      <Link title={t('Terms of Service')} href="#terms" />
      <Link title={t('Credits')} open={credits} />
    </div>
    <p className="version">{t('Still Wallet by ow2')}</p>
  </div>
}

export const slippagePercent = (bps: number) => `${bps / 100}%`

/** Set or remove the custom swap slippage. Only shows up in Swap once it's set. */
export function SlippageDialog({ current, close, save }: { current?: number; close: () => void; save: (value: number | undefined) => void }) {
  const [value, setValue] = useState(current ? String(current / 100) : '')
  const [error, setError] = useState('')
  const [tries, setTries] = useState(0)
  function fail(message: string) { setError(message); setTries((count) => count + 1) }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const text = value.trim().replace(',', '.').replace(/%$/, '').trim()
    if (!/^\d{1,2}(\.\d{1,2})?$|^\.\d{1,2}$/.test(text)) return fail('Enter a number like 0.8, up to 2 decimals.')
    const bps = Math.round(Number(text) * 100)
    if (!validCustomSlippage(bps)) return fail('Slippage must be between {min} and {max}.')
    save(bps)
  }
  return <Dialog title={t('Custom slippage')} close={close}>
    <form className="form" onSubmit={submit} noValidate>
      <p className="dialog-intro">{t('Adds a Custom option to Max slippage in Swap. Higher slippage fills more often but can cost more.')}</p>
      <label className="field">{t('Slippage (%)')}<input value={value} onChange={(event) => { setValue(event.target.value); setError('') }} inputMode="decimal" maxLength={6} name="slippage" autoComplete="off" autoCorrect="off" spellCheck={false} data-1p-ignore data-lpignore="true" autoFocus placeholder="0.8" /></label>
      <ErrorSlot error={error && t(error, { min: slippagePercent(customSlippageRange[0]), max: slippagePercent(customSlippageRange[1]) })} attempt={tries} />
      {current ? <div className="two-actions"><button type="button" className="button secondary" onClick={() => save(undefined)}>{t('Remove')}</button><button className="button primary" type="submit" disabled={!value.trim()}>{t('Save')}</button></div>
        : <button className="button primary wide" type="submit" disabled={!value.trim()}>{t('Save')}</button>}
    </form>
  </Dialog>
}
