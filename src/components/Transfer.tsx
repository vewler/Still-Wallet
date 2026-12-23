import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { ArrowLeft, ArrowRight, ArrowUp, Check, Copy, ExternalLink, LoaderCircle, QrCode, ShieldAlert, Shuffle } from 'lucide-react'
import { addressFor, crossNetworks, explorerUrl, formatAmount, holds, networks as mainnets, type Addresses, type Network, type NetworkId } from '../networks'
import type { Quote } from '../rpc'
import { wideSlippage, type ActivityItem, type Contact } from '../storage'
import { sendAll } from '../fees'
import { ContactAvatar, contactsFor, findContact, SaveContact, shortAddress, type EditContact } from './Contacts'
import { Coin, TokenIcon } from './Icons'
import { tokenById, tokens, unswappable, type Token } from '../tokens'
import { afterTap, Dialog, ErrorSlot, Glide, Notice, Slot } from './Dialog'
import { Picker } from './Picker'
import { priorityAssets, priorityNetworks } from '../assets'
import { dateLocale, t, useLanguage } from '../i18n'

/** Priority tokens as symbols (USDC), for the token list of one network. Its own coin always counts. */
const prioritySymbols = new Set(priorityAssets.flatMap((id) => tokenById(id)?.symbol ?? []))
import { copyText } from '../clipboard'
import { addressInputClass, MaskedAddress, RevealButton, useAddressesHidden } from './Address'
import { isDebugItem } from '../debug'
import { playSound } from '../sounds'
import { popup } from '../extension'
import { receiveWindow } from '../bitcoin'
import { hardwareNames, hardwareReachable, type Hardware, type HardwareCoin } from '../hw/hardware'

function NetworkField({ networks, selected, change }: { networks: Network[]; selected: Network; change: (network: Network) => void }) {
  return <div className="field"><span>{t('Network')}</span>
    <Picker label={t('Network')} value={selected.id} onChange={(id) => change(networks.find((network) => network.id === id)!)}
      search={t('Search networks')} empty={t('No networks found')} priority={priorityNetworks} more={t('Search to find more networks')}
      options={networks.map((network) => ({ value: network.id, label: network.name, sub: network.symbol, icon: <Coin chain={network.chain} /> }))} />
  </div>
}

function AssetField({ network, label, value, change }: { network: Network; label: string; value: string; change: (asset: string) => void }) {
  return <div className="field"><span>{t(label)}</span>
    <Picker label={t(label)} value={value} onChange={change} search={t('Search tokens')} empty={t('No tokens found')} more={t('Search to find more tokens')}
      priority={[network.id, ...tokens.filter((token) => token.network === network.id && prioritySymbols.has(token.symbol)).map((token) => token.id)]} options={[
      { value: network.id, label: network.symbol, sub: network.name, icon: <Coin chain={network.chain} /> },
      ...tokens.filter((token) => token.network === network.id).map((token) => ({ value: token.id, label: token.symbol, sub: token.name, icon: <TokenIcon token={token} /> })),
    ]} />
  </div>
}

/** Which of the quick amounts filled the field. Typing over it clears it. */
type Pick = 25 | 50 | 'max'

/** A part of a balance in base units, rounded down, as plain text. */
const part = (balance: bigint, percent: number, decimals: number) => formatAmount(balance * BigInt(percent) / 100n, decimals)

/**
 * Amount field with 25%, 50% and Max next to its label. 25% and 50% are of the balance shown in the wallet. Max of a token is its whole
 * balance (the fee is paid in the network's coin), Max of a network's own coin is worked out by `everything`, fee and reserve left over.
 */
