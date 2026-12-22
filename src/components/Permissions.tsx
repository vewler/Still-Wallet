import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronLeft, ExternalLink, Search, X } from 'lucide-react'
import { explorerUrl, formatAmount, networks, type Network } from '../networks'
import { tokenById } from '../tokens'
import { roomOf } from '../fees'
import type { Prices, Quote } from '../rpc'
import type { ActivityItem, Preferences } from '../storage'
import type { Permission, Permissions, Removal } from '../usePermissions'
import { isDebugItem } from '../debug'
import { shownHash } from '../pending'
import { takable } from '../takable'
import { useListFade } from '../listFade'
import { dateLocale, t } from '../i18n'
import { MaskedAddress, useAddressesHidden } from './Address'
import { shortAddress } from './Contacts'
import { closeAnimated, Dialog, ErrorSlot, exactHeight, Glide, Notice, rowMotion, Slot } from './Dialog'
import { Coin } from './Icons'
import { displayTotal, formatFiat } from './Overview'
import { RefreshIcon } from './Spinner'
import { Heading } from './Pages'

const isNft = (permission: Permission) => permission.kind === 'item' || permission.kind === 'all'

/** What that is worth, when the coin has a price. */
function worth(permission: Permission, prices: Prices) {
  const token = isNft(permission) ? undefined : tokenById(permission.asset ?? '')
  const price = token && prices[token.priceId]
  const units = takable(permission)
  return price === undefined || units === undefined ? undefined : Number(formatAmount(units, permission.decimals ?? 0)) * price
}

/** The amount on the right of a row: money when there's a price, else coins or items. */
function takesText(permission: Permission, prices: Prices, currency: string): { text: string; none: boolean } {
  const units = takable(permission)
  if (isNft(permission)) return units === undefined ? { text: t('All items'), none: false } : { text: units === 1n ? t('1 item') : t('{count} items', { count: units.toLocaleString('en-US') }), none: units === 0n }
  const value = worth(permission, prices)
  const money = value !== undefined && formatFiat(value, currency)
  // Too little to show as money is still something.
  if (money && (units === 0n || money !== formatFiat(0, currency))) return { text: money, none: units === 0n }
  return { text: `${displayTotal(units ?? 0n, permission.decimals ?? 0)} ${permission.symbol}`, none: units === 0n }
}

const day = (time: number) => new Date(time).toLocaleDateString(dateLocale(), { month: 'short', day: 'numeric' })
const limitText = (permission: Permission, symbol = permission.symbol) => `${permission.unlimited ? t('Unlimited') : displayTotal(permission.amount, permission.decimals ?? 0)} ${symbol}`
const itemName = (item = '') => item.length > 12 ? `${item.slice(0, 5)}…${item.slice(-4)}` : item

/** What it may take and where, in one line. */
function subLine(permission: Permission, hideAddresses: boolean) {
  const network = networks[permission.network].name
  const { contract, symbol: name } = permission
  const symbol = permission.asset || isNft(permission) || hideAddresses ? name : `${name} (${contract.slice(0, 6)}…${contract.slice(-4)})`
  const text = permission.kind === 'all' ? t('All items in {collection} on {network}', { collection: symbol, network })
    : permission.kind === 'item' ? t('{collection} #{id} on {network}', { collection: symbol, id: itemName(permission.item), network })
    : t('{symbol} on {network}', { symbol: limitText(permission, symbol), network })
  return permission.until ? t('{permission} until {date}', { permission: text, date: day(permission.until) }) : text
}

/** The coin with its network in the corner. A coin Still doesn't know and NFTs get a plain disc. */
function PermissionIcon({ permission }: { permission: Permission }) {
  const token = isNft(permission) ? undefined : tokenById(permission.asset ?? '')
  const letters = (isNft(permission) ? 'NFT' : permission.symbol).slice(0, 5)
  return <span className="token-icon" aria-hidden="true">
    <span className={token ? 'coin coin--token' : 'coin coin--token coin--plain'} style={token && { background: token.color }}><b data-len={letters.length}>{letters}</b></span>
    <span className="token-chain"><Coin chain={networks[permission.network].chain} /></span>
  </span>
}

