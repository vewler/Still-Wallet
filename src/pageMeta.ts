// Title, description and canonical path of every page meant for search. The worker writes them into the HTML it serves for
// that path (search engines read that first), the app sets them again when you move between pages. English here, the app
// translates them.
export type PageHead = { title: string; description: string; path: string }

const home: PageHead = {
  title: 'Still Wallet',
  description: 'Still Wallet is a privacy first, open-source, self-custody crypto wallet for Bitcoin, Ethereum, Solana, Monero and more. No sign up, no KYC, no tracking.',
  path: '/',
}

export const pageHeads = {
  landing: home,
  about: home,
  privacy: { title: 'Still Wallet', description: 'Still Wallet has no sign-up, analytics or trackers. Your wallet data stays on your device.', path: '/privacy' },
  terms: { title: 'Still Wallet', description: 'The terms for using Still Wallet, a self-custody crypto wallet.', path: '/terms' },
  credits: { title: 'Still Wallet', description: 'The people and open-source projects behind Still Wallet.', path: '/credits' },
  faq: { title: 'Still Wallet', description: 'Answers about Still Wallet, a privacy first self-custody crypto wallet: where your keys are kept, KYC, Monero, swaps, fees and Tor.', path: '/faq' },
} satisfies Record<string, PageHead>

/** The page a served path belongs to, or undefined for wallet screens and unknown paths (those stay out of search). */
export function pageHeadOf(pathname: string): PageHead | undefined {
  const name = pathname.slice(1).replace(/\/+$/, '')
  if (name === '' || name === 'index.html') return pageHeads.landing
  return Object.hasOwn(pageHeads, name) ? pageHeads[name as keyof typeof pageHeads] : undefined
}
