import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { ArrowLeft, Check, ClipboardPaste, Copy, LoaderCircle, Plus, Trash2 } from 'lucide-react'
import { Dialog, ErrorSlot, Glide, Slot } from './Dialog'
import { Coin, TokenIcon } from './Icons'
import { addressInputClass, RevealButton } from './Address'
import { shortAddress } from './Contacts'
import { displayTotal, formatFiat } from './Overview'
import { RefreshIcon } from './Spinner'
import { formatAmount, networks, type NetworkId } from '../networks'
import { copyText } from '../clipboard'
import { duringPrompt } from '../prompts'
import { normalizeContactName, type Preferences } from '../storage'
import type { Prices } from '../rpc'
import type { useWatched } from '../useWatched'
import type { Holding, WatchedBalance } from '../watchBalances'
import { readAddress, type Reading, type Refusal } from '../readAddress'
import { maxWatched, oneOfMany, watchName, type Watched } from '../watch'
import { t } from '../i18n'

type Store = ReturnType<typeof useWatched>
type Row = Pick<Holding, 'id' | 'network' | 'chain' | 'symbol' | 'name' | 'decimals' | 'token' | 'amount'> & { value?: number }

/** What a watched wallet holds, most valuable first, and what that adds up to. No total when nothing it holds has a price.
 *  Prices read along with it only count in the currency they were read in. */
function worth({ holdings, prices, currency: read }: WatchedBalance, spot: Prices, currency: string) {
  const rows = holdings.map((entry): Row => {
    const price = spot[entry.priceId] ?? (read === currency ? prices[entry.priceId] : undefined)
    return { ...entry, value: price === undefined ? undefined : Number(formatAmount(entry.amount, entry.decimals)) * price }
  }).sort((a, b) => (b.value ?? -1) - (a.value ?? -1) || a.name.localeCompare(b.name))
  const priced = rows.filter((row) => row.value !== undefined)
  return { rows, unpriced: rows.length - priced.length, total: rows.length && !priced.length ? undefined : priced.reduce((sum, row) => sum + row.value!, 0) }
}

/** About to be read again for another currency, with coins only that read has a price for: no total until it's in, not one that leaves them out. */
const repricing = (balance: WatchedBalance, unpriced: number, { offline, currency }: Preferences) => !offline && unpriced > 0 && balance.currency !== currency

const missing = (balance: WatchedBalance) => t('Couldn’t read {networks}.', { networks: balance.failed.map((id) => networks[id].name).join(', ') })

