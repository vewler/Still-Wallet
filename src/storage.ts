import { importNetworks, networks, type Environment, type NetworkId, validateEndpoint } from './networks'
import { cleanLabel, type UserToken } from './tokens'
import { forgetApps } from './walletconnect'

export const VAULT_KEY = 'still.vault.v1'
export const SETTINGS_KEY = 'still.preferences.v1'
const ACTIVITY_PREFIX = 'still.activity.v1.'

/** Only currencies with a sign of their own (not letters like CHF) that CoinGecko serves on every market endpoint, charts included. */
export const currencies = ['usd', 'eur', 'gbp', 'jpy', 'cny', 'inr', 'krw', 'rub', 'try', 'ils', 'vnd', 'php', 'uah', 'ngn', 'thb', 'gel', 'bdt'] as const
export type Currency = typeof currencies[number]

export type Preferences = {
  currency: Currency
  protect: boolean
  hide: boolean
  /** Own addresses show as dots until the eye next to one is tapped. */
  hideAddresses: boolean
  offline: boolean
  autoLock: number
  environment: Environment
  rpc: Partial<Record<NetworkId, string>>
  /** Custom swap slippage in basis points (100 = 1%), set in Settings. Unset = no Custom option. */
  slippage?: number
}

/** Custom slippage limits in basis points: 0.01% to 20%. More than that only feeds bots, a saved higher value counts as not set. */
export const customSlippageRange = [1, 2000] as const
/** From here on (5%) a swap's review shows a red note and takes a second tap. */
export const wideSlippage = 500
export const validCustomSlippage = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= customSlippageRange[0] && (value as number) <= customSlippageRange[1]

const defaults: Preferences = { currency: 'usd', protect: false, hide: false, hideAddresses: false, offline: false, autoLock: 5, environment: 'main', rpc: {} }

export type ActivityItem = {
  hash: string
  network: NetworkId
  to: string
  value: string
  created: number
  status: 'submitted' | 'confirmed' | 'failed' | 'unknown' | 'expired'
  lastValidBlockHeight?: number
  lastLedgerSequence?: number
  /** Sender, for chains that look transactions up by sender (NEAR). */
  from?: string
  asset?: string
  destinationTag?: number
  kind?: 'swap' | 'approval' | 'dapp' | 'receive'
  receive?: { amount: string; minimum: string; symbol: string }
  /** Connected app that asked for it. */
  app?: string
  /** EVM: its place in the sender's line. Tells a dropped transaction from one that is still waiting. */
  nonce?: number
  /** Swaps between networks: the deposit is only the first half. `state` follows the swap service until the coins arrive or come back. */
  swap?: { memo?: string; trade?: string; state: 'pending' | 'done' | 'refunded' | 'failed' }
}

function read<T>(key: string, fallback: T): T {
  try {
    const value = localStorage.getItem(key)
    return value === null ? fallback : JSON.parse(value)
  } catch {
    return fallback
  }
}

function cleanRpc(value: unknown): Preferences['rpc'] {
  const rpc: Preferences['rpc'] = {}
  if (!value || typeof value !== 'object') return rpc
  for (const key of Object.keys(networks) as NetworkId[]) {
    const endpoint = (value as Record<string, unknown>)[key]
    if (typeof endpoint !== 'string') continue
    try { rpc[key] = validateEndpoint(endpoint, networks[key].chain) } catch { /* Ignore corrupted preferences. */ }
  }
  return rpc
}

export function readPreferences(): Preferences {
  const value = read<Partial<Preferences> | null>(SETTINGS_KEY, null)
  if (!value || typeof value !== 'object') return defaults
  const rpc = cleanRpc(value.rpc)
  return {
    currency: currencies.includes(value.currency as Currency) ? value.currency! : defaults.currency,
    protect: value.protect === true || (value.protect as unknown) === 1,
    hide: value.hide === true,
    hideAddresses: value.hideAddresses === true,
    offline: value.offline === true,
    environment: 'main',
    // The 1h option was removed, fall back to the longest one left.
    autoLock: value.autoLock === 60 ? 30 : [0, 1, 5, 15, 30].includes(value.autoLock ?? -1) ? value.autoLock! : defaults.autoLock,
    rpc,
    ...(validCustomSlippage(value.slippage) ? { slippage: value.slippage } : {}),
  }
}

export function savePreferences(value: Preferences) {
  // Account protection is saved as 1, which a tab still running a Still from before 8 December 2026 reads as off. Such a tab can't open
  // a vault locked with Argon2id: it would count the right password as a wrong one and erase the wallet at five.
  localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...value, protect: value.protect ? 1 : false }))
}

/** Settings an older Still saved with account protection on are written again in today's form, see savePreferences. Nothing else changes. */
export function refreshPreferences() {
  const value = read<{ protect?: unknown } | null>(SETTINGS_KEY, null)
  if (!value || typeof value !== 'object' || value.protect !== true) return
  try { savePreferences(readPreferences()) } catch { /* Stays as it was. */ }
}

