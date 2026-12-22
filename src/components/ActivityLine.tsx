import { networks } from '../networks'
import { tokenById } from '../tokens'
import type { ActivityItem } from '../storage'
import { dateLocale, t } from '../i18n'
import { lostCancel, statusLabel } from '../pending'
import { useAddressesHidden } from './Address'
import { shortAddress } from './Contacts'
import { Coin } from './Icons'

const when = (created: number) => new Date(created).toLocaleString(dateLocale(), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

/** One transaction as Activity shows it: coin, what happened, when and where it stands. */
export function ActivityLine({ item, hidden }: { item: ActivityItem; hidden: boolean }) {
  const hideAddresses = useAddressesHidden()
  const network = networks[item.network]
  const token = tokenById(item.asset ?? '')
  const symbol = token?.symbol ?? network.symbol
  const amount = `${hidden ? '••••' : item.value} ${symbol}`
  const empty = /^0(\.0*)?$/.test(item.value)
  const taken = item.permission?.symbol ?? symbol
  const removed = item.permission?.spender ? t('Removed {token} permission from {spender}', { token: taken, spender: item.permission.spender }) : t('Removed {token} permission', { token: taken })
  // Says what happened in plain words: "Sent 0.01 BTC to bc1q…".
  const title = item.kind === 'receive' ? item.from && !hideAddresses ? t('Received {amount} from {address}', { amount, address: shortAddress(item.from).replace('…', '…\u2060') }) : t('Received {amount}', { amount })
    : item.kind === 'dapp' ? item.app || t('App transaction')
    : item.kind === 'approval' ? t('Token permission')
    : item.kind === 'revoke' ? removed
    : item.kind === 'swap' ? t('Swapped {amount} for {symbol}', { amount, symbol: item.receive?.symbol ?? t('token') })
    // The joiner after the dots keeps a narrow screen from wrapping the line in the middle of the address.
    : hideAddresses ? t('Sent {amount}', { amount }) : t('Sent {amount} to {address}', { amount, address: shortAddress(item.to).replace('…', '…\u2060') })
  // A swap between networks isn't done when its deposit confirms: it shows Swapping until the coins arrive, or Refunded if they came back.
  const swapState = item.kind === 'swap' && item.status === 'confirmed' ? item.swap?.state : undefined
  const label = swapState === 'pending' ? 'Swapping' : swapState === 'refunded' ? 'Refunded' : swapState === 'failed' ? 'Failed' : statusLabel(item)
  const status = swapState === 'pending' ? 'submitted' : swapState === 'refunded' || swapState === 'failed' ? 'failed' : label === 'Speeding up' || label === 'Cancelling' ? 'submitted' : item.status
  return <>
    <Coin chain={network.chain} />
    <span className="token-name"><strong>{title}</strong><small>{item.kind === 'dapp' ? !empty && `${amount} · ` : (token || item.kind === 'approval' || item.kind === 'revoke') && `${network.name} · `}{when(item.created)} · <span key={label} className={`tx-status tx-status--${status}`}>{t(label)}</span>{lostCancel(item) && <> · <span className="nowrap">{t('Not cancelled')}</span></>}{item.swap?.trade && <> · {t('{service} ID {id}', { id: item.swap.trade, service: 'Exolix' })}</>}</small></span>
  </>
}
