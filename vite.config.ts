import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'
import basicSsl from '@vitejs/plugin-basic-ssl'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createGateway } from './server/gateway.ts'

// Local dev uses the same public vars as the worker (WalletConnect project id, RPC overrides).
for (const [key, value] of Object.entries((JSON.parse(readFileSync(new URL('./wrangler.jsonc', import.meta.url), 'utf8')) as { vars?: Record<string, string> }).vars ?? {})) process.env[key] ??= value

// Backup for the full policy in public/_headers, which also covers the key and Monero workers (a meta tag doesn't).
// connect-src stays open to https: and local http because custom RPCs can be any HTTPS host or the user's own local node.
// data: is the Tor client's WASM (bundled as data URLs), the snowflake hosts are the bridges it reaches Tor through.
const csp = [
  "default-src 'self'",
  // WASM in the page itself is the Tor client (Settings > Privacy > Tor).
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self' data: https: wss://relay.walletconnect.org wss://relay.walletconnect.com wss://snowflake.torproject.net wss://snowflake.bamsoftware.com http://localhost:* http://127.0.0.1:*",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')

// `npm run build:extension` builds the browser extension from the same code (mode "extension", see scripts/build-extension.mjs).
// It sets SOURCE_DATE_EPOCH to the commit time, so the same commit always gives the same files.
const builtAt = process.env.SOURCE_DATE_EPOCH ? new Date(Number(process.env.SOURCE_DATE_EPOCH) * 1000) : new Date()

// The BitBox02 library ships its own USB code, which also talks to a helper app on localhost. Still gives it its own
// (src/hw/bitboxHid.ts): WebHID only, and it picks the BitBox02 among the devices this site may use.
function bitboxUsb(): Plugin {
  const own = fileURLToPath(new URL('./src/hw/bitboxHid.ts', import.meta.url))
  return {
    name: 'still-bitbox-usb',
    enforce: 'pre',
    resolveId(source, importer) {
      if (source === './webhid.js' && importer && /bitbox-api[\\/]bitbox_api_bg\.js/.test(importer)) return own
    },
  }
}

// Other languages are a file of their own, which the app only asks for once its main code runs.
// This tiny script picks the language the same way src/i18n.tsx does and starts that download with the page,
// so a translated first screen doesn't wait one more round trip.
function localePreload(): Plugin {
  let file = ''
  return {
    name: 'still-locale-preload',
    apply: 'build',
    enforce: 'pre',
    generateBundle: {
      order: 'pre',
      handler(_options, bundle) {
        const files: Record<string, string> = {}
        for (const chunk of Object.values(bundle)) {
          const code = chunk.type === 'chunk' && chunk.isDynamicEntry ? /[\\/]src[\\/]locales[\\/]([a-z]+)\.ts$/.exec(chunk.facadeModuleId ?? '')?.[1] : undefined
          if (code) files[code] = `/${chunk.fileName}`
        }
        if (!Object.keys(files).length) this.error('No language files found to preload.')
        // Saved choice first, else the first device language Still has (English needs no file).
        const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => a < b ? -1 : 1))
        const source = `(function(){try{var f=${JSON.stringify(sorted)},h=function(x){return typeof x==='string'&&f.hasOwnProperty(x)},l=localStorage.getItem('still.language');if(l!=='en'&&!h(l)){l='en';for(var t of navigator.languages&&navigator.languages.length?navigator.languages:[navigator.language]){var b=(t||'').toLowerCase().split('-')[0];if(b==='en'||h(b)){l=b;break}}}if(h(l)){var k=document.createElement('link');k.rel='modulepreload';k.crossOrigin='';k.href=f[l];document.head.appendChild(k)}}catch(e){}})()\n`
        file = `assets/language-${createHash('sha256').update(source).digest('base64url').slice(0, 8)}.js`
        this.emitFile({ type: 'asset', fileName: file, source })
      },
    },
    transformIndexHtml() {
      if (!file) throw new Error('The language preload script was not built before the page.')
      return [{ tag: 'script', attrs: { async: true, src: `/${file}` }, injectTo: 'head' }]
    },
  }
}

