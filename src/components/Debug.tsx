import { useState, type FormEvent } from 'react'
import { flushSync } from 'react-dom'
import { LoaderCircle, LockKeyhole } from 'lucide-react'
import { arrangeAssets, type Asset, type AssetLayout } from '../assets'
import { cleanAmount, formatAmount, type Environment } from '../networks'
import type { Prices } from '../rpc'
import { t } from '../i18n'
import { Coin, TokenIcon } from './Icons'
import { Dialog, ErrorSlot, PasswordInput, Slot } from './Dialog'
import { Picker } from './Picker'
import { debugAmount } from '../debug'

/** Settings > Debug mode: fake balances to look at and fake transfers to walk through. */
export function DebugSheet({ stuck, setStuck, on, access, unlock, environment, layout, prices, currency, toggle, setBalance, receive, close }: {
  /** Sends that could be sped up or cancelled wait until they are. */
  stuck: boolean; setStuck: (stuck: boolean) => void
  on: boolean; environment: Environment; layout: AssetLayout; close: () => void
  /** Prices in the user's currency: amounts here are typed in USD and turned into coins with them. */
  prices: Prices; currency: string
  /** The passcode was entered on this device. Until then the sheet only asks for it. */
  access: boolean; unlock: (code: string, cleared: () => void) => Promise<void>
  toggle: (on: boolean) => void; setBalance: (asset: string, amount: string) => void; receive: (asset: string, amount: string) => void
}) {
  const arranged = arrangeAssets(environment, layout)
  const coins = arranged.filter((entry) => entry.shown).map((entry) => entry.asset)
  // Any coin can receive, also ones not on Home: they show up there like real money does.
  const everything = arranged.map((entry) => entry.asset)
  const [editing, setEditing] = useState<Record<string, string>>({})
  const [incoming, setIncoming] = useState(coins[0]?.id ?? '')
  const [amount, setAmount] = useState('')
  const incomingAsset = everything.find((entry) => entry.id === incoming)
  const [error, setError] = useState('')
  const [tries, setTries] = useState(0)

  // USD per coin. Other currencies go through USDC's price. No price known: the field stays in coins.
  const dollar = currency === 'usd' ? 1 : prices['usd-coin']
  const usd = (asset: Asset) => { const price = prices[asset.priceId]; return price && dollar ? price / dollar : 0 }
  const toCoins = (asset: Asset, text: string) => {
    const price = usd(asset)
    if (!price) return text
    const coins = Number(cleanAmount(text)) / price
    return coins.toFixed(Math.min(asset.decimals, 20))
  }
  const shownValue = (asset: Asset) => {
    const coins = formatAmount(debugAmount(asset.id), asset.decimals)
    const price = usd(asset)
    if (!price) return coins
    const value = Number(coins) * price
    return value ? value.toFixed(2) : '0'
  }

  const [code, setCode] = useState('')
  const [codeError, setCodeError] = useState('')
  const [codeTries, setCodeTries] = useState(0)
  const [checking, setChecking] = useState(false)

  async function enter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (checking || !code.trim()) return
    setChecking(true)
    try { await unlock(code.trim(), () => flushSync(() => { setCode(''); setCodeError('') })) }
    catch (problem) {
      // A wrong passcode clears the field, like a wrong password.
      setCode('')
      setCodeError(problem instanceof Error ? problem.message : 'Couldn’t check the passcode. Try again.')
      setCodeTries((count) => count + 1)
    } finally { setChecking(false) }
  }

  function save(asset: Asset) {
    const id = asset.id
    const text = editing[id]
    if (text === undefined) return
    try { setBalance(id, toCoins(asset, text.trim() || '0')) } catch { /* Not a number: the old amount comes back. */ }
    setEditing(({ [id]: _, ...rest }) => rest)
  }

  function addIncoming(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    try { receive(incoming, incomingAsset ? toCoins(incomingAsset, amount) : amount); setAmount(''); setError('') }
    catch (problem) { setError(problem instanceof Error ? problem.message : 'Enter an amount greater than zero.'); setTries((count) => count + 1) }
  }

  return <Dialog title={t('Debug mode')} close={close} busy={checking}>
    {/* One block: the passcode form and the settings take turns in the same place, with no gap for the one that's closed. */}
    <div>
    <Slot open={!access} className="debug-slot"><form className="form" autoComplete="off" onSubmit={enter} noValidate>
      <p className="field-note">{t('Debug mode is for developers and testers. Enter the passcode to use it.')}</p>
      <label className={codeError === 'Wrong passcode.' ? 'field field--wrong' : 'field'}>{t('Passcode')}<PasswordInput value={code} onChange={(event) => { setCode(event.target.value); setCodeError('') }} autoFocus={!access} maxLength={128} /></label>
      <ErrorSlot error={codeError} attempt={codeTries} />
      <button className="button primary wide" type="submit" disabled={checking || !code.trim()}>{checking ? <LoaderCircle size={17} className="spin" /> : <LockKeyhole size={17} />}<span key={String(checking)} className="label-swap">{checking ? t('Checking…') : t('Unlock')}</span></button>
    </form></Slot>
    <Slot open={access} className="debug-slot"><div className="form">
      <div className="group">
        <div className="row"><span className="row-text"><strong>{t('Debug mode')}</strong><small>{t('Fake balances and transfers. Nothing is signed or sent.')}</small></span>
          <button className="toggle" type="button" role="switch" aria-label={t('Debug mode')} aria-checked={on} onClick={() => toggle(!on)}><span /></button>
        </div>
      </div>
      <Slot open={on}><div className="form">
        <div className="group">
          <div className="row"><span className="row-text"><strong>{t('Keep sends pending')}</strong><small>{t('Fake sends on Ethereum and other EVM networks stay pending until you speed them up or cancel them.')}</small></span>
            <button className="toggle" type="button" role="switch" aria-label={t('Keep sends pending')} aria-checked={stuck} onClick={() => setStuck(!stuck)}><span /></button>
          </div>
        </div>
        <p className="group-label">{t('Balances')}</p>
        <div className="group">
          {coins.map((asset) => <label className="row" key={asset.id}>
            {asset.token ? <TokenIcon token={asset.token} /> : <Coin chain={asset.chain} />}
            <span className="row-text"><strong>{asset.symbol}</strong><small>{asset.name}</small></span>
            <input className="debug-amount" inputMode="decimal" autoComplete="off" autoCorrect="off" spellCheck={false} maxLength={36} aria-label={t('Amount in {symbol}', { symbol: usd(asset) ? 'USD' : asset.symbol })}
              value={editing[asset.id] ?? shownValue(asset)}
              onChange={(event) => setEditing((current) => ({ ...current, [asset.id]: event.target.value }))}
              onBlur={() => save(asset)} onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur() }} />
          </label>)}
        </div>
        <p className="group-label">{t('Fake receive')}</p>
        <form className="form" onSubmit={addIncoming} noValidate>
          <div className="field"><span>{t('Asset')}</span>
            <Picker label={t('Asset')} value={incoming} onChange={setIncoming} search={t('Search tokens')} empty={t('No tokens found')} more={t('Search to find more tokens')} priority={coins.map((asset) => asset.id)} options={everything.map((asset) => ({ value: asset.id, label: asset.symbol, sub: asset.name, icon: asset.token ? <TokenIcon token={asset.token} /> : <Coin chain={asset.chain} /> }))} />
          </div>
          <label className="field">{t('Amount in {symbol}', { symbol: incomingAsset && !usd(incomingAsset) ? incomingAsset.symbol : 'USD' })}<input name="amount" inputMode="decimal" autoComplete="off" autoCorrect="off" placeholder="0.00" value={amount} onChange={(event) => { setAmount(event.target.value); setError('') }} maxLength={36} /></label>
          <ErrorSlot error={error} attempt={tries} />
          <button className="button secondary wide" type="submit" disabled={!amount.trim() || !incoming}>{t('Add incoming transfer')}</button>
        </form>
        <p className="field-note">{t('Turning debug mode off deletes the fake balances and activity.')}</p>
      </div></Slot>
    </div></Slot>
    </div>
  </Dialog>
}