const groups = [
  { risk: 'personal', label: 'Personal addresses' },
  { risk: 'contract', label: 'Contracts Still doesn’t know' },
  { risk: 'known', label: 'Apps Still knows' },
] as const
const order = Object.keys(networks)

/** Most to lose first. What this wallet doesn't hold anyway comes last. */
function sorted(list: Permission[], prices: Prices) {
  const rank = new Map(list.map((entry) => {
    const units = takable(entry)
    const value = worth(entry, prices)
    return [entry, { value: value ?? 0, step: units === 0n ? 2 : value ? 0 : 1 }]
  }))
  return [...list].sort((one, two) => {
    const a = rank.get(one)!
    const b = rank.get(two)!
    return a.step - b.step || b.value - a.value || Number(two.unlimited) - Number(one.unlimited) || order.indexOf(one.network) - order.indexOf(two.network) || one.symbol.localeCompare(two.symbol) || one.id.localeCompare(two.id)
  })
}

function names(list: Network[]) {
  const all = list.map((network) => network.name)
  return all.length > 6 ? t('{names} and {count} more', { names: all.slice(0, 5).join(', '), count: all.length - 5 }) : all.join(', ')
}

/** How far the list can be trusted. */
function coverage({ complete, partial, missed }: Permissions, empty: boolean) {
  const limits = partial.length > 0 && t('On {networks}, Still only checks the coins you hold against apps it knows, plus permissions you gave inside Still. One you gave somewhere else to an app Still doesn’t know can be missing there.', { networks: names(partial) })
  const tron = complete.some((network) => network.chain === 'tron') && t('NFTs on Tron aren’t checked.')
  // With a network that didn't answer (named above the list) nothing here speaks for all of them.
  const all = !limits && !missed.length
  const whole = all && t('Still read your full history on all {count} networks.', { count: complete.length })
  const lead = empty ? !all ? t('Still found no permissions.') : t('No app or address has permission to spend from this wallet.')
    : all ? t('This is everything.')
    : complete.length === 1 ? t('This is everything on {network}.', { network: complete[0].name })
    : complete.length > 1 && t('This is everything on {count} networks.', { count: complete.length })
  return [lead, whole, limits, tron].filter(Boolean).join(' ')
}

/** Folds a row open when it joins the list later, and away when it leaves, so nothing around it snaps. */
function Fold({ enter, leaving, left, className, children }: { enter: boolean; leaving: boolean; left?: () => void; className?: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const latest = useRef({ enter, left })
  latest.current.left = left
  useLayoutEffect(() => {
    if (!latest.current.enter) return
    const element = ref.current!
    const animation = element.animate([{ height: '0px', marginTop: 'var(--fold-gap, 0px)', opacity: 0 }, { height: `${exactHeight(element)}px`, marginTop: '0px', opacity: 1 }], rowMotion)
    return () => animation.cancel()
  }, [])
  useLayoutEffect(() => {
    if (!leaving) return
    const element = ref.current!
    const fade = element.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 130, easing: 'ease-out', fill: 'forwards' })
    const close = element.animate([{ height: `${exactHeight(element)}px`, marginTop: '0px' }, { height: '0px', marginTop: 'var(--fold-gap, 0px)' }], { ...rowMotion, delay: 130, fill: 'forwards' })
    close.onfinish = () => latest.current.left?.()
    return () => { fade.cancel(); close.cancel() }
  }, [leaving])
  return <div ref={ref} className={className ? `perm-fold ${className}` : 'perm-fold'} aria-hidden={leaving || undefined} inert={leaving}>{children}</div>
}