// Activity is encrypted with a key from the recovery phrase, unreadable while locked.
// Decrypted copy lives in memory, writes are queued in order.
const activity = new Map<string, { key: CryptoKey; items: ActivityItem[] }>()
let writes: Promise<void> = Promise.resolve()
let lastWrite: Promise<void> = Promise.resolve()
// In chunks: Safari caps call arguments at 65536 and a long history is bigger.
function toBase64(data: Uint8Array) {
  let text = ''
  for (let start = 0; start < data.length; start += 0x8000) text += String.fromCharCode(...data.subarray(start, start + 0x8000))
  return btoa(text)
}
const fromBase64 = (data: string) => Uint8Array.from(atob(data), (character) => character.charCodeAt(0))
const activityData = (walletId: string) => new TextEncoder().encode(`still/activity/1/${walletId}`)

function validActivity(value: unknown): ActivityItem[] {
  return Array.isArray(value) ? value.filter((entry) => entry && typeof entry.hash === 'string' && Object.hasOwn(networks, entry.network)) : []
}

export async function loadActivity(walletId: string, key: CryptoKey) {
  // Only the encrypted form counts: a plain list could have been put here by anyone who can write this site's storage.
  const stored = read<{ iv?: unknown; data?: unknown } | null>(ACTIVITY_PREFIX + walletId, null)
  let items: ActivityItem[] = []
  if (stored && typeof stored === 'object' && typeof stored.iv === 'string' && typeof stored.data === 'string') {
    try {
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(stored.iv), additionalData: activityData(walletId) }, key, fromBase64(stored.data))
      items = validActivity(JSON.parse(new TextDecoder().decode(plain)))
    } catch { /* Unreadable history starts empty. */ }
  }
  activity.set(walletId, { key, items })
  return items
}

function persistActivity(walletId: string) {
  const write = async () => {
    const entry = activity.get(walletId)
    if (!entry) return
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: activityData(walletId) }, entry.key, new TextEncoder().encode(JSON.stringify(entry.items)))
    if (activity.get(walletId) === entry) localStorage.setItem(ACTIVITY_PREFIX + walletId, JSON.stringify({ iv: toBase64(iv), data: toBase64(new Uint8Array(data)) }))
  }
  lastWrite = writes.then(write, write)
  writes = lastWrite.catch(() => {})
}

/** Resolves when every queued write is saved (rejects if the last one failed). */
export function activitySaved() {
  return lastWrite
}

export function readActivity(walletId: string): ActivityItem[] {
  return activity.get(walletId)?.items ?? []
}

export function saveActivity(walletId: string, item: ActivityItem) {
  const entry = activity.get(walletId)
  if (!entry) throw new Error('Unlock the wallet to save activity.')
  const items = entry.items.filter((existing) => existing.hash !== item.hash || existing.network !== item.network)
  // Cap at 200 entries.
  entry.items = [item, ...items].sort((a, b) => b.created - a.created).slice(0, 200)
  persistActivity(walletId)
  return entry.items
}

/** Clear decrypted history on lock. */
export function forgetActivity() {
  activity.clear()
}

export function clearActivity(walletId: string) {
  activity.delete(walletId)
  localStorage.removeItem(ACTIVITY_PREFIX + walletId)
}

const NAMES_KEY = 'still.walletNames.v1'
const COUNT_KEY = 'still.walletCount.v1'

export function savedVaultId(): string | undefined {
  const vault = read<{ id?: unknown } | null>(VAULT_KEY, null)
  return vault && typeof vault.id === 'string' ? vault.id : undefined
}

export function normalizeWalletName(value: string) {
  return value.replace(/\s+/g, ' ').trim().slice(0, 24)
}

/** Returns the wallet's saved name, assigning the next "Wallet N" the first time a wallet is seen. */
export function walletName(id: string): string {
  const names = read<Record<string, unknown>>(NAMES_KEY, {})
  const saved = names && typeof names[id] === 'string' ? normalizeWalletName(names[id] as string) : ''
  if (saved) return saved
  const count = Math.max(0, Math.floor(Number(read<unknown>(COUNT_KEY, 0)) || 0)) + 1
  const name = `Wallet ${count}`
  try {
    localStorage.setItem(NAMES_KEY, JSON.stringify({ ...names, [id]: name }))
    localStorage.setItem(COUNT_KEY, JSON.stringify(count))
  } catch { /* Fall back to an unsaved default name. */ }
  return name
}

export function saveWalletName(id: string, value: string) {
  const name = normalizeWalletName(value)
  if (!name) throw new Error('Enter a wallet name.')
  const names = read<Record<string, unknown>>(NAMES_KEY, {})
  localStorage.setItem(NAMES_KEY, JSON.stringify({ ...names, [id]: name }))
  return name
}

const ACCOUNTS_KEY = 'still.accounts.v1'
const FAILURES_KEY = 'still.failedUnlocks.v1'
export const maxUnlockAttempts = 5

/** Wrong-password count, survives reloads. */
export function failedUnlocks() {
  return Math.max(0, Math.floor(Number(read<unknown>(FAILURES_KEY, 0))) || 0)
}

