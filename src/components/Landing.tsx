import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type Ref } from 'react'
import { Activity, ArrowLeft, ArrowRight, ArrowUp, ChartLine, Check, ChevronDown, Copy, Eye, House, LockKeyhole, QrCode, RefreshCw, Settings, ShieldCheck, Shuffle, SlidersHorizontal, X } from 'lucide-react'
import { Brand, Coin, TokenIcon } from './Icons'
import { CrossFade, MorphLine } from './Charts'
import { api } from '../api'
import { extension, homeHref, popup } from '../extension'
import { networks, type Chain } from '../networks'
import { tokens } from '../tokens'
import { smoothScrollTo } from '../scroll'
import { readPreferences } from '../storage'
import { copyText } from '../clipboard'
import './landing.css'
import { t } from '../i18n'

// Works with: fixed order (not by market cap) so the strip never reshuffles. First 8 always show, the rest appear as the window grows.
const worksWithOrder: [priceId: string, name: string][] = [
  ['bitcoin', 'Bitcoin'], ['ethereum', 'Ethereum'], ['solana', 'Solana'], ['litecoin', 'Litecoin'], ['usd-coin', 'USD Coin'], ['monero', 'Monero'], ['ripple', 'XRP'], ['binancecoin', 'BNB'],
  ['tether', 'Tether'], ['tron', 'TRON'], ['zcash', 'Zcash'], ['dogecoin', 'Dogecoin'], ['the-open-network', 'Toncoin'], ['hyperliquid', 'Hyperliquid'], ['avalanche-2', 'Avalanche'], ['cardano', 'Cardano'],
  ['sui', 'Sui'], ['polygon-ecosystem-token', 'Polygon'], ['bitcoin-cash', 'Bitcoin Cash'], ['chainlink', 'Chainlink'],
]
type WorksWithCoin = { id: string; name: string; symbol: string; chain?: Chain; color: string }
const worksWith = worksWithOrder.flatMap(([id, name]): WorksWithCoin[] => {
  const network = Object.values(networks).find((entry) => entry.priceId === id)
  if (network) return [{ id, name, symbol: network.symbol, chain: network.chain, color: '' }]
  const token = tokens.find((entry) => entry.priceId === id)
  return token ? [{ id, name, symbol: token.symbol, chain: undefined, color: token.color }] : []
})

export const discord = 'https://discord.gg/ow2'
const github = 'https://github.com/vewler/Still-Wallet'
const extensionRepo = 'https://github.com/vewler/Still-Wallet-Extension'
// Same steps as the README.
const buildSteps = [`git clone ${github}`, 'cd Still-Wallet', 'npm ci', 'npm run dev']

// Full reload on edit in dev. HMR can leave old animations running.
import.meta.hot?.accept(() => location.reload())

type LandingProps = {
  mode: 'none' | 'locked' | 'wallet'
  mainRef: Ref<HTMLElement>
  openWallet: () => void
}

const does = [
  'Send and receive on {count} networks, all mainnet.',
  'Swaps coins across networks, Monero included.',
  'Test-runs a transaction before you sign it and flags risky token approvals, on Ethereum and other EVM networks.',
  'Signs with a Ledger, BitBox02 or Trezor plugged into your computer.',
  'Locks itself when you leave, from instant to 30 minutes.',
  'Your own RPC for any network.',
  'Connects to apps through WalletConnect.',
]

const doesnt = [
  'No account, no email, no sign up.',
  'No analytics, ads or trackers.',
  'No IP address passed on to node providers. Tor mode hides it from the Still server too.',
  'No fee of its own on sends or swaps. You only pay the network and the swap service.',
  'No scripts or fonts loaded from other sites.',
  'No buy with card, because that needs KYC.',
  'No independent audit yet, we’re working on getting one. Start small for now.',
]

// Label, value. Values with real words get translated, the rest read the same everywhere.
const spec: [label: string, value: string, words?: boolean][] = [
  ['Vault encryption', 'AES-256-GCM'],
  ['Argon2id memory per password guess', '64 MB'],
  ['Where your phrase is kept', 'This device only', true],
  ['Trackers or analytics', '0'],
  ['Open-source license', 'MIT'],
  ['Independent audit', 'In progress', true],
]