function AmountField({ label, amount, setAmount, pick, setPick, decimals, balance, everything }: {
  label: string; amount: string; setAmount: (amount: string) => void; pick?: Pick; setPick: (pick?: Pick) => void
  decimals: number; balance?: bigint
  /** Max of a network's own coin. Missing for tokens. */
  everything?: (signal: AbortSignal) => Promise<string>
}) {
  const language = useLanguage()
  const [working, setWorking] = useState(false)
  const [error, setError] = useState<{ message: string; attempt: number }>()
  const percent = (value: number) => new Intl.NumberFormat(dateLocale(language), { style: 'percent' }).format(value / 100)
  // 25% and 50% follow the balance and the coin, Max of a token too. Max of a network's coin asks the network again.
  useEffect(() => {
    if (pick === undefined || (pick === 'max' && everything)) return
    if (balance === undefined) return
    setAmount(part(balance, pick === 'max' ? 100 : pick, decimals))
    setError(undefined)
  }, [pick, balance, decimals, everything, setAmount])
  useEffect(() => {
    if (pick !== 'max' || !everything) return
    const controller = new AbortController()
    setWorking(true)
    setError(undefined)
    const timer = window.setTimeout(() => {
      everything(controller.signal).then((value) => {
        if (controller.signal.aborted) return
        setAmount(value)
        setWorking(false)
      }, (problem: unknown) => {
        if (controller.signal.aborted) return
        setWorking(false)
        setPick(undefined)
        setError((current) => ({ message: problem instanceof Error && !('details' in problem) && problem.message.length < 180 ? problem.message : 'The RPC could not prepare this transfer. Check your balance and network settings.', attempt: (current?.attempt ?? 0) + 1 }))
      })
    }, 300)
    return () => { controller.abort(); window.clearTimeout(timer); setWorking(false) }
  }, [pick, everything, setAmount, setPick])
  const choose = (next: Pick) => {
    setError(undefined)
    if (next === pick) return
    setPick(next)
    // Max of a network's coin can't be known yet: the old number would look like the answer.
    if (next === 'max' && everything) setAmount('')
  }
  const none = balance === undefined || balance <= 0n
  return <div className="field">
    <span className="amount-head"><label key={label} htmlFor="transfer-amount" className="text-fade">{label}</label>
      <span className="amount-picks">
        {([25, 50] as const).map((value) => <button key={value} type="button" className={pick === value ? 'amount-pick amount-pick--on' : 'amount-pick'} disabled={none} onClick={() => choose(value)}>{percent(value)}</button>)}
        <button type="button" className={pick === 'max' ? 'amount-pick amount-pick--on' : 'amount-pick'} disabled={!everything && none} onClick={() => choose('max')}>
          <span key={String(working)} className="label-swap">{working ? <LoaderCircle size={14} className="spin" aria-label={t('Working out the most you can send…')} /> : t('Max')}</span>
        </button>
      </span>
    </span>
    <input id="transfer-amount" name="amount" inputMode="decimal" autoComplete="off" autoCorrect="off" placeholder={working ? '' : '0.00'} value={amount} onChange={(event) => { setPick(undefined); setError(undefined); setAmount(event.target.value) }} maxLength={36} required />
    <ErrorSlot error={error?.message ?? ''} attempt={error?.attempt} />
  </div>
}

/** Which app on a hardware wallet shows the address for this network. None where it has no address there. */
function shownCoin(network: Network, hardware?: Hardware): HardwareCoin | undefined {
  if (!hardware) return undefined
  if (network.chain === 'bitcoin') return hardware.bitcoin ? 'bitcoin' : undefined
  if (network.chain === 'solana') return hardware.solana ? 'solana' : undefined
  return network.chainId !== undefined && hardware.ethereum ? 'ethereum' : undefined
}