/** Settings, Spending permissions: everyone who may move this wallet's coins. */
export function PermissionsPage({ store, preferences, prices, open }: { store: Permissions; preferences: Preferences; prices: Prices; open: (permission: Permission) => void }) {
  const { offline, hide, currency } = preferences
  const { list, load, follow } = store
  const hideAddresses = useAddressesHidden()
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<string[]>([])
  const page = useRef<HTMLDivElement>(null)

  useEffect(() => { void load() }, [load])
  useEffect(() => store.waiting && !offline ? follow() : undefined, [store.waiting, offline, follow])

  // The first list shows in one go: when every network has answered, or after 4 seconds with what's there.
  const [patient, setPatient] = useState(true)
  useEffect(() => { const timer = window.setTimeout(() => setPatient(false), 4000); return () => window.clearTimeout(timer) }, [])
  const checked = store.total > 0 && store.checking === 0
  const [revealed, setRevealed] = useState(store.answered.length > 0)
  const [faded] = useState(!revealed)
  if (!revealed && (checked || (!patient && list.length > 0))) setRevealed(true)

  // Rows that left the list stay until they've folded away.
  const [previous, setPrevious] = useState(list)
  const [leaving, setLeaving] = useState<Permission[]>([])
  if (previous !== list) {
    const now = new Set(list.map((entry) => entry.id))
    setPrevious(list)
    setLeaving([...leaving, ...previous.filter((entry) => !leaving.some((other) => other.id === entry.id))].filter((entry) => !now.has(entry.id)))
  }
  const gone = new Set(leaving.map((entry) => entry.id))

  const needle = query.trim().toLowerCase()
  const matches = (entry: Permission) => [entry.name, entry.spender, entry.symbol, entry.contract, networks[entry.network].name].some((text) => text?.toLowerCase().includes(needle))
  const shown = sorted([...list, ...leaving].filter((entry) => !needle || matches(entry)), prices)
  const sections = groups.map((group) => {
    const all = shown.filter((entry) => entry.risk === group.risk)
    // A handful of rows is not worth a button.
    const cut = !needle && !expanded.includes(group.risk) && all.length > 8
    return { ...group, rows: cut ? all.slice(0, 6) : all, more: cut ? all.length - 6 : 0 }
  }).filter((group) => group.rows.length)

  const view = `${revealed}|${needle}|${expanded}`
  const lastView = useRef('')
  // Same view as before: what's new in it came in late and grows in. A search or "Show more" fades instead.
  const late = lastView.current === view
  useLayoutEffect(() => { lastView.current = view })
  useListFade(page, `${needle}|${expanded}`, '.perm-fold > .row, .group-label, .notice, .perm-more, .manage-none')

  const unreachable = checked && store.failed.length === store.total && !store.answered.length
  const empty = !list.length && !leaving.length
  const status = store.checking > 0 ? 'checking' : store.failed.length && !unreachable ? 'failed' : undefined
  const settled = store.checking === 0 || store.answered.length + store.failed.length >= store.total

  const row = (entry: Permission) => {
    const removal = store.removals.get(entry.id)
    const state = removal?.state ?? 'idle'
    const { text, none } = takesText(entry, prices, currency)
    return <button type="button" className="row perm-row" onClick={() => open(entry)}>
      <PermissionIcon permission={entry} />
      <span className="row-text">
        <strong className={entry.name ? undefined : hideAddresses ? 'address-hidden' : 'mono'}>{entry.name ?? (hideAddresses ? t('Hidden') : shortAddress(entry.spender))}</strong>
        <small>{subLine(entry, hideAddresses)}</small>
      </span>
      {removal ? <span key={state} className={`network-status${state === 'failed' ? ' network-status--down' : ''} text-fade`}>{state === 'failed' ? t('Failed') : t('Removing…')}</span>
        : <span key={String(hide)} className={none && !hide ? 'perm-amount perm-amount--none' : 'perm-amount'}>{hide ? '••••' : text}</span>}
    </button>
  }

  return <div className="page perm-page" ref={page}>
    <a className="back-link" href="#settings"><ChevronLeft size={18} />{t('Settings')}</a>
    <Heading title="Spending permissions" action={!offline && <button className="round-button" aria-label={t('Check permissions again')} disabled={store.checking > 0} onClick={() => void load()}><RefreshIcon size={18} spinning={store.checking > 0} /></button>} />
    {offline ? <div className="empty-state"><p>{t('Network requests are paused. Turn them back on in Settings to check permissions.')}</p></div> : <>
      <p className="perm-intro">{t('Who can move your coins and what each could take now. Tap one to remove it.')}</p>
      <Slot open={!!status} className="perm-status"><div className="network-note" role="status">{status === 'checking'
        ? <p>{t('Checking {done} of {total} networks', { done: store.total - store.checking, total: store.total })}</p>
        : <p><span className="danger-text">{t('Couldn’t check: {networks}.', { networks: names(store.failed) })}</span> <button type="button" className="text-link" onClick={() => void load(store.failed.map((network) => network.id))}>{t('Try again')}</button></p>}</div></Slot>
      {revealed && <div className={faded ? 'perm-list text-fade' : 'perm-list'}>
        {(list.length > 10 || needle) && <label className="field manage-search">
          <Search size={18} aria-hidden="true" />
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t('Search permissions')} aria-label={t('Search permissions')} name="permission-search" type="text" inputMode="search" enterKeyHint="search"
            autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} maxLength={64} data-1p-ignore data-lpignore="true" data-bwignore="true" data-form-type="other" onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur() }} />
          {query && <button type="button" className="manage-search-clear" aria-label={t('Clear search')} onClick={() => setQuery('')}><X size={16} /></button>}
        </label>}
        {sections.map((group) => {
          const last = group.rows.every((entry) => gone.has(entry.id))
          const drop = () => setLeaving((current) => current.filter((entry) => entry.risk !== group.risk))
          return <Fold key={group.risk} enter={late} leaving={last} left={drop} className="perm-section">
            <p className="group-label">{t(group.label)}</p>
            {group.risk === 'personal' && <Notice error>{t('Scammers ask for permissions like this. Remove these unless you know whose address it is.')}</Notice>}
            <div className="group">
              {group.rows.map((entry) => <Fold key={entry.id} enter={late} leaving={!last && gone.has(entry.id)} left={() => setLeaving((current) => current.filter((other) => other.id !== entry.id))}>{row(entry)}</Fold>)}
              {group.more > 0 && <button type="button" className="row perm-more" onClick={() => setExpanded((current) => [...current, group.risk])}>{t('Show {count} more', { count: group.more })}</button>}
            </div>
          </Fold>
        })}
        {needle && !sections.length && <p className="manage-none">{t('No permissions found')}</p>}
        {unreachable ? <div className="empty-state"><p>{t('Couldn’t reach the network. Check your connection and try again.')}</p>
          <button type="button" className="button secondary" onClick={() => void load()}>{t('Try again')}</button></div>
          : !needle && settled && (store.answered.length > 0) && (empty ? <div className="empty-state text-fade"><p>{coverage(store, true)}</p></div> : <div className="network-note"><p>{coverage(store, false)}</p></div>)}
      </div>}
    </>}
  </div>
}