export function Landing({ mode, mainRef, openWallet }: LandingProps) {
  const action = mode === 'none' ? t('Create a wallet') : mode === 'locked' ? t('Unlock wallet') : t('Open wallet')
  const root = useRef<HTMLDivElement>(null)
  const [scrolled, setScrolled] = useState(false)
  const [active, setActive] = useState('')
  const [copied, setCopied] = useState('')
  const copiedTimer = useRef(0)
  const copyStep = (step: string) => {
    void copyText(step).then(() => {
      setCopied(step)
      window.clearTimeout(copiedTimer.current)
      copiedTimer.current = window.setTimeout(() => setCopied(''), 1600)
    }, () => {})
  }
  useEffect(() => () => window.clearTimeout(copiedTimer.current), [])
  // Keep the clicked nav item active while scrolling past other sections.
  const navTarget = useRef<string | null>(null)
  const scrollToSection = (id: string) => (event: { preventDefault: () => void }) => {
    event.preventDefault()
    const section = document.getElementById(id)
    if (!section) return
    navTarget.current = id
    setActive(id)
    smoothScrollTo(section, () => {
      navTarget.current = null
      section.focus({ preventScroll: true })
    })
  }

  // Works with: 1 row once the first 8 fit side by side (more join as it widens), else 2 rows of 4 to 10. Same item size at every width. Fixed priority order.
  useEffect(() => {
    const inner = root.current?.querySelector<HTMLElement>('.chains-inner')
    const grid = inner?.querySelector<HTMLElement>('.chain-logos')
    if (!inner || !grid) return
    const fit = () => {
      const items = [...grid.children] as HTMLElement[]
      const box = getComputedStyle(grid)
      // Room for the coins inside the outlined box.
      const full = inner.clientWidth - parseFloat(box.paddingLeft) - parseFloat(box.paddingRight) - parseFloat(box.borderLeftWidth) - parseFloat(box.borderRightWidth)
      const gap = parseFloat(box.columnGap)
      let sizes: number[] = []
      const measure = (short: boolean) => {
        grid.classList.toggle('is-short', short)
        grid.classList.add('is-measuring')
        sizes = items.map((item) => item.offsetWidth)
        grid.classList.remove('is-measuring')
      }
      const width = (cols: number) => Array.from({ length: cols }, (_, column) => Math.max(...sizes.slice(0, cols * 2).filter((_, index) => index % cols === column))).reduce((sum, value) => sum + value, 0) + gap * (cols - 1)
      const row = (count: number) => sizes.slice(0, count).reduce((sum, value) => sum + value, 0) + gap * (count - 1)
      const plan = (short: boolean) => {
        measure(short)
        // One row only with full names, once the first 8 fit side by side.
        if (!short && row(8) <= full) {
          let cols = 8
          while (cols < items.length && row(cols + 1) <= full) cols++
          return { cols, shown: cols }
        }
        let cols = Math.min(10, Math.floor(items.length / 2))
        while (cols > 4 && width(cols) > full) cols--
        return { cols, shown: cols * 2, fits: width(cols) <= full }
      }
      // Full names once 4 per row fit, else tickers 4 + 4 (phones).
      const named = plan(false)
      const short = 'fits' in named && !named.fits
      if (short) measure(true)
      const { cols, shown } = short ? { cols: 4, shown: 8 } : named
      items.forEach((item, index) => { item.hidden = index >= shown })
      grid.style.setProperty('--cols', String(cols))
    }
    fit()
    void document.fonts.ready.then(fit)
    const observer = new ResizeObserver(fit)
    observer.observe(inner)
    return () => observer.disconnect()
  }, [])

  // Track hover manually while the page or market row scrolls under a still mouse (:hover only updates after scrolling stops).
  useEffect(() => {
    if (!matchMedia('(hover: hover) and (pointer: fine)').matches) return
    let x = -1, y = -1, frame = 0
    let current: Element | null = null
    const check = () => {
      frame = 0
      const point = x < 0 ? null : document.elementFromPoint(x, y)
      const target = point?.closest('.hover-card') ?? null
      if (target === current) return
      current?.classList.remove('is-hover')
      target?.classList.add('is-hover')
      current = target
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(check) }
    const move = (event: PointerEvent) => { if (event.pointerType !== 'mouse') return; x = event.clientX; y = event.clientY; schedule() }
    const leave = () => { x = -1; schedule() }
    addEventListener('pointermove', move, { passive: true })
    // Capture so sideways scrolls inside the market row count too (scroll doesn't bubble up to window)
    addEventListener('scroll', schedule, { passive: true, capture: true })
    document.addEventListener('pointerleave', leave)
    return () => { cancelAnimationFrame(frame); removeEventListener('pointermove', move); removeEventListener('scroll', schedule, { capture: true }); document.removeEventListener('pointerleave', leave) }
  }, [])

  // Header shadow on scroll, plus the active section.
  useEffect(() => {
    let frame = 0
    const update = () => {
      frame = 0
      setScrolled(scrollY > 8)
      const header = document.querySelector<HTMLElement>('.landing-header')?.offsetHeight ?? 0
      const probe = header + innerHeight * .3
      let current = ''
      for (const id of ['features', 'security-section', 'about']) {
        const top = document.getElementById(id)?.getBoundingClientRect().top
        if (top !== undefined && top <= probe) current = id
      }
      if (innerHeight + scrollY >= document.documentElement.scrollHeight - 4) current = 'about'
      if (!navTarget.current) setActive(current)
    }
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(update) }
    update()
    addEventListener('scroll', onScroll, { passive: true })
    addEventListener('resize', onScroll)
    return () => { cancelAnimationFrame(frame); removeEventListener('scroll', onScroll); removeEventListener('resize', onScroll) }
  }, [])

  // Market row fades in when it scrolls into view, every time.
  useEffect(() => {
    const items = root.current?.querySelectorAll<HTMLElement>('.reveal') ?? []
    if (!('IntersectionObserver' in window)) { items.forEach((item) => item.classList.add('is-visible')); return }
    // Show at 12% visible, reset once fully offscreen.
    const observer = new IntersectionObserver((entries) => entries.forEach((entry) => {
      if (entry.intersectionRatio >= .12) entry.target.classList.add('is-visible')
      // Once fully offscreen the next reveal draws the lines again, tab switch or not.
      else if (!entry.isIntersecting) entry.target.classList.remove('is-visible', 'is-switched')
    }), { rootMargin: '0px 0px -8% 0px', threshold: [0, .12] })
    items.forEach((item) => observer.observe(item))
    return () => observer.disconnect()
  }, [])

  // Footer: in the page while scrolling, fixed once at the very end (same spot) so the end-of-page bounce moves the page, not the footer. The page keeps a gap the footer's height so the layout is the same as before.
  useEffect(() => {
    const page = root.current
    const footer = page?.querySelector<HTMLElement>('.landing-footer')
    if (!page || !footer) return
    const doc = document.documentElement
    const pin = () => footer.classList.toggle('is-pinned', scrollY >= doc.scrollHeight - doc.clientHeight - 1)
    const size = () => { page.style.setProperty('--landing-foot', `${footer.offsetHeight}px`); pin() }
    size()
    const sizes = new ResizeObserver(size)
    sizes.observe(footer)
    sizes.observe(page)
    addEventListener('scroll', pin, { passive: true })
    addEventListener('resize', pin)
    return () => { sizes.disconnect(); removeEventListener('scroll', pin); removeEventListener('resize', pin) }
  }, [])

  // Extension popup without a wallet: just the top part, not the whole homepage in a 600px window.
  return <div className={popup && mode === 'none' ? 'landing landing--popup' : 'landing'} ref={root}>
    <header className={`landing-header${scrolled ? ' is-scrolled' : ''}`}>
      <div className="landing-container landing-header-inner">
        <a className="landing-brand" href={homeHref} aria-label={t('Still home')} onClick={(event) => { if (extension ? ['', '#about'].includes(location.hash) : ['/', '/about'].includes(location.pathname)) { event.preventDefault(); navTarget.current = null; smoothScrollTo(0) } }}><Brand /></a>
        <nav aria-label={t('Site')} className="landing-nav">
          <a className="landing-nav-link" aria-current={active === 'features' ? 'true' : undefined} href="#features" onClick={scrollToSection('features')}>{t('Features')}</a>
          <a className="landing-nav-link" aria-current={active === 'security-section' ? 'true' : undefined} href="#security-section" onClick={scrollToSection('security-section')}>{t('Security')}</a>
          <a className="landing-nav-link" aria-current={active === 'about' ? 'true' : undefined} href="#about" onClick={scrollToSection('about')}>{t('About')}</a>
          <button className="button primary landing-button" type="button" onClick={openWallet}>{action}</button>
        </nav>
      </div>
    </header>

    <main id="main-content" ref={mainRef} tabIndex={-1} className="landing-main">
      <section className="landing-hero" aria-labelledby="landing-title">
        <div className="landing-container landing-hero-inner">
          <div className="landing-copy">
            <h1 id="landing-title">{t('Crypto')}{' '}<br />{t('kept still.')}</h1>
            <p>{t('A privacy first wallet for Bitcoin, Ethereum, Solana and more. Your keys stay on your device and there is no account to make.')}</p>
            <div className="landing-actions">
              <button className="button primary landing-button landing-button--big" type="button" onClick={openWallet}>{action}<ArrowRight size={19} /></button>
            </div>
          </div>
          <PhoneMockup />
        </div>
      </section>

      <section className="landing-chains" aria-label={t('Supported networks')}>
        <div className="landing-container chains-inner">
          <span>{t('Works with')}</span>
          <div className="chain-logos">
            {worksWith.map((coin) => <span key={coin.id}>{coin.chain ? <Coin chain={coin.chain} /> : <span className="coin coin--token" style={{ background: coin.color }} aria-hidden="true"><b data-len={Math.min(coin.symbol.length, 5)}>{coin.symbol}</b></span>}<span className="chain-name">{coin.name}</span><span className="chain-symbol">{coin.symbol}</span></span>)}
          </div>
        </div>
        <p className="chains-more">{t('and more')}</p>
      </section>

      <section id="features" tabIndex={-1} className="landing-section landing-container does" aria-label={t('Features')}>
        <div>
          <h2>{t('What it does')}</h2>
          <ul className="plain-list plain-list--yes">
            {does.map((text) => <li key={text}><Check size={18} aria-hidden="true" />{t(text, { count: Object.keys(networks).length })}</li>)}
          </ul>
        </div>
        <div>
          <h2>{t('What it doesn’t do')}</h2>
          <ul className="plain-list plain-list--no">
            {doesnt.map((text) => <li key={text}><X size={18} aria-hidden="true" />{t(text)}</li>)}
          </ul>
        </div>
      </section>

      <section id="security-section" tabIndex={-1} className="landing-security" aria-labelledby="security-title">
        <div className="landing-container security-inner">
          <div>
            <h2 id="security-title">{t('How your keys are kept')}</h2>
            <p>{t('Still encrypts your recovery phrase with your password right in the browser. Nobody at ow2 can see it, reset it or move your funds. Write the phrase down when you set up, because it is the only way back in.')}</p>
          </div>
          <dl className="spec">
            {spec.map(([label, value, words]) => <div key={label}><dt>{t(label)}</dt><dd>{words ? t(value) : value}</dd></div>)}
          </dl>
        </div>
      </section>

      <MarketSection action={mode === 'none' ? t('Watch it in Still') : action} openWallet={openWallet} />

      <section className="landing-section landing-container open-source" aria-labelledby="open-source-title">
        <div>
          <h2 id="open-source-title">{t('Read every line')}</h2>
          <p>{t('Still is MIT licensed and the full source is public on GitHub. Check how it works, build it yourself or help make it better.')}</p>
          <p>{t('Offline ways to use Still are on the way, so you can keep your keys even further from the internet.')}</p>
          <a className="landing-community" href={github} target="_blank" rel="noreferrer">
            <svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true" fill="currentColor"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" /></svg>
            vewler/Still-Wallet <ArrowRight size={18} />
          </a>
        </div>
        <ol className="build-steps">
          {buildSteps.map((step) => <li key={step}>
            <div>
              <button type="button" aria-label={copied === step ? t('Copied') : t('Copy')} onClick={() => copyStep(step)}>
                <span key={String(copied === step)} className="label-swap label-fade">{copied === step ? <Check size={16} /> : <Copy size={16} />}</span>
              </button>
              <code className="mono">{step}</code>
            </div>
          </li>)}
        </ol>
      </section>

      <section className="landing-about landing-container" aria-labelledby="extension-title">
        <h2 id="extension-title">{t('Still as an extension')}</h2>
        <div>
          <p>{t('Still also runs as an extension for Chrome, Brave, Edge and other Chromium browsers. All of its code ships inside the extension, so none of it loads from a website when you open it.')}</p>
          <p>{t('Same wallet, same look. The download and install steps are on GitHub.')}</p>
          <a className="landing-community" href={extensionRepo} target="_blank" rel="noreferrer">
            <svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true" fill="currentColor"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" /></svg>
            vewler/Still-Wallet-Extension <ArrowRight size={18} />
          </a>
        </div>
      </section>

      <section id="about" className="landing-about landing-container" aria-labelledby="about-title" tabIndex={-1}>
        <h2 id="about-title">{t('About Still')}</h2>
        <div>
          <p>{t('ow2 created Still as an open-source wallet for people who want to hold their own keys and choose how they connect to a network.')}</p>
          <p>{t('Still is privacy first. No sign up, no tracking, and your keys never leave your device. There is no buy with card either, because that needs KYC.')}</p>
          <a className="landing-community" href={discord} target="_blank" rel="noreferrer">{t('Join the Discord')} <ArrowRight size={18} /></a>
        </div>
      </section>

    </main>

    <footer className="landing-footer landing-container">
      <span><strong>Still</strong> <small className="landing-build">{t('build')} {import.meta.env.VITE_BUILD}</small></span>
      <span className="landing-footer-links"><a href="#faq">{t('FAQ')}</a><a href="#credits">{t('Credits')}</a><a href="#privacy">{t('Privacy Policy')}</a><a href="#terms">{t('Terms of Service')}</a><a href="/LICENSE.txt" target="_blank" rel="noreferrer">{t('MIT License')}</a></span>
    </footer>
  </div>
}

