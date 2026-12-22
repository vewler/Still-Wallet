import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { ArrowLeft, ArrowRight, Check, Eye, LoaderCircle, LockKeyhole, X } from 'lucide-react'
import { Dialog, ErrorSlot, Notice, PasswordInput, closeAnimated } from './Dialog'
import type { Session } from '../vault'
import { passwordRules } from '../passwords'
import { t } from '../i18n'

const order = ['change', 'about', 'set', 'words', 'next', 'manage', 'edit', 'remove'] as const
type Step = typeof order[number]

/** The open wallet's password, a new one twice, and the button. For the wallet itself and for its decoy. */
function PasswordForm({ labels, button, working, fallback, busy, setBusy, save, below }: {
  labels: [string, string]; button: string; working: string; fallback: string; busy: boolean; setBusy: (busy: boolean) => void
  save: (current: string, next: string) => Promise<void>; below: ReactNode
}) {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [error, setError] = useState('')
  const [wrong, setWrong] = useState(false)
  const [tries, setTries] = useState(0)

  function fail(message: string, currentWrong = false) {
    setError(message)
    setWrong(currentWrong)
    setTries((value) => value + 1)
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!passwordRules.every((rule) => rule.test(next))) return fail('Your new password doesn’t meet all the requirements yet.')
    if (next !== confirmation) return fail('The passwords do not match.')
    if (next === current) return fail('Pick a password different from your current one.')
    setBusy(true)
    try { await save(current, next) } catch (problem) {
      const message = problem instanceof Error ? problem.message : fallback
      fail(message, message === 'Incorrect password')
      if (message === 'Incorrect password') setCurrent('')
    } finally { setBusy(false) }
  }

  return <form className="form" autoComplete="off" onSubmit={submit}>
    <label className={wrong ? 'field field--wrong' : 'field'}>{labels[0]}<PasswordInput value={current} onChange={(event) => { setCurrent(event.target.value); setWrong(false) }} autoFocus required maxLength={256} /></label>
    <label className="field">{labels[1]}<PasswordInput value={next} onChange={(event) => setNext(event.target.value)} required maxLength={256} aria-describedby="new-password-rules" /></label>
    <ul className="password-rules" id="new-password-rules" aria-live="polite">
      {passwordRules.map((rule) => { const met = rule.test(next); return <li key={rule.label} className={met ? 'met' : ''}>{met ? <Check size={14} /> : <X size={14} />}{t(rule.label)}</li> })}
    </ul>
    <label className="field">{t('Confirm pass\u2060word')}<PasswordInput value={confirmation} onChange={(event) => setConfirmation(event.target.value)} required maxLength={256} /></label>
    <ErrorSlot error={error} attempt={tries} />
    <button className="button primary wide" type="submit" disabled={busy}>{busy ? <LoaderCircle size={17} className="spin" /> : <LockKeyhole size={17} />}<span key={String(busy)} className="label-swap">{busy ? working : button}</span></button>
    {below}
  </form>
}