const lostTouch = 'Couldn’t reach the network. Check your connection and try again.'
const readable = (problem: unknown, fallback: string) => problem instanceof Error && !('details' in problem) && problem.name === 'Error' && problem.message.length < 180 ? problem.message : fallback

/** One permission: what it can do, what taking it back costs, and one button that does it. While that's on its way: how it stands. */
export function PermissionSheet({ permission, another, present, removal, item, prices, preferences, device, quote, submit, close }: {
  permission: Permission
  /** The same app has a second permission for the same coin. */
  another: boolean
  /** The last look still found it. */
  present: boolean
  removal?: Removal
  /** The latest try, whatever became of it. */
  item?: ActivityItem
  prices: Prices; preferences: Preferences; device?: string
  quote: (permission: Permission, signal: AbortSignal) => Promise<Quote>; submit: (quote: Quote) => Promise<unknown>; close: () => void
}) {
  // Decided when it opens: signing closes the sheet, and it shouldn't turn into the other one on its way out.
  const [mode, setMode] = useState<'remove' | 'pending'>(removal?.state === 'removing' ? 'pending' : 'remove')
  if (mode === 'pending' && removal?.state === 'failed') setMode('remove')
  const network = networks[permission.network]
  const personal = permission.risk === 'personal'
  const token = permission.symbol
  const what = permission.kind === 'all' ? `${t('All items')} · ${token}` : permission.kind === 'item' ? `#${permission.item} · ${token}` : limitText(permission)
  const rows = <>
    <div><dt>{t('Spender')}</dt><dd className={permission.name || personal ? undefined : 'mono'}>{permission.name ?? (personal ? t('Personal address') : <MaskedAddress value={permission.spender} />)}</dd></div>
    {(permission.name || personal) && <div><dt>{t('Address')}</dt><dd className="mono"><MaskedAddress value={permission.spender} /></dd></div>}
    <div><dt>{t('Permission')}</dt><dd>{what}</dd></div>
    {!permission.asset && <div><dt>{t('Contract')}</dt><dd className="mono"><MaskedAddress value={permission.contract} /></dd></div>}
    <div><dt>{t('Network')}</dt><dd>{network.name} · {network.label}</dd></div>
  </>

  if (mode === 'pending') {
    const done = item?.status === 'confirmed' && !present
    const stopped = item?.status === 'cancelled'
    const note = done ? t('Done. This permission is gone.') : stopped ? t('The removal was cancelled, so the permission is still there.')
      : item?.status === 'unknown' ? t('Submission is unverified. Check Activity before trying again.')
      : t('Waiting for {network} to confirm. This can take up to a minute. Until then the permission still counts.', { network: network.name })
    return <Dialog title={done ? t('Permission removed') : t('Removing permission')} step="pending" titleFade close={close}>
      <div className="form">
        <dl className="review-list">{rows}</dl>
        <Glide><div key={note} className="text-fade"><Notice>{note}</Notice></div></Glide>
        {/* Debug mode transactions never happened: same link, it just doesn't open. */}
        {item && <a className="text-link" href={explorerUrl(network, 'tx', shownHash(item))} target="_blank" rel="noreferrer" onClick={(event) => { if (isDebugItem(item)) event.preventDefault() }}>{t('Open transaction in explorer')} <ExternalLink size={15} /></a>}
        <button type="button" className="button primary wide" onClick={() => closeAnimated(close)}>{t('Done')}</button>
      </div>
    </Dialog>
  }
  return <RemoveForm {...{ permission, prices, preferences, device, quote, submit, close, rows }}>
    {removal?.state === 'failed' ? <Notice error>{t('The last try didn’t go through. The permission is still there, so try again.')}</Notice>
      : personal ? <Notice error>{t('This is a personal address, not an app. Scammers ask for permissions like this. It can take your {token} at any time until you remove it.', { token })}</Notice>
      : another ? <Notice>{t('It has another permission for your {token}. This removes only this one.', { token })}</Notice>
      : <Notice>{permission.name ? t('After this, {spender} can’t move your {token}. Anything you already put into the app stays there, and you can allow it again later.', { spender: permission.name, token })
        : t('After this, this contract can’t move your {token}. Anything you already put into it stays there, and you can allow it again later.', { token })}</Notice>}
    {!permission.asset && <Notice>{t('Still doesn’t know this token. Its name comes from the chain and can be faked, so check the contract.')}</Notice>}
  </RemoveForm>
}

