import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type Ref } from 'react'
import { Activity, ArrowLeft, ArrowRight, ArrowUp, BatteryFull, ChartLine, Check, ChevronDown, Copy, EllipsisVertical, Eye, House, LockKeyhole, Mic, PanelRight, Pencil, Plus, Puzzle, QrCode, RefreshCw, RotateCw, ScanSearch, Search, Settings, ShieldCheck, Shuffle, SlidersHorizontal, Wifi, X } from 'lucide-react'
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
import type { DeviceName } from './device3d'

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

  // Footer: scrolls in with the page, but the end-of-page bounce doesn't move it. The page keeps a gap the footer's height for it.
  // Chrome ties it to the scroll position in CSS (is-linked), so it never waits on this script. Pinning from a scroll event lands a few frames into the bounce, the footer moved and then snapped back.
  // Safari and browsers without scroll timelines still pin it at the very end (same spot).
  useEffect(() => {
    const page = root.current
    const footer = page?.querySelector<HTMLElement>('.landing-footer')
    if (!page || !footer) return
    const doc = document.documentElement
    const linked = CSS.supports('animation-timeline: scroll()') && !('GestureEvent' in window)
    footer.classList.toggle('is-linked', linked)
    const pin = () => { if (!linked) footer.classList.toggle('is-pinned', scrollY >= doc.scrollHeight - doc.clientHeight - 1) }
    const size = () => { page.style.setProperty('--landing-foot', `${footer.offsetHeight}px`); pin() }
    // A fixed footer below the screen can't be scrolled to by the browser when Tab lands on one of its links.
    const focus = (event: FocusEvent) => { if (linked && (event.target as Element).matches(':focus-visible')) scrollTo(0, doc.scrollHeight) }
    size()
    const sizes = new ResizeObserver(size)
    sizes.observe(footer)
    sizes.observe(page)
    footer.addEventListener('focusin', focus)
    addEventListener('scroll', pin, { passive: true })
    addEventListener('resize', pin)
    return () => { sizes.disconnect(); footer.removeEventListener('focusin', focus); removeEventListener('scroll', pin); removeEventListener('resize', pin) }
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
            <GithubMark />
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

      <section className="landing-container landing-extension" aria-labelledby="extension-title">
        <LaptopMockup />
        <h2 id="extension-title">{t('Still as an extension')}</h2>
        <div>
          <p>{t('Still also runs as an extension for Chrome, Brave, Edge and other Chromium browsers. All of its code ships inside the extension, so none of it loads from a website when you open it.')}</p>
          <p>{t('Same wallet, same look. The download and install steps are on GitHub.')}</p>
          <a className="landing-community" href={extensionRepo} target="_blank" rel="noreferrer">
            <GithubMark />
            vewler/Still-Wallet-Extension <ArrowRight size={18} />
          </a>
        </div>
      </section>

      <section id="about" className="landing-about" aria-labelledby="about-title" tabIndex={-1}>
        <div className="landing-container about-inner">
          <div>
            <h2 id="about-title">{t('About Still')}</h2>
            <p>{t('ow2 created Still as an open-source wallet for people who want to hold their own keys and choose how they connect to a network.')}</p>
            <p>{t('Still is privacy first. No sign up, no tracking, and your keys never leave your device. There is no buy with card either, because that needs KYC.')}</p>
          </div>
          <div className="about-discord">
            <DiscordMark />
            <h3>{t('Talk to us on Discord')}</h3>
            <p>{t('Updates get posted there. Bugs and ideas go in the bug report channel.')}</p>
            <a href={discord} target="_blank" rel="noreferrer">{t('Join the Discord')}</a>
          </div>
        </div>
      </section>

    </main>

    <footer className="landing-footer landing-container">
      <span><strong>Still</strong> <small className="landing-build">{t('build')} {import.meta.env.VITE_BUILD}</small></span>
      <span className="landing-footer-links"><a href="#faq">{t('FAQ')}</a><a href="#credits">{t('Credits')}</a><a href="#privacy">{t('Privacy Policy')}</a><a href="#terms">{t('Terms of Service')}</a><a href="/LICENSE.txt" target="_blank" rel="noreferrer">{t('MIT License')}</a></span>
    </footer>
  </div>
}

/** What iOS draws over the app: clock, island, signal, wifi, battery and the home bar. */
function PhoneStatus() {
  return <div className="phone-ios">
    <b>9:41</b>
    <i className="phone-island" />
    <span>
      <svg viewBox="0 0 19 12" width="19" height="12"><rect y="8" width="3.2" height="4" rx="1" /><rect x="5.2" y="5.5" width="3.2" height="6.5" rx="1" /><rect x="10.4" y="2.8" width="3.2" height="9.2" rx="1" /><rect x="15.6" width="3.2" height="12" rx="1" /></svg>
      <svg viewBox="0 0 17 12" width="17" height="12"><path d="M8.5 2.4c2.4 0 4.5.9 6.1 2.5.1.1.3.1.4 0l1.2-1.2c.1-.1.1-.3 0-.5a11 11 0 0 0-15.4 0c-.1.2-.1.4 0 .5L2 4.9c.1.1.3.1.4 0a8.7 8.7 0 0 1 6.1-2.5zM8.5 6.4c1.3 0 2.5.5 3.4 1.3.1.1.3.1.5 0l1.2-1.2c.1-.1.1-.3 0-.5a7.4 7.4 0 0 0-10.2 0c-.1.2-.1.4 0 .5l1.2 1.2c.2.1.4.1.5 0 .9-.8 2.1-1.3 3.4-1.3zM10.9 9c.1-.1.1-.3 0-.4a3.7 3.7 0 0 0-4.8 0c-.1.1-.1.3 0 .4l2.2 2.2c.1.1.3.1.4 0z" /></svg>
      <svg viewBox="0 0 27 13" width="27" height="13"><rect x=".5" y=".5" width="23" height="12" rx="3.8" fill="none" stroke="currentColor" opacity=".4" /><path d="M25 4.3v4.4c.9-.4 1.5-1.2 1.5-2.2s-.6-1.800-1.5-2.2z" opacity=".45" /><rect x="2" y="2" width="20" height="9" rx="2.5" /></svg>
    </span>
    <i className="phone-homebar" />
  </div>
}

function GithubMark() {
  return <svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true" fill="currentColor"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" /></svg>
}

function DiscordMark() {
  return <svg viewBox="0 0 24 24" width="40" height="40" aria-hidden="true" fill="currentColor"><path d="M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z" /></svg>
}

/** The laptop shows Chrome's own new tab page, so it has the logos Chrome has there. */
function GoogleLogo() {
  return <svg className="google-logo" viewBox="0 0 272 92" fill="currentColor"><path d="M115.75 47.18c0 12.77-9.99 22.18-22.25 22.18s-22.25-9.41-22.25-22.18C71.25 34.32 81.24 25 93.5 25s22.25 9.32 22.25 22.18zm-9.74 0c0-7.98-5.79-13.44-12.51-13.44S80.99 39.2 80.99 47.18c0 7.9 5.79 13.44 12.51 13.44s12.51-5.55 12.51-13.44z" /><path d="M163.75 47.18c0 12.77-9.99 22.18-22.25 22.18s-22.25-9.41-22.25-22.18c0-12.85 9.99-22.18 22.25-22.18s22.25 9.32 22.25 22.18zm-9.74 0c0-7.98-5.79-13.44-12.51-13.44s-12.51 5.46-12.51 13.44c0 7.9 5.79 13.44 12.51 13.44s12.51-5.55 12.51-13.44z" /><path d="M209.75 26.34v39.82c0 16.38-9.66 23.07-21.08 23.07-10.75 0-17.22-7.19-19.66-13.07l8.48-3.53c1.51 3.61 5.21 7.87 11.17 7.87 7.31 0 11.84-4.51 11.84-13v-3.19h-.34c-2.18 2.69-6.38 5.04-11.68 5.04-11.09 0-21.25-9.66-21.25-22.09 0-12.52 10.16-22.26 21.25-22.26 5.29 0 9.49 2.35 11.68 4.96h.34v-3.61h9.25zm-8.56 20.92c0-7.81-5.21-13.52-11.84-13.52-6.72 0-12.35 5.71-12.35 13.52 0 7.73 5.63 13.36 12.35 13.36 6.63 0 11.84-5.63 11.84-13.36z" /><path d="M225 3v65h-9.5V3h9.5z" /><path d="M262.02 54.48l7.56 5.04c-2.44 3.61-8.32 9.83-18.48 9.83-12.6 0-22.01-9.74-22.01-22.18 0-13.19 9.49-22.18 20.92-22.18 11.51 0 17.14 9.16 18.98 14.11l1.01 2.52-29.65 12.28c2.27 4.45 5.8 6.72 10.75 6.72 4.96 0 8.4-2.44 10.92-6.14zm-23.27-7.98l19.82-8.23c-1.09-2.77-4.37-4.7-8.23-4.7-4.95 0-11.84 4.37-11.59 12.93z" /><path d="M35.29 41.41V32H67c.31 1.64.47 3.58.47 5.68 0 7.06-1.93 15.79-8.15 22.01-6.05 6.3-13.78 9.66-24.02 9.66C16.32 69.35.36 53.89.36 34.91.36 15.93 16.32.47 35.3.47c10.5 0 17.98 4.12 23.6 9.49l-6.64 6.64c-4.03-3.78-9.49-6.72-16.97-6.72-13.86 0-24.7 11.17-24.7 25.03 0 13.86 10.84 25.03 24.7 25.03 8.99 0 14.11-3.61 17.39-6.89 2.66-2.66 4.41-6.46 5.1-11.65l-22.49.01z" /></svg>
}

/** The logo drawn in an 18 px box of its own. From brand.svg, with its far bigger numbers, Chrome on a Mac drops the x at this size. */
function StillMark() {
  return <svg viewBox="0 0 18 18" fill="#fff"><path d="M1.99 5.64h3.02L11.56.8v16.4l-6.55-4.67H1.99a1.54 1.54 0 0 1-1.53-1.54V7.18a1.54 1.54 0 0 1 1.53-1.54Z" /><path d="m13.39 6.95 3.87 3.87m0-3.87-3.87 3.87" fill="none" stroke="#fff" strokeWidth=".97" strokeLinecap="round" /></svg>
}

function ChromeMark() {
  return <svg className="chrome-mark" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10" /><circle cx="12" cy="12" r="4" /><path d="M21.17 8H12M3.95 6.06L8.54 14M10.88 21.94L15.46 14" /></svg>
}

/**
 * The phone or the laptop: a picture of the body with the real screen (HTML) on top. With a mouse the picture is swapped
 * for the 3D model as soon as that is loaded, see device3d.ts. Both come from scripts/devices.py.
 */
function Device({ name, width, height, children }: { name: DeviceName; width: number; height: number; children: ReactNode }) {
  const host = useRef<HTMLDivElement>(null)
  const screen = useRef<HTMLDivElement>(null)
  const [loaded, setLoaded] = useState(false)
  useLayoutEffect(() => {
    const element = host.current
    if (!element) return
    const fit = () => element.style.setProperty('--k', String(element.clientWidth / 1000))
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    const [body, display] = [host.current, screen.current]
    if (!body || !display || !matchMedia('(hover: hover) and (pointer: fine)').matches) return
    const stop = new AbortController()
    // After the page itself is done, and only once it gets close
    const near = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return
      near.disconnect()
      const load = () => { if (!stop.signal.aborted) import('./device3d').then(({ showDevice }) => showDevice(name, body, display, stop.signal)).catch(() => { /* the picture stays */ }) }
      if (document.readyState === 'complete') load()
      else addEventListener('load', load, { once: true, signal: stop.signal })
    }, { rootMargin: '800px' })
    near.observe(body)
    return () => { near.disconnect(); stop.abort() }
  }, [name])
  return <div className={`device device--${name}${loaded ? ' is-loaded' : ''}`} ref={host}>
    <img src={`/brand/${name}.webp`} alt="" width={width} height={height} loading={name === 'phone' ? 'eager' : 'lazy'} decoding="async" onLoad={() => setLoaded(true)} />
    <div className="device-screen" ref={screen}><div>{children}</div></div>
  </div>
}