export function saveFailedUnlocks(count: number) {
  if (count) localStorage.setItem(FAILURES_KEY, JSON.stringify(count))
  else localStorage.removeItem(FAILURES_KEY)
}
const EMOJI_KEY = 'still.walletEmoji.v1'
/** Avatar emoji, grouped like a phone emoji keyboard. */
export const emojiCategories: { name: string; emojis: string[] }[] = [
  { name: 'Smileys', emojis: ['😀', '😃', '😄', '😁', '😆', '😅', '🤣', '😂', '🙂', '😉', '😊', '😇', '🥰', '😍', '🤩', '😘', '😋', '😛', '😜', '🤪', '😝', '🤑', '🤗', '🤭', '🤫', '🤔', '🤐', '🤨', '😐', '😑', '😶', '😏', '😒', '🙄', '😬', '😌', '😔', '😪', '🤤', '😴', '😷', '🤒', '🤕', '🤢', '🤮', '🥵', '🥶', '🥴', '😵', '🤯', '🤠', '🥳', '🥸', '😎', '🤓', '🧐', '😕', '😟', '🙁', '😮', '😯', '😲', '😳', '🥺', '😦', '😧', '😨', '😰', '😥', '😢', '😭', '😱', '😖', '😣', '😞', '😓', '😩', '😫', '🥱', '😤', '😡', '😠', '🤬', '😈', '👿', '💀', '☠️', '💩', '🤡', '👹', '👺', '👻', '👽', '👾', '🤖', '😺', '😸', '😹', '😻', '😼', '😽', '🙀', '😿', '😾'] },
  { name: 'People', emojis: ['👁️', '👀', '👋', '🤚', '✋', '🖖', '👌', '🤌', '🤏', '✌️', '🤞', '🤟', '🤘', '🤙', '👈', '👉', '👆', '👇', '☝️', '👍', '👎', '✊', '👊', '🤛', '🤜', '👏', '🙌', '👐', '🤲', '🙏', '✍️', '💅', '💪', '🦾', '🧠', '🫀', '🦷', '🦴', '👅', '👄', '👶', '🧒', '👦', '👧', '🧑', '👱', '👨', '🧔', '👩', '🧓', '👴', '👵', '🥷', '🦸', '🦹', '🧙', '🧚', '🧛', '🧜', '🧝', '🧞', '🧟', '💃', '🕺', '👑', '🎩', '🧢', '👓', '🕶️'] },
  { name: 'Animals', emojis: ['🐶', '🐱', '🐭', '🐹', '🐰', '🦊', '🐻', '🐼', '🐻‍❄️', '🐨', '🐯', '🦁', '🐮', '🐷', '🐸', '🐵', '🙈', '🙉', '🙊', '🐔', '🐧', '🐦', '🐤', '🦆', '🦅', '🦉', '🦇', '🐺', '🐗', '🐴', '🦄', '🐝', '🐛', '🦋', '🐌', '🐞', '🐜', '🦂', '🐢', '🐍', '🦎', '🦖', '🦕', '🐙', '🦑', '🦐', '🦞', '🦀', '🐡', '🐠', '🐟', '🐬', '🐳', '🐋', '🦈', '🐊', '🐅', '🐆', '🦓', '🦍', '🐘', '🦛', '🦏', '🐪', '🦒', '🦘', '🐃', '🐂', '🐄', '🐎', '🐖', '🐏', '🐑', '🦙', '🐐', '🦌', '🐕', '🐩', '🐈', '🐓', '🦃', '🦚', '🦜', '🦢', '🦩', '🐇', '🦝', '🦨', '🦡', '🦦', '🦥', '🐁', '🐿️', '🦔', '🐉', '🐲', '🌵', '🎄', '🌲', '🌴', '🌱', '🌿', '🍀', '🍁', '🍄', '🌸', '🌺', '🌻', '🌹', '🌷', '🌼'] },
  { name: 'Food', emojis: ['🍏', '🍎', '🍐', '🍊', '🍋', '🍌', '🍉', '🍇', '🍓', '🫐', '🍈', '🍒', '🍑', '🥭', '🍍', '🥥', '🥝', '🍅', '🍆', '🥑', '🥦', '🥬', '🥒', '🌶️', '🌽', '🥕', '🧄', '🧅', '🥔', '🍠', '🥐', '🥯', '🍞', '🥖', '🧀', '🥚', '🍳', '🥞', '🧇', '🥓', '🥩', '🍗', '🍖', '🌭', '🍔', '🍟', '🍕', '🥪', '🌮', '🌯', '🥗', '🍝', '🍜', '🍲', '🍛', '🍣', '🍱', '🥟', '🍤', '🍙', '🍚', '🍘', '🍥', '🥮', '🍢', '🍡', '🍧', '🍨', '🍦', '🥧', '🧁', '🍰', '🎂', '🍮', '🍭', '🍬', '🍫', '🍿', '🍩', '🍪', '🥜', '🍯', '🥛', '☕', '🍵', '🧃', '🥤', '🧋', '🍶', '🍺', '🍻', '🥂', '🍷', '🍸', '🍹', '🧉', '🧊'] },
  { name: 'Activity', emojis: ['⚽', '🏀', '🏈', '⚾', '🥎', '🎾', '🏐', '🏉', '🥏', '🎱', '🏓', '🏸', '🏒', '🏑', '🥍', '🏏', '🥅', '⛳', '🏹', '🎣', '🥊', '🥋', '🎽', '🛹', '🛼', '🛷', '⛸️', '🥌', '🎿', '🏂', '🏋️', '🤸', '⛹️', '🤺', '🏄', '🏊', '🚴', '🏆', '🥇', '🥈', '🥉', '🏅', '🎖️', '🎗️', '🎫', '🎟️', '🎪', '🎭', '🎨', '🎬', '🎤', '🎧', '🎼', '🎹', '🥁', '🎷', '🎺', '🎸', '🪕', '🎻', '🎲', '♟️', '🎯', '🎳', '🎮', '🕹️', '🎰', '🧩'] },
  { name: 'Travel', emojis: ['🚗', '🚕', '🚙', '🚌', '🏎️', '🚓', '🚑', '🚒', '🚚', '🚜', '🛵', '🏍️', '🚲', '🛴', '🚨', '🚔', '🚘', '🚖', '🚡', '🚠', '🚃', '🚋', '🚝', '🚄', '🚅', '🚂', '✈️', '🛫', '🛬', '🚀', '🛸', '🚁', '⛵', '🚤', '🛳️', '🚢', '⚓', '🗽', '🗼', '🏰', '🏯', '🎡', '🎢', '🎠', '⛲', '🏖️', '🏝️', '🏜️', '🌋', '⛰️', '🏔️', '🗻', '🏕️', '🏠', '🏡', '🏢', '🏛️', '⛩️', '🌅', '🌄', '🌠', '🎇', '🎆', '🌇', '🌆', '🏙️', '🌃', '🌌', '🌉', '🌁', '🌍', '🌎', '🌏', '🪐', '🌙', '🌛', '🌜', '🌚', '🌝', '🌞', '⭐', '🌟', '✨', '⚡', '☄️', '🔥', '💥', '🌈', '☀️', '⛅', '☁️', '🌧️', '⛈️', '🌩️', '❄️', '☃️', '⛄', '🌪️', '🌊', '💧'] },
  { name: 'Objects', emojis: ['⌚', '📱', '💻', '⌨️', '🖥️', '🖨️', '🖱️', '💽', '💾', '💿', '📀', '📷', '📸', '📹', '🎥', '📞', '☎️', '📺', '📻', '🎙️', '⏰', '⌛', '⏳', '📡', '🔋', '🔌', '💡', '🔦', '🕯️', '💸', '💵', '💴', '💶', '💷', '🪙', '💰', '💳', '💎', '⚖️', '🔧', '🔨', '⚒️', '🛠️', '⛏️', '🔩', '⚙️', '🧱', '⛓️', '🧲', '🔫', '💣', '🧨', '🪓', '🔪', '🗡️', '⚔️', '🛡️', '🔮', '🧿', '📿', '💈', '⚗️', '🔭', '🔬', '💊', '💉', '🧬', '🦠', '🧪', '🌡️', '🧹', '🧺', '🧻', '🚽', '🛁', '🔑', '🗝️', '🚪', '🛋️', '🛏️', '🧸', '🎁', '🎈', '🎏', '🎀', '🎊', '🎉', '🪄', '🏮', '🪅', '✉️', '📦', '📜', '📃', '📑', '📊', '📈', '📉', '🗒️', '📆', '🗓️', '📁', '📌', '📍', '📎', '🖊️', '🖋️', '✒️', '🖌️', '🖍️', '📝', '✏️', '🔍', '🔎', '🔏', '🔐', '🔒', '🔓'] },
  { name: 'Symbols', emojis: ['❤️', '🧡', '💛', '💚', '💙', '💜', '🖤', '🤍', '🤎', '💔', '❣️', '💕', '💞', '💓', '💗', '💖', '💘', '💝', '💟', '☮️', '✝️', '☪️', '🕉️', '☸️', '✡️', '🔯', '☯️', '☦️', '🛐', '⛎', '♈', '♉', '♊', '♋', '♌', '♍', '♎', '♏', '♐', '♑', '♒', '♓', '🆔', '⚛️', '☢️', '☣️', '📴', '📳', '✴️', '🆚', '💮', '🉐', '㊙️', '㊗️', '🅰️', '🅱️', '🆎', '🆑', '🅾️', '🆘', '❌', '⭕', '🛑', '⛔', '📛', '🚫', '💯', '💢', '♨️', '❗', '❕', '❓', '❔', '‼️', '⁉️', '🔅', '🔆', '⚠️', '🚸', '🔱', '⚜️', '🔰', '♻️', '✅', '💹', '❇️', '✳️', '❎', '🌐', '💠', 'Ⓜ️', '🌀', '💤', '🏧', '♿', '🅿️', '🈳', '🛂', '🛃', '🛄', '🛅', '🚹', '🚺', '🚼', '🚻', '🚮', '🎦', '📶', '🈁', '🔣', 'ℹ️', '🔤', '🔡', '🔠', '🆖', '🆗', '🆙', '🆒', '🆕', '🆓', '0️⃣', '1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟', '🔢', '#️⃣', '*️⃣', '▶️', '⏸️', '⏯️', '⏹️', '⏺️', '⏭️', '⏮️', '⏩', '⏪', '🔀', '🔁', '🔂', '◀️', '🔼', '🔽', '➡️', '⬅️', '⬆️', '⬇️', '↗️', '↘️', '↙️', '↖️', '↕️', '↔️', '🔄', '➕', '➖', '➗', '✖️', '♾️', '💲', '💱', '™️', '©️', '®️', '〰️', '➰', '➿', '✔️', '☑️', '🔘', '🔴', '🟠', '🟡', '🟢', '🔵', '🟣', '⚫', '⚪', '🟤', '🔺', '🔻', '🔸', '🔹', '🔶', '🔷', '🔳', '🔲', '▪️', '▫️', '◾', '◽', '◼️', '◻️', '🟥', '🟧', '🟨', '🟩', '🟦', '🟪', '⬛', '⬜', '🟫', '🔈', '🔇', '🔉', '🔊', '🔔', '🔕', '📣', '📢', '💬', '💭', '🗯️', '♠️', '♣️', '♥️', '♦️', '🃏', '🎴', '🀄'] },
]
export const defaultWalletEmoji = '👁️'
const allEmojis = new Set(emojiCategories.flatMap((category) => category.emojis))
export function isWalletEmoji(value: string) { return allEmojis.has(value) }

