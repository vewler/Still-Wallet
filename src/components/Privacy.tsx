import { Fragment, useEffect, useState, type Ref } from 'react'
import { homeHref } from '../extension'
import { ArrowLeft, ChevronDown } from 'lucide-react'
import { Slot } from './Dialog'
import { Brand } from './Icons'
import { credits, dataSources, supporters, team } from '../credits'
import './landing.css'

/** Header line and shadow once the page is scrolled, same as the homepage header. */
function useScrolledHeader() {
  const [scrolled, setScrolled] = useState(() => scrollY > 8)
  useEffect(() => {
    let frame = 0
    const update = () => { frame = 0; setScrolled(scrollY > 8) }
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(update) }
    update()
    addEventListener('scroll', onScroll, { passive: true })
    return () => { cancelAnimationFrame(frame); removeEventListener('scroll', onScroll) }
  }, [])
  return scrolled ? 'landing-header is-scrolled' : 'landing-header'
}
import { t, tx, useLanguage } from '../i18n'

const updated = 'December 22, 2026'

/** Privacy policy. Keep in sync with what the app does. */
export function PrivacyPolicy({ mainRef, back }: { mainRef: Ref<HTMLElement>; back: string }) {
  const header = useScrolledHeader()
  return <div className="landing">
    <header className={header}>
      <div className="landing-container landing-header-inner">
        <a className="landing-brand" href={homeHref} aria-label={t('Still home')}><Brand /></a>
        <a className="button secondary landing-button" href={back}><ArrowLeft size={16} /> {t('Back')}</a>
      </div>
    </header>

    <main id="main-content" ref={mainRef} tabIndex={-1} className="landing-main landing-container policy">
      <h1>{t('Privacy Policy')}</h1>
      <p className="policy-updated">Last updated {updated}</p>

      <p>Still Wallet (“Still”) is a self-custody crypto wallet made by ow2 and developed by vewler. You can use Still without an account. Your recovery phrase and wallet password stay on your device.</p>

      <h2>What we collect</h2>
      <p>Still has no sign-up, analytics, ads, trackers or crash reporting. The Still host passes your network requests on to chain providers. It doesn’t write your IP address, your wallet addresses or your requests to any log or database, and its request logging is switched off. To stop abuse it counts requests per IP address for one minute. It counts them under a scrambled ID that changes every day, not under the address itself. A few answers stay in memory for up to ten minutes so the same thing isn’t asked twice. Cloudflare, which hosts Still, handles every connection and may keep its own network logs.</p>

      <h2>What stays on your device</h2>
      <p>Still saves the following in your browser’s local storage, on your device only:</p>
      <ul>
        <li>Your recovery phrase, encrypted with your password (AES-256-GCM, key derived with Argon2id using 64 MB of memory). It is never sent anywhere. A decoy wallet, if you set one up, is saved next to it the same way with its own password, so anyone who looks through this storage can see there is a second wallet.</li>
        <li>Your Home coins and their order, imported and found tokens, the address book, spending permissions you gave to connected apps, and a history of transactions submitted from Still so Activity can show their status. These are encrypted with a key from your recovery phrase.</li>
        <li>Wallet names and emojis, your settings (such as language, hidden balances, currency, auto-lock, account protection, Tor and custom RPC addresses), the coins on your Charts tab, the last prices of listed coins, and a count of wrong password attempts if account protection is on. These aren’t encrypted, so anyone with access to this device can read them, but they don’t show what your wallets hold.</li>
      </ul>
      <p>Your password isn’t stored. If you forget it, nobody can recover it. You can erase everything with <strong>Settings → Delete wallet</strong>, or by clearing this site’s data in your browser.</p>

      <h2>Services Still connects to</h2>
      <p>Still uses chain providers and market data services. Their privacy policies apply.</p>
      <ul>
        <li><strong>Network servers.</strong> By default your requests go to the Still host, which passes them on to the chain providers. While it does that it can see your IP address and what the request asks for, like any server you connect to. It doesn’t log or store either, and it doesn’t pass your IP address on. Providers get the wallet addresses, swap quotes and signed transactions in those requests, arriving from a Cloudflare server near you. To keep your IP address from the Still host as well, turn on <strong>Route through Tor</strong> in <strong>Settings</strong>. If you set a custom RPC under <strong>Networks</strong>, requests for that network skip the Still host and go straight to your RPC, which then sees your IP address. You can pause requests in <strong>Settings</strong>.</li>
        <li><strong>Helius.</strong> The Still host forwards Solana requests to Helius. Those requests can contain your Solana address and signed transactions, but not your IP address.</li>
        <li><strong>NEAR Intents.</strong> Only if you swap between coins or networks. The Still host forwards the quote request, which contains the coins, the amount and your wallet addresses for receiving and refunds, but not your IP address. NEAR Intents screens every swap, keeps a record of it with your wallet addresses, and may delay or block a swap it flags. It can share that record with its screening providers and with authorities. Swaps on the same network on Ethereum and Base use Uniswap contracts through the network servers, with no swap service in between.</li>
        <li><strong>Exolix.</strong> Only if you swap with Monero. The Still host asks Exolix for a rate and sets up the swap. That request contains the coins, the amount and your wallet addresses for receiving and refunds, but not your IP address. Exolix sees your deposit and your payout address, like any swap service. It may pause your swap and ask you to verify your identity or show where your funds came from.</li>
        <li><strong>Block explorers.</strong> To find tokens your wallet already holds, the Still host asks public explorers (Blockscout, Routescan and TronGrid) about your address. Spending permissions asks TronGrid about your Tron address and no other explorer. They don’t get your IP address.</li>
        <li><strong>WalletConnect.</strong> Only if you connect an app under <strong>Connected apps</strong>. Your device then talks to the WalletConnect relay directly, so it sees your IP address. Messages between Still and the app are end-to-end encrypted. Still turns off WalletConnect analytics.</li>
        <li><strong>Tor.</strong> Only if you turn on <strong>Route through Tor</strong> in <strong>Settings</strong>. Every request then goes through the Tor network, so the Still host and the providers see a Tor address instead of your IP address. Your device reaches Tor through a public Snowflake bridge, which sees your IP address but only encrypted traffic. Connected apps are paused while Tor is on.</li>
        <li><strong>CoinGecko.</strong> The Still host requests public market data using token identifiers, currency, and chart ranges. Those requests contain no wallet addresses.</li>
      </ul>

      <h2>Public blockchains</h2>
      <p>Transactions you send are recorded on a public blockchain. Anyone can see them, and they can’t be changed or deleted.</p>

      <h2>Hosting and offline use</h2>
      <p>The server that delivers the Still app files may keep standard access logs (such as IP address and time of request), as almost every website does. Still installs a service worker so it can load offline. It only caches the app’s own files.</p>

      <h2>Browser extension</h2>
      <p>The Still extension for Chrome, Brave and other Chromium browsers is the same app with every file inside the extension. It keeps the data listed above in the extension’s own storage on your device, and its network requests go to the Still host at stillwallet.net, the same as the website’s. When you move an open wallet from the toolbar popup to the side panel, the popup leaves it in the browser’s session storage for up to ten seconds so the panel opens without your password. That storage is kept in memory only, never written to disk, can only be read by the extension itself and is cleared when the browser closes. The extension has no service worker, doesn’t read the pages you visit and doesn’t see which sites you open.</p>

      <h2>Your responsibility and no warranty</h2>
      <p>You alone control your wallet. Keep your recovery phrase safe: anyone who has it can take your funds, and without it lost access can’t be restored. Still is open-source software provided “as is”, without warranty of any kind, under the MIT License. It hasn’t had an independent security audit. ow2 and its contributors aren’t liable for lost funds, mistaken transfers, network fees or third-party services. Still is not a bank or exchange and doesn’t give financial advice.</p>

      <h2>Children</h2>
      <p>Still isn’t made for children under 13, and we don’t knowingly collect information from anyone.</p>

      <h2>Changes</h2>
      <p>If this policy changes, the new version will be posted here with a new date.</p>

      <h2>Contact</h2>
      <p>Questions? DM <strong>@vewler</strong> on Discord.</p>
    </main>
  </div>
}

