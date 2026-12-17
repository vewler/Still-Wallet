# Still by ow2

Privacy first self-custody wallet for 46 mainnets that runs in the browser, installs as a PWA and comes as a Chrome/Brave extension. No account, no tracking, no card buying. Keys live in an encrypted vault on your device. The Node server serves the app and relays chain and price requests. [Discord](https://discord.gg/ow2)

## Run locally

Needs Node 24+ and npm.

```sh
npm ci
npm run dev
```

Open the URL Vite prints. `/` is the landing page, the wallet is at `/wallet`. Wallet stuff needs HTTPS or localhost. To test on a phone on the same Wi-Fi use `npm run dev:phone` and trust the local cert.

## Checks

```sh
npm run check   # TypeScript
npm test        # signing, submission and gateway tests against local fixtures
npm run build   # type-check + production build
```

## Deploy

### Cloudflare Workers

Live at [stillwallet.net](https://stillwallet.net/). The Chrome/Brave extension is in [vewler/Still-Wallet-Extension](https://github.com/vewler/Still-Wallet-Extension) (built with `npm run build:extension`). Cloudflare serves the Vite build as static assets and the Worker handles `/api/*`. Config is in `wrangler.jsonc`.

Every push to `main` builds and deploys automatically through Cloudflare Workers Builds (`npm run build`, then `npx wrangler deploy`). To deploy by hand:

```sh
npm run build
npx wrangler login
npx wrangler deploy
```

Put provider keys in Worker secrets.

### Plain Node

Any Node host with HTTPS on a fixed domain. From the project root:

```sh
npm ci --include=dev
npm run build
npm start
```

Binds to `0.0.0.0:8080` unless you set `HOST`/`PORT`. Health check is `GET /api/health`. The process needs `dist/`, `server/` and the source tree. If there's a proxy in front, keep the original Host header and don't log RPC requests (paths and bodies carry wallet addresses). The server answers to `localhost` and plain IP addresses. To serve it on a domain, set `STILL_HOST` to that name (comma separated for more than one), other names get a 421.

`/api` has a per-client rate limit (`STILL_RATE_LIMIT`), queues market calls and serves recently cached prices while the price API throttles you. For a public deploy you'll still want provider quotas.

The app calls same-origin `/api/rpc/*` and `/api/market/*`, so deploying only `dist/` won't work. `npm run preview` serves the build with the API locally.

Public providers work out of the box but can rate-limit. Override any of them with an HTTPS URL:

- `STILL_RPC_<CHAIN>`: one per network, named after the chain in `src/networks.ts` (`STILL_RPC_BITCOIN` is an Esplora-compatible API, `STILL_RPC_ETHEREUM`, `STILL_RPC_BASE`, `STILL_RPC_BNB` and the other EVM chains are JSON-RPC, `STILL_RPC_SOLANA` and `STILL_RPC_XRP` their mainnet JSON-RPC)
- `STILL_RPC_MONERO`: a monerod RPC (restricted is fine). Proxied at the site root (`/json_rpc`, `/getblocks.bin`, ...) because the wallet's WASM client drops URL paths
- `STILL_COINGECKO_DEMO_KEY` or `STILL_COINGECKO_PRO_KEY`: prices and charts
- `STILL_EXOLIX_KEY`: optional Exolix API key (Exolix works without one)
- `STILL_RATE_LIMIT`: requests per client per minute on `/api` (default 1200)
- `STILL_DEBUG_CODE`: salted hash of the passcode that unlocks Settings > Debug mode (`hashDebugCode` in `server/debugAccess.ts` makes one, `debugPublicKey` of it goes in `DEBUG_ACCESS_KEY` in `src/debugAccess.ts`). Not set = debug mode stays locked, except in `npm run dev`
- `STILL_TRUST_PROXY=1`: behind a reverse proxy, take the client IP from `X-Forwarded-For`

Keep keys in your host's secret settings. A custom RPC set inside the app is called straight from the browser, so it needs CORS.

## What it supports

Send and receive on 46 mainnets: Bitcoin, Ethereum, Solana, XRP Ledger (with optional destination tags), BNB Chain, Monero, Litecoin, Dogecoin, Tron, TON and the rest in `src/networks.ts`, plus the tokens in `src/tokens.ts` and any token you import by contract address.

Swaps between coins and networks go through NEAR Intents (21 networks): the coins are sent to a one-time deposit address and the swapped coins land in the wallet. Swaps on the same network on Ethereum and Base use Uniswap v2. Swaps with Monero go through Exolix at a fixed rate. HyperEVM can't be swapped.

BIP-39 recovery, multiple wallets from one phrase (with names and emoji), live balances in your currency with 24h change, charts, QR codes, a review step before signing, a test run of every transaction before signing on Ethereum, BNB Chain, Base, Arbitrum, Optimism, Polygon and other EVM networks (`eth_simulateV1`, shows what moves and flags risky token approvals), local signing, address book, connected apps through WalletConnect, Ledger, Trezor and BitBox02 hardware wallets, and several languages. Optional account protection wipes the vault after 5 wrong passwords in a row, and auto-lock can be set to lock the moment the app loses focus. Activity only shows transactions sent from that browser, use an explorer for incoming ones.

BTC sends spend confirmed outputs of the shown address. Solana token sends use the associated token account and show the SOL rent if the recipient doesn't have one yet. Swaps need liquidity, show the minimum output for the slippage you picked (Auto, 0.5% to 3% or your own), and Uniswap swaps of a token might need a separate approval first. XMR runs on monero-ts (a 3.7 MB WASM worker, loaded only when Monero is on Home or you send XMR): the view key scans blocks on the device through the node proxy, the scan cache is stored encrypted in IndexedDB, and sends use the wallet's normal RingCT transactions and fee. Scanning starts at block 3,812,000, when Still added XMR, so XMR sent to this phrase earlier (e.g. via a Trezor) won't show. Receive addresses and the app shell work offline; balances, quotes and sending need a provider.

## Security and privacy

- Keys are derived in the browser. EVM `m/44'/60'/0'/0/n`, Solana `m/44'/501'/n'/0'`, Bitcoin `m/84'/0'/n'/0/0`, XRP `m/44'/144'/n'/0/0`, Monero SLIP-10 ed25519 `m/44'/128'/n'` with spend key = sc_reduce32(node key) and view key = H(spend), same as Trezor, `n` from 0. Recovery uses the same paths and an empty BIP-39 passphrase.
- The phrase is encrypted with AES-256-GCM, key from the password with Argon2id (64 MiB, 3 passes). Wallets saved before that used PBKDF2-HMAC-SHA-256 at 600,000 iterations and move over at the next password unlock. The vault is tied to the site's origin and clearing site data deletes it, so keep an offline backup of the phrase and use a strong password.
- Once unlocked the keys are in browser memory. A compromised host, injected script, extension or device can grab them, so only use it on an origin, browser and device you trust.
- Privacy first. No analytics, no accounts, no fiat onramp. Whoever hosts Still can see your IP and what's in RPC requests (public addresses, swap quotes, signed transactions) while passing them on. The server doesn't log them, sends providers no header about the sender, and its rate limits count by a keyed hash of the IP, not the IP. On Cloudflare, Workers Logs, traces and Logpush are switched off in `wrangler.jsonc`. A custom RPC set in the app sees those requests directly. With Tor on in Settings, every request goes through Tor instead. History and settings stay in browser storage.
- The browser extension builds are reproducible: `npm run build:extension` with the release's `SOURCE_DATE_EPOCH` gives the exact same zip, and every [extension release](https://github.com/vewler/Still-Wallet-Extension/releases) lists its SHA-256.
- Not audited. `npm test` checks signing and submission against fixtures. Everything runs on mainnet with real money, so try a new deploy with a fresh wallet and a small amount first.

MIT licensed. The Still mark is based on artwork from ow2.