type Accounts = { vault: string; count: number; active: number; order: number[] }

function readAccounts(vault: string): Accounts {
  const value = read<Partial<Accounts> | null>(ACCOUNTS_KEY, null)
  if (!value || value.vault !== vault) return { vault, count: 1, active: 0, order: [0] }
  const count = Math.min(100, Math.max(1, Math.floor(Number(value.count)) || 1))
  // Wallet order on the Wallets sheet. Deleted wallets are left out. 100-199 are wallets with their own phrase, 200-299 hardware wallets.
  const saved = Array.isArray(value.order) ? value.order.filter((account): account is number => Number.isInteger(account) && account >= 0 && (account < count || (account >= 100 && account < 300))) : []
  const order = saved.length ? [...new Set(saved)] : Array.from({ length: count }, (_, account) => account)
  const active = Math.floor(Number(value.active)) || 0
  return { vault, count, active: order.includes(active) ? active : order[0], order }
}

const accountId = (vault: string, account: number) => account ? `${vault}:${account}` : vault

export function walletIds(vault: string) {
  return readAccounts(vault).order.map((account) => ({ account, id: accountId(vault, account) }))
}

export function activeAccount(vault: string) {
  return readAccounts(vault).active
}

export function saveAccounts(vault: string, change: Partial<Omit<Accounts, 'vault'>>) {
  localStorage.setItem(ACCOUNTS_KEY, JSON.stringify({ ...readAccounts(vault), ...change, vault }))
}