export function Receive({ initial, initialAsset, networks, addresses, bitcoin, hideAddresses = false, hardware, close }: { initial?: Network; initialAsset?: string; networks: Network[]; addresses: Addresses
  /** Bitcoin's address in use, one that was never paid. A hardware wallet has none of this and keeps its one address. */
  bitcoin?: { address: string; next: () => string | undefined; check: () => Promise<void> }
  hideAddresses?: boolean; hardware?: Hardware; close: () => void }) {
  const [selected, setSelected] = useState(initial ?? networks[0])
  const [asset, setAsset] = useState(initialAsset ?? selected.id)
  const [qr, setQr] = useState<{ address: string; image: string }>()
  const rotating = selected.chain === 'bitcoin' ? bitcoin : undefined
  const address = rotating?.address ?? addressFor(selected, addresses)
  // Bitcoin's address can change while the sheet is open: after a tap on New address, or when the check finds it was paid. It fades either way.
  const [first] = useState(bitcoin?.address)
  const [moved, setMoved] = useState(false)
  if (!moved && bitcoin && bitcoin.address !== first) setMoved(true)
  /** New address had no unshown one left, so this one was here before. */
  const [round, setRound] = useState<string>()
  const again = !!rotating && round === address
  const [wentRound, setWentRound] = useState(false)
  function newAddress() {
    const before = rotating?.next()
    setRound(before)
    if (before) setWentRound(true)
    setCopyResult(undefined)
  }
  useEffect(() => { void rotating?.check() }, [!!rotating]) // eslint-disable-line react-hooks/exhaustive-deps
  const [copyResult, setCopyResult] = useState<{ address: string; copied: boolean }>()
  const result = copyResult?.address === address ? copyResult : undefined
  // Hide addresses: each network's address stays dots until its eye is tapped, for as long as the sheet is open.
  const [revealed, setRevealed] = useState<Set<NetworkId>>(() => new Set())
  const [toggled, setToggled] = useState(false)
  // After a network switch the address, its label and note fade in fresh instead of swapping in place.
  const [switched, setSwitched] = useState(false)
  const fresh = switched ? 'text-fade' : undefined
  const visible = !hideAddresses || revealed.has(selected.id)
  const toggleShown = () => {
    setToggled(true)
    setRevealed((current) => {
      const next = new Set(current)
      if (!next.delete(selected.id)) next.add(selected.id)
      return next
    })
  }

  // Hardware wallet: the device shows the same address on its own screen, to compare with this one. Not in the extension's small window, which closes when the browser's device list opens.
  const coin = hardware && !popup && hardwareReachable(hardware.kind) ? shownCoin(selected, hardware) : undefined
  const device = hardware && hardwareNames[hardware.kind]
  const [shown, setShown] = useState<{ network: NetworkId; done: boolean }>()
  const showing = shown?.network === selected.id ? shown : undefined
  const [showError, setShowError] = useState<{ network: NetworkId; message: string; attempt: number }>()
  async function showOnDevice() {
    if (!hardware || !coin || (showing && !showing.done)) return
    // Compared by eye, so it has to be on screen here too.
    if (!visible) toggleShown()
    const network = selected.id
    setShowError(undefined)
    setShown({ network, done: false })
    try {
      await (await import('../hw/signer')).showOnDevice(hardware, coin)
      setShown((current) => current?.network === network ? { network, done: true } : current)
    } catch (problem) {
      setShown((current) => current?.network === network ? undefined : current)
      setShowError((current) => ({ network, message: problem instanceof Error && problem.message.length < 180 ? problem.message : 'Still could not read the device. Try again.', attempt: (current?.attempt ?? 0) + 1 }))
    }
  }

  useEffect(() => {
    let current = true
    void import('qrcode').then(({ toDataURL }) => toDataURL(address, { width: 232, margin: 3, errorCorrectionLevel: 'M' }))
      .then((image) => { if (current) setQr({ address, image }) })
      .catch(() => { if (current) setQr({ address, image: '' }) })
    return () => { current = false }
  }, [address])

  return <Dialog title={t('Receive')} close={close}>
    <div className="form form--flow">
      <NetworkField networks={networks} selected={selected} change={(network) => { setSelected(network); setAsset(network.id); setSwitched(true) }} />
      <Slot open={tokens.some((token) => token.network === selected.id)}><AssetField label="Asset" network={selected} value={asset} change={(id) => { setAsset(id); setSwitched(true) }} /></Slot>
      <div className={visible ? 'qr-wrap' : 'qr-wrap qr-wrap--hidden'}>{qr?.address === address && qr.image ? <img key={address} src={qr.image} alt={visible ? t('QR code for your {network} address', { network: selected.name }) : ''} width="196" height="196" />
        // The old network's code blurs at once (never scannable for the wrong network) and fades out while the new one is drawn.
        : <>{qr?.image && <img key={qr.address} className="qr-old" src={qr.image} alt="" width="196" height="196" />}<span>{qr?.address === address ? t('QR code unavailable') : t('Preparing QR code…')}</span></>}</div>
      <div className="field"><span key={selected.id} className={fresh ? 'address-head text-fade' : 'address-head'}><span>{t('Your {network} address', { network: selected.name })}</span>{rotating && <button type="button" className="address-new" onClick={newAddress}>{t('New address')}</button>}</span><span className={hideAddresses ? 'address-input address-input--eye' : 'address-input'}>
        {/* A block, not a one line field: long addresses wrap so the whole thing can be read and compared. */}
        <span key={visible ? address : `hidden-${address}`} className={`address-text ${visible ? 'mono address-field' : 'address-field address-hidden'}${toggled || switched || moved ? ' text-fade' : ''}`}>{visible ? address : t('Hidden')}</span>
        {hideAddresses && <RevealButton shown={visible} toggle={toggleShown} />}
      </span></div>
      <Glide><p key={`${selected.id}-${asset}-${again}`} className={switched || wentRound ? 'field-note text-fade' : 'field-note'}>{rotating ? again ? t('You have {count} unpaid addresses, so this one was shown before. A new one comes when one of them is paid.', { count: String(receiveWindow) }) : t('Send BTC on the Bitcoin network to this address. You get a new one after each payment. Old ones still work.') : selected.chain === 'xrp' ? t('Use the XRP Ledger. This wallet receives XRP without a destination tag. A new address needs the ledger’s current account reserve to activate.') : selected.chain === 'bitcoin' ? t('Send BTC on the Bitcoin network to this native SegWit (bc1) address.') : selected.chain === 'litecoin' ? t('Send LTC on the Litecoin network to this native SegWit (ltc1) address.') : selected.chain === 'dogecoin' ? t('Send DOGE on the Dogecoin network to this address.') : selected.chain === 'bitcoincash' ? t('Send BCH on the Bitcoin Cash network to this CashAddr address.') : selected.chain === 'dash' ? t('Send DASH on the Dash network to this address.') : selected.chain === 'zcash' ? t('Send ZEC to this transparent (t1) address. Shielded wallets can send here too, the coins arrive unshielded.') : selected.chain === 'kaspa' ? t('Send KAS on the Kaspa network to this address.') : selected.chain === 'tron' ? t('Use the Tron network (TRC-20 for tokens) to receive {symbol}. Sending tokens from Still needs some TRX for fees.', { symbol: tokenById(asset)?.symbol ?? 'TRX' }) : selected.chain === 'monero' ? t('Send XMR on the Monero network. Your view key scans new blocks on this device, incoming XMR shows after a refresh and unlocks after 10 blocks, about 20 minutes.') : t('Use {network} to receive {symbol}.', { network: `${selected.name} ${selected.label}`, symbol: tokenById(asset)?.symbol ?? selected.symbol })}</p></Glide>
      <button className="button primary wide" onClick={async () => {
        try {
          await copyText(address)
          setCopyResult({ address, copied: true })
        } catch {
          // The message says to select the address, so it has to be on screen.
          if (!visible) toggleShown()
          setCopyResult({ address, copied: false })
        }
      }}><span key={String(!!result?.copied)} className="label-swap">{result?.copied ? <Check size={18} /> : <Copy size={18} />}{result?.copied ? t('Address copied') : t('Copy address')}</span></button>
      <ErrorSlot error={result && !result.copied ? t('Select and copy the address above.') : ''} />
      {coin && device && <button type="button" className="button text-button wide" disabled={!!showing && !showing.done} onClick={() => void showOnDevice()}>
        <span key={showing ? String(showing.done) : 'idle'} className="label-swap">{showing ? showing.done ? <><Check size={16} />{t('Same address on your {device}', { device })}</> : <><LoaderCircle size={16} className="spin" />{t('Compare it on your {device}…', { device })}</> : t('Show on {device}', { device })}</span>
      </button>}
      {coin && <ErrorSlot error={showError?.network === selected.id ? showError.message : ''} attempt={showError?.attempt} />}
    </div>
  </Dialog>
}

