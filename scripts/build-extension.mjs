// Builds the browser extension (Chrome, Brave, Edge and other Chromium browsers) from this code:
// dist-extension/ is the unpacked extension, release/still-wallet-extension-<version>.zip the download.
// `--store` makes the Chrome Web Store upload instead: no "key" in the manifest (the store gives the extension its own ID),
// zipped as release/store/still-wallet-chrome-web-store-<version>.zip so the GitHub release job never picks it up.
// Every file is inside the extension, nothing is loaded from a server. Network calls go to the stillwallet.net gateway like the site.
// Same commit, same zip: the build time is the commit time and zip entries are sorted with fixed dates.
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'

const root = new URL('..', import.meta.url).pathname
const store = process.argv.includes('--store')
const out = join(root, 'dist-extension')

let epoch = process.env.SOURCE_DATE_EPOCH
if (!epoch) {
  try { epoch = execFileSync('git', ['log', '-1', '--format=%ct'], { cwd: root }).toString().trim() } catch { epoch = String(Math.floor(Date.now() / 1000)) }
}
// The version is the build time (UTC), so every wallet change gets a newer extension version: 2026.1208.1844.33.
const time = new Date(Number(epoch) * 1000)
const version = [time.getUTCFullYear(), (time.getUTCMonth() + 1) * 100 + time.getUTCDate(), time.getUTCHours() * 100 + time.getUTCMinutes(), time.getUTCSeconds()].join('.')
execFileSync(process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), 'build', '--mode', 'extension'], {
  cwd: root, stdio: 'inherit', env: { ...process.env, SOURCE_DATE_EPOCH: epoch },
})

// Website-only files. Chrome also refuses any name that starts with "_" (except _locales).
for (const file of ['_headers', 'robots.txt', 'sitemap.xml', 'llms.txt']) rmSync(join(out, file), { force: true })

const manifest = JSON.parse(readFileSync(join(root, 'extension/manifest.json'), 'utf8'))
manifest.version = version
if (store) delete manifest.key
// STILL_GATEWAY (tests only) points the build at another gateway, like a local `npm start`.
if (process.env.STILL_GATEWAY) manifest.host_permissions = [`${new URL(process.env.STILL_GATEWAY).origin}/*`]
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
cpSync(join(root, 'extension/_locales'), join(out, '_locales'), { recursive: true })
cpSync(join(root, 'extension/icons'), join(out, 'icons'), { recursive: true })

// The toolbar popup is the same page, marked so it gets a fixed popup size and the side panel button.
// The site preloads its logo for the landing page. Extension pages often show no logo (an open wallet), and Chrome lists an unused preload as an error.
const page = readFileSync(join(out, 'index.html'), 'utf8').replace(/\s*<link rel="preload" as="image" href="\/icons\/brand\.svg"[^>]*>/, '')
if (!page.includes('<html lang="en" ')) throw new Error('index.html has no <html lang="en"> tag to mark.')
if (page.includes('as="image"')) throw new Error('The logo preload is still in the extension pages.')
writeFileSync(join(out, 'index.html'), page)
writeFileSync(join(out, 'popup.html'), page.replace('<html lang="en" ', '<html lang="en" data-popup '))
// Chrome's side panel: same page again, it fills whatever width the user drags the panel to.
writeFileSync(join(out, 'sidepanel.html'), page.replace('<html lang="en" ', '<html lang="en" data-side-panel '))

const files = []
const walk = (dir) => {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path)
    else files.push(relative(out, path).split(sep).join('/'))
  }
}
walk(out)
const reserved = files.filter((file) => file.split('/').some((part) => part.startsWith('_') && part !== '_locales'))
if (reserved.length) throw new Error(`Chrome won't load files starting with "_": ${reserved.join(', ')}`)
if (files.some((file) => /(^|\/)sw\.js$|workbox-/.test(file))) throw new Error('A service worker ended up in the extension build.')

// Plain zip writer: deflate, sorted entries, every date 1980-01-01, no extra fields.
const local = []
const central = []
let offset = 0
for (const file of files) {
  const data = readFileSync(join(out, file))
  const packed = deflateRawSync(data, { level: 9 })
  const name = Buffer.from(file)
  const crc = crc32(data)
  const header = Buffer.alloc(30)
  header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x0800, 6); header.writeUInt16LE(8, 8)
  header.writeUInt16LE(0, 10); header.writeUInt16LE(0x21, 12); header.writeUInt32LE(crc, 14)
  header.writeUInt32LE(packed.length, 18); header.writeUInt32LE(data.length, 22); header.writeUInt16LE(name.length, 26); header.writeUInt16LE(0, 28)
  local.push(header, name, packed)
  const entry = Buffer.alloc(46)
  entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(0x0800, 8); entry.writeUInt16LE(8, 10)
  entry.writeUInt16LE(0, 12); entry.writeUInt16LE(0x21, 14); entry.writeUInt32LE(crc, 16); entry.writeUInt32LE(packed.length, 20); entry.writeUInt32LE(data.length, 24)
  entry.writeUInt16LE(name.length, 28); entry.writeUInt32LE(offset, 42)
  central.push(entry, name)
  offset += header.length + name.length + packed.length
}
const directory = Buffer.concat(central)
const end = Buffer.alloc(22)
end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10)
end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16)
const folder = store ? join(root, 'release', 'store') : join(root, 'release')
mkdirSync(folder, { recursive: true })
const zip = join(folder, store ? `still-wallet-chrome-web-store-${version}.zip` : `still-wallet-extension-${version}.zip`)
writeFileSync(zip, Buffer.concat([...local, directory, end]))
const sha = execFileSync('sha256sum', [zip]).toString().split(' ')[0]
console.log(`\n${relative(root, zip)}  ${files.length} files  sha256 ${sha}`)