/** Next free account slot (a deleted one first), or undefined at 100. */
export function nextAccount(vault: string) {
  const { order } = readAccounts(vault)
  for (let account = 0; account < 100; account++) if (!order.includes(account)) return account
}

/** Next free slot for a wallet with its own phrase, or undefined at 100 of them. */
export function nextOwnPhraseSlot(vault: string) {
  const { order } = readAccounts(vault)
  for (let slot = 100; slot < 200; slot++) if (!order.includes(slot)) return slot
}

/** Next free slot for a hardware wallet, or undefined at 100 of them. */
export function nextHardwareSlot(vault: string) {
  const { order } = readAccounts(vault)
  for (let slot = 200; slot < 300; slot++) if (!order.includes(slot)) return slot
}

/** Drops a wallet's name, emoji, activity, Home layout and tokens from this device. */
export function forgetWallet(id: string) {
  clearActivity(id)
  for (const key of [NAMES_KEY, EMOJI_KEY]) {
    const map = read<Record<string, unknown>>(key, {})
    if (map && id in map) { delete map[id]; localStorage.setItem(key, JSON.stringify(map)) }
  }
  for (const key of Object.keys(localStorage)) {
    if (key === TOKENS_PREFIX + id || (key.startsWith(ASSETS_PREFIX) && (key === ASSETS_PREFIX + id || key.endsWith(`.${id}`)))) localStorage.removeItem(key)
  }
  for (const name of [...sealed.keys()]) if (name === TOKENS_PREFIX + id || (name.startsWith(ASSETS_PREFIX) && name.endsWith(`.${id}`))) sealed.delete(name)
}

export function walletEmoji(id: string) {
  const saved = read<Record<string, unknown>>(EMOJI_KEY, {})[id]
  return typeof saved === 'string' && isWalletEmoji(saved) ? saved : defaultWalletEmoji
}

export function saveWalletEmoji(id: string, emoji: string) {
  if (!isWalletEmoji(emoji)) throw new Error('Pick one of the listed emoji.')
  localStorage.setItem(EMOJI_KEY, JSON.stringify({ ...read<Record<string, unknown>>(EMOJI_KEY, {}), [id]: emoji }))
}