/** Static wallet preview, numbers are made up. */
function PhoneMockup() {
  const wrap = useRef<HTMLDivElement>(null)
  // 3D tilt that follows the mouse. Not on touch.
  useEffect(() => {
    const element = wrap.current
    if (!element || !matchMedia('(hover: hover) and (pointer: fine)').matches) return
    let frame = 0
    const move = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse') return
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const x = event.clientX / innerWidth - .5
        const y = event.clientY / innerHeight - .5
        element.style.setProperty('--tilt-x', `${(-y * 9.375).toFixed(2)}deg`)
        element.style.setProperty('--tilt-y', `${(x * 12.5).toFixed(2)}deg`)
      })
    }
    addEventListener('pointermove', move, { passive: true })
    return () => { cancelAnimationFrame(frame); removeEventListener('pointermove', move) }
  }, [])
  // The screen is drawn at the app's real 390px width, scaled down to the phone's screen.
  const screen = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = screen.current
    if (!element) return
    const fit = () => element.style.setProperty('--s', String(element.clientWidth / 390))
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  return <div className="phone-wrap" aria-hidden="true" ref={wrap}>
    <div className="phone-tilt"><div className="phone">
      <div className="phone-notch" />
      <div className="phone-screen" ref={screen}><div className="phone-app">
        <div className="phone-top">
          <span className="phone-account"><span className="phone-avatar">👁️</span><b>{t('Wallet {number}', { number: 1 })}<ChevronDown /></b></span>
          <span className="phone-icons"><Eye /><LockKeyhole /></span>
        </div>
        <div className="phone-balance">$24,680<span>.42</span></div>
        <div className="phone-change"><span>+$1,135.70</span><i>+4.82%</i><span>{t('today')}</span></div>
        <div className="phone-actions">
          <span><QrCode />{t('Receive')}</span><span><ArrowUp />{t('Send')}</span><span><Shuffle />{t('Swap')}</span>
        </div>
        <div className="phone-list-head"><span>{t('Tokens')}</span><RefreshCw /><SlidersHorizontal /></div>
        <div className="phone-tokens">
          {([['bitcoin', 'Bitcoin', '0.1154 BTC', '$10,734.20', '+5.38%'], ['ethereum', 'Ethereum', '2.84 ETH', '$8,912.64', '+5.60%'], ['solana', 'Solana', '24 SOL', '$2,976.00', '+3.87%'], ['litecoin', 'Litecoin', '9.6 LTC', '$885.48', '−0.84%'], ['bnb', 'BNB Chain', '1.3 BNB', '$1,172.10', '+1.12%']] as const).map(([chain, name, amount, usd, change]) => <div key={chain}>
            <Coin chain={chain} /><span><b>{name}</b><small>Mainnet · {amount}</small></span><span><strong>{usd}</strong><small className={change.startsWith('−') ? 'down' : undefined}>{change}</small></span>
          </div>)}
        </div>
        <div className="phone-tabbar"><i /><House /><Activity /><ChartLine /><Settings /></div>
      </div></div>
    </div></div>
    <div className="float-card float-card--one hover-card"><ShieldCheck size={18} /><span><b>{t('Vault locked')}</b><small>{t('Encrypted on device')}</small></span></div>
    <div className="float-card float-card--two hover-card"><span className="float-dot" /><span><b>{t('Sent {amount}', { amount: '0.25 ETH' })}</b><small>{t('Confirmed')}</small></span></div>
  </div>
}

