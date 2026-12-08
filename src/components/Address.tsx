import { useState } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import { t } from '../i18n'

/** Eye that shows or hides one address. */
export function RevealButton({ shown, toggle, className = '' }: { shown: boolean; toggle: () => void; className?: string }) {
  return <button type="button" className={`reveal-button ${className}`.trim()} onClick={toggle} aria-label={shown ? t('Hide address') : t('Show address')} aria-pressed={shown}>
    <span key={String(shown)} className="icon-swap">{shown ? <EyeOff size={17} /> : <Eye size={17} />}</span>
  </button>
}

/** An own address in a line of text: "Hidden" and an eye while Hide addresses is on. */
export function OwnAddress({ value, hidden }: { value: string; hidden: boolean }) {
  const [shown, setShown] = useState(false)
  const [toggled, setToggled] = useState(false)
  if (!hidden) return <>{value}</>
  return <span className="own-address">
    <span key={String(shown)} className={[toggled ? 'text-fade' : '', shown ? '' : 'address-hidden'].join(' ').trim() || undefined}>{shown ? value : t('Hidden')}</span>
    <RevealButton shown={shown} toggle={() => { setShown(!shown); setToggled(true) }} />
  </span>
}