type TransactionActions = { close: () => void; submit: (review: Quote) => Promise<ActivityItem>; finished: () => void
  /** Set for a hardware wallet: the device that has to confirm, like "Ledger". */
  device?: string }
/** Send only: saved contacts to pick from, and save after sending. */
type Book = { contacts: Contact[]; editContact: EditContact }

export function Send({ initial, initialAsset, networks, quote, estimate, balanceOf, contacts, editContact, ...actions }: TransactionActions & Book & {
  initial?: Network; initialAsset?: string; networks: Network[]
  quote: (network: Network, to: string, amount: string, signal: AbortSignal, asset?: string, tag?: string) => Promise<Quote>
  /** Max of a network's own coin, to this recipient (or worked out against the wallet itself while there's none). */
  estimate: (network: Network, signal: AbortSignal, to?: string, tag?: string) => Promise<{ value: string }>
  /** The balance the wallet shows for a coin or token, in base units. */
  balanceOf: (asset: string) => bigint | undefined
}) {
  const [selected, setSelected] = useState(initial ?? networks[0])
  const [asset, setAsset] = useState(initialAsset ?? selected.id)
  const [recipient, setRecipient] = useState('')
  const hideAddresses = useAddressesHidden()
  const [amount, setAmount] = useState('')
  const [pick, setPick] = useState<Pick>()
  const [tag, setTag] = useState('')
  const token = tokenById(asset)
  const saved = contactsFor(contacts, selected).sort((a, b) => a.name.localeCompare(b.name))
  const picked = findContact(contacts, selected, recipient)
  // Max follows the recipient: a new address can cost more (activation, rent). Until there's a valid one it's worked out without.
  const [target, setTarget] = useState('')
  useEffect(() => {
    let current = true
    const to = recipient.trim()
    if (!to) { setTarget(''); return }
    void import('../recipient').then(({ checkRecipient }) => checkRecipient(selected, to)).then(() => { if (current) setTarget(to) }, () => { if (current) setTarget('') })
    return () => { current = false }
  }, [recipient, selected])
  const everything = useMemo(() => token ? undefined : (signal: AbortSignal) => estimate(selected, signal, target || undefined, tag).then((result) => result.value),
    [token, selected, target, tag])
  return <TransactionDialog {...actions} title="Send" prepare={(signal) => quote(selected, recipient, pick === 'max' && !token ? sendAll : amount, signal, token?.id, tag)}
    contactName={(to) => findContact(contacts, selected, to)?.name}
    after={(item) => !item.kind && item.status === 'submitted' ? <SaveContact network={selected} address={recipient} contacts={contacts} edit={editContact} /> : null}>
    <NetworkField networks={networks} selected={selected} change={(network) => { setSelected(network); setAsset(network.id); setTag('') }} />
    <Slot open={tokens.some((item) => item.network === selected.id)}><AssetField label="Asset" network={selected} value={asset} change={setAsset} /></Slot>
    <Slot open={saved.length > 0}><div className="field"><span>{t('Contact')}</span>
      <Picker label={t('Contact')} value={picked?.id ?? ''} onChange={(id) => { const contact = saved.find((item) => item.id === id); setRecipient(contact?.address ?? '') }} options={[
        { value: '', label: t('New address'), sub: t('Type or paste it below') },
        ...saved.map((contact) => ({ value: contact.id, label: contact.name, sub: `${hideAddresses ? t('Hidden') : shortAddress(contact.address)} · ${mainnets[contact.network].name}`, icon: <ContactAvatar contact={contact} /> })),
      ]} />
    </div></Slot>
    <label className="field">{token && selected.chain === 'solana' ? t('Recipient wallet address') : t('Recipient address')}<input className={addressInputClass(hideAddresses, recipient)} name="recipient" placeholder={selected.addressHint ?? (selected.chain === 'bitcoin' ? t('{network} address', { network: 'Bitcoin' }) : selected.chain === 'litecoin' ? t('{network} address', { network: 'Litecoin' }) : selected.chain === 'dogecoin' ? t('{network} address', { network: 'Dogecoin' }) + ' (D…)' : selected.chain === 'tron' ? t('{network} address', { network: 'Tron' }) + ' (T…)' : selected.chain === 'xrp' ? t('{network} address', { network: 'XRP' }) : selected.chain === 'monero' ? t('{network} address', { network: 'Monero' }) + ' (4…, 8…)' : selected.chain === 'solana' ? t('{network} address', { network: 'Solana' }) : selected.chain === 'sui' ? t('{network} address', { network: 'Sui' }) + ' (0x…)' : selected.chain === 'aptos' ? t('{network} address', { network: 'Aptos' }) + ' (0x…)' : '0x…')} value={recipient} onChange={(event) => setRecipient(event.target.value)} autoCapitalize="none" autoComplete="off" autoCorrect="off" spellCheck={false} maxLength={160} required /></label>
    <Slot open={selected.chain === 'xrp'}><label className="field">{t('Destination tag (if required)')}<input name="tag" inputMode="numeric" autoComplete="off" value={tag} onChange={(event) => setTag(event.target.value)} maxLength={10} /></label></Slot>
    <Slot open={Boolean(selected.memo)}><label className="field">{t('Memo (if required)')}<input name="memo" autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} value={tag} onChange={(event) => setTag(event.target.value)} maxLength={selected.chain === 'stellar' ? 28 : selected.chain === 'stacks' ? 34 : 200} /></label></Slot>
    <AmountField label={t('Amount in {symbol}', { symbol: token?.symbol ?? selected.symbol })} amount={amount} setAmount={setAmount} pick={pick} setPick={setPick}
      decimals={token?.decimals ?? selected.decimals} balance={balanceOf(asset)} everything={everything} />
  </TransactionDialog>
}