/** Wipes every Still key in this browser (vault, wallets, names, emoji, activity, settings, counters). */
/** The BitBox02 library keeps its pairing keys here, in plain storage. No seed, but it shows a BitBox02 was used on this browser. */
export function forgetBitboxPairing() {
  try { localStorage.removeItem('bitbox02Config') } catch { /* Nothing saved. */ }
}

export function forgetVault() {
  sealed.clear()
  for (const key of Object.keys(localStorage)) if (key.startsWith('still.')) localStorage.removeItem(key)
  forgetBitboxPairing()
  // Encrypted XMR scan caches.
  try { indexedDB.deleteDatabase('still-monero') } catch { /* Nothing saved. */ }
  // Connected apps belong to the deleted wallet too.
  void forgetApps().catch(() => {})
}

/* Per-wallet Home coins and their order. */
/*
 * Per-wallet Home coins, their order, and imported or found tokens. They show what a wallet holds,
 * so they're encrypted with the wallet's activity key like history. Read after unlock, kept in memory until lock.
 */
const ASSETS_PREFIX = 'still.assets.v1.'
const TOKENS_PREFIX = 'still.tokens.v1.'
const layouts = ['phone', 'desktop'] as const
const sealed = new Map<string, { key: CryptoKey; value: unknown }>()
const sealedData = (name: string) => new TextEncoder().encode(`still/sealed/1/${name}`)
let sealedWrites: Promise<void> = Promise.resolve()

async function openSealed(name: string, key: CryptoKey, fresh = false) {
  const cached = sealed.get(name)
  if (!fresh && cached && cached.key === key) return cached.value
  // Only the encrypted form counts, like history: a plain one could have been put here from outside the app.
  const stored = read<{ iv?: unknown; data?: unknown } | null>(name, null)
  let value: unknown = null
  if (stored && typeof stored === 'object' && typeof stored.iv === 'string' && typeof stored.data === 'string') {
    try {
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(stored.iv), additionalData: sealedData(name) }, key, fromBase64(stored.data))
      value = JSON.parse(new TextDecoder().decode(plain))
    } catch { /* Unreadable data starts empty. */ }
  }
  sealed.set(name, { key, value })
  return value
}

function writeSealed(name: string, value: unknown) {
  const entry = sealed.get(name)
  if (!entry) throw new Error('Unlock the wallet to save this.')
  entry.value = value
  const write = async () => {
    if (sealed.get(name) !== entry || entry.value !== value) return
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: sealedData(name) }, entry.key, new TextEncoder().encode(JSON.stringify(value)))
    if (sealed.get(name) === entry && entry.value === value) localStorage.setItem(name, JSON.stringify({ iv: toBase64(iv), data: toBase64(new Uint8Array(data)) }))
  }
  sealedWrites = sealedWrites.then(write, write).catch(() => {})
}

/** Decrypts a wallet's token list and both Home layouts. Call before reading them. */
export async function openWalletData(walletId: string, key: CryptoKey) {
  await Promise.all([
    openSealed(TOKENS_PREFIX + walletId, key),
    ...layouts.map((layout) => openSealed(`${ASSETS_PREFIX}${layout}.${walletId}`, key)),
    ...layouts.map((layout) => openSealed(`${HELD_PREFIX}${layout}.${walletId}`, key)),
  ])
}

/** Resolves when queued token list and layout writes are saved. */
export function walletDataSaved() {
  return sealedWrites
}

/** Drop decrypted token lists and layouts on lock. */
export function forgetWalletData() {
  sealed.clear()
}

/*
 * Settings are plain, because some are needed before unlock. A sealed copy of the ones that decide where requests go
 * (custom nodes, paused requests, Tor) or that guard the wallet (slippage, auto-lock, account protection, hiding)
 * is kept with the wallet key, so a change made outside the app is caught after unlock.
 */
const GUARD_PREFIX = 'still.guard.v1.'
export type NetworkSettings = { rpc: Preferences['rpc']; offline: boolean; tor: boolean }
export type GuardedSettings = NetworkSettings & {
  /** Custom slippage in basis points, 0 = none set. */
  slippage: number
  autoLock: number
  protect: boolean
  hide: boolean
  hideAddresses: boolean
  /** Debug mode is on for this vault. Only the sealed copy says so, there is no plain one. */
  debug: boolean
  /** The debug mode passcode was entered right on this device for this vault. Sealed only, like `debug`. */
  debugAccess: boolean
}
const settingsText = (value: Omit<GuardedSettings, 'debug' | 'debugAccess'>) => JSON.stringify([Object.entries(value.rpc).sort(([a], [b]) => a < b ? -1 : 1), value.offline, value.tor, value.slippage, value.autoLock, value.protect, value.hide, value.hideAddresses])
export const sameSettings = (a: Omit<GuardedSettings, 'debug' | 'debugAccess'>, b: Omit<GuardedSettings, 'debug' | 'debugAccess'>) => settingsText(a) === settingsText(b)