const termsUpdated = new Date('2026-12-09T12:00:00Z')

const terms: [heading: string, body: string][] = [
  ['What Still is', 'Still is a self-custody crypto wallet that runs in your browser, made by ow2 and developed by vewler. There is no sign-up and no account. Still never holds your coins, keys or recovery phrase, so we can’t move, freeze or recover your funds.'],
  ['Your keys are your responsibility', 'You alone keep your recovery phrase and password safe. Anyone with your recovery phrase can take your funds, and if you lose it nobody can get your wallet back. Write it down on paper and keep it private.'],
  ['Transactions are final', 'You check and sign every transaction yourself. Transactions on a blockchain can’t be reversed, so always check the address, network and amount before you send. You pay the network fee. Still adds no fee of its own.'],
  ['Swaps', 'Swaps run through services we don’t run: NEAR Intents for swaps between coins and networks, Exolix for swaps with Monero, and Uniswap for some swaps on the same network. Prices can move between the quote and the swap, and these services can be slow, fail or refuse a swap. NEAR Intents screens every swap and may delay or block a swap it flags. Exolix may pause your swap and ask you to verify your identity or show where your funds came from.'],
  ['Mainnet only, no buying', 'Still only works with real coins on mainnet. It doesn’t sell crypto and has no buy with card. Still is not a bank, exchange or broker and doesn’t give financial advice.'],
  ['Other services', 'Still connects to network providers, market data services and, if you use them, apps through WalletConnect. Their own terms apply. Prices and balances can be late or wrong, so don’t rely on them alone.'],
  ['Privacy', 'Still is privacy first: no sign-up, no tracking, no analytics. The {link} explains what is stored and what is sent.'],
  ['Using Still fairly', 'Don’t use Still to break the law, and don’t try to attack, overload or misuse the Still servers. You are responsible for following the laws and tax rules where you live.'],
  ['No warranty', 'Still is open source under the MIT License and is provided “as is”, without warranty of any kind. It hasn’t had an independent security audit. As far as the law allows, ow2, vewler and contributors aren’t liable for lost funds, mistaken transfers, network fees, bugs, outages or other services.'],
  ['Changes', 'Still can change or stop at any time. If these terms change, the new version will be posted here with a new date. Using Still after that means you accept the new terms.'],
]