// Monero swaps go through Exolix, the rest through NEAR Intents (or Uniswap on one network).
const everySwapAsset = [...crossNetworks, 'monero-main' as NetworkId].flatMap((id) => [id as string, ...tokens.filter((token) => token.network === id && !unswappable.has(token.id)).map((token) => token.id)])
/** What the open wallet can swap. A hardware wallet only has the networks its device was read for. */
export const swapAssets = () => everySwapAsset.filter((id) => holds((tokenById(id)?.network ?? id) as NetworkId))

function SwapAssetField({ label, value, change }: { label: string; value: string; change: (asset: string) => void }) {
  return <div className="field"><span>{t(label)}</span>
    <Picker label={t(label)} value={value} onChange={change} search={t('Search tokens')} empty={t('No tokens found')} priority={priorityAssets} more={t('Search to find more tokens')} options={swapAssets().map((id) => {
      const token = tokenById(id)
      const network = mainnets[(token?.network ?? id) as NetworkId]
      return { value: id, label: token?.symbol ?? network.symbol, sub: token ? `${token.name} · ${network.name}` : network.name, icon: token ? <TokenIcon token={token} /> : <Coin chain={network.chain} /> }
    })} />
  </div>
}

/** Up/down arrows that each spin half a turn forward per switch, so up and down trade sides. */
function SwitchArrows({ turns }: { turns: number }) {
  const spin = { transform: `rotate(${turns * 180}deg)` }
  return <svg width={17} height={17} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <g className="swap-arrow" style={spin}><path d="m3 8 4-4 4 4" /><path d="M7 4v16" /></g>
    <g className="swap-arrow" style={spin}><path d="m21 16-4 4-4-4" /><path d="M17 20V4" /></g>
  </svg>
}

/** Switch the two coins: both boxes slide past each other into their new place while the arrows turn. */
function flipSwap(button: HTMLButtonElement, swap: () => void) {
  const pay = button.previousElementSibling?.querySelector<HTMLElement>('.picker-button')
  const receive = button.nextElementSibling?.querySelector<HTMLElement>('.picker-button')
  if (!pay || !receive) return swap()
  const distance = receive.getBoundingClientRect().top - pay.getBoundingClientRect().top
  flushSync(swap)
  const timing = { duration: 420, easing: 'cubic-bezier(.2, .8, .2, 1)' }
  const slide = (box: HTMLElement, from: number) => box.animate([
    { transform: `translateY(${from}px)`, opacity: 1 },
    { transform: `translateY(${from / 2}px) scale(.96)`, opacity: .55, offset: .5 },
    { transform: 'none', opacity: 1 },
  ], timing)
  slide(pay, distance)
  slide(receive, -distance)
  // Halfway through the spin the arrows stretch out wide to both sides, then spring back.
  button.querySelector('svg')?.animate([
    { transform: 'none' },
    { transform: 'scale(1.7, .75)', offset: .5 },
    { transform: 'scale(.94, 1.06)', offset: .8 },
    { transform: 'none' },
  ], timing)
}

