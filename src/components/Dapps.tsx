import { Fragment, useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react'
import { ArrowLeft, ClipboardPaste, Link2, LoaderCircle, ScanLine, Unplug } from 'lucide-react'
import { Dialog, ErrorSlot, Notice, closeAnimated } from './Dialog'
import { t } from '../i18n'
import { duringPrompt } from '../prompts'
import { formatAmount, networks, type Network } from '../networks'
import type { Session } from '../vault'
import type { ActivityItem, GivenPermission } from '../storage'
import { debugOn } from '../debug'
import type { Quote } from '../rpc'
import { simulationChains, spenderName, type Grant, type SpenderRisk } from '../simulate'
import * as wc from '../walletconnect'
import { pauseSockets } from '../tor'
import { cleanLabel, tokens } from '../tokens'
import { currentPrompts, currentSessions, evmNetworks, hostOf, networkForChain, pauseApps, sessionAccount, solanaChain, subscribe, walletConnectUsed, walletKit, type Prompt } from '../walletconnect'
import { MaskedAddress, OwnAddress } from './Address'
import { hardwareNames } from '../hw/hardware'

/** Plain errors only, library errors (viem dumps request bodies) get a short line. */
const message = (problem: unknown, fallback = 'Something went wrong. Try again.') => {
  const text = problem instanceof Error ? problem.message : ''
  if (!text) return t(fallback)
  if (text.length > 160 || /HTTP|Details:|Version:|fetch|network error/i.test(text)) return t('Couldn’t reach the network. Check your connection and try again.')
  return t(text)
}
const short = (value: string) => value.length > 14 ? `${value.slice(0, 6)}…${value.slice(-4)}` : value
const shortAddress = (value: string) => value.length > 20 ? `${value.slice(0, 10)}…${value.slice(-8)}` : value
/** Data an app wants signed, with characters that hide or reorder text written out (\u202e), so it reads as what it is. Long values stay, cut at a size no honest request needs. */
const plainText = (text: string) => text.slice(0, 20_000).replace(/[\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`)

/** Unlimited, every item, a personal address, or a spender nobody could check or Still doesn't know. */
const riskyGrant = (grant: Pick<Grant, 'unlimited' | 'kind' | 'risk'>) => grant.unlimited || grant.kind === 'all' || grant.risk !== 'known'
const spenderText = (spender: string) => spenderName(spender) ?? shortAddress(spender)
const amountText = (amount: string) => ['Unlimited', 'All items', 'Removed'].includes(amount) ? t(amount) : amount

/** The most important warning for permissions handed out, one line. */
function GrantNotice({ grants }: { grants: { spender: string; asset: string; unlimited: boolean; kind: Grant['kind']; risk?: SpenderRisk }[] }) {
  if (!grants.length) return null
  const personal = grants.find((grant) => grant.risk === 'personal')
  if (personal) return <Notice error>{t('{spender} is a personal address, not an app. Scammers ask for permissions like this. Don’t approve unless you know who it is.', { spender: shortAddress(personal.spender) })}</Notice>
  const all = grants.find((grant) => grant.kind === 'all')
  if (all) return <Notice error>{t('This lets {spender} move every item in this collection. Only approve on sites you trust.', { spender: spenderText(all.spender) })}</Notice>
  const grant = grants.find((entry) => entry.unlimited && entry.risk !== 'known') ?? grants.find((entry) => entry.unlimited) ?? grants.find((entry) => entry.risk !== 'known') ?? grants[0]
  const values = { spender: spenderText(grant.spender), token: grant.asset }
  if (grant.unlimited && grant.risk !== 'known') return <Notice error>{t('This lets {spender}, a contract Still doesn’t know, move all your {token} with no limit. Only approve on sites you trust.', values)}</Notice>
  if (grant.unlimited) return <Notice error>{t('This lets {spender} move all your {token} with no limit. Only approve on sites you trust.', values)}</Notice>
  return <Notice error={grant.risk !== 'known'}>{t('This lets {spender} move your {token}. Only approve on sites you trust.', values)}</Notice>
}

/** Slide a sheet out the same way as its X button. */
function slideOut(holder: HTMLElement | null, done: () => void) {
  const dialogs = holder?.querySelectorAll('dialog[open]')
  const dialog = dialogs?.[dialogs.length - 1]
  if (!dialog) { done(); return }
  dialog.classList.add('dialog--closing')
  window.setTimeout(done, 280)
}

/** App names are chosen by the app: no invisible or reordering characters, and short. */
const appName = (value: unknown) => cleanLabel(value, 40)

/** Letter tile instead of the app's own icon, so opening a prompt never loads anything from the app's server. */
function AppMark({ name }: { name: string }) {
  return <span className="dapp-mark" aria-hidden="true">{(name.trim()[0] ?? '?').toUpperCase()}</span>
}

function AppHeader({ name, url }: { name: string; url: string }) {
  return <div className="dapp-head">
    <AppMark name={name} />
    <span><strong>{name || t('Unnamed app')}</strong><small className="mono">{hostOf(url)}</small></span>
  </div>
}

/** Reconnects saved sessions after unlock, only for people who use connected apps. */
export function useDapps(enabled: boolean, paused: false | 'offline' | 'tor' = false) {
  const prompts = useSyncExternalStore(subscribe, currentPrompts)
  const sessions = useSyncExternalStore(subscribe, currentSessions)
  useEffect(() => {
    pauseApps(paused)
    // The relay reopens on its own when the device comes back online, so new sockets are refused too.
    pauseSockets(!!paused)
    if (enabled && walletConnectUsed()) walletKit().catch(() => {})
  }, [enabled, paused])
  return { prompts, sessions }
}

/** Settings > Connected apps: connect with a link or QR code, see and end sessions. */
export function ConnectedApps({ close, offline: paused, tor = false, address = '', initialLink = '' }: { close: () => void; offline: boolean; tor?: boolean; address?: string; initialLink?: string }) {
  // Tor has no path for the WalletConnect relay, so apps pause like with requests off.
  const offline = paused || tor
  const sessions = useSyncExternalStore(subscribe, currentSessions)
  const [link, setLink] = useState(initialLink)
  const [error, setError] = useState('')
  const [tries, setTries] = useState(0)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(!offline)
  const [scanning, setScanning] = useState(false)
  const [opening, setOpening] = useState(false)
  // After the camera failed once, the next try opens it before leaving the list, so a repeat failure keeps the error still.
  const [camera, setCamera] = useState<MediaStream>()
  const [ending, setEnding] = useState('')

  useEffect(() => {
    if (offline) return
    walletKit().then(() => setLoading(false), (problem) => { setLoading(false); setError(message(problem)) })
  }, [offline])

  async function connect(value = link) {
    if (busy) return
    setBusy(true)
    try {
      const { pair } = wc
      await pair(value)
      setError('')
      setLink('')
    } catch (problem) {
      setError(message(problem))
      setTries((count) => count + 1)
    } finally {
      setBusy(false)
    }
  }


  // The camera prompt can outlive the sheet: a stream that arrives after it closed is turned off again.
  const gone = useRef(false)
  useEffect(() => () => { gone.current = true }, [])

  async function scan() {
    if (opening) return
    setOpening(true)
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('unsupported')
      const media = await duringPrompt(() => navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false }))
      if (gone.current) { media.getTracks().forEach((track) => track.stop()); return }
      setError('')
      setCamera(media)
      setScanning(true)
    } catch {
      setError(t('Couldn’t open the camera. Allow camera access, or paste the link instead.'))
      setTries((count) => count + 1)
    } finally {
      setOpening(false)
    }
  }

  async function end(topic: string) {
    setEnding(topic)
    try {
      const { disconnect } = wc
      await disconnect(topic)
    } catch { /* The list refreshes either way. */ } finally {
      setEnding('')
    }
  }

  if (offline) return <Dialog title={t('Connected apps')} close={close}>
    <div className="form"><span className="empty-icon"><Unplug size={24} /></span>
      <p className="dialog-intro dialog-intro--center">{tor && !paused ? t('Connected apps are paused while Tor is on. Turn Tor off in Settings to connect apps.') : t('Network requests are paused. Turn them back on in Settings to connect apps.')}</p>
      <button className="button primary wide" onClick={() => closeAnimated(close)}>{t('Done')}</button>
    </div>
  </Dialog>

  return <Dialog title={scanning ? t('Scan QR code') : t('Connected apps')} step={scanning ? 'scan' : 'list'} close={close} busy={busy}>
    {scanning ? <div className="form">
      <Scanner stream={camera} found={(value) => { setScanning(false); setCamera(undefined); setLink(value); void connect(value) }} failed={(problem) => { setScanning(false); setCamera(undefined); setError(problem); setTries((count) => count + 1) }} />
      <p className="field-note">{t('Point the camera at the WalletConnect QR code on the app’s site.')}</p>
      <button className="button text-button wide" onClick={() => { setScanning(false); setCamera(undefined) }}><ArrowLeft size={16} /> {t('Back')}</button>
    </div> : <form className="form" onSubmit={(event: FormEvent) => { event.preventDefault(); void connect() }}>
      <p className="dialog-intro">{t('Use Still with apps and sites that support WalletConnect. Pick WalletConnect in the app, then scan its QR code or paste its link.')}</p>
      <label className="field">{t('WalletConnect link')}
        <span className="input-row">
          <input className="mono" name="link" placeholder="wc:…" value={link} onChange={(event) => setLink(event.target.value)} autoCapitalize="none" autoComplete="off" autoCorrect="off" spellCheck={false} maxLength={600} />
          <button type="button" className="input-action" aria-label={t('Paste link')} onClick={async () => {
            try { const text = await duringPrompt(() => navigator.clipboard.readText()); if (text) setLink(text.trim()) } catch { setError(t('Paste isn’t allowed here. Long-press the field and paste instead.')); setTries((count) => count + 1) }
          }}><ClipboardPaste size={18} /></button>
        </span>
      </label>
      <ErrorSlot error={error} attempt={tries} />
      <div className="two-actions">
        <button type="button" className="button secondary" onClick={() => void scan()} disabled={busy || loading || opening}>{opening ? <LoaderCircle size={17} className="spin" /> : <ScanLine size={17} />} {t('Scan')}</button>
        <button type="submit" className="button primary" disabled={busy || loading || !link.trim()}>{busy ? <LoaderCircle size={17} className="spin" /> : <Link2 size={17} />} {t('Connect')}</button>
      </div>
      {/* Loading -> list: the label and the list fade in instead of snapping. */}
      <p key={loading ? 'loading' : sessions.length ? 'list' : 'none'} className="group-label dapp-label text-fade">{loading ? t('Loading…') : sessions.length ? t('Connected') : t('No apps connected')}</p>
      {sessions.length > 0 && <ul className="credits-list dapp-list text-fade">
        {sessions.map((session) => {
          // Apps stay with the wallet they connected to, switching wallets doesn't tell them about the new one.
          const tied = sessionAccount(session.topic, 'eip155:1')
          const other = Boolean(address && tied && tied.toLowerCase() !== address.toLowerCase())
          return <li key={session.topic}>
          <AppMark name={appName(session.peer.metadata.name)} />
          <span><strong>{appName(session.peer.metadata.name) || t('Unnamed app')}</strong><small className="mono">{hostOf(session.peer.metadata.url)}{other ? ` · ${t('Another wallet')}` : ''}</small></span>
          <button type="button" className="button secondary pill" onClick={() => void end(session.topic)} disabled={ending === session.topic}>{ending === session.topic ? <LoaderCircle size={15} className="spin" /> : t('Disconnect')}</button>
        </li>
        })}
      </ul>}
      <p className="field-note">{t('Apps only see your public address. Still asks you before anything gets signed or sent.')}</p>
    </form>}
  </Dialog>
}

/** Camera QR reader. jsQR runs on-device, nothing leaves the phone. */
function Scanner({ stream: opened, found, failed }: { stream?: MediaStream; found: (value: string) => void; failed: (problem: string) => void }) {
  const video = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    let stream: MediaStream | undefined = opened
    let frame = 0
    let stopped = false
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d', { willReadFrequently: true })
    ;(async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error('unsupported')
        const [{ default: jsQR }, media] = await Promise.all([import('jsqr'), opened ?? duringPrompt(() => navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false }))])
        stream = media
        if (stopped) { media.getTracks().forEach((track) => track.stop()); return }
        const element = video.current!
        element.srcObject = media
        await element.play()
        let last = 0
        const tick = (time: number) => {
          if (stopped) return
          frame = requestAnimationFrame(tick)
          if (time - last < 150 || !element.videoWidth || !context) return
          last = time
          const scale = Math.min(1, 640 / element.videoWidth)
          canvas.width = Math.round(element.videoWidth * scale)
          canvas.height = Math.round(element.videoHeight * scale)
          context.drawImage(element, 0, 0, canvas.width, canvas.height)
          const code = jsQR(context.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height, { inversionAttempts: 'dontInvert' })
          if (code?.data.startsWith('wc:')) { stopped = true; found(code.data) }
        }
        frame = requestAnimationFrame(tick)
      } catch {
        if (!stopped) failed(t('Couldn’t open the camera. Allow camera access, or paste the link instead.'))
      }
    })()
    return () => {
      stopped = true
      cancelAnimationFrame(frame)
      stream?.getTracks().forEach((track) => track.stop())
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return <div className="scan-frame"><video ref={video} muted playsInline aria-label={t('Camera preview')} /><span aria-hidden="true" /></div>
}

export type DappWallet = {
  session: Session
  name: string
  /** Hide addresses is on: own addresses show as dots with an eye. */
  hideAddresses: boolean
  prepareDapp: (network: Network, from: string, call: { to?: string; value?: string; data?: `0x${string}` }, app: string, signal: AbortSignal) => Promise<Quote>
  withEndpoint: <T>(network: Network, signal: AbortSignal, task: (endpoint: string, wallet: Session, signal: AbortSignal) => Promise<T>) => Promise<T>
  submit: (quote: Quote) => Promise<ActivityItem>
  /** Keeps what was just given, for the Spending permissions page. */
  rememberGiven: (session: Session, given: GivenPermission[]) => void
  notify: (message: string, warn?: boolean) => void
  /** False once Still has locked (or switched) since this session opened. */
  stillOpen: (session: Session) => boolean
  /** Tells the user a lock dropped what a hardware wallet signed. */
  lockedDuringSign: () => void
}

/** Marks an app request a lock cut short. */
const cutByLock = Symbol('locked')

const chainSwitches = new Set(['wallet_switchEthereumChain', 'wallet_addEthereumChain'])

/** Shows app requests one at a time, on top of whatever is open. */
export function DappPrompts({ prompts, wallet }: { prompts: Prompt[]; wallet: DappWallet }) {
  const prompt = prompts[0]
  // Chain switches need no confirmation, the session already covers every network Still has.
  useEffect(() => {
    if (prompt?.kind !== 'request') return
    const { method, params } = prompt.event.params.request
    void Promise.resolve(wc).then(({ respond, fail, dismiss, evmMethods, solanaMethods }) => {
      if (chainSwitches.has(method)) {
        const id = Number((params as [{ chainId?: string }])?.[0]?.chainId)
        if (evmNetworks.has(id)) void respond(prompt, null).catch(() => {}).finally(() => dismiss(prompt))
        else void fail(prompt, 4902, 'Still doesn’t support this network.')
      } else if (!evmMethods.includes(method) && !solanaMethods.includes(method)) {
        void fail(prompt, 4200, 'Still doesn’t support this request.')
      }
    })
  }, [prompt])
  if (!prompt || (prompt.kind === 'request' && chainSwitches.has(prompt.event.params.request.method))) return null
  return <PromptSheet key={`${prompt.kind}-${prompt.event.id}`} prompt={prompt} wallet={wallet} />
}

function PromptSheet({ prompt, wallet }: { prompt: Prompt; wallet: DappWallet }) {
  const holder = useRef<HTMLDivElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [tries, setTries] = useState(0)
  const finished = useRef(false)

  /** Slide away, then show the next prompt. */
  function leave() {
    finished.current = true
    slideOut(holder.current, () => wc.dismiss(prompt))
  }
  /** X, Esc and backdrop already slid the sheet away. */
  async function cancel(slide = false) {
    if (finished.current) return
    finished.current = true
    const { reject, dismiss } = wc
    void reject(prompt)
    if (slide) slideOut(holder.current, () => dismiss(prompt))
    else dismiss(prompt)
  }
  async function run(task: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    try { await task(); setError('') } catch (problem) { setError(message(problem)); setTries((count) => count + 1) } finally { setBusy(false) }
  }

  return <div ref={holder}>{prompt.kind === 'proposal'
    ? <ProposalSheet prompt={prompt} wallet={wallet} busy={busy} error={error} tries={tries} cancel={cancel} approve={() => run(async () => {
      const { approve } = wc
      await approve(prompt, wallet.session.addresses)
      wallet.notify(t('Connected to {app}', { app: appName(prompt.event.params.proposer.metadata.name) || t('app') }), false)
      leave()
    })} />
    : <RequestSheet prompt={prompt} wallet={wallet} busy={busy} error={error} tries={tries} cancel={cancel} run={run} leave={leave} />}
  </div>
}

type SheetProps = { wallet: DappWallet; busy: boolean; error: string; tries: number; cancel: (slide?: boolean) => Promise<void> }

function Verification({ context, quiet }: { context?: { verified?: { validation?: string; isScam?: boolean } }; quiet?: boolean }) {
  const verified = context?.verified
  if (verified?.isScam) return <Notice error>{t('This site is flagged as a scam. Don’t connect or sign anything.')}</Notice>
  if (verified?.validation === 'INVALID') return <Notice error>{t('This site’s address doesn’t match the app it claims to be. It could be an imitation.')}</Notice>
  if (verified?.validation === 'VALID' || quiet) return null
  return <Notice error>{t('Still couldn’t verify this site. Check the address above is the one you meant to use.')}</Notice>
}

function ProposalSheet({ prompt, wallet, busy, error, tries, cancel, approve }: SheetProps & { prompt: Prompt & { kind: 'proposal' }; approve: () => void }) {
  const { proposer, requiredNamespaces, optionalNamespaces } = prompt.event.params
  const chains = [...new Set(Object.entries({ ...optionalNamespaces, ...requiredNamespaces }).flatMap(([key, value]) => value.chains ?? (key.includes(':') ? [key] : [])))]
  const named = [...new Set(chains.map((chain) => networkForChain(chain)?.name).filter(Boolean))]
  const solana = chains.some((chain) => chain.startsWith('solana:'))
  // A site WalletConnect couldn't verify takes a second tap.
  const unverified = prompt.event.verifyContext?.verified?.validation !== 'VALID'
  const [sure, setSure] = useState(false)
  return <Dialog title={t('Connect to app')} close={() => void cancel()} busy={busy}>
    <div className="form">
      <AppHeader name={appName(proposer.metadata.name)} url={proposer.metadata.url} />
      <Verification context={prompt.event.verifyContext} />
      <dl className="review-list">
        <div><dt>{t('Wallet')}</dt><dd>{wallet.name || t('Wallet')}</dd></div>
        {wallet.session.addresses.ethereum && <div><dt>{t('Address')}</dt><dd className="mono"><OwnAddress value={short(wallet.session.addresses.ethereum)} hidden={wallet.hideAddresses} /></dd></div>}
        {solana && wallet.session.addresses.solana && <div><dt>{t('Solana')}</dt><dd className="mono"><OwnAddress value={short(wallet.session.addresses.solana)} hidden={wallet.hideAddresses} /></dd></div>}
        {named.length > 0 && <div><dt>{t('Networks')}</dt><dd>{named.length > 3 ? t('{names} and {count} more', { names: named.slice(0, 3).join(', '), count: named.length - 3 }) : named.join(', ')}</dd></div>}
      </dl>
      <Notice>{t('The app will see your address and balances. It can ask you to sign or send, Still always shows you first.')}</Notice>
      <ErrorSlot error={error} attempt={tries} />
      <button className="button primary wide" onClick={() => { if (unverified && !sure) setSure(true); else approve() }} disabled={busy}>{busy ? t('Connecting…') : unverified && sure ? t('Tap again to connect') : t('Connect')}</button>
      <button className="button text-button wide" onClick={() => void cancel(true)} disabled={busy}>{t('Cancel')}</button>
    </div>
  </Dialog>
}

function RequestSheet({ prompt, wallet, busy, error, tries, cancel, run, leave }: SheetProps & { prompt: Prompt & { kind: 'request' }; run: (task: () => Promise<void>) => Promise<void>; leave: () => void }) {
  const { request, chainId } = prompt.event.params
  const { method, params } = request
  const session = currentSessions().find((entry) => entry.topic === prompt.event.topic)
  const app = { name: appName(session ? session.peer.metadata.name : 'App'), url: session?.peer.metadata.url ?? '' }
  const network = networkForChain(chainId)
  const solana = chainId.startsWith('solana:') || method.startsWith('solana_')
  const mine = solana ? wallet.session.addresses.solana : wallet.session.addresses.ethereum
  const approved = sessionAccount(prompt.event.topic, solana ? solanaChain : chainId)
  const otherWallet = Boolean(approved && approved.toLowerCase() !== mine.toLowerCase())
  const requestChain = /^eip155:(\d+)$/.exec(chainId)?.[1]
  const verified = prompt.event.verifyContext?.verified as { validation?: string; isScam?: boolean; origin?: unknown } | undefined
  const scam = Boolean(verified?.isScam)
  // Unclear transactions take a second tap.
  const [sure, setSure] = useState(false)
  const [showData, setShowData] = useState(false)
  const [details, setDetails] = useState<Awaited<ReturnType<typeof describe>>>()
  const [loadError, setLoadError] = useState('')
  const [attempt, setAttempt] = useState(0)

  // A sign-in message says which site it signs in to. When that isn't the site asking, the signature would log someone in elsewhere.
  // Against the site WalletConnect verified the name has to be the same. Without one there is only the address the app gave when it
  // connected, which is often the main site of an app that runs on a subdomain: there the same site in a wider sense is enough.
  const host = (url: unknown) => { try { return new URL(String(url)).hostname.toLowerCase().replace(/^www\./, '') } catch { return '' } }
  const proven = verified?.validation === 'VALID' && typeof verified.origin === 'string' ? host(verified.origin) : ''
  const asking = proven || host(app.url)
  const related = (a: string, b: string) => a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`) || (a.split('.').length > 1 && a.split('.').slice(-2).join('.') === b.split('.').slice(-2).join('.'))
  const otherSite = (name?: string) => {
    const site = name?.replace(/^www\./, '')
    return site && asking && (proven ? site !== proven : !related(site, asking)) ? site : undefined
  }

  /** Spender checks never block the review: unknown stays unknown and counts as risky. */
  function spenderCheck(target: Network, spenders: string[], signal: AbortSignal) {
    return wallet.withEndpoint(target, signal, async (endpoint, _session, request) => (await import('../rpc')).spenderRisks(target, endpoint, spenders, request))
      .catch(() => spenders.map(() => undefined as SpenderRisk | undefined))
  }

  async function describe(signal: AbortSignal) {
    const dapps = await import('../dapps')
    if (method === 'personal_sign') {
      const { message: text, address } = dapps.personalParams(params)
      if (address && address.toLowerCase() !== mine.toLowerCase()) throw new Error('This request is for a different address.')
      return { kind: 'message' as const, text: dapps.readableMessage(text), site: otherSite(dapps.signInHost(text)) }
    }
    if (method === 'solana_signMessage') {
      const shown = dapps.solanaMessage(params).text
      return { kind: 'message' as const, text: shown, site: otherSite(dapps.signInHost(shown)) }
    }
    if (method.startsWith('eth_signTypedData')) {
      const { data, address } = dapps.typedParams(params)
      if (address && address.toLowerCase() !== mine.toLowerCase()) throw new Error('This request is for a different address.')
      dapps.checkTypedChain(data, requestChain ? Number(requestChain) : undefined)
      // What a permit hands out, with each spender checked on the permit's own network.
      const permits = dapps.readPermit(data)
      const permitNetwork = evmNetworks.get(Number(data.domain?.chainId ?? requestChain)) ?? network
      const risks = permits.length && permitNetwork?.chainId ? await spenderCheck(permitNetwork, permits.map((entry) => entry.spender), signal) : []
      return {
        kind: 'typed' as const, data, permitNetwork, permit: dapps.isPermit(data), rights: dapps.grantsRights(data),
        permits: permits.map((entry, index) => {
          const token = permitNetwork && tokens.find((item) => item.network === permitNetwork.id && item.contract.toLowerCase() === entry.token.toLowerCase())
          return { ...entry, risk: risks[index], asset: token ? token.symbol : shortAddress(entry.token), limit: entry.amount === undefined ? '' : token ? formatAmount(entry.amount, token.decimals) : entry.amount.toString() }
        }),
      }
    }
    if (method === 'eth_sendTransaction') {
      if (!network || network.chain === 'solana') throw new Error('Still doesn’t support this network.')
      const call = dapps.callParams(params)
      if (call.from && call.from.toLowerCase() !== mine.toLowerCase()) throw new Error('This request is for a different address.')
      const quote = await wallet.prepareDapp(network, mine, call, app.name || hostOf(app.url), signal)
      const decoded = dapps.describeCall(call, network.chainId!)
      // Permissions from the test run, plus the call's own approval when the run didn't show it (no test run, or a token that logs nothing).
      const grants: Grant[] = quote.simulation?.grants.filter((grant) => !grant.removed) ?? []
      if (decoded?.kind === 'approve' && decoded.amount !== 'Removed' && !grants.some((grant) => grant.spender.toLowerCase() === decoded.spender.toLowerCase())) {
        const all = decoded.selector === '0xa22cb465'
        grants.push({
          kind: all ? 'all' : 'token', contract: (decoded.contract ?? quote.to).toLowerCase(), asset: decoded.token ?? shortAddress(decoded.contract ?? quote.to), spender: decoded.spender as `0x${string}`,
          amount: decoded.amount, unlimited: decoded.amount === 'Unlimited' || all, removed: false,
        })
      }
      const unchecked = grants.filter((grant) => !grant.risk)
      if (unchecked.length) {
        const risks = await spenderCheck(network, unchecked.map((grant) => grant.spender), signal)
        unchecked.forEach((grant, index) => { grant.risk = risks[index] })
      }
      // A contract can tell a test run from the real thing (the run sees a base fee of 0), so it can hand coins back only there.
      // A run that shows less leaving than the transaction itself sends is a warning, never a clean result.
      const value = call.value ? BigInt(call.value) : 0n
      const tested = quote.simulation && !quote.simulation.failed ? quote.simulation : undefined
      const ownTransfer = decoded?.kind === 'transfer' && (!decoded.from || decoded.from.toLowerCase() === mine.toLowerCase())
      const hidden = Boolean(tested && ((value > 0n && -tested.native < value) || (ownTransfer && !tested.changes.some((change) => change.out))))
      return { kind: 'transaction' as const, quote, call: decoded, grants, value, hidden }
    }
    const list = dapps.solanaTransactions(method, params)
    const solanaNetwork = networks['solana-main']
    const preview = await wallet.withEndpoint(solanaNetwork, signal, (endpoint, _session, request) => dapps.previewSolana(mine, endpoint, list, request)).catch(() => undefined)
    if (signal.aborted) throw new Error('Couldn’t read this request.')
    return {
      kind: 'solana' as const, count: list.length, preview, change: preview?.change === undefined ? undefined : dapps.formatLamports(preview.change),
      tokens: preview?.tokens.map(dapps.formatTokenChange) ?? [],
    }
  }

  useEffect(() => {
    if (otherWallet) return
    const controller = new AbortController()
    describe(controller.signal).then(setDetails, (problem) => { if (!controller.signal.aborted) setLoadError(message(problem, 'Couldn’t read this request.')) })
    return () => controller.abort()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt])

  // Solana transactions Still can't fully read, that call programs it doesn't know (they can act differently than in the test run), or that hand out permissions.
  // Same for a call to a contract Still can't read, and for signed data that can move tokens or items later.
  const unclear = (details?.kind === 'solana' && (!details.preview || details.preview.failed || details.preview.partial || details.preview.fails || details.preview.unknown > 0 || details.preview.approve || details.preview.authority))
    || (details?.kind === 'transaction' && (details.call?.kind === 'call' || details.quote.simulation?.failed || details.hidden || details.grants.some(riskyGrant)))
    || (details?.kind === 'typed' && (details.permit || details.rights))
    || (details?.kind === 'message' && !!details.site)

  async function confirm() {
    if (unclear && !sure) { setSure(true); return }
    // The fee quote ran out while the sheet was open: get a fresh one, the next tap signs it.
    if (details?.kind === 'transaction' && Date.now() > details.quote.expires - 2_000) { setDetails(undefined); setAttempt((count) => count + 1); return }
    await run(async () => {
      // Debug mode never signs anything, app requests included.
      if (debugOn()) throw new Error('Connected apps are paused while debug mode is on.')
      const dapps = await import('../dapps')
      const session = wallet.session
      let result: unknown
      if (details?.kind === 'transaction') {
        const { quote, grants, call } = details
        const item = await wallet.submit(quote)
        // Permit2 keeps its own limits, and a test run doesn't say which of the two an approval was: both are kept.
        wallet.rememberGiven(session, grants.flatMap((grant) => (grant.kind === 'token' ? ['token', 'permit2'] as const : [grant.kind]).map((kind) =>
          ({ network: quote.network.id, kind, contract: grant.contract, spender: grant.spender, ...(kind === 'item' ? { id: grant.amount.slice(1) } : {}) }))))
        if (call?.kind === 'approve' && call.item) wallet.rememberGiven(session, [{ network: quote.network.id, kind: 'item', contract: quote.to, spender: call.spender, id: call.item }])
        result = item.hash
      } else if (method === 'personal_sign') result = await dapps.signPersonal(wallet.session, params)
      else if (method.startsWith('eth_signTypedData')) result = await dapps.signTyped(wallet.session, params, requestChain ? Number(requestChain) : undefined)
      else if (method === 'solana_signMessage') result = await dapps.signSolanaMessage(wallet.session, params)
      // signSolana starts its own time limit once signed, so a hardware wallet can take its time.
      else result = await wallet.withEndpoint(networks['solana-main'], new AbortController().signal, (endpoint, session, signal) => dapps.signSolana(session, method, params, endpoint, signal))
        .catch((problem: unknown) => { if (wallet.stillOpen(session)) throw problem; return cutByLock })
      // Still locked while the device waited: a locked wallet hands out no signature. The request stays open for after unlock.
      // (A transaction that already went out is still answered: its hash is public anyway.)
      if (result === cutByLock || (!wallet.stillOpen(session) && details?.kind !== 'transaction' && method !== 'solana_signAndSendTransaction')) {
        if (session.hardware) wallet.lockedDuringSign()
        return
      }
      // A signed permit is a permission too, whoever holds it can put it on chain.
      if (details?.kind === 'typed' && details.permitNetwork) {
        const target = details.permitNetwork.id
        wallet.rememberGiven(session, details.permits.flatMap(({ token, spender }) => (['token', 'permit2'] as const).map((kind) => ({ network: target, kind, contract: token, spender }))))
      }
      await wc.respond(prompt, result)
      wallet.notify(details?.kind === 'transaction' || method === 'solana_signAndSendTransaction' ? t('Transaction sent') : t('Signed'), false)
      leave()
    })
  }

  // A test run that went through: its balance changes show under the transaction's own amount, never in its place.
  const sim = details?.kind === 'transaction' && details.quote.simulation && !details.quote.simulation.failed ? details.quote.simulation : undefined
  const sends = method === 'eth_sendTransaction' || method === 'solana_signAndSendTransaction'
  const title = details?.kind === 'message' ? t('Sign message') : details?.kind === 'typed' ? t('Sign data') : sends ? t('Review transaction') : t('Sign transaction')
  const blocked = otherWallet || Boolean(loadError) || scam
  return <Dialog title={title} close={() => void cancel()} busy={busy}>
    <div className="form">
      <AppHeader name={app.name} url={app.url} />
      <Verification context={prompt.event.verifyContext} quiet />
      {scam ? null : otherWallet ? <Notice error>{t('This app is connected to a different wallet. Switch to that wallet in Still, then try again in the app.')}</Notice>
        : loadError ? <Notice error>{loadError}</Notice>
        : !details ? <div className="dapp-loading"><LoaderCircle size={22} className="spin" /> {t('Checking request…')}</div>
        : details.kind === 'message' ? <>
          <pre className="sign-box">{details.text}</pre>
          {details.site ? <Notice error>{t('This message signs you in to {site}, but the request comes from {app}. It could be an imitation.', { site: cleanLabel(details.site, 80), app: asking })}</Notice>
            : <Notice>{t('Signing proves you own this wallet. It doesn’t send coins.')}</Notice>}
        </> : details.kind === 'typed' ? <>
          <dl className="review-list">
            {typeof details.data.domain?.name === 'string' && <div><dt>{t('Contract')}</dt><dd>{cleanLabel(details.data.domain.name, 60)}</dd></div>}
            {typeof details.data.domain?.verifyingContract === 'string' && <div><dt>{t('Used by')}</dt><dd className="mono"><MaskedAddress value={cleanLabel(details.data.domain.verifyingContract, 64)} /></dd></div>}
            {details.data.domain?.chainId !== undefined && <div><dt>{t('Network')}</dt><dd>{evmNetworks.get(Number(details.data.domain.chainId))?.name ?? t('Chain {id}', { id: String(details.data.domain.chainId) })}</dd></div>}
            <div><dt>{t('Type')}</dt><dd>{cleanLabel(details.data.primaryType, 60)}</dd></div>
            {details.permits.map((permit, index) => <Fragment key={`permit-${index}`}>
              <div><dt>{t('Permission')}</dt><dd>{permit.unlimited ? `${t('Unlimited')} ${permit.asset}` : permit.amount !== undefined ? `${permit.limit} ${permit.asset}` : permit.asset}</dd></div>
              <div><dt>{t('Spender')}</dt><dd className={spenderName(permit.spender) ? undefined : 'mono'}>{spenderName(permit.spender) ?? <MaskedAddress value={shortAddress(permit.spender)} />}{permit.risk === 'personal' ? ` · ${t('personal address')}` : ''}</dd></div>
              <div><dt>{t('Valid until')}</dt><dd>{permit.until && permit.until < Date.now() / 1_000 + 50 * 365 * 86_400 ? new Date(permit.until * 1_000).toLocaleDateString() : t('No end date')}</dd></div>
            </Fragment>)}
          </dl>
          <pre className="sign-box">{plainText(JSON.stringify(details.data.message, (_key, value) => typeof value === 'bigint' ? value.toString() : value, 2))}</pre>
          {details.permits.some((permit) => permit.risk === 'personal') ? <GrantNotice grants={details.permits.map((permit) => ({ ...permit, kind: 'token' as const }))} />
            : details.permit ? <Notice error>{t('This is a token permit. It lets someone move your tokens later without asking again. Only sign on sites you trust.')}</Notice>
            : details.rights ? <Notice error>{t('This signature can let the app move your tokens or sell your items later. Only sign on sites you trust.')}</Notice> : <Notice>{t('Signing doesn’t send coins by itself, but apps can use signatures to act for you. Only sign on sites you trust.')}</Notice>}
        </> : details.kind === 'transaction' ? <>
          <dl className="review-list">
            <div><dt>{t('Network')}</dt><dd>{details.quote.network.name} · {details.quote.network.label}</dd></div>
            <div><dt>{details.call ? t('Contract') : t('Recipient')}</dt><dd className="mono"><MaskedAddress value={shortAddress(details.quote.to)} /></dd></div>
            {details.call?.kind === 'transfer' && <><div><dt>{t('Action')}</dt><dd>{t(details.call.label)}</dd></div><div><dt>{t('To')}</dt><dd className="mono"><MaskedAddress value={shortAddress(details.call.to)} /></dd></div><div><dt>{details.call.raw ? t('Amount or item') : t('Amount')}</dt><dd>{['Unlimited', 'All items', 'Removed', 'Several items'].includes(details.call.amount) ? t(details.call.amount) : details.call.amount}</dd></div></>}
            {details.call?.kind === 'approve' && details.call.amount === 'Removed' && <><div><dt>{t('Action')}</dt><dd>{t(details.call.label)}</dd></div><div><dt>{t('Spender')}</dt><dd className="mono"><MaskedAddress value={shortAddress(details.call.spender)} /></dd></div><div><dt>{t('Limit')}</dt><dd>{t('Removed')}</dd></div></>}
            {details.call?.kind === 'call' && <><div><dt>{t('Action')}</dt><dd>{t(details.call.label)}</dd></div><div><dt>{t('Function')}</dt><dd className="mono">{details.call.selector}</dd></div></>}
            {details.grants.map((grant, index) => <Fragment key={`grant-${index}`}>
              <div><dt>{t('Permission')}</dt><dd>{grant.kind === 'all' ? `${t('All items')} · ${grant.asset}` : grant.kind === 'item' ? `${grant.amount} · ${grant.asset}` : grant.amount === 'Unlimited' ? `${t('Unlimited')} ${grant.asset}` : grant.amount.includes(' ') ? grant.amount : `${amountText(grant.amount)} ${grant.asset}`}</dd></div>
              <div><dt>{t('Spender')}</dt><dd className={spenderName(grant.spender) ? undefined : 'mono'}>{spenderName(grant.spender) ?? <MaskedAddress value={shortAddress(grant.spender)} />}{grant.risk === 'personal' ? ` · ${t('personal address')}` : ''}</dd></div>
            </Fragment>)}
            {(!sim || details.value > 0n) && <div><dt>{sim ? t('Amount') : t('You send')}</dt><dd>{details.quote.value} {details.quote.network.symbol}</dd></div>}
            {sim && (sim.changes.length ? sim.changes.map((change, index) => <div key={`change-${index}`}><dt>{change.out ? t('You send') : t('You get')}</dt><dd>{change.text}</dd></div>)
              : <div><dt>{t('Balance changes')}</dt><dd>{t('None, only the network fee')}</dd></div>)}
            <div><dt>{t('Network fee estimate')}</dt><dd>{details.quote.fee} {details.quote.network.symbol}</dd></div>
          </dl>
          {details.hidden && <Notice error>{t('A test run showed less leaving your wallet than this sends. The contract may act differently for real. Only sign if you fully trust this site.')}</Notice>}
          {details.quote.simulation?.failed ? <Notice error>{t('A test run of this transaction failed. It will probably fail on chain too.')}</Notice>
            : details.grants.length ? <GrantNotice grants={details.grants} />
            : details.call?.kind === 'approve' ? <Notice>{t('This removes an app’s permission.')}</Notice>
            : details.call?.kind === 'call' && sim ? <Notice error>{t('Still test-ran this and shows the changes above, but can’t read the contract itself. Only sign on sites you trust.')}</Notice>
            : details.call?.kind === 'call' && details.call.onToken ? <Notice error>{t('This is an unusual action on a token contract. Still can’t read what it does. Only continue on sites you trust.')}</Notice>
            : details.call?.kind === 'call' ? <Notice error>{simulationChains.has(details.quote.network.chain) ? t('Still can’t show what this does. Only sign if you fully trust this site.') : t('Still can’t test-run transactions on {network}, so it can’t show what this does. Only sign if you fully trust this site.', { network: details.quote.network.name })}</Notice>
            : details.hidden ? null : <Notice>{t('This is a mainnet transaction. Once sent it can’t be recalled.')}</Notice>}
          {details.call?.kind === 'call' && <>
            <button className="button text-button wide" onClick={() => setShowData((open) => !open)}>{showData ? t('Hide data') : t('Show data')}</button>
            {showData && <pre className="sign-box">{details.call.data}</pre>}
          </>}
        </> : <>
          <dl className="review-list">
            <div><dt>{t('Network')}</dt><dd>{t('Solana')}</dd></div>
            {details.count > 1 && <div><dt>{t('Transactions')}</dt><dd>{details.count}</dd></div>}
            {details.change !== undefined && <div><dt>{t('SOL change')}</dt><dd>{details.change}</dd></div>}
            {details.tokens.map((line) => <div key={line}><dt>{t('Token change')}</dt><dd>{line}</dd></div>)}
            {details.preview && details.preview.unknown > 0 && <div><dt>{t('Other programs')}</dt><dd>{details.preview.unknown}</dd></div>}
          </dl>
          {details.preview?.authority && <Notice error>{t('This hands control of one of your accounts to another address. Only sign if you fully trust this site.')}</Notice>}
          {details.preview?.approve && <Notice error>{t('This lets another address move your tokens later. Only approve on sites you trust.')}</Notice>}
          {!details.preview || details.preview.failed || details.preview.partial ? <Notice error>{t('Still can’t show what this does. Only sign if you fully trust this site.')}</Notice>
            : details.preview.fails ? <Notice error>{t('A test run of this transaction failed. It will probably fail on chain too.')}</Notice>
            : details.preview.unknown > 0 ? <Notice error>{t('Still test-ran this and shows the changes above, but can’t read the other programs it uses. They may act differently for real. Only sign on sites you trust.')}</Notice>
            : !details.preview.approve && !details.preview.authority && <Notice>{t('Still shows the SOL and token changes from a test run. Only approve on sites you trust.')}</Notice>}
        </>}
      <ErrorSlot error={error} attempt={tries} />
      {loadError && !otherWallet && <button className="button primary wide" onClick={() => { setLoadError(''); setAttempt((count) => count + 1) }}>{t('Try again')}</button>}
      {!blocked && <button className="button primary wide" onClick={() => void confirm()} disabled={busy || !details}>{busy ? wallet.session.hardware ? t('Confirm on your {device}…', { device: hardwareNames[wallet.session.hardware.kind] }) : sends ? t('Sending…') : t('Signing…') : unclear && sure ? t('Tap again to sign') : sends ? t('Sign and send') : t('Sign')}</button>}
      <button className={otherWallet || scam ? 'button primary wide' : 'button text-button wide'} onClick={() => void cancel(true)} disabled={busy}>{blocked ? t('Reject') : t('Cancel')}</button>
    </div>
  </Dialog>
}