/** Terms of service (footer link). */
export function TermsPage({ mainRef, back }: { mainRef: Ref<HTMLElement>; back: string }) {
  const header = useScrolledHeader()
  const language = useLanguage()
  return <div className="landing">
    <header className={header}>
      <div className="landing-container landing-header-inner">
        <a className="landing-brand" href={homeHref} aria-label={t('Still home')}><Brand /></a>
        <a className="button secondary landing-button" href={back}><ArrowLeft size={16} /> {t('Back')}</a>
      </div>
    </header>

    <main id="main-content" ref={mainRef} tabIndex={-1} className="landing-main landing-container policy">
      <h1>{t('Terms of Service')}</h1>
      <p className="policy-updated">{t('Last updated {date}', { date: termsUpdated.toLocaleDateString(language, { dateStyle: 'long' }) })}</p>

      <p>{t('These terms apply when you use Still Wallet (“Still”) at stillwallet.net. By using Still you agree to them. If you don’t agree, please don’t use it.')}</p>

      {terms.map(([heading, body]) => <Fragment key={heading}>
        <h2>{t(heading)}</h2>
        <p>{tx(body, { link: <a href="#privacy">{t('Privacy Policy')}</a> })}</p>
      </Fragment>)}

      <h2>{t('Contact')}</h2>
      <p>{tx('Questions? DM {name} on Discord.', { name: <strong>@vewler</strong> })}</p>
    </main>
  </div>
}