export function Swap({ quote, everything: swapAll, balanceOf, from, customSlippage, ...actions }: TransactionActions & {
  /** Custom slippage from Settings, in basis points. Adds a Custom option when set. */
  customSlippage?: number
  quote: (sell: string, buy: string, amount: string, signal: AbortSignal, slippage: number) => Promise<Quote>
  /** Max when paying with a network's own coin. */
  everything: (sell: string, buy: string, signal: AbortSignal, slippage: number) => Promise<{ amount: string }>
  /** The balance the wallet shows for a coin or token, in base units. */
  balanceOf: (asset: string) => bigint | undefined
  /** From a coin sheet: preselect that coin if it can be swapped. */
  from?: { network: NetworkId; asset: string }
}) {
  const [sell, setSell] = useState<string>(() => {
    const list = swapAssets()
    return from && list.includes(from.asset) ? from.asset : list.includes('ethereum-main') ? 'ethereum-main' : list[0]
  })
  const [buy, setBuy] = useState(() => {
    const network = tokenById(sell)?.network ?? sell
    const list = swapAssets()
    const pick = tokenById(sell)?.symbol === 'USDC' ? network : tokenById(`${network}:USDC`) ? `${network}:USDC` : 'ethereum-main:USDC'
    return list.includes(pick) ? pick : list.find((id) => id !== sell) ?? pick
  })
  const [amount, setAmount] = useState('')
  const [pick, setPick] = useState<Pick>()
  const [slippage, setSlippage] = useState(0)
  const [turns, setTurns] = useState(0)
  const selling = tokenById(sell)
  // Uniswap's own fee depends on the pair, so Max asks again when the coin to receive changes (only there).
  const sameNetwork = (tokenById(sell)?.network ?? sell) === (tokenById(buy)?.network ?? buy)
  const everything = useMemo(() => selling ? undefined : (signal: AbortSignal) => swapAll(sell, buy, signal, 0).then((result) => result.amount),
    [selling, sell, sameNetwork ? buy : ''])
  const sellNetwork = tokenById(sell)?.network ?? sell
  const buyNetwork = tokenById(buy)?.network ?? buy
  const uniswap = sellNetwork === buyNetwork && (sellNetwork === 'ethereum-main' || sellNetwork === 'base-main')
  // Monero swaps: the exchange sets the rate, so there's no slippage to pick.
  const monero = sell === 'monero-main' || buy === 'monero-main'
  return <TransactionDialog {...actions} title="Swap" prepare={(signal) => quote(sell, buy, pick === 'max' && !selling ? sendAll : amount, signal, slippage === -1 ? customSlippage ?? 0 : slippage)}
    after={(item) => item.swap?.trade ? <SwapId id={item.swap.trade} /> : null}>
    <SwapAssetField label="You pay" value={sell} change={(next) => { if (next === buy) setBuy(sell); setSell(next) }} />
    <button type="button" className="swap-flip" aria-label={t('Switch coins')} title={t('Switch coins')} onClick={(event) => flipSwap(event.currentTarget, () => { setSell(buy); setBuy(sell); setTurns((turn) => turn + 1) })}><SwitchArrows turns={turns} /></button>
    <SwapAssetField label="You receive" value={buy} change={(next) => { if (next === sell) setSell(buy); setBuy(next) }} />
    <AmountField label={t('Amount in {symbol}', { symbol: selling?.symbol ?? mainnets[sell as NetworkId].symbol })} amount={amount} setAmount={setAmount} pick={pick} setPick={setPick}
      decimals={selling?.decimals ?? mainnets[sell as NetworkId].decimals} balance={balanceOf(sell)} everything={everything} />
    <Slot open={!monero}><div className="field"><span>{t('Max slippage')}</span>
      <Picker label={t('Max slippage')} value={slippage} onChange={setSlippage} options={[...[0, 50, 100, 200, 300].map((value) => ({ value, label: value ? `${value / 100}%` : t('Auto'), sub: !value ? t('Picked for each swap') : value < 100 ? t('May fail when prices move') : value > 100 ? t('Fills more often, can cost more') : t('Standard') })),
        ...(customSlippage ? [{ value: -1, label: `${t('Custom')} ${customSlippage / 100}%`, sub: t('Set in Settings') }] : [])]} />
    </div></Slot>
    <Glide><p key={monero ? 'xmr' : String(uniswap)} className="field-note">{monero ? t('Exolix handles Monero swaps. It may pause your swap and ask you to verify your identity or show where your funds came from.') : uniswap ? t('Swaps on the same network use Uniswap v2. Liquidity varies by pair and amount.') : t('Swaps between networks use NEAR Intents. It screens every swap, keeps your wallet addresses and may delay or block a swap it flags.')}</p></Glide>
  </TransactionDialog>
}

/** Swaps with Monero: Exolix's ID for the swap. Its support asks for it when a swap is held or fails. */
function SwapId({ id }: { id: string }) {
  const [copied, setCopied] = useState<boolean>()
  return <>
    <p className="field-note">{t('{service} swap ID: {id}. Keep it in case the swap gets stuck, support asks for it. Activity shows it too.', { id, service: 'Exolix' })}</p>
    <button className="button secondary wide" onClick={() => void copyText(id).then(() => setCopied(true), () => setCopied(false))}>
      <span key={String(!!copied)} className="label-swap">{copied ? <Check size={18} /> : <Copy size={18} />}{copied ? t('Swap ID copied') : t('Copy swap ID')}</span>
    </button>
  </>
}

