import { useEffect, useState, type FormEvent } from 'react'
import { ArrowLeft, Check, ChevronRight, LoaderCircle, Maximize2 } from 'lucide-react'
import { Dialog, ErrorSlot, Slot } from './Dialog'
import { Coin } from './Icons'
import { shortAddress } from './Contacts'
import { t } from '../i18n'
import { openInTab, popup } from '../extension'
import { hardwareCoins, hardwareKinds, hardwareNames, hardwareReachable, type Hardware, type HardwareCoin, type HardwareKind } from '../hw/hardware'

const coins: Record<HardwareCoin, { name: string; note?: string }> = {
  bitcoin: { name: 'Bitcoin' },
  ethereum: { name: 'Ethereum', note: 'Also Base, BNB Chain and the other EVM networks' },
  solana: { name: 'Solana' },
}
/** Trezors Still can talk to. The Model One and Safe 7 speak another protocol. */
const models: Partial<Record<HardwareKind, string>> = { trezor: 'Model T, Safe 3, Safe 5' }

/**
 * Steps of the Wallets sheet: pick the device, then read addresses off it, one coin per tap, and add them as a wallet.
 * Nothing secret is read. Each coin is its own tap because a Ledger runs one app at a time and the browser only lets a
 * page pick a USB device right after a tap.
 */
export function ConnectHardware({ add, leave, close, hideAddresses }: { add: (hardware: Hardware) => Promise<void>; leave: () => void; close: () => void; hideAddresses: boolean }) {
  const [kind, setKind] = useState<HardwareKind>()
  const [back, setBack] = useState(false)
  const [found, setFound] = useState<Pick<Hardware, HardwareCoin>>({})
  const [reading, setReading] = useState<HardwareCoin>()
  const [pairing, setPairing] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [tries, setTries] = useState(0)
  // Loaded ahead, so the tap that reads a coin still counts as a tap when the browser's device list opens.
  useEffect(() => {
    if (!kind || popup || !hardwareReachable(kind)) return
    void import('../hw/signer').then(async ({ driverFor }) => { await driverFor(kind); if (kind === 'bitbox') await (await import('../hw/bitbox')).prepare() }).catch(() => {})
  }, [kind])

  const fail = (problem: unknown) => {
    setError(problem instanceof Error && problem.message.length < 180 ? problem.message : 'Still could not read the device. Try again.')
    setTries((count) => count + 1)
  }

  async function read(device: HardwareKind, coin: HardwareCoin) {
    setError('')
    setReading(coin)
    try {
      const { readDevice } = await import('../hw/signer')
      const value = await readDevice(device, coin, 0, { pairing: setPairing })
      setFound((current) => ({ ...current, ...value }))
    } catch (problem) { fail(problem) } finally { setReading(undefined); setPairing('') }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!kind) return
    setSaving(true)
    try { await add({ kind, account: 0, ...found }); leave() } catch (problem) { fail(problem) } finally { setSaving(false) }
  }

  const title = t('Connect hardware wallet')
  const backButton = (run: () => void, disabled = false) => <button type="button" className="button text-button wide" disabled={disabled} onClick={run}><ArrowLeft size={16} /> {t('Back')}</button>

  if (popup) return <Dialog title={title} step="hardware" close={close}>
    <div className="form">
      <p className="dialog-intro">{t('Open Still in a tab to connect a hardware wallet. This small window closes when the browser asks which device to use.')}</p>
      <button type="button" className="button primary wide" onClick={openInTab}><Maximize2 size={17} /> {t('Open in a tab')}</button>
      {backButton(leave)}
    </div>
  </Dialog>

  // iPhone (and any browser without USB): said right away, not after picking a device. Android Chrome reaches a Trezor only, the others are dimmed.
  if (!kind && !hardwareKinds.some(hardwareReachable)) return <Dialog title={title} step="hardware" back={back} close={close}>
    <div className="form">
      <p className="dialog-intro">{t('This browser can’t reach USB devices. Use Chrome, Brave or Edge on a computer.')}</p>
      {backButton(leave)}
    </div>
  </Dialog>

  if (!kind) return <Dialog title={title} step="hardware" back={back} close={close}>
    <div className="form">
      <p className="dialog-intro">{t('Still reads the addresses only. The keys stay on the device, and it asks you to confirm every transaction on its own screen.')}</p>
      <div className="group">
        {hardwareKinds.map((device) => <button key={device} type="button" className="row" disabled={!hardwareReachable(device)} onClick={() => { setBack(false); setError(''); setFound({}); setKind(device) }}>
          <span className="row-text"><strong>{hardwareNames[device]}</strong>{models[device] && <small>{models[device]}</small>}</span>
          <ChevronRight size={18} className="row-chevron" />
        </button>)}
      </div>
      {backButton(leave)}
    </div>
  </Dialog>

  const device = hardwareNames[kind]
  const pick = () => { setBack(true); setKind(undefined) }
  if (!hardwareReachable(kind)) return <Dialog title={device} step="hardware-coins" close={close}>
    <div className="form">
      <p className="dialog-intro">{t('This browser can’t reach USB devices. Use Chrome, Brave or Edge on a computer.')}</p>
      {backButton(pick)}
    </div>
  </Dialog>

  const address = (coin: HardwareCoin) => coin === 'bitcoin' ? found.bitcoin?.address : found[coin]
  const busy = saving || !!reading
  return <Dialog title={device} step="hardware-coins" close={close} busy={busy}>
    <form className="form" onSubmit={(event) => void save(event)}>
      <p className="dialog-intro">{kind === 'ledger'
        ? t('Plug in your Ledger and unlock it. Open a coin’s app on the Ledger, then tap that coin here. Still reads the addresses only, the keys stay on the Ledger.')
        : t('Plug in your {device} and unlock it, then tap a coin here. Still reads the addresses only, the keys stay on the {device}.', { device })}</p>
      <div>
        <div className="group">
          {hardwareCoins[kind].map((coin) => {
            const value = address(coin)
            const { name, note } = coins[coin]
            return <button key={coin} type="button" className="row" disabled={busy} onClick={() => void read(kind, coin)}>
              <Coin chain={coin} />
              <span className="row-text"><strong>{name}</strong>{note && <small>{t(note)}</small>}</span>
              <span className="row-value hardware-read">{reading === coin ? <LoaderCircle size={17} className="spin" />
                : value ? <>{!hideAddresses && <span className="mono">{shortAddress(value)}</span>}<Check size={16} /></> : t('Read')}</span>
            </button>
          })}
        </div>
        {kind === 'bitbox' && <Slot open={!!pairing} className="hardware-pairing"><div><p className="notice">{t('Check that your {device} shows this code, then confirm on the {device}.', { device })}<strong className="mono">{pairing}</strong></p></div></Slot>}
      </div>
      <ErrorSlot error={error} attempt={tries} />
      <button type="submit" className="button primary wide" disabled={busy || !hardwareCoins[kind].some((coin) => address(coin))}><span key={String(saving)} className="label-swap">{saving ? <LoaderCircle size={17} className="spin" /> : null}{t('Add wallet')}</span></button>
      {backButton(pick, busy)}
    </form>
  </Dialog>
}