/** Credits page (footer link). */
export function CreditsPage({ mainRef, back }: { mainRef: Ref<HTMLElement>; back: string }) {
  const header = useScrolledHeader()
  return <div className="landing">
    <header className={header}>
      <div className="landing-container landing-header-inner">
        <a className="landing-brand" href={homeHref} aria-label={t('Still home')}><Brand /></a>
        <a className="button secondary landing-button" href={back}><ArrowLeft size={16} /> {t('Back')}</a>
      </div>
    </header>

    <main id="main-content" ref={mainRef} tabIndex={-1} className="landing-main landing-container policy">
      <h1>{t('Credits')}</h1>
      <p>{t('Still Wallet by ow2')}. {t('Open source under the MIT License.')}</p>

      <h2>{t('Made by')}</h2>
      <ul className="credits-page-list">
        {team.map(([name, role]) => <li key={name}><span>{name}<br /><small>{t(role)}</small></span></li>)}
      </ul>

      <h2>{t('Supported by')}</h2>
      <ul className="credits-page-list">
        {supporters.map(([name, role]) => <li key={name}><span>{name}<br /><small>{t(role)}</small></span></li>)}
      </ul>

      <h2>{t('Built with')}</h2>
      <ul className="credits-page-list">
        {credits.map(([name, license, use]) => <li key={name}><span>{name}<br /><small>{t(use)}</small></span><em>{license}</em></li>)}
      </ul>
      <p>{t('Thanks to everyone who maintains these projects.')}</p>

      <h2>{t('Data from')}</h2>
      <ul className="credits-page-list">
        {dataSources.map(([name, kind, use]) => <li key={name}><span>{name}<br /><small>{t(use)}</small></span><em>{t(kind)}</em></li>)}
      </ul>
    </main>
  </div>
}

const faq: [question: string, answer: string][] = [
  ['What is Still?', 'A privacy first, self-custody crypto wallet that runs in your browser. There is no account or email: your wallet is a recovery phrase that only you hold.'],
  ['Where are my keys kept?', 'On this device only. Your recovery phrase is encrypted with your password (AES-256-GCM, key derived with Argon2id using 64 MB of memory) and saved in this browser. It is never sent anywhere.'],
  ['I forgot my password. What now?', 'Use “Forgot password” on the lock screen and enter your recovery phrase. If it matches, you pick a new password and keep everything. Nobody else has your password, so without the phrase the only way back in is to delete the wallet and import it again.'],
  ['What if I lose my recovery phrase?', 'Nobody can recover it for you. If you lose the phrase and this browser’s data is cleared or the device is lost, the funds are gone. Write it down on paper and keep it somewhere private.'],
  ['Which networks are supported?', 'More than 40 networks, all on mainnet: Bitcoin, Ethereum, Solana, Litecoin, Monero, XRP Ledger, BNB Chain, Tron, Dogecoin, TON and more, plus popular stablecoins and other tokens. The full list is under Networks in Settings.'],
  ['Does Still charge fees?', 'No. You only pay the network fee, which is shown on the review screen before you sign.'],
  ['How do swaps work?', 'Swaps between coins and networks use NEAR Intents: you send your coins to a one-time deposit address and the new coins land in this wallet, usually within a few minutes. NEAR Intents screens every swap, keeps your wallet addresses and may delay or block a swap it flags. Swaps on the same network on Ethereum and Base use Uniswap v2. You choose the max slippage (0.5% to 3%, or Auto), and Still warns you when a swap gets much less than the market price.'],
  ['Can I swap Monero?', 'Yes. NEAR Intents doesn’t support Monero, so Exolix handles Monero swaps. It may pause your swap and ask you to verify your identity or show where your funds came from. Swaps run at a fixed rate. You send to a one-time deposit address and the new coins land in this wallet, usually within 10 to 30 minutes.'],
  ['Can I use my own RPC?', 'Yes. Open Networks in Settings and add a custom RPC URL for any network. Leave it blank to use the Still gateway.'],
  ['What does account protection do?', 'When it’s on, five wrong passwords in a row erase the wallet from this device. Only turn it on if your recovery phrase is backed up.'],
  ['Does Still track me?', 'No. There are no analytics, ads or trackers. The Privacy Policy lists what gets stored and what gets sent.'],
  ['Is Still a no KYC wallet?', 'Yes. Still never asks for your name, email or ID, and there is no account to make. There is no buy with card either, because that needs KYC. Swap services are separate: Exolix may ask for ID on a Monero swap.'],
  ['Can Still see my IP address?', 'Balance checks and sends go through the Still server, so it sees your IP address while it passes them on, like any website you open. It doesn’t log or store it, and the chain providers never get it. To hide it from the Still server too, turn on Route through Tor in Settings. With your own RPC under Networks, requests for that network skip the Still server and your RPC sees your IP address instead.'],
  ['Does Bitcoin get a new address for each payment?', 'Yes. Receive shows a Bitcoin address that was never paid, and it changes after each payment. Old addresses keep working and all of them count in one balance. New address gives you another one sooner, up to 10 unpaid at a time, so a restore from your recovery phrase finds them all. Two things still link your addresses: a send that spends from several of them shows them together on the blockchain, and the server that checks your balance sees them together. With a hardware wallet, Bitcoin keeps one address.'],
  ['Is Still open source?', 'Yes, under the MIT License.'],
  ['Does Still work with hardware wallets?', 'Yes. Still signs with a Ledger, Trezor (Model T, Safe 3, Safe 5) or BitBox02 plugged into your computer, for Bitcoin, Ethereum and other EVM networks, and Solana (not on BitBox02). Your keys never leave the device. It needs Chrome, Brave, Edge or another Chromium browser on a computer.'],
  ['Does Still check a transaction before I sign it?', 'Yes. On Ethereum, BNB Chain, Base, Arbitrum, Optimism, Polygon and a few other EVM networks, Still test-runs the transaction first and shows which coins and tokens would leave or arrive. It also warns you when something would let another address spend your tokens.'],
  ['How do I stop an app from spending my tokens?', 'Open Spending permissions in Settings. It lists every app and address it finds that may move your tokens or NFTs, and what each could take right now. Tap one and sign to remove it. Removing is a transaction, so you pay a small network fee, shown before you sign. On some networks Still reads your whole history and the list is complete. On the others it checks the coins you hold against the apps it knows, so a permission you gave somewhere else can be missing. The page names those networks.'],
  ['Can I check that the extension is built from the open source code?', 'Yes. Extension builds are reproducible: the same commit always gives the exact same zip. Every release on GitHub lists the zip’s SHA-256, so you can build it yourself and compare.'],
]