function RemoveForm({ permission, prices, preferences, device, quote, submit, close, rows, children }: {
  permission: Permission; prices: Prices; preferences: Preferences; device?: string
  quote: (permission: Permission, signal: AbortSignal) => Promise<Quote>; submit: (quote: Quote) => Promise<unknown>; close: () => void; rows: ReactNode; children: ReactNode
}) {
  const network = networks[permission.network]
  const [offer, setOffer] = useState<Quote>()
  const [problem, setProblem] = useState<{ text: string; short?: string }>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [busy, setBusy] = useState(false)
  /** The offer whose warning was tapped once. Another fee or another warning needs its own tap. */
  const [sure, setSure] = useState<Quote>()
  // Goes up to ask for a new fee.
  const [round, setRound] = useState(0)
  const latest = useRef({ permission, quote })
  latest.current = { permission, quote }
  useEffect(() => {
    const controller = new AbortController()
    setOffer(undefined)
    setProblem(undefined)
    latest.current.quote(latest.current.permission, controller.signal).then((next) => { if (!controller.signal.aborted) setOffer(next) }, (reason: unknown) => {
      if (controller.signal.aborted) return
      const need = roomOf(reason)?.need
      setProblem({ text: readable(reason, lostTouch), short: need === undefined ? undefined : formatAmount(need, network.decimals) })
      setAttempt((count) => count + 1)
    })
    return () => controller.abort()
  }, [round, network])
  // A fee is good for a short while: a new one comes by itself.
  useEffect(() => {
    if (!offer || busy) return
    const timer = window.setTimeout(() => setRound((count) => count + 1), Math.max(0, offer.expires - Date.now() - 2000))
    return () => window.clearTimeout(timer)
  }, [offer, busy])

  const fee = offer?.fee ?? problem?.short
  // Kept while the next one loads, so the number dims instead of vanishing.
  const lastFee = useRef(fee)
  if (fee) lastFee.current = fee
  const high = !!offer?.bigFee || !!offer?.highFee
  const doomed = !!offer?.simulation?.failed
  const careful = high || doomed

  async function confirm() {
    if (busy) return
    if (problem && !problem.short) { setError(''); setRound((count) => count + 1); return }
    if (!offer) return
    if (careful && sure !== offer) { setSure(offer); return }
    setError('')
    setBusy(true)
    try {
      await submit(offer)
      closeAnimated(close)
    } catch (reason) {
      setError(readable(reason, 'Still could not sign this transaction. Refresh the quote and try again.'))
      setAttempt((count) => count + 1)
      setBusy(false)
      setRound((count) => count + 1)
    }
  }

  const { text } = takesText(permission, prices, preferences.currency)
  const label = busy ? device ? t('Confirm on your {device}…', { device }) : t('Submitting transaction…') : problem && !problem.short ? t('Try again') : careful && sure === offer ? t('Tap again to remove') : t('Sign and remove')
  return <Dialog title={t('Remove permission')} step="remove" busy={busy} close={close}>
    <div className="form">
      <dl className="review-list">
        {rows}
        {permission.until && <div><dt>{t('Valid until')}</dt><dd>{day(permission.until)}</dd></div>}
        <div><dt>{t('Can take now')}</dt><dd>{preferences.hide ? '••••' : text}</dd></div>
        <div><dt>{t('Network fee estimate')}</dt><dd>{lastFee.current ? <span key={lastFee.current} className={fee ? 'perm-fee text-fade' : 'perm-fee perm-fee--stale text-fade'}>{lastFee.current} {network.symbol}</span>
          : problem ? <span key="none" className="perm-wait text-fade">{t('Unavailable')}</span> : <span className="perm-wait">{t('Checking…')}</span>}</dd></div>
      </dl>
      <div className="perm-notes">
        {children}
        <Slot open={high}><Notice error>{t('The network fee is unusually high. Check it before you sign.')}</Notice></Slot>
        <Slot open={doomed}><Notice error>{t('A test run of this transaction failed. It will probably fail on chain too.')}</Notice></Slot>
        <ErrorSlot error={error || problem?.text || ''} attempt={attempt} />
      </div>
      <button type="button" className="button primary wide" disabled={busy || (!offer && !(problem && !problem.short))} onClick={() => void confirm()}><span key={label} className="label-swap">{label}</span></button>
      <button type="button" className="button text-button wide" disabled={busy} onClick={() => closeAnimated(close)}>{t('Cancel')}</button>
    </div>
  </Dialog>
}