/** Watched wallets, opened from Settings: any address and what it holds. Nothing in here can send or sign, a watched wallet is never the open one. */
export function WatchedWallets({ store, prices, pricesLoading, preferences, close }: { store: Store; prices: Prices; pricesLoading: boolean; preferences: Preferences; close: () => void }) {
  const [step, setStep] = useState<'list' | 'add' | 'detail' | 'remove'>('list')
  const [back, setBack] = useState(false)
  const [current, setCurrent] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [tries, setTries] = useState(0)
  const go = (next: typeof step, returning = false) => { setBack(returning); setError(''); setStep(next) }
  const { offline, hide, hideAddresses, currency } = preferences
  const { list, load } = store
  useEffect(() => { void load(list) }, [list, load])

  const wallet = list.find((entry) => entry.id === current)

  if (step === 'add') return <WatchForm list={list} hideAddresses={hideAddresses} close={close} leave={() => go('list', true)} add={async (entry) => { await store.add(entry); setCurrent(entry.id); go('detail') }} />

  if (step === 'remove' && wallet) {
    const remove = async () => {
      setBusy(true)
      try { await store.remove(wallet.id); go('list', true) } catch (problem) {
        setError(problem instanceof Error ? problem.message : '')
        setTries((count) => count + 1)
      } finally { setBusy(false) }
    }
    return <Dialog title={wallet.name} step="remove" close={close} busy={busy}>
      <div className="form"><span className="empty-icon"><Trash2 size={24} /></span>
        <p className="dialog-intro dialog-intro--center">{t('Stop watching {name}? Nothing changes for the wallet itself.', { name: wallet.name })}</p>
        <ErrorSlot error={error} attempt={tries} />
        <div className="two-actions"><button type="button" className="button primary" onClick={() => go('detail', true)} disabled={busy} autoFocus>{t('Cancel')}</button><button type="button" className="button secondary" onClick={() => void remove()} disabled={busy}>{t('Remove')}</button></div>
      </div>
    </Dialog>
  }

  if (step === 'detail' && wallet) return <WatchedDetail key={wallet.id} wallet={wallet} balance={store.balances[wallet.id]} loading={store.loading.has(wallet.id)} prices={prices} pricesLoading={pricesLoading} preferences={preferences}
    close={close} step={back} reload={() => void load([wallet], true)} remove={() => go('remove')} leave={() => go('list', true)} />

  const sorted = [...list].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
  return <Dialog title={t('Watched wallets')} step="list" back={back} close={close}>
    {sorted.length ? <ul className="wallet-list watch-list">
      {sorted.map((entry) => {
        const balance = store.balances[entry.id]
        const read = balance && !balance.unavailable ? worth(balance, prices, currency) : undefined
        const total = read?.total
        const [state, value]: [string, ReactNode] = hide ? ['hidden', <span className="dots">••••</span>]
          : !balance || read && repricing(balance, read.unpriced, preferences) ? [offline ? 'paused' : 'loading', !offline && <LoaderCircle size={16} className="spin" />]
          : [String(total), total !== undefined && formatFiat(total, currency)]
        return <li key={entry.id}><button type="button" className="wallet-pick" onClick={() => { setCurrent(entry.id); go('detail') }}>
          <Coin chain={networks[entry.network].chain} />
          <span className="contact-text"><strong>{entry.name}</strong><small>{balance?.unavailable ? t('RPC unavailable') : balance?.failed.length ? missing(balance) : hideAddresses ? <span className="address-hidden">{t('Hidden')}</span> : <span className="mono">{shortAddress(entry.address)}</span>}</small></span>
          <span className="row-value"><span key={state} className="text-fade">{value}</span></span>
        </button></li>
      })}
    </ul> : <div className="form contact-empty"><p className="dialog-intro">{t('Paste an address to see its balance. Still never needs its keys.')}</p></div>}
    {offline && sorted.length > 0 && <p className="field-note watch-paused">{t('Network requests are paused in Settings.')}</p>}
    <button type="button" className="button secondary wide" onClick={() => go('add')}><Plus size={17} /> {t('Watch a wallet')}</button>
  </Dialog>
}