/** FAQ, answers animate open/closed. */
export function FaqPage({ mainRef, back }: { mainRef: Ref<HTMLElement>; back: string }) {
  const header = useScrolledHeader()
  const [open, setOpen] = useState<number>()
  return <div className="landing">
    <header className={header}>
      <div className="landing-container landing-header-inner">
        <a className="landing-brand" href={homeHref} aria-label={t('Still home')}><Brand /></a>
        <a className="button secondary landing-button" href={back}><ArrowLeft size={16} /> {t('Back')}</a>
      </div>
    </header>

    <main id="main-content" ref={mainRef} tabIndex={-1} className="landing-main landing-container policy">
      <h1>{t('FAQ')}</h1>
      <ul className="faq-list">
        {faq.map(([question, answer], index) => <li key={question} className={open === index ? 'open' : undefined}>
          <button type="button" aria-expanded={open === index} onClick={() => setOpen(open === index ? undefined : index)}>{t(question)}<ChevronDown size={18} /></button>
          <Slot open={open === index}><p>{t(answer)}</p></Slot>
        </li>)}
      </ul>
      <p>{tx('Still stuck? DM {name} on Discord.', { name: <strong>@vewler</strong> })}</p>
    </main>
  </div>
}

/** Unknown paths, and wallet pages other than /wallet opened with no wallet on this device. */
export function ErrorPage({ mainRef, kind }: { mainRef: Ref<HTMLElement>; kind: 'missing' | 'denied' }) {
  const [code, title, text] = kind === 'missing' ? ['404', 'Page not found', 'This page doesn’t exist or has moved.'] : ['403', 'No access', 'You can’t open this without a wallet on this device. Create or import one first.']
  return <div className="landing">
    <header className="landing-header">
      <div className="landing-container landing-header-inner">
        <a className="landing-brand" href={homeHref} aria-label={t('Still home')}><Brand /></a>
      </div>
    </header>

    <main id="main-content" ref={mainRef} tabIndex={-1} className="landing-main landing-container policy not-found">
      <div className="error-code" aria-hidden="true">{code}</div>
      <h1>{t(title)}</h1>
      <p>{t(text)}</p>
      <a className="button primary landing-button landing-button--big" href={homeHref}><ArrowLeft size={18} /> {t('Back to Still')}</a>
    </main>

  </div>
}
