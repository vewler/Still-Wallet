import { useState, useSyncExternalStore } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import { t } from '../i18n'

// Hide addresses is one app-wide switch. App sets it, any screen that shows an address reads it.
let addressesHidden = false
const listeners = new Set<() => void>()
export function setAddressesHidden(value: boolean) {
  if (value === addressesHidden) return
  addressesHidden = value
  listeners.forEach((listener) => listener())
}
export function useAddressesHidden() {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }, () => addressesHidden)
}

/** Eye that shows or hides one address. */
export function RevealButton({ shown, toggle, className = '' }: { shown: boolean; toggle: () => void; className?: string }) {
  return <button type="button" className={`reveal-button ${className}`.trim()} onClick={toggle} aria-label={shown ? t('Hide address') : t('Show address')} aria-pressed={shown}>
    <span key={String(shown)} className="icon-swap">{shown ? <EyeOff size={17} /> : <Eye size={17} />}</span>
  </button>
}

/** An address in a line of text: "Hidden" and an eye while Hide addresses is on. */
export function OwnAddress({ value, hidden }: { value: string; hidden: boolean }) {
  const [shown, setShown] = useState(false)
  const [toggled, setToggled] = useState(false)
  if (!hidden) return <>{value}</>
  return <span className="own-address">
    <span key={String(shown)} className={[toggled ? 'text-fade' : '', shown ? '' : 'address-hidden'].join(' ').trim() || undefined}>{shown ? value : t('Hidden')}</span>
    <RevealButton shown={shown} toggle={() => { setShown(!shown); setToggled(true) }} />
  </span>
}

/** Any address (own, contact, recipient, spender) in a line of text, hidden while the setting is on. */
export function MaskedAddress({ value }: { value: string }) {
  return <OwnAddress value={value} hidden={useAddressesHidden()} />
}

/** Class for an address input: blurred while Hide addresses is on, clear while you type in it. */
export const addressInputClass = (hidden: boolean, value: string) => hidden && value ? 'mono address-blur' : 'mono'