type MarketCoin = { id: string; name: string; symbol: string; price: number; change: number; rank: number; points: number[] }
const changeOver = (points: number[]) => (points[points.length - 1] - points[0]) / points[0] * 100
type MarketEntry = { id?: unknown; name?: unknown; symbol?: unknown; current_price?: unknown; price_change_percentage_24h?: unknown; market_cap_rank?: unknown; sparkline_in_7d?: { price?: unknown } }
type Picks = { top: string[]; movers: string[] }
const stable = new Set(['usd-coin', 'tether', 'dai'])
/** Only used if the daily lists can't load: the original coin list, sorted live. */
const landingCoins = new Set(['bitcoin', 'ethereum', 'solana', 'binancecoin', 'ripple', 'hyperliquid', 'monero', 'usd-coin', 'tether', 'chainlink', 'dai'])

/** Market row: the day's Top tokens and Top movers with their 7d line, price and change. */
function MarketSection({ action, openWallet }: { action: string; openWallet: () => void }) {
  const [coins, setCoins] = useState<MarketCoin[]>()
  const [tab, setTab] = useState<'top' | 'movers'>('top')
  // Card keys run from this offset, so a card keeps the coin that was on screen there (see switchTab).
  const [keyShift, setKeyShift] = useState(0)
  const [picks, setPicks] = useState<Picks>()
  // Paused network requests cover the landing page too: say so instead of loading forever.
  const [paused] = useState(() => readPreferences().offline)
  const stage = useRef<HTMLDivElement>(null)
  const glide = useRef(0)
  // Card index the arrows are heading to, null when the row is at rest.
  const target = useRef<number | null>(null)

  useEffect(() => {
    if (paused) return
    const controller = new AbortController()
    // A busy price provider fails the odd call, try twice more before showing the message.
    const load = async <T,>(path: string, tries = 3): Promise<T> => {
      for (let attempt = 0; ; attempt++) {
        try {
          const response = await fetch(api(path), { signal: controller.signal, credentials: 'omit', referrerPolicy: 'no-referrer' })
          if (response.ok) return await response.json() as T
          await response.body?.cancel()
          throw new Error('Market data unavailable')
        } catch (problem) {
          if (controller.signal.aborted || attempt >= tries - 1) throw problem
          await new Promise((done) => setTimeout(done, attempt ? 6000 : 2500))
        }
      }
    }
    // The day's lists, picked by the server at 00:00 New York time. Without them the row sorts itself like before.
    const daily = load<Picks>('/api/market/picks', 2).catch(() => undefined)
    load<MarketEntry[]>('/api/market/sparklines?currency=usd')
      .then(async (data) => {
        if (!Array.isArray(data)) throw new Error('Market data unavailable')
        const week: MarketCoin[] = data.flatMap((entry) => {
          const raw = entry.sparkline_in_7d?.price
          const points = Array.isArray(raw) ? raw.map(Number).filter(Number.isFinite) : []
          if (typeof entry.id !== 'string' || typeof entry.current_price !== 'number' || points.length < 2) return []
          return [{
            id: entry.id, name: String(entry.name ?? entry.id), symbol: String(entry.symbol ?? '').toUpperCase(), price: entry.current_price,
            change: changeOver(points), rank: Number(entry.market_cap_rank) || 9999, points,
          }]
        })
        const lists = await daily
        if (controller.signal.aborted) return
        // Line and % both cover 7d.
        setCoins(week)
        setPicks(Array.isArray(lists?.top) && Array.isArray(lists?.movers) ? lists : undefined)
      })
      .catch(() => { if (!controller.signal.aborted) setCoins([]) })
    return () => controller.abort()
  }, [])

  const byId = new Map((coins ?? []).map((coin) => [coin.id, coin]))
  // Movers in order of the 7d move the cards show, biggest first.
  const listFor = (which: 'top' | 'movers') => picks ? which === 'top' ? picks.top.flatMap((id) => byId.get(id) ?? []) : picks.movers.flatMap((id) => byId.get(id) ?? []).sort((a, b) => Math.abs(b.change) - Math.abs(a.change))
    : (coins ?? []).filter((coin) => landingCoins.has(coin.id) && (which === 'top' || !stable.has(coin.id)))
      .sort((a, b) => which === 'top' ? a.rank - b.rank : Math.abs(b.change) - Math.abs(a.change))
  const list = listFor(tab)
  // Tab switch: cards stay put and each one crossfades to the new tab's coin.
  const switchTab = (next: 'top' | 'movers') => {
    if (next === tab) return
    // Lines only crossfade from now on, they don't draw in from the left again (until the row leaves the screen).
    stage.current?.classList.add('is-switched')
    // A shorter list clamps the scroll and pulls cards into view that showed another coin off screen.
    // Shift the keys by the same number of cards so each visible card fades from the coin that was really shown there.
    const row = stage.current?.querySelector<HTMLElement>('.market-row')
    const cards = row ? row.querySelectorAll<HTMLElement>('.market-card') : []
    const nextLength = listFor(next).length
    if (row && cards.length > 1 && nextLength > 0 && nextLength < cards.length) {
      const width = cards[1].offsetLeft - cards[0].offsetLeft
      const max = row.scrollWidth - row.clientWidth - (cards.length - nextLength) * width
      const moved = width > 0 ? Math.round((row.scrollLeft - Math.max(0, max)) / width) : 0
      if (moved > 0) setKeyShift((shift) => shift + moved)
    }
    setTab(next)
  }
  // Arrows: a press while gliding retargets from where the row is headed, so fast clicks keep moving without snapping back.
  const scroll = (direction: number) => {
    const row = stage.current?.querySelector<HTMLElement>('.market-row')
    const cards = row ? [...row.querySelectorAll<HTMLElement>('.market-card')] : []
    if (!row || cards.length < 2) return
    // Exact snap positions so turning snapping back on never shifts a pixel.
    const base = row.getBoundingClientRect().left + parseFloat(getComputedStyle(row).scrollPaddingLeft) - row.scrollLeft
    const max = row.scrollWidth - row.clientWidth
    const stops = cards.map((card) => Math.max(0, Math.min(max, card.getBoundingClientRect().left - base)))
    const from = row.scrollLeft
    const index = target.current ?? stops.reduce((best, stop, at) => Math.abs(stop - from) < Math.abs(stops[best] - from) ? at : best, 0)
    // Past the end every stop is clamped to max: step to the next distinct one.
    let next = index
    while (next + direction >= 0 && next + direction < stops.length && Math.abs(stops[next + direction] - stops[index]) < 1) next += direction
    next = Math.max(0, Math.min(stops.length - 1, next + direction))
    const to = stops[next]
    if (Math.abs(to - stops[index]) < 1) {
      // At the end: nudge and spring back (only once the row is at rest).
      if (target.current !== null) return
      const push = direction * 12
      row.animate([{ transform: 'none' }, { transform: `translateX(${-push}px)` }, { transform: `translateX(${push * .4}px)` }, { transform: `translateX(${-push * .15}px)` }, { transform: 'none' }], { duration: 320, easing: 'ease-out' })
      return
    }
    target.current = next
    cancelAnimationFrame(glide.current)
    row.style.scrollSnapType = 'none'
    const start = performance.now()
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / 360)
      // Ease-out, no overshoot.
      row.scrollLeft = from + (to - from) * (1 - (1 - t) ** 5)
      if (t < 1) glide.current = requestAnimationFrame(tick)
      else { row.style.scrollSnapType = ''; target.current = null }
    }
    glide.current = requestAnimationFrame(tick)
  }


  return <section className="landing-section landing-container market" aria-labelledby="market-title">
    <div className="section-head">
      <h2 id="market-title">{t('Watch the market')}</h2>
      <p className="market-intro">{t('Every token Still supports, with live prices, 7 day moves and charts from a day to a year, right next to your balances.')}</p>
    </div>
    <div className="market-bar">
      <div className="market-tabs" role="group" aria-label={t('Sort tokens')} style={{ '--i': tab === 'top' ? 0 : 1 } as CSSProperties}>
        <span aria-hidden="true" />
        <button type="button" aria-pressed={tab === 'top'} onClick={() => switchTab('top')}>{t('Top tokens')}</button>
        <button type="button" aria-pressed={tab === 'movers'} onClick={() => switchTab('movers')}>{t('Top movers')}</button>
      </div>
      <div className="market-arrows">
        <button type="button" aria-label={t('Scroll back')} onClick={() => scroll(-1)}><ArrowLeft size={18} /></button>
        <button type="button" aria-label={t('Scroll forward')} onClick={() => scroll(1)}><ArrowRight size={18} /></button>
      </div>
    </div>
    <div ref={stage} className="market-stage reveal"><div className="market-row" role="list">
      {paused ? <p className="market-empty">{t('Network requests are paused, so charts can’t load. Turn them back on in Settings.')}</p>
        : coins === undefined ? Array.from({ length: 4 }, (_, index) => <div key={index} className="market-card market-card--loading" role="listitem" />)
        : list.length === 0 ? <p className="market-empty">{t('Prices are unavailable right now.')}</p>
        : list.map((coin, index) => {
          const network = Object.values(networks).find((entry) => entry.priceId === coin.id)
          const token = network ? undefined : tokens.find((entry) => entry.priceId === coin.id)
          const up = coin.change >= 0
          const priceText = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', ...(coin.price < .01 ? { maximumSignificantDigits: 4 } : { maximumFractionDigits: coin.price < 1 ? 4 : 2 }) }).format(coin.price)
          const changeText = `${up ? '+' : '−'}${Math.abs(coin.change).toFixed(2)}%`
          return <article key={index + keyShift} className="market-card hover-card" role="listitem">
            <header><CrossFade id={coin.id} ms={250}>{network ? <Coin chain={network.chain} /> : token ? <TokenIcon token={token} /> : null}</CrossFade><span><strong><CrossFade id={coin.name} ms={250}>{coin.name}</CrossFade></strong><small><CrossFade id={coin.symbol} ms={250}>{coin.symbol}</CrossFade></small></span></header>
            <CrossFade id={coin.id} ms={250}><MorphLine points={coin.points} up={up} least={.03} label={t('{name} price over 7 days', { name: coin.name })} /></CrossFade>
            <footer>
              <strong><CrossFade id={priceText} ms={250}>{priceText}</CrossFade></strong>
              <small className={up ? 'up' : 'down'}><CrossFade id={changeText} ms={250}>{changeText}</CrossFade> <span className="market-range">7D</span></small>
            </footer>
          </article>
        })}
    </div></div>
    <div className="market-cta-wrap"><button className="button secondary landing-button market-cta" type="button" onClick={openWallet}>{action}<ArrowRight size={17} /></button></div>
  </section>
}

