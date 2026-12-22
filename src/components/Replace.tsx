import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeft, ChevronRight, ExternalLink, LoaderCircle } from 'lucide-react'
import { explorerUrl, networks } from '../networks'
import type { Prices } from '../rpc'
import type { Blocked, Options, Replacement } from '../replace'
import type { ActivityItem } from '../storage'
import { isDebugItem } from '../debug'
import { cancelSent, isOpen, isWaiting, lostCancel, sentTries, shownHash } from '../pending'
import { t } from '../i18n'
import { ActivityLine } from './ActivityLine'
import { Dialog, ErrorSlot, Glide, Notice, Slot } from './Dialog'

const notSettled = 'The cancel is sent but not settled. The original can still go through, so don’t make this transaction again until this says Cancelled.'
const unlisted = 'No node lists this transaction right now, but it could still come back. Speed up sends it again. Cancel tries to take its place.'

/** Why speeding up isn't offered. */
const reasons: Record<Blocked, string> = {
  funds: 'Not enough {symbol} left for a higher fee',
  deadline: 'The swap’s deadline has passed. It would fail and still cost a fee.',
  deposit: 'The swap’s deposit address has expired, so it shouldn’t be paid any more.',
  earlier: 'An earlier transaction is still waiting. Speed that one up first.',
  fails: 'A test run of this transaction failed. It will probably fail on chain too.',
}

/** What the last step says about the transaction as it stands: title, note, and whether it's bad news. */
function outcome(item: ActivityItem): { title: string; note: string; bad?: boolean } {
  const tried = sentTries(item).length > 0
  if (isWaiting(item)) return cancelSent(item) ? { title: 'Cancelling', note: notSettled } : { title: 'Speeding up', note: 'Sent again with a higher fee. Waiting for the network.' }
  if (item.status === 'cancelled') return { title: 'Cancelled', note: 'The cancel got in first. The original can never go through now. You paid the cancel’s fee, nothing else.' }
  if (lostCancel(item)) return { title: 'Not cancelled', note: 'Too late. The original went through before the cancel, so it stands. The cancel did nothing and cost nothing extra.', bad: true }
  if (item.status === 'confirmed') return { title: 'Confirmed', note: tried ? 'It went through. Only one version landed, so it paid once.' : 'This transaction confirmed in the meantime. Nothing new was sent.' }
  if (item.status === 'expired') return { title: 'Expired', note: 'No node has this transaction any more. If you still want it, make it again.' }
  if (item.replaced) return { title: 'Replaced', note: 'Another transaction took this one’s place, maybe this same payment sent from another app. Check the explorer before you make it again.', bad: true }
  return { title: 'Failed', note: tried ? 'It was included but failed on chain. Nothing moved, the network fee was still paid.' : 'This transaction failed in the meantime. Nothing new was sent.', bad: true }
}