function WatchedDetail({ wallet, balance, loading, prices, pricesLoading, preferences, step, close, reload, remove, leave }: {
  wallet: Watched; balance?: WatchedBalance; loading: boolean; prices: Prices; pricesLoading: boolean; preferences: Preferences; step: boolean
  close: () => void; reload: () => void; remove: () => void; leave: () => void
}) {
  const { offline, hide, hideAddresses, currency } = preferences
  const [revealed, setRevealed] = useState(false)
  const [toggled, setToggled] = useState(false)
  const [copied, setCopied] = useState<boolean>()
  const visible = !hideAddresses || revealed
  const toggle = () => { setToggled(true); setRevealed((value) => !value) }
  const own = networks[wallet.network]
  const read = balance && !balance.unavailable ? worth(balance, prices, currency) : undefined
  // Holds nothing: its network's coin at zero, so the list says so in numbers.
  const rows: Row[] = !read ? [] : read.rows.length ? read.rows : balance!.failed.includes(own.id) ? [] : [{ ...own, network: own.id, amount: 0n, value: 0 }]
  const note = (text: string) => <span className="watch-note">{text}</span>
  const [state, total]: [string, ReactNode] = hide ? ['hidden', <span className="redacted">••••••</span>]
    : !balance ? offline ? ['paused', note(t('Requests paused'))] : ['loading', <LoaderCircle size={22} className="spin" />]
    : !read ? ['failed', note(t('RPC unavailable'))]
    : read.total === undefined && pricesLoading || repricing(balance, read.unpriced, preferences) ? ['loading', <LoaderCircle size={22} className="spin" />]
    : read.total === undefined ? ['unpriced', note(t('Prices unavailable'))]
    : [String(read.total), formatFiat(read.total, currency)]
  const line = hide ? t('Balances hidden')
    : offline && balance ? t('Network requests paused')
    : read && balance!.failed.length ? missing(balance!)
    : read?.unpriced && read.total !== undefined && !repricing(balance!, read.unpriced, preferences) ? read.unpriced === 1 ? t('1 coin has no price') : t('{count} coins have no price', { count: read.unpriced })
    : t('Total balance')

  return <Dialog title={wallet.name} step="detail" back={step} close={close}>
    <div className="form form--flow">
      <div className="asset-detail">
        <strong><span key={state} className="text-fade">{total}</span></strong>
        <p key={line} className="text-fade">{line}</p>
      </div>
      <div>
        <div className="list-head"><h2 className="list-title">{t('Tokens')}</h2>
          <button type="button" className="round-button small refresh-button" onClick={reload} disabled={loading || offline} aria-label={t('Refresh')}><RefreshIcon size={16} spinning={loading} /></button>
        </div>
        <Slot open={rows.length > 0} className="watch-slot"><div className="group watch-assets">
          {rows.map((row) => {
            const quantity = `${displayTotal(row.amount, row.decimals)} ${row.symbol}`
            const value = row.value === undefined ? '' : formatFiat(row.value, currency)
            return <div key={row.id} className="row">
              {row.token ? <TokenIcon token={row.token} /> : <Coin chain={row.chain} />}
              <span className="row-text"><strong>{row.token ? row.symbol : row.name}</strong><small>{row.token ? networks[row.network].name : networks[row.network].label} · <span key={hide ? 'hidden' : quantity} className={hide ? 'dots' : 'text-fade'}>{hide ? '••••' : quantity}</span></small></span>
              <span className="row-value"><span key={hide ? 'hidden' : value} className={hide ? 'dots' : 'text-fade'}>{hide ? '••••' : value}</span></span>
            </div>
          })}
        </div></Slot>
      </div>
      <div className="field"><span>{t('Address')}</span><span className={hideAddresses ? 'address-input address-input--eye' : 'address-input'}>
        <span key={String(visible)} className={`address-text ${visible ? 'mono address-field' : 'address-field address-hidden'}${toggled ? ' text-fade' : ''}`}>{visible ? wallet.address : t('Hidden')}</span>
        {hideAddresses && <RevealButton shown={visible} toggle={toggle} />}
      </span></div>
      <button type="button" className="button secondary wide" onClick={async () => {
        try { await copyText(wallet.address); setCopied(true) } catch {
          // The message says to select the address, so it has to be on screen.
          if (!visible) toggle()
          setCopied(false)
        }
      }}><span key={String(!!copied)} className="label-swap">{copied ? <Check size={18} /> : <Copy size={18} />}{copied ? t('Address copied') : t('Copy address')}</span></button>
      <ErrorSlot error={copied === false ? t('Select and copy the address above.') : ''} />
      <button type="button" className="button text-button wide danger-text" onClick={remove}><Trash2 size={16} /> {t('Remove')}</button>
      <button type="button" className="button text-button wide" onClick={leave}><ArrowLeft size={16} /> {t('Back')}</button>
    </div>
  </Dialog>
}

const secret = 'That’s a recovery phrase or private key, not an address, so Still cleared the field. Paste the wallet’s address instead.'
const refusals: Record<Refusal, string> = {
  phrase: secret,
  key: secret,
  xpub: 'That’s an extended public key, which covers a whole wallet. Paste a single address instead.',
  monero: 'Monero hides balances, so an address alone can’t be watched.',
  shielded: 'Shielded Zcash addresses hide their balance. Only transparent ones, starting with t1 or t3, can be watched.',
}