/** Static wallet preview, numbers are made up. */
function PhoneMockup() {
  return <div className="phone-wrap" aria-hidden="true">
    <div className="phone"><Device name="phone" width={760} height={1543}><HomeScreen /><PhoneStatus /></Device></div>
    <div className="float-card float-card--one hover-card"><ShieldCheck size={18} /><span><b>{t('Vault locked')}</b><small>{t('Encrypted on device')}</small></span></div>
    <div className="float-card float-card--two hover-card"><span className="float-dot" /><span><b>{t('Sent {amount}', { amount: '0.25 ETH' })}</b><small>{t('Confirmed')}</small></span></div>
  </div>
}

/** The wallet Home with made up numbers, shared by the phone and the extension popup on the laptop. */
function HomeScreen({ popup = false }: { popup?: boolean }) {
  return <div className={popup ? 'phone-app phone-app--popup' : 'phone-app'}>
    <div className="phone-top">
      <span className="phone-account"><span className="phone-avatar">👁️</span><b>{t('Wallet {number}', { number: 1 })}<ChevronDown /></b></span>
      <span className="phone-icons">{popup && <PanelRight />}<Eye /><LockKeyhole /></span>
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
  </div>
}

/** A MacBook Air with Chrome open and the Still extension popup showing. The screen is 1280×832 HTML, so it follows the language. */
function LaptopMockup() {
  return <div className="laptop" aria-hidden="true"><Device name="laptop" width={1720} height={1479}>
      <div className="mac-menubar">
        <span><b>Chrome</b><span>{t('File')}</span><span>{t('Edit')}</span><span>{t('View')}</span><span>{t('Window')}</span><span>{t('Help')}</span></span>
        <span><Wifi /><BatteryFull /><span>9:41</span></span>
      </div>
      <div className="browser">
        <div className="browser-tabs"><span className="browser-lights"><i /><i /><i /></span><span className="browser-tab"><ChromeMark /><span>{t('New Tab')}</span><X /></span><Plus /></div>
        <div className="browser-bar">
          <ArrowLeft /><ArrowRight /><RotateCw />
          <span className="browser-address"><Search />{t('Search Google or type a URL')}</span>
          <span className="browser-tools"><Puzzle /><span className="browser-still"><StillMark /></span><span className="browser-profile" /><EllipsisVertical /></span>
        </div>
        <div className="browser-page">
          <GoogleLogo />
          <span className="browser-search"><Search /><span>{t('Search Google or type a URL')}</span><Mic /><ScanSearch /></span>
          <span className="browser-add"><i><Plus /></i>{t('Add shortcut')}</span>
          <span className="browser-customize"><Pencil />{t('Customize Chrome')}</span>
        </div>
        <div className="browser-popup"><HomeScreen popup /></div>
      </div>
      <div className="laptop-notch" />
  </Device></div>
}