/** Activity, a transaction that hasn't landed: speed it up or cancel it. The row it was opened from stays on top through every step. */
export function Replace({ item, hidden, offline, device, prices, currency, chasing, check, send, watch, close }: {
  item: ActivityItem; hidden: boolean; offline: boolean; device?: string; prices: Prices; currency: string
  /** Still keeps looking for the outcome. */
  chasing: boolean
  check: (item: ActivityItem, signal: AbortSignal) => Promise<Options>
  send: (item: ActivityItem, option: Replacement) => Promise<void>
  watch: (hash?: string) => void; close: () => void
}) {
  const network = networks[item.network]
  const symbol = network.symbol
  const [step, setStep] = useState<'pick' | 'review' | 'result'>('pick')
  const [cancelling, setCancelling] = useState(false)
  const [options, setOptions] = useState<Options>()
  const [checking, setChecking] = useState(!offline)
  const [unreachable, setUnreachable] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [busy, setBusy] = useState(false)
  const [sure, setSure] = useState(false)
  const [error, setError] = useState('')
  const request = useRef<AbortController | null>(null)
  const waiting = isWaiting(item)
  // Settled while the sheet is open, whichever step it's on: that's the news.
  const pane = !isOpen(item) && !busy ? 'result' : step

  // The checks look at the row as it is then, without starting over each time it changes.
  const latest = useRef({ item, check })
  latest.current = { item, check }
  const look = useCallback(async () => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setChecking(true)
    setUnreachable('')
    try {
      const next = await latest.current.check(latest.current.item, controller.signal)
      if (controller.signal.aborted) return undefined
      setOptions(next)
      return next
    } catch (problem) {
      if (controller.signal.aborted) return undefined
      setOptions(undefined)
      setUnreachable(problem instanceof Error && !('details' in problem) && problem.name === 'Error' && problem.message.length < 180 ? problem.message : 'Couldn’t reach the network. Check your connection and try again.')
      setAttempt((count) => count + 1)
      return undefined
    } finally { if (!controller.signal.aborted) setChecking(false) }
  }, [])
  useEffect(() => {
    if (!offline) void look()
    return () => request.current?.abort()
  }, [offline, look])
  useEffect(() => { watch(item.hash); return () => watch() }, [item.hash])

  const open = options?.state === 'waiting' ? options : undefined
  const found = open && (cancelling ? open.cancel : open.speed)
  const option = typeof found === 'object' ? found : undefined
  // Kept while a new quote loads, so the numbers dim instead of vanishing.
  const lastOption = useRef(option)
  if (option) lastOption.current = option
  const shown = option ?? lastOption.current
  const costly = !!option?.highFee || !!option?.bigFee
  useEffect(() => setSure(false), [option?.fee, cancelling])
  // Quotes are good for 45 seconds: a new one comes by itself. One that can't be had goes back to the choice, which says why.
  useEffect(() => {
    if (step !== 'review' || busy || checking || !isOpen(item)) return
    if (!option) { setStep('pick'); return }
    const timer = window.setTimeout(() => void look(), Math.max(0, option.expires - Date.now()))
    return () => window.clearTimeout(timer)
  }, [step, busy, checking, item, option, look])

  async function confirm() {
    if (!option || busy || checking) return
    if (costly && !sure) { setSure(true); return }
    setError('')
    setBusy(true)
    try {
      await send(item, option)
      setOptions(undefined)
      setStep('result')
    } catch (problem) {
      const { landed, refused, low, lost } = problem as { landed?: boolean; refused?: boolean; low?: boolean; lost?: boolean }
      const message = problem instanceof Error && !('details' in problem) && problem.message.length < 180 ? problem.message : 'Still could not sign this transaction. Refresh the quote and try again.'
      // A no from the network often means something landed. Either way the next try needs a new fee.
      if (landed || refused || lost || /^The fee quote expired/.test(message)) await look()
      if (!landed && !/^The fee quote expired/.test(message)) {
        setError(low ? 'The fee moved while you were here. Check the new amount and tap again.' : refused ? 'The network didn’t take the new transaction. Nothing changed, the original is still pending.' : message)
        setAttempt((count) => count + 1)
      }
    } finally { setBusy(false) }
  }

  const choose = (cancel: boolean) => { setCancelling(cancel); setError(''); setSure(false); setStep('review') }
  const back = () => { setError(''); setStep('pick') }

  const result = outcome(item)
  const title = pane === 'result' ? result.title : pane === 'review' ? cancelling ? 'Cancel transaction' : 'Speed up' : waiting ? 'Pending transaction' : 'Expired'
  const spinning = checking || (pane === 'result' && waiting && (chasing || isDebugItem(item)))
  const row = <div className="token-list activity-list" data-morph="tx"><div className="token replace-row"><ActivityLine item={item} hidden={hidden} />
    <span className="replace-spin">{spinning && <LoaderCircle size={18} className="spin row-chevron" aria-label={t('Checking…')} />}</span></div></div>
  // Debug mode transfers never happened: same link, it just doesn't open.
  const explorer = <a className="text-link" href={explorerUrl(network, 'tx', shownHash(item))} target="_blank" rel="noreferrer" onClick={(event) => { if (isDebugItem(item)) event.preventDefault() }}>{t('Open transaction in explorer')} <ExternalLink size={15} /></a>
  const money = (fee: string) => {
    const price = prices[network.priceId]
    return price ? new Intl.NumberFormat('en-US', { style: 'currency', currency: currency.toUpperCase(), currencyDisplay: 'narrowSymbol' }).format(Number(fee) * price) : ''
  }
  const fee = (value: string) => <dd><span key={value} className="replace-fee">{value} {symbol}{money(value) && <small>{money(value)}</small>}</span></dd>

  const again = cancelSent(item)
  // Only the cancel counts once one is out. Nothing to offer: the note says what's missing.
  const broke = open?.cancel === 'funds' && (again || typeof open.speed === 'string')
  const offers = !offline && !unreachable && !broke
  const choice = (cancel: boolean) => {
    const state = open && (cancel ? open.cancel : open.speed)
    const text = typeof state === 'string' ? t(reasons[state], { symbol }) : cancel ? again ? t('Send the cancel again with a higher fee') : t('Try to stop it before it goes through') : t('Same transaction, higher fee')
    return <button type="button" className="row" disabled={checking || typeof state !== 'object'} onClick={() => choose(cancel)}>
      <span className="row-text"><strong>{cancel ? t('Cancel transaction') : t('Speed up')}</strong><Glide><small key={text} className="text-fade">{text}</small></Glide></span><ChevronRight size={18} className="row-chevron" />
    </button>
  }

  return <Dialog title={t(title)} step={pane} morph={['pick', 'review', 'result']} titleFade busy={busy} close={close}>
    {pane === 'pick' ? <div className="form">
      {row}
      <div>
        <Slot open={again || !waiting} className="replace-slot"><div className="replace-gap"><Notice>{t(waiting || again ? notSettled : unlisted)}</Notice></div></Slot>
        <Slot open={offers} className="replace-slot"><div className={checking ? 'group replace-options replace-options--checking' : 'group replace-options'}>{!again && choice(false)}{choice(true)}</div></Slot>
        <Slot open={offline || (!unreachable && broke)} className="replace-slot"><Notice>{offline ? t('Network requests are paused in Settings.') : t('Not enough {symbol} on {network} for a higher fee. Add some, then open this again.', { symbol, network: network.name })}</Notice></Slot>
        <Slot open={!!unreachable && !offline} className="replace-slot"><ErrorSlot error={unreachable} attempt={attempt} /></Slot>
      </div>
      {explorer}
      {(!offers || (unreachable && checking)) && <button type="button" className="button primary wide text-fade" disabled={checking} onClick={() => unreachable && !offline ? void look() : close()}>
        <span key={String(checking)} className="label-swap">{checking ? t('Checking…') : unreachable && !offline ? t('Try again') : t('Done')}</span></button>}
    </div> : pane === 'review' ? <div className="form">
      {row}
      <dl className={checking && !busy ? 'review-list review-list--stale' : 'review-list'}>
        <div><dt>{t('Network')}</dt><dd>{network.name} · {network.label}</dd></div>
        {shown && <><div><dt>{t('Current max fee')}</dt>{fee(shown.before)}</div>
          <div><dt>{t('New max fee')}</dt>{fee(shown.fee)}</div></>}
      </dl>
      <Notice>{cancelling ? t('Sends 0 {symbol} to yourself in this transaction’s place. It only works if it gets in before the original. Either way you pay one network fee.', { symbol }) : t('Signs the same transaction again with a higher fee. Only one version can go through, so it can’t pay twice.')}</Notice>
      {shown?.highFee ? <Notice error>{t('The network fee is as big as the amount or bigger. Check it before you send.')}</Notice>
        : shown?.bigFee && <Notice error>{t('The network fee is unusually high. Check it before you send.')}</Notice>}
      <ErrorSlot error={error} attempt={attempt} />
      <button type="button" className="button primary wide" disabled={busy || checking || !option} onClick={() => void confirm()}>
        {busy ? device ? t('Confirm on your {device}…', { device }) : t('Submitting transaction…') : checking ? t('Getting quote…') : costly && sure ? t('Tap again to send') : cancelling ? t('Cancel transaction') : t('Speed up')}</button>
      <button type="button" className="button text-button wide" disabled={busy} onClick={back}><ArrowLeft size={16} /> {t('Back')}</button>
    </div> : <div className="form">
      {row}
      <div>
        <Glide><div key={result.note} className="text-fade"><Notice error={result.bad}>{t(result.note)}</Notice></div></Glide>
        <Slot open={waiting} className="replace-slot"><p className="field-note replace-note">{t('You can close this. Activity shows the same.')}</p></Slot>
      </div>
      {explorer}
      <button type="button" className="button primary wide" onClick={close}>{t('Done')}</button>
    </div>}
  </Dialog>
}