/**
 * After unlock: the sealed settings. Undefined when nothing readable is sealed.
 * A copy sealed by an older Still doesn't hold every setting. With `fill`, `current` (the plain ones) fills those in, and `partial` says so.
 * Without it they come back on the safe side: once a full copy was sealed, a shorter one can only be an old one put back from outside.
 * `fresh` reads storage again instead of what this tab opened before, for a copy another tab of Still just sealed.
 */
export async function openGuard(vault: string, key: CryptoKey, current: GuardedSettings, fill = true, fresh = false): Promise<(GuardedSettings & { partial: boolean }) | undefined> {
  const value = await openSealed(GUARD_PREFIX + vault, key, fresh) as Partial<Record<keyof GuardedSettings, unknown>> | null
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const missing = (name: keyof GuardedSettings) => value[name] === undefined
  return {
    rpc: cleanRpc(value.rpc), offline: value.offline === true, tor: value.tor === true,
    slippage: missing('slippage') ? fill ? current.slippage : 0 : validCustomSlippage(value.slippage) ? value.slippage : 0,
    autoLock: missing('autoLock') ? fill ? current.autoLock : Math.min(current.autoLock, defaults.autoLock) : [0, 1, 5, 15, 30].includes(value.autoLock as number) ? value.autoLock as number : defaults.autoLock,
    protect: missing('protect') ? fill && current.protect : value.protect === true,
    hide: missing('hide') ? fill && current.hide : value.hide === true,
    hideAddresses: missing('hideAddresses') ? fill && current.hideAddresses : value.hideAddresses === true,
    debug: value.debug === true,
    // Debug mode that was already on before the passcode came counts as unlocked.
    debugAccess: value.debugAccess === true || value.debug === true,
    partial: (['slippage', 'autoLock', 'protect', 'hide', 'hideAddresses'] as const).some(missing),
  }
}

/** The sealed settings copy of this vault changed in storage: another tab of Still sealed its settings. */
export const isGuardKey = (key: string | null, vault: string) => key === GUARD_PREFIX + vault

/** Seal the settings as they are now. Only once openGuard ran for this unlock: changes made while locked are checked at the next unlock. */
export function sealGuard(vault: string, value: GuardedSettings) {
  if (sealed.has(GUARD_PREFIX + vault)) writeSealed(GUARD_PREFIX + vault, value)
}

/* Debug mode's made up money. Sealed like the token lists, so it can only be turned on or changed from inside the unlocked wallet. */
const DEBUG_PREFIX = 'still.debug.v2.'
export const openDebugData = (vault: string, key: CryptoKey) => openSealed(DEBUG_PREFIX + vault, key)
export function saveDebugData(vault: string, value: unknown) {
  if (sealed.has(DEBUG_PREFIX + vault)) writeSealed(DEBUG_PREFIX + vault, value)
}
export function clearDebugData(vault: string) {
  const name = DEBUG_PREFIX + vault
  const entry = sealed.get(name)
  if (entry) entry.value = null
  // After any write still queued, so it can't come back.
  sealedWrites = sealedWrites.then(() => { if (!sealed.get(name)?.value) localStorage.removeItem(name) }).catch(() => {})
}

/** A deleted wallet's sealed settings copy and made up money go with it. */
export function forgetSealedSettings(vault: string) {
  for (const name of [GUARD_PREFIX + vault, DEBUG_PREFIX + vault]) {
    sealed.delete(name)
    try { localStorage.removeItem(name) } catch { /* Unreadable without the wallet anyway. */ }
  }
}

const currentLayout = () => document.documentElement.dataset.layout === 'phone' ? 'phone' : 'desktop'
const layoutKey = (walletId: string) => `${ASSETS_PREFIX}${currentLayout()}.${walletId}`

export function readAssetLayout(walletId: string, fallback: { order: string[]; shown: string[] }) {
  const value = (sealed.get(layoutKey(walletId))?.value ?? sealed.get(`${ASSETS_PREFIX}desktop.${walletId}`)?.value) as { order?: unknown; shown?: unknown } | null | undefined
  if (!value || typeof value !== 'object') return fallback
  const list = (entry: unknown) => Array.isArray(entry) ? entry.filter((item): item is string => typeof item === 'string').slice(0, 200) : []
  return { order: list(value.order), shown: list(value.shown) }
}

export function saveAssetLayout(walletId: string, value: { order: string[]; shown: string[] }) {
  writeSealed(layoutKey(walletId), value)
}

/*
 * Coins and tokens this wallet held at the last refresh, per Home layout. One that gets a balance and isn't
 * in here yet shows on Home by itself. Hiding it keeps it hidden until it goes back to zero.
 * Under the assets prefix so deleting a wallet drops it too.
 */
const HELD_PREFIX = `${ASSETS_PREFIX}held.`

export function readHeld(walletId: string): string[] | undefined {
  // A phone's first open starts from the desktop Home (see readAssetLayout), so it starts from the desktop's held list too.
  // Without it, coins hidden on desktop that hold money came back on Home with a "Found" toast.
  const value = sealed.get(`${HELD_PREFIX}${currentLayout()}.${walletId}`)?.value ?? sealed.get(`${HELD_PREFIX}desktop.${walletId}`)?.value
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').slice(0, 1000) : undefined
}