type MarketCoin = { id: string; name: string; symbol: string; price: number; change: number; rank: number; points: number[] }
const changeOver = (points: number[]) => (points[points.length - 1] - points[0]) / points[0] * 100
type MarketEntry = { id?: unknown; name?: unknown; symbol?: unknown; current_price?: unknown; price_change_percentage_24h?: unknown; market_cap_rank?: unknown; sparkline_in_7d?: { price?: unknown } }
type Picks = { top: string[]; movers: string[] }
const stable = new Set(['usd-coin', 'tether', 'dai'])
/** Only used if the daily lists can't load: the original coin list, sorted live. */
const landingCoins = new Set(['bitcoin', 'ethereum', 'solana', 'binancecoin', 'ripple', 'hyperliquid', 'monero', 'usd-coin', 'tether', 'chainlink', 'dai'])

/** About how wide a price is, in em: every digit is as wide as the $, dots and commas are narrower. */
const priceWidth = (text: string) => [...text].reduce((sum, char) => sum + (/[.,]/.test(char) ? .29 : .65), 0)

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
              <strong><CrossFade id={priceText} ms={250}><span className="market-price" style={{ '--price': priceWidth(priceText), '--change': changeText.length } as CSSProperties}>{priceText}</span></CrossFade></strong>
              <small className={up ? 'up' : 'down'}><CrossFade id={changeText} ms={250}>{changeText}</CrossFade> <span className="market-range">7D</span></small>
            </footer>
          </article>
        })}
    </div></div>
    <div className="market-cta-wrap"><button className="button secondary landing-button market-cta" type="button" onClick={openWallet}>{action}<ArrowRight size={17} /></button></div>
  </section>
}