/** Change password, and behind it the decoy: a second password that opens a separate wallet. Which of the two a wallet has only shows after the tap. */
export function ChangePassword({ session, close, done, createDecoy }: { session: Session; close: () => void; done: (message: string) => void; createDecoy: (current: string, password: string) => Promise<string> }) {
  const [step, setStep] = useState<Step>('change')
  const [back, setBack] = useState(false)
  const [busy, setBusy] = useState(false)
  const [phrase, setPhrase] = useState('')
  const [shown, setShown] = useState(false)
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [tries, setTries] = useState(0)
  const closeRef = useRef(close)
  closeRef.current = close

  function go(next: Step) {
    setBack(order.indexOf(next) < order.indexOf(step))
    setPassword('')
    setError('')
    setStep(next)
  }

  // As in Recovery phrase: the words never sit on screen in the background, and leave memory with the sheet. The decoy is saved by then.
  useEffect(() => {
    if (step !== 'words') return
    const hide = () => { if (document.visibilityState === 'hidden') { setShown(false); setPhrase(''); closeRef.current() } }
    hide()
    document.addEventListener('visibilitychange', hide)
    window.addEventListener('pagehide', hide)
    return () => { document.removeEventListener('visibilitychange', hide); window.removeEventListener('pagehide', hide) }
  }, [step])
  useEffect(() => () => setPhrase(''), [])

  async function openDecoy() {
    const { hasDecoy } = await import('../vault')
    go(await hasDecoy(session) ? 'manage' : 'about')
  }

  async function remove(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    try {
      const { removeDecoy } = await import('../vault')
      await removeDecoy(session, password)
      done('Decoy removed')
    } catch (problem) {
      const message = problem instanceof Error ? problem.message : 'This browser could not delete the wallet.'
      setError(message)
      setTries((value) => value + 1)
      if (message === 'Incorrect password') setPassword('')
    } finally { setBusy(false) }
  }

  const backTo = (to: Step) => <button type="button" className="button text-button wide" disabled={busy} onClick={() => go(to)}><ArrowLeft size={16} /> {t('Back')}</button>
  const title = step === 'change' ? t('Change pass\u2060word') : step === 'words' ? t('Decoy recovery phrase') : step === 'next' ? t('Decoy ready') : step === 'remove' ? t('Remove decoy?') : t('Decoy pass\u2060word')

  return <Dialog title={title} step={step} back={back} close={close} busy={busy}>
    {step === 'change' && <PasswordForm labels={[t('Current pass\u2060word'), t('New pass\u2060word')]} button={t('Change pass\u2060word')} working={t('Changing…')} fallback="The password could not be changed. Nothing was changed." busy={busy} setBusy={setBusy}
      save={async (current, next) => { await (await import('../vault')).changePassword(session.vault, current, next); done('Password changed') }}
      below={<button type="button" className="button text-button wide" disabled={busy} onClick={() => void openDecoy()}>{t('Decoy pass\u2060word')}</button>} />}
    {step === 'about' && <div className="form">
      <p className="dialog-intro">{t('This sets a second password for the lock screen. It opens a separate wallet with its own recovery phrase. If someone forces you to unlock Still, you give them that password.')}</p>
      <ul className="phrase-rules">
        <li>{t('After this, someone who searches this browser’s saved data can see that a second wallet is saved. They can’t open it or read it without its password.')}</li>
        <li>{t('Still is open source. Anyone who knows the app knows decoys exist.')}</li>
      </ul>
      <button type="button" className="button primary wide" onClick={() => go('set')} autoFocus>{t('Continue')}</button>
      {backTo('change')}
    </div>}
    {step === 'set' && <PasswordForm labels={[t('Wallet pass\u2060word'), t('Decoy pass\u2060word')]} button={t('Create decoy')} working={t('Saving…')} fallback="This browser could not save the new wallet." busy={busy} setBusy={setBusy}
      save={async (current, next) => { setPhrase(await createDecoy(current, next)); setShown(false); go('words') }} below={backTo('about')} />}
    {step === 'words' && <div className="form">
      <p className="dialog-intro">{t('The decoy is saved. These 12 words restore it if this device is lost. Write them down in order. They are also in the decoy, under Settings.')}</p>
      <div className={shown ? 'phrase-cover phrase-cover--shown' : 'phrase-cover'}>
        <ol className="phrase-grid" aria-label={t('Recovery phrase')} aria-hidden={!shown}>{phrase.split(' ').map((word, index) => <li key={index}><span>{index + 1}</span>{shown ? word : '•••••'}</li>)}</ol>
        {!shown && <button type="button" className="phrase-reveal" onClick={() => setShown(true)}><Eye size={18} />{t('Tap to reveal')}</button>}
      </div>
      <button type="button" className="button primary wide" onClick={() => { setPhrase(''); go('next') }}>{t('I’ve written it down')} <ArrowRight size={17} /></button>
    </div>}
    {step === 'next' && <div className="form">
      <ul className="phrase-rules">
        <li>{t('To open the decoy, lock Still and type its password.')}</li>
        <li>{t('Send a little money to it. An empty wallet convinces nobody.')}</li>
        <li>{t('Use it now and then, so it has some history.')}</li>
        <li>{t('Remember its password. Still can’t show it to you.')}</li>
      </ul>
      <button type="button" className="button primary wide" onClick={() => closeAnimated(close)} autoFocus>{t('Done')}</button>
    </div>}
    {step === 'manage' && <div className="form">
      <p className="dialog-intro">{t('A decoy is set up on this device.')} {t('To open the decoy, lock Still and type its password.')}</p>
      <div className="two-actions"><button type="button" className="button secondary" onClick={() => go('remove')}>{t('Remove')}</button><button type="button" className="button primary" onClick={() => go('edit')} autoFocus>{t('Change pass\u2060word')}</button></div>
      {backTo('change')}
    </div>}
    {step === 'edit' && <PasswordForm labels={[t('Wallet pass\u2060word'), t('New decoy pass\u2060word')]} button={t('Change pass\u2060word')} working={t('Changing…')} fallback="The password could not be changed. Nothing was changed." busy={busy} setBusy={setBusy}
      save={async (current, next) => { await (await import('../vault')).changeDecoyPassword(session, current, next); done('Password changed') }} below={backTo('manage')} />}
    {step === 'remove' && <form className="form" autoComplete="off" onSubmit={remove}>
      <Notice>{t('This deletes the decoy wallet from this device. Money in it can only be reached with the decoy’s own recovery phrase. If you never wrote it down, open the decoy first and look under Settings.')}</Notice>
      <label className={error ? 'field field--wrong' : 'field'}>{t('Wallet pass\u2060word')}<PasswordInput value={password} onChange={(event) => setPassword(event.target.value)} autoFocus required maxLength={256} /></label>
      <ErrorSlot error={error} attempt={tries} />
      <div className="two-actions"><button type="button" className="button primary" onClick={() => go('manage')} disabled={busy}>{t('Cancel')}</button><button type="submit" className="button secondary" disabled={busy || !password}><span key={String(busy)} className="label-swap">{busy ? t('Deleting…') : t('Remove')}</span></button></div>
    </form>}
  </Dialog>
}