export function saveHeld(walletId: string, list: string[]) {
  writeSealed(`${HELD_PREFIX}${currentLayout()}.${walletId}`, list)
}

export function readUserTokens(walletId: string): UserToken[] {
  const value = sealed.get(TOKENS_PREFIX + walletId)?.value
  if (!Array.isArray(value)) return []
  return value.flatMap((entry): UserToken[] => {
    if (!entry || typeof entry !== 'object') return []
    const { network, contract, symbol, name, decimals, user, verified } = entry as Record<string, unknown>
    if (typeof network !== 'string' || !importNetworks.includes(network as NetworkId) || typeof contract !== 'string' || !/^(?:0x[\da-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})$/.test(contract)) return []
    if (typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) return []
    const cleanSymbol = cleanLabel(symbol, 12)
    if (!cleanSymbol) return []
    return [{ network: network as NetworkId, contract, symbol: cleanSymbol, name: cleanLabel(name, 40) || cleanSymbol, decimals, user: user === 'found' ? 'found' : 'custom', verified: verified === true }]
  }).slice(0, 200)
}

export function saveUserTokens(walletId: string, list: UserToken[]) {
  writeSealed(TOKENS_PREFIX + walletId, list)
}

/* Address book. Shared by every wallet in the vault, encrypted with the vault key like activity. */
const CONTACTS_PREFIX = 'still.contacts.v1.'
export type Contact = { id: string; name: string; emoji?: string; address: string; network: NetworkId }
const contacts = new Map<string, { key: CryptoKey; items: Contact[] }>()
const contactsData = (vault: string) => new TextEncoder().encode(`still/contacts/1/${vault}`)

export function normalizeContactName(value: string) {
  return value.replace(/\s+/g, ' ').trim().slice(0, 32)
}

function validContacts(value: unknown): Contact[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry): Contact[] => {
    if (!entry || typeof entry !== 'object') return []
    const { id, name, emoji, address, network } = entry as Record<string, unknown>
    if (typeof id !== 'string' || typeof name !== 'string' || typeof address !== 'string' || typeof network !== 'string' || !Object.hasOwn(networks, network)) return []
    const clean = normalizeContactName(name)
    if (!clean || !address.trim()) return []
    // 160 like the address field: Cardano and Monero addresses run past 100 characters.
    return [{ id, name: clean, address: address.trim().slice(0, 160), network: network as NetworkId, ...(typeof emoji === 'string' && isWalletEmoji(emoji) ? { emoji } : {}) }]
  }).slice(0, 500)
}

export async function loadContacts(vault: string, key: CryptoKey) {
  const stored = read<{ iv?: string; data?: string } | null>(CONTACTS_PREFIX + vault, null)
  let items: Contact[] = []
  if (stored?.iv && stored.data) {
    try {
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(stored.iv), additionalData: contactsData(vault) }, key, fromBase64(stored.data))
      items = validContacts(JSON.parse(new TextDecoder().decode(plain)))
    } catch { /* Unreadable book starts empty. */ }
  }
  contacts.set(vault, { key, items })
  return items
}

export async function saveContacts(vault: string, items: Contact[]) {
  const entry = contacts.get(vault)
  if (!entry) throw new Error('Unlock the wallet to edit contacts.')
  entry.items = items
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: contactsData(vault) }, entry.key, new TextEncoder().encode(JSON.stringify(items)))
  localStorage.setItem(CONTACTS_PREFIX + vault, JSON.stringify({ iv: toBase64(iv), data: toBase64(new Uint8Array(data)) }))
  return items
}

/** Clear decrypted contacts on lock. */
export function forgetContacts() {
  contacts.clear()
}

/** Older vaults have no phrase check: a key that opens any saved contacts or history proves the phrase. Undefined when nothing encrypted is saved. */
export async function opensSavedData(vault: string, key: CryptoKey) {
  const saved: { iv: string; data: string; ad: Uint8Array<ArrayBuffer> }[] = []
  const contactsBlob = read<{ iv?: string; data?: string } | null>(CONTACTS_PREFIX + vault, null)
  if (contactsBlob?.iv && contactsBlob.data) saved.push({ iv: contactsBlob.iv, data: contactsBlob.data, ad: contactsData(vault) })
  for (const name of Object.keys(localStorage)) {
    if (!name.startsWith(ACTIVITY_PREFIX)) continue
    const walletId = name.slice(ACTIVITY_PREFIX.length)
    if (walletId !== vault && !walletId.startsWith(vault + ':')) continue
    const blob = read<{ iv?: string; data?: string } | null>(name, null)
    if (blob && !Array.isArray(blob) && blob.iv && blob.data) saved.push({ iv: blob.iv, data: blob.data, ad: activityData(walletId) })
  }
  if (!saved.length) return undefined
  for (const item of saved) {
    try {
      await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(item.iv), additionalData: item.ad }, key, fromBase64(item.data))
      return true
    } catch { /* Try the next one. */ }
  }
  return false
}