function TransactionDialog({ title, close, prepare, submit, finished, device, contactName, after, children }: TransactionActions & {
  title: 'Send' | 'Swap'; prepare: (signal: AbortSignal) => Promise<Quote>; children: ReactNode
  contactName?: (address: string) => string | undefined; after?: (item: ActivityItem) => ReactNode
}) {
  const [review, setReview] = useState<Quote>()
  const [item, setItem] = useState<ActivityItem>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // A rate far below the market price takes a second tap.
  const [sure, setSure] = useState(false)
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])
  useEffect(() => setSure(false), [review])
  // So does a fee that's out of proportion, a floor far under the estimate (wide slippage, or a service that set it low), and a rate between networks that can't be checked.
  const lowFloor = !!review?.receive && ((review.receive.slippage ?? 0) >= wideSlippage || 1 - Number(review.receive.minimum) / Number(review.receive.amount) >= wideSlippage / 10_000 + .001)
  const offMarket = (review?.receive?.market ?? 0) >= .1 || !!review?.highFee || !!review?.bigFee || lowFloor || (!!review?.via && !!review.receive?.unchecked) || !!review?.simulation?.failed

  async function reviewTransfer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    try {
      const transfer = await prepare(controller.signal)
      if (!controller.signal.aborted) { setError(''); setReview(transfer) }
    } catch (problem) {
      if (!controller.signal.aborted) {
        const message = problem instanceof Error && !('details' in problem) && problem.message.length < 180 ? problem.message : 'The RPC could not prepare this transfer. Check your balance and network settings.'
        setError(message)
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  function edit() {
    request.current?.abort()
    setReview(undefined)
    setError('')
  }

  async function confirm() {
    if (!review || busy) return
    if (offMarket && !sure) { setSure(true); return }
    setBusy(true)
    try {
      const sent = await submit(review)
      setItem(sent)
      if (sent.status === 'submitted' && sent.kind !== 'approval') void playSound(sent.kind === 'swap' ? 'swap' : 'send')
    } catch (problem) {
      void playSound('failed')
      setError(problem instanceof Error && !('details' in problem) && problem.message.length < 180 ? problem.message : 'Still could not sign this transaction. Refresh the quote and try again.')
    } finally { setBusy(false) }
  }

  if (item) return <Dialog title={item.status === 'submitted' ? t('Transaction submitted') : t('Submission unverified')} close={close} exitFade>
    <div className="form">
      <span className="empty-icon done-icon">{item.status === 'submitted' ? <Check size={25} /> : <ShieldAlert size={25} />}</span>
      <p className="dialog-intro">{item.status === 'submitted' ? item.kind === 'approval' ? t('Wait for confirmation, then review the swap again.') : t('The RPC accepted the transaction. Check Activity for confirmation.') : t('Submission is unverified. Check Activity before trying again.')}</p>
      {/* Debug mode transfers never happened: same link, it just doesn't open. */}
      <a className="text-link" href={explorerUrl(mainnets[item.network], 'tx', item.hash)} target="_blank" rel="noreferrer" onClick={(event) => { if (isDebugItem(item)) event.preventDefault() }}>{t('Open transaction in explorer')} <ExternalLink size={15} /></a>
      {after?.(item)}
      {item.kind === 'approval' && <button className="button secondary wide" onClick={() => { setItem(undefined); edit() }}>{t('Return to swap')}</button>}
      <button className="button primary wide" onClick={finished}>{t('View activity')} <ArrowRight size={17} /></button>
    </div>
  </Dialog>

  const approval = review?.kind === 'approval'
  const swapping = review?.kind === 'swap'
  const symbol = review && (tokenById(review.asset ?? '')?.symbol ?? review.network.symbol)
  // Same-network swaps: what actually came back in the test run.
  const tested = swapping && !review?.via && review?.simulation && !review.simulation.failed ? review.simulation.changes.find((change) => !change.out) : undefined
  return <Dialog title={review ? approval ? t('Review token permission') : swapping ? t('Review swap') : t('Review transaction') : t(title)} close={close} busy={busy} exitFade={false}>
    {review ? <div className="form">
      <dl className="review-list">
        <div><dt>{t('Network')}</dt><dd>{review.network.name} · {review.network.label}</dd></div>
        <div><dt>{review.via ? t(review.via) : approval || swapping ? t('Uniswap v2 router') : t('Recipient')}</dt><dd className="mono">{!approval && !swapping && contactName?.(review.to) && <strong className="review-contact">{contactName(review.to)}</strong>}<MaskedAddress value={review.to} /></dd></div>
        {review.destinationTag !== undefined && <div><dt>{t('Destination tag')}</dt><dd>{review.destinationTag}</dd></div>}
        <div><dt>{approval ? t('Spending limit') : swapping ? t('You pay') : t('Amount')}</dt><dd>{review.value} {symbol}</dd></div>
        {review.receive && <>
          <div><dt>{t('Estimated receive')}</dt><dd>{review.receive.amount} {review.receive.symbol}{review.receive.network ? ` · ${review.receive.network}` : ''}</dd></div>
          {review.receive.exchange ? <>
            <div><dt>{t('Exchange')}</dt><dd>{review.receive.exchange}</dd></div>
            <div><dt>{t('Rate')}</dt><dd>{review.receive.floating ? t('Floats until your coins arrive') : t('Fixed')}</dd></div>
          </> : <div><dt>{t('Minimum receive ({slippage} slippage)', { slippage: `${review.receive.auto ? t('Auto') + ' ' : ''}${(review.receive.slippage ?? 100) / 100}%` })}</dt><dd>{review.receive.minimum} {review.receive.symbol}</dd></div>}
          {tested && <div><dt>{t('Test run receive')}</dt><dd>{tested.text}</dd></div>}
        </>}
        <div><dt>{t('Network fee estimate')}</dt><dd>{review.fee} {review.network.symbol}</dd></div>
        {review.rent && <div><dt>{t('Recipient token account rent')}</dt><dd>{review.rent} SOL</dd></div>}
        {review.eta !== undefined && <div><dt>{t('Arrives in about')}</dt><dd>{review.eta < 90 ? t('1 minute') : t('{count} minutes', { count: Math.round(review.eta / 60) })}</dd></div>}
      </dl>
      <Notice>{approval ? review.value === '0' ? t('This clears the router’s current allowance. Confirm it before granting a new one.') : t('This lets Uniswap spend the amount shown. The swap requires a separate confirmation.') : swapping ? review.receive?.exchange ? t('Your coins go to a one-time deposit address at the exchange and the swapped coins come to this wallet. If the swap can’t go through, the exchange refunds to this wallet.') : review.via ? t('Your coins go to a one-time deposit address and the swapped coins come back to this wallet. If the swap can’t fill at the minimum, it refunds to this wallet.') : t('The swap returns assets to this wallet. If the price falls below the minimum or the quote expires on-chain, the swap can fail and still cost gas.') : t('This is a mainnet transfer. Check the full address and network. Broadcast transfers cannot be recalled.')}</Notice>
      {(review.receive?.market ?? 0) >= .03 ? <Notice error>{t('This rate is about {percent}% worse than the market price. Check the amount and coins before you swap.', { percent: Math.round(review.receive!.market! * 100) })}</Notice>
        : review.receive?.unchecked && <Notice>{t('Still can’t check this rate against the market price.')}</Notice>}
      {lowFloor && <Notice error>{t('The minimum is {percent}% below the estimate. If the price moves or a bot steps in, the minimum is what you get.', { percent: Math.round((1 - Number(review.receive!.minimum) / Number(review.receive!.amount)) * 100) })}</Notice>}
      {review.simulation?.failed && <Notice error>{t('A test run of this transaction failed. It will probably fail on chain too.')}</Notice>}
      {review.highFee ? <Notice error>{t('The network fee is as big as the amount or bigger. Check it before you send.')}</Notice>
        : review.bigFee && <Notice error>{t('The network fee is unusually high. Check it before you send.')}</Notice>}
      {(review.receive?.impact ?? 0) >= .03 && <Notice error>{t('Big price hit: you get about {percent}% less than the current price. Try a smaller amount.', { percent: Math.round(review.receive!.impact! * 100) })}</Notice>}
      <ErrorSlot error={error} />
      <button className="button primary wide" onClick={() => void confirm()} disabled={busy}>{busy ? device ? t('Confirm on your {device}…', { device }) : t('Submitting transaction…') : approval ? review.value === '0' ? t('Clear allowance') : t('Approve spending') : swapping ? offMarket && sure ? t('Tap again to swap') : t('Sign and swap') : offMarket && sure ? t('Tap again to send') : t('Sign and send')}</button>
      <button className="button text-button wide" onClick={edit} disabled={busy}><ArrowLeft size={16} /> {title === 'Swap' ? t('Edit swap') : t('Edit transfer')}</button>
    </div> : <form className="form" onSubmit={reviewTransfer}>
      <fieldset className={title === 'Send' ? 'form form--flow' : 'form'} disabled={busy}>{children}</fieldset>
      <ErrorSlot error={error} />
      <button className="button primary wide" type="submit" disabled={busy}>{busy ? t('Getting quote…') : title === 'Swap' ? t('Review swap') : t('Review transaction')} <ArrowRight size={17} /></button>
    </form>}
  </Dialog>
}

export function AssetDetails({ network, token, amount, noWallet, close, send, receive, swap }: {
  network: Network; token?: Token; amount?: string; noWallet: boolean; close: () => void; send: (id: NetworkId) => void; receive: (id: NetworkId) => void; swap: () => void
}) {
  // Coins that can't be swapped (Monero, HyperEVM, TON and others) get a dimmed Swap tile, instead of a Swap sheet for some other coin.
  const list = swapAssets()
  const swappable = list.length > 1 && list.includes(token && !token.user ? token.id : network.id)
  return <Dialog title={token ? t('{symbol} on {network}', { symbol: token.symbol, network: network.name }) : network.name} close={close} className="dialog--asset">
    <div className="asset-detail">
      {token ? <TokenIcon token={token} /> : <Coin chain={network.chain} />}
      <strong>{amount ?? `0 ${token?.symbol ?? network.symbol}`}</strong>
      <p>{token ? `${token.name} · ${network.name} ${network.label}` : `${network.name} ${network.label} · ${t('native {symbol}', { symbol: network.symbol })}`}</p>
    </div>
    <div className="actions actions--sheet">
      <button className="action" onClick={() => afterTap(() => receive(network.id))}><span><QrCode size={22} /></span>{t('Receive')}</button>
      <button className="action" onClick={() => afterTap(() => send(network.id))}><span><ArrowUp size={22} /></span>{t('Send')}</button>
      <button className="action" onClick={() => afterTap(swap)} disabled={!swappable}><span><Shuffle size={22} /></span>{t('Swap')}</button>
    </div>
    <p className="field-note center">{noWallet ? t('Set up a wallet to send and receive on this network.') : t('Only use {network} addresses with this asset.', { network: `${network.name} ${network.label}` })}</p>
  </Dialog>
}