/** Paste an address, see which network it's on, watch it. Recognized on this device: nothing is sent anywhere before it's added. */
function WatchForm({ list, add, leave, close, hideAddresses }: { list: Watched[]; add: (entry: Watched) => Promise<void>; leave: () => void; close: () => void; hideAddresses: boolean }) {
  const [value, setValue] = useState('')
  const [name, setName] = useState('')
  const [reading, setReading] = useState<Reading>()
  const [picked, setPicked] = useState<NetworkId>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [tries, setTries] = useState(0)
  // Only the answer for what's in the field now counts.
  const latest = useRef(0)
  useEffect(() => () => { latest.current++ }, [])

  const matches = reading?.matches ?? []
  // One network is taken as is. A private key can look just like some addresses, so those are never picked for the user.
  const choose = matches.length > 1 || (matches.length === 1 && !!reading?.keyLike)
  const watch = choose ? matches.find((entry) => entry.network === picked) : matches[0]
  const fail = (message: string) => { setError(message); setTries((count) => count + 1) }

  function change(text: string) {
    const run = ++latest.current
    setValue(text)
    setError('')
    setPicked(undefined)
    if (!text.trim()) { setReading(undefined); return }
    void readAddress(text).then((result) => {
      if (run !== latest.current) return
      setReading(result)
      if (!result.refused) return
      setError(refusals[result.refused])
      if (result.refused === 'phrase' || result.refused === 'key') setValue('')
    }, () => { if (run === latest.current) setReading(undefined) })
  }

  async function paste() {
    try { const text = await duringPrompt(() => navigator.clipboard.readText()); if (text) change(text.trim()) } catch { fail('Paste isn’t allowed here. Long-press the field and paste instead.') }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    // Still being read, or a network is left to pick: the button waits for those too.
    if (saving || !value.trim() || !reading || (choose && !watch)) return
    if (!watch) return fail(reading.refused ? refusals[reading.refused] : 'Still doesn’t recognize this address. Check that all of it was pasted.')
    const same = list.find((entry) => entry.network === watch.network && entry.address === watch.address)
    if (same) return fail(t('This address is already saved as {name}.', { name: same.name }))
    if (list.length >= maxWatched) return fail('You can add up to 100 wallets.')
    setSaving(true)
    try { await add({ ...watch, id: crypto.randomUUID(), name: normalizeContactName(name) || watchName(watch.network, list) }) } catch (problem) {
      fail(problem instanceof Error ? problem.message : 'This browser could not save your preferences.')
      setSaving(false)
    }
  }

  const row = (network: NetworkId) => <><Coin chain={networks[network].chain} /><span className="row-text"><strong>{networks[network].name}</strong>{network === 'ethereum-main' && <small>{t('Also Base, BNB Chain and the other EVM networks')}</small>}</span></>
  return <Dialog title={t('Watch a wallet')} step="add" close={close} busy={saving}>
    <form className="form form--flow" autoComplete="off" onSubmit={(event) => void save(event)}>
      <label className={error ? 'field field--wrong' : 'field'}>{t('Address')}
        <span className="input-row">
          {/* Longer than any address, so a pasted recovery phrase is seen as one instead of being cut. */}
          <input className={addressInputClass(hideAddresses, value)} name="watch-address" value={value} onChange={(event) => change(event.target.value)} aria-invalid={!!error} autoFocus autoCapitalize="none" autoComplete="off" autoCorrect="off" spellCheck={false} maxLength={400} data-1p-ignore data-lpignore="true" data-bwignore="true" data-form-type="other" />
          <button type="button" className="input-action" aria-label={t('Paste address')} onClick={() => void paste()}><ClipboardPaste size={18} /></button>
        </span>
      </label>
      <Slot open={matches.length > 0}><Glide><div key={matches.map((entry) => entry.network).join('|')} className="watch-result text-fade">
        {choose ? <>
          {matches.length > 1 && <p className="field-note">{t('This address fits more than one network. Pick the one it’s on.')}</p>}
          {reading?.keyLike && <p className="field-note">{t('A private key can look just like this, so make sure it’s an address before you pick.')}</p>}
          <div className="group" role="radiogroup" aria-label={t('Network')}>
            {matches.map(({ network }) => <button key={network} type="button" className="row" role="radio" aria-checked={picked === network} disabled={saving} onClick={() => { setPicked(network); setError('') }}>
              {row(network)}{picked === network && <span className="row-value hardware-read text-fade"><Check size={16} /></span>}
            </button>)}
          </div>
        </> : matches[0] && <>
          <div className="group"><div className="row">{row(matches[0].network)}<span className="row-value hardware-read"><Check size={16} /></span></div></div>
          {oneOfMany.has(networks[matches[0].network].chain) && <p className="field-note">{t('Only this address is watched, not the rest of the wallet it belongs to.')}</p>}
        </>}
      </div></Glide></Slot>
      <Slot open={!!watch}><label className="field">{t('Na\u2060me')}<input value={name} onChange={(event) => setName(event.target.value)} maxLength={24} name="watch-label" placeholder={watch && watchName(watch.network, list)} autoComplete="off" autoCorrect="off" spellCheck={false} data-1p-ignore data-lpignore="true" /></label></Slot>
      <ErrorSlot error={error} attempt={tries} />
      <button type="submit" className="button primary wide" disabled={saving || !value.trim() || (choose && !watch)}><span key={String(saving)} className="label-swap">{saving ? <LoaderCircle size={17} className="spin" /> : null}{t('Watch a wallet')}</span></button>
      <button type="button" className="button text-button wide" disabled={saving} onClick={leave}><ArrowLeft size={16} /> {t('Back')}</button>
    </form>
  </Dialog>
}