export default defineConfig(({ mode }) => ({
  // The key worker has lazy imports, which only ES module workers can split.
  worker: { format: 'es' },
  define: {
    'import.meta.env.VITE_BUILD': JSON.stringify(builtAt.toISOString().slice(5, 16).replace('T', ' ')),
    __STILL_EXTENSION__: JSON.stringify(mode === 'extension'),
    __STILL_GATEWAY__: JSON.stringify(mode === 'extension' ? process.env.STILL_GATEWAY || 'https://stillwallet.net' : ''),
  },
  build: {
    ...(mode === 'extension' ? { outDir: 'dist-extension' } : {}),
    rolldownOptions: {
      output: {
        // WalletConnect chunks get their own prefix so the service worker can leave them to load on demand.
        // Chrome refuses extension files that start with "_", so the extension build drops a leading one from chunk names.
        chunkFileNames: (chunk) => chunk.moduleIds.some((id) => /node_modules[\\/](@walletconnect|@reown)[\\/]/.test(id)) ? 'assets/wc-[hash].js' : mode === 'extension' && chunk.name.startsWith('_') ? `assets/${chunk.name.replace(/^_+/, '') || 'chunk'}-[hash].js` : 'assets/[name]-[hash].js',
        // Lazy chunks share these two with the main bundle. In a chunk of their own, a new build of the app doesn't rename every lazy chunk, so phones only download what really changed.
        // React never changes between builds of the app. In a chunk of its own, an update doesn't download it again.
        codeSplitting: { groups: [{ name: 'shared', test: /vite[\\/]preload-helper|[\\/]src[\\/]passwords\.ts$/ }, { name: 'react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ }] },
      },
    },
  },
  plugins: [
    react(),
    bitboxUsb(),
    // `npm run dev:phone` serves HTTPS on the LAN so a phone can test (crypto needs a secure origin).
    ...(mode === 'phone' || process.env.STILL_HTTPS ? [basicSsl()] : []),
    {
      name: 'still-rpc-gateway',
      configureServer(server) {
        // A prod build on this origin may have left an offline SW serving stale code. In dev /sw.js unregisters it.
        server.middlewares.use('/sw.js', (_request, response) => {
          response.setHeader('Content-Type', 'application/javascript')
          response.setHeader('Cache-Control', 'no-store')
          response.end(`self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => event.waitUntil((async () => {
  for (const key of await caches.keys()) await caches.delete(key)
  await self.registration.unregister()
  for (const client of await self.clients.matchAll({ type: 'window' })) client.navigate(client.url)
})()))`)
        })
        server.middlewares.use(createGateway())
      },
      configurePreviewServer(server) { server.middlewares.use(createGateway()) },
    },
    {
      // The Tor client's byte helpers (@hazae41/*) were written for bundlers that add Node's Buffer.
      // Give just those files the browser Buffer package instead of a global.
      name: 'still-tor-buffer',
      transform(code, id) {
        if (!id.includes('/node_modules/@hazae41/') || !/(?<![\w.$])Buffer\./.test(code)) return
        return { code: `import { Buffer } from 'buffer';\n${code}`, map: null }
      },
    },
    {
      name: 'still-production-csp',
      apply: 'build',
      transformIndexHtml: (html) => html.replace('<meta charset="UTF-8" />', `<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="${csp}" />`),
    },
    {
      // The font is only found once the CSS is parsed. Preloading it starts the download with the page, so text shows in Inter sooner.
      name: 'still-font-preload',
      apply: 'build',
      transformIndexHtml(_html, context) {
        const font = Object.keys(context.bundle ?? {}).find((file) => /inter-latin-wght-normal-[^/]+\.woff2$/.test(file))
        return font ? [{ tag: 'link', attrs: { rel: 'preload', as: 'font', type: 'font/woff2', href: `/${font}`, crossorigin: '' }, injectTo: 'head' }] : []
      },
    },
    localePreload(),
    // The extension ships every file inside itself and updates through the browser, so no service worker.
    ...(mode === 'extension' ? [{
      name: 'still-extension-no-sw',
      resolveId: (id: string) => id === 'virtual:pwa-register' ? '\0still-no-sw' : undefined,
      load: (id: string) => id === '\0still-no-sw' ? 'export const registerSW = () => async () => {}' : undefined,
    }] : [VitePWA({
      registerType: 'prompt',
      injectRegister: null,
      includeAssets: ['icons/brand.svg'],
      includeManifestIcons: false,
      manifest: {
        id: '/',
        name: 'Still Wallet',
        short_name: 'Still Wallet',
        description: 'A privacy-first multi-chain wallet by ow2',
        start_url: '/wallet',
        scope: '/',
        display: 'standalone',
        background_color: '#050505',
        theme_color: '#050505',
        icons: [
          { src: '/icons/still-app-180.png', sizes: '180x180', type: 'image/png', purpose: 'any' },
          { src: '/icons/still-app-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/icons/still-app-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        cleanupOutdatedCaches: true,
        skipWaiting: true,
        clientsClaim: true,
        globPatterns: ['**/*.{js,css,html,png,svg,jpg,woff2,webmanifest,txt,mp3}'],
        // The XMR wallet worker (3.7 MB), WalletConnect and the Tor client load on demand, not on install. Share and touch icons are never shown in the app.
        globIgnores: ['**/monero.worker-*.js', '**/wc-*.js', '**/torEngine-*.js', '**/apple-touch-icon*', 'icons/{apple-touch-icon,still-app-180,still-app-192,still-app-512,still-share-512,icon-192,icon-512,maskable-512,share-512}.png'],
        // Pages load fresh from the network so every open shows the latest build. Offline (or slow, 3s) falls back to the cached page.
        navigateFallback: null,
        directoryIndex: 'no-directory-index',
        runtimeCaching: [{
          urlPattern: ({ request, url }) => request.mode === 'navigate' && !url.pathname.startsWith('/api/'),
          handler: 'NetworkFirst',
          options: { cacheName: 'pages', networkTimeoutSeconds: 3, precacheFallback: { fallbackURL: '/index.html' } },
        }],
      },
    })]),
  ],
}))
