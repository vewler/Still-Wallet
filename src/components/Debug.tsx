import { useState, type FormEvent } from 'react'
import { arrangeAssets, type AssetLayout } from '../assets'
import { formatAmount, type Environment } from '../networks'
import { t } from '../i18n'
import { Coin, TokenIcon } from './Icons'
import { Dialog, ErrorSlot, Slot } from './Dialog'
import { Picker } from './Picker'
import { debugAmount } from '../debug'

/** Settings > Debug mode: fake balances to look at and fake transfers to walk through. */
export function DebugSheet({ on, environment, layout, toggle, setBalance, receive, close }: {
  on: boolean; environment: Environment; layout: AssetLayout; close: () => void
  toggle: (on: boolean) => void; setBalance: (asset: string, amount: string) => void; receive: (asset: string, amount: string) => void
}) {
  const arranged = arrangeAssets(environment, layout)
  const coins = arranged.filter((entry) => entry.shown).map((entry) => entry.asset)
  // Any coin can receive, also ones not on Home: they show up there like real money does.
  const everything = arranged.map((entry) => entry.asset)
  const [editing, setEditing] = useState<Record<string, string>>({})
  const [incoming, setIncoming] = useState(coins[0]?.id ?? '')
  const [amount, setAmount] = useState('')
  const [error, setError] = useState('')
  const [tries, setTries] = useState(0)

  function save(id: string) {
    const text = editing[id]
    if (text === undefined) return
    try { setBalance(id, text.trim() || '0') } catch { /* Not a number: the old amount comes back. */ }
    setEditing(({ [id]: _, ...rest }) => rest)
  }

  function addIncoming(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    try { receive(incoming, amount); setAmount(''); setError('') }
    catch (problem) { setError(problem instanceof Error ? problem.message : 'Enter an amount greater than zero.'); setTries((count) => count + 1) }
  }

  return <Dialog title={t('Debug mode')} close={close}>
    <div className="form">
      <div className="group">
        <div className="row"><span className="row-text"><strong>{t('Debug mode')}</strong><small>{t('Fake balances and transfers. Nothing is signed or sent.')}</small></span>
          <button className="toggle" type="button" role="switch" aria-label={t('Debug mode')} aria-checked={on} onClick={() => toggle(!on)}><span /></button>
        </div>
      </div>
      <Slot open={on}><div className="form">
        <p className="group-label">{t('Balances')}</p>
        <div className="group">
          {coins.map((asset) => <label className="row" key={asset.id}>
            {asset.token ? <TokenIcon token={asset.token} /> : <Coin chain={asset.chain} />}
            <span className="row-text"><strong>{asset.symbol}</strong><small>{asset.name}</small></span>
            <input className="debug-amount" inputMode="decimal" autoComplete="off" autoCorrect="off" spellCheck={false} maxLength={36} aria-label={t('Amount in {symbol}', { symbol: asset.symbol })}
              value={editing[asset.id] ?? formatAmount(debugAmount(asset.id), asset.decimals)}
              onChange={(event) => setEditing((current) => ({ ...current, [asset.id]: event.target.value }))}
              onBlur={() => save(asset.id)} onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur() }} />
          </label>)}
        </div>
        <p className="group-label">{t('Fake receive')}</p>
        <form className="form" onSubmit={addIncoming} noValidate>
          <div className="field"><span>{t('Asset')}</span>
            <Picker label={t('Asset')} value={incoming} onChange={setIncoming} search={t('Search tokens')} empty={t('No tokens found')} more={t('Search to find more tokens')} priority={coins.map((asset) => asset.id)} options={everything.map((asset) => ({ value: asset.id, label: asset.symbol, sub: asset.name, icon: asset.token ? <TokenIcon token={asset.token} /> : <Coin chain={asset.chain} /> }))} />
          </div>
          <label className="field">{t('Amount')}<input name="amount" inputMode="decimal" autoComplete="off" autoCorrect="off" placeholder="0.00" value={amount} onChange={(event) => { setAmount(event.target.value); setError('') }} maxLength={36} /></label>
          <ErrorSlot error={error} attempt={tries} />
          <button className="button secondary wide" type="submit" disabled={!amount.trim() || !incoming}>{t('Add incoming transfer')}</button>
        </form>
        <p className="field-note">{t('Turning debug mode off deletes the fake balances and activity.')}</p>
      </div></Slot>
    </div>
  </Dialog>
}
