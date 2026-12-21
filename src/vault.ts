import { generateMnemonic, validateMnemonic, mnemonicToSeed } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { mnemonicToAccount } from 'viem/accounts'
import { createKeyPairSignerFromPrivateKeyBytes } from '@solana/kit'
import { VAULT_KEY, activeAccount, forgetBitboxPairing, walletIds } from './storage'
import { noAddresses, type Addresses } from './networks'
import { bitcoinAddress, bitcoinCashAddress, dashAddress, kaspaAddress, zcashAddress, dogecoinAddress, litecoinAddress, publicKeys, tronAddress, xrpAddress } from './keys'
import { passwordRules } from './passwords'
import { moneroKeys } from './monero'
import { ed25519 } from '@noble/curves/ed25519.js'
import { blake2b } from '@noble/hashes/blake2.js'
import { sha3_256 } from '@noble/hashes/sha3.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { l1Addresses } from './l1/index'
import { firstHardwareSlot, validHardware, type Hardware } from './hw/hardware'

const iterations = 600_000
const version = 1
const encoder = new TextEncoder()

/** How the password becomes the vault key. Vaults saved before Argon2id have none and use PBKDF2. */
type Kdf = { name: 'argon2id'; m: number; t: number }
/** Argon2id with 64 MiB and 3 passes: every guess at a copied vault needs that much memory, which is what slows graphics cards down. */
const argon: Kdf = { name: 'argon2id', m: 65_536, t: 3 }

type StoredVault = {
  version: 1
  id: string
  salt: string
  iv: string
  data: string
  kdf?: Kdf
  /**
   * Lets the recovery phrase prove it belongs to this vault, so a forgotten password can be reset.
   * Made one way before this vault's settings were first sealed and another way after, see settingsMarker.
   */
  check?: string
}

export type Session = {
  /** Per-wallet key for names and activity; account 0 keeps the bare vault id. */
  id: string
  vault: string
  /** Derivation index. 0 for a wallet with its own phrase. */
  account: number
  /** Place on the Wallets list: 0-99 are accounts of the vault phrase, 100-199 wallets with their own phrase, 200+ hardware wallets. */
  slot: number
  /** This wallet's phrase, the one that signs. Empty for a hardware wallet, whose device signs. */
  mnemonic: string
  /** Set for a hardware wallet: what was read from the device when it was added. */
  hardware?: Hardware
  /** The vault phrase. Unlocks everything else. */
  root: string
  addresses: Addresses
  /** Encrypts this vault's activity history; derived from the phrase, never stored. */
  activityKey: CryptoKey
}

export function newPhrase() {
  return generateMnemonic(wordlist, 128)
}

export function normalizePhrase(phrase: string) {
  return phrase.normalize('NFKD').trim().toLowerCase().split(/\s+/).join(' ')
}

export function validPhrase(phrase: string) {
  return validateMnemonic(normalizePhrase(phrase), wordlist)
}

function encode(data: Uint8Array) {
  return btoa(String.fromCharCode(...data))
}

function decode(data: string) {
  return Uint8Array.from(atob(data), (character) => character.charCodeAt(0))
}

function assertSecure() {
  if (!globalThis.isSecureContext || !crypto.subtle) throw new Error('Open Still on HTTPS or localhost to use a wallet.')
}

function validKdf(kdf: unknown): kdf is Kdf | undefined {
  if (kdf === undefined) return true
  const { name, m, t } = (kdf ?? {}) as Partial<Kdf>
  // Bounds so a changed file can't ask for no work at all or for more memory than a phone has.
  return name === 'argon2id' && Number.isInteger(m) && m! >= 19_456 && m! <= 262_144 && Number.isInteger(t) && t! >= 1 && t! <= 10
}

async function deriveKey(password: string, salt: Uint8Array<ArrayBuffer>, kdf?: Kdf) {
  assertSecure()
  const bytes = encoder.encode(password)
  if (kdf) {
    // The worker (or the fallback) wipes the password bytes.
    const raw = await (await import('./kdf')).argon2Key(bytes, salt, kdf.m, kdf.t)
    if (!(raw instanceof Uint8Array) || raw.length !== 32) throw new Error('The password could not be checked.')
    try { return await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']) } finally { raw.fill(0) }
  }
  try {
    const material = await crypto.subtle.importKey('raw', bytes, 'PBKDF2', false, ['deriveKey'])
    return await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    )
  } finally {
    bytes.fill(0)
  }
}

/** The only failure that counts as a wrong try for account protection. Everything else below gets its own message and is never counted. */
export const wrongPassword = 'Incorrect password'
/** The saved wallet is in a shape this build doesn't know (a tab left open over an update, a damaged file). */
const cantRead = 'Still can’t read the saved wallet. Reload the page and try again.'
/** The code that turns the password into the key didn't load or didn't run (a tab left open over an update, no connection, no memory). */
const cantCheck = 'Part of Still didn’t load. Reload the page and try again.'

const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
const selfTest = { password: 'still self test', salt: 'still/kdf/check!', argon2id: 'abdd06c40c37fd86a869f60310200033f86f5a7305c9ce0e2b8496eeabf06b97', pbkdf2: '94a4c4a3e697d87f43848de3963505528111b3fd63e36c88ca898049dffeb3f7' }
const sound = new Map<string, Promise<boolean>>()

/**
 * Does this browser turn a password into the right key at all? A small run with a known answer, through the same code a real unlock uses.
 * Asked before a failed unlock is called a wrong password: if the key code is broken here, every password would look wrong,
 * and with account protection on that would erase the wallet. A pass is remembered for this visit, a fail is asked again.
 */
function kdfWorks(kdf?: Kdf) {
  const name = kdf ? kdf.name : 'pbkdf2'
  const known = sound.get(name)
  if (known) return known
  const run = (async () => {
    const password = encoder.encode(selfTest.password)
    const salt = encoder.encode(selfTest.salt)
    if (kdf) return hex(await (await import('./kdf')).argon2Key(password, salt, 64, 2)) === selfTest.argon2id
    try {
      const material = await crypto.subtle.importKey('raw', password, 'PBKDF2', false, ['deriveBits'])
      return hex(new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 1000, hash: 'SHA-256' }, material, 256))) === selfTest.pbkdf2
    } finally { password.fill(0) }
  })().catch(() => false)
  sound.set(name, run)
  void run.then((works) => { if (!works) sound.delete(name) })
  return run
}

/** A part of the app failed to load: the page checks whether a new version replaced this one and offers a reload (App.tsx). */
function loadFailed() {
  try { dispatchEvent(new Event('vite:preloadError')) } catch { /* Not in a page. */ }
}

/**
 * Opens saved vault text with a password. Throws `wrongPassword` only when the vault was read, the key code ran and proved itself,
 * and the vault still didn't open. A vault this build can't read or key code that can't run is a different error.
 */
async function openSaved(raw: string, password: string): Promise<{ vault: StoredVault; phrase: string }> {
  let vault: StoredVault
  let salt: Uint8Array<ArrayBuffer>
  let iv: Uint8Array<ArrayBuffer>
  let data: Uint8Array<ArrayBuffer>
  try {
    vault = JSON.parse(raw) as StoredVault
    if (!vault || vault.version !== version || !/^[\da-f-]{36}$/i.test(vault.id) || !validKdf(vault.kdf)) throw new Error('Unsupported vault.')
    salt = decode(vault.salt)
    iv = decode(vault.iv)
    data = decode(vault.data)
    // 16 bytes is the seal alone, with nothing inside.
    if (salt.length !== 16 || iv.length !== 12 || data.length <= 16 || data.length > 512) throw new Error('Invalid vault.')
  } catch {
    throw new Error(cantRead)
  }
  let key: CryptoKey
  try { key = await deriveKey(password, salt, vault.kdf) } catch {
    loadFailed()
    throw new Error(cantCheck)
  }
  let plaintext: Uint8Array<ArrayBuffer>
  try {
    plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: associatedData(vault.id, vault.kdf) }, key, data))
  } catch (problem) {
    // "OperationError" is how AES-GCM says the key doesn't fit. Anything else isn't about the password.
    if ((problem as { name?: unknown } | null)?.name !== 'OperationError' || !(await kdfWorks(vault.kdf))) throw new Error(cantCheck)
    throw new Error(wrongPassword)
  }
  let phrase = ''
  try { phrase = new TextDecoder().decode(plaintext) } catch { /* Not text. */ } finally { plaintext.fill(0) }
  // It opened, so the password is right. What's inside isn't a phrase this build knows.
  if (!validPhrase(phrase)) throw new Error(cantRead)
  return { vault, phrase }
}

/**
 * Loads the key code for the saved vault ahead of the first unlock, so a tab that sits on the lock screen while Still is updated
 * still has it. Also the copy that runs on the page when the worker file is gone.
 */
export function prepareUnlock() {
  try {
    const vault = JSON.parse(localStorage.getItem(VAULT_KEY) ?? 'null') as StoredVault | null
    if (vault?.kdf) void import('./kdf').then((kdf) => kdf.warm()).catch(() => undefined)
  } catch { /* Nothing saved or not readable: unlock says so. */ }
}

async function signHmac(key: Uint8Array<ArrayBuffer>, message: Uint8Array<ArrayBuffer>) {
  const material = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-512' }, false, ['sign'])
  return new Uint8Array(await crypto.subtle.sign('HMAC', material, message))
}

export function evmAccount(phrase: string, account = 0) {
  return mnemonicToAccount(phrase, { path: `m/44'/60'/0'/0/${account}` })
}

/** SLIP-0010 ed25519 key along hardened indexes. */
async function ed25519Key(phrase: string, indexes: number[]) {
  const seed = await mnemonicToSeed(phrase)
  let node: Uint8Array<ArrayBuffer> | undefined
  try {
    node = await signHmac(encoder.encode('ed25519 seed'), new Uint8Array(seed))
    for (const index of indexes) {
      const link = new Uint8Array(37)
      link.set(node.subarray(0, 32), 1)
      new DataView(link.buffer).setUint32(33, index + 0x80000000)
      try {
        const child = await signHmac(node.subarray(32), link)
        node.fill(0)
        node = child
      } finally {
        link.fill(0)
      }
    }
    return node.slice(0, 32)
  } finally {
    seed.fill(0)
    node?.fill(0)
  }
}

export async function solanaKeypair(phrase: string, account = 0) {
  const key = await ed25519Key(phrase, [44, 501, account, 0])
  try { return await createKeyPairSignerFromPrivateKeyBytes(key) } finally { key.fill(0) }
}

/** Monero m/44'/128'/account', Trezor's path. */
export async function moneroWallet(phrase: string, account = 0) {
  const key = await ed25519Key(phrase, [44, 128, account])
  try { return moneroKeys(key) } finally { key.fill(0) }
}

/** Sui m/44'/784'/account'/0'/0', the Sui Wallet and Slush path. Returns the 32-byte ed25519 secret. */
export function suiKey(phrase: string, account = 0) {
  return ed25519Key(phrase, [44, 784, account, 0, 0])
}

/** Aptos m/44'/637'/account'/0'/0', the Petra path. */
export function aptosKey(phrase: string, account = 0) {
  return ed25519Key(phrase, [44, 637, account, 0, 0])
}

/** 0x + blake2b-256(flag 0x00 + public key). */
export function suiAddress(publicKey: Uint8Array) {
  return '0x' + bytesToHex(blake2b(Uint8Array.from([0, ...publicKey]), { dkLen: 32 }))
}

/** 0x + sha3-256(public key + scheme 0x00). */
export function aptosAddress(publicKey: Uint8Array) {
  return '0x' + bytesToHex(sha3_256(Uint8Array.from([...publicKey, 0])))
}

async function ed25519Public(secret: Promise<Uint8Array>) {
  const key = await secret
  try { return ed25519.getPublicKey(key) } finally { key.fill(0) }
}

async function deriveActivityKey(mnemonic: string, vault: string) {
  const bytes = encoder.encode(mnemonic)
  try {
    const material = await crypto.subtle.importKey('raw', bytes, 'HKDF', false, ['deriveKey'])
    return await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: encoder.encode(vault), info: encoder.encode('still/activity/1') },
      material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  } finally {
    bytes.fill(0)
  }
}

export async function sessionFor(vault: string, mnemonic: string, account = 0, root = mnemonic, slot = account): Promise<Session> {
  if (!Number.isInteger(account) || account < 0 || account >= 100) throw new Error('Invalid wallet.')
  const ethereum = evmAccount(mnemonic, account).address
  const [solanaKey, keys, xmr, activityKey, sui, aptos, l1] = await Promise.all([
    solanaKeypair(mnemonic, account), publicKeys(mnemonic, account), moneroWallet(mnemonic, account), deriveActivityKey(root, vault),
    ed25519Public(suiKey(mnemonic, account)), ed25519Public(aptosKey(mnemonic, account)), l1Addresses(mnemonic, account),
  ])
  const addresses = {
    ethereum, solana: solanaKey.address, bitcoin: bitcoinAddress(keys.bitcoin), xrp: xrpAddress(keys.xrp), monero: xmr.address,
    litecoin: litecoinAddress(keys.litecoin), dogecoin: dogecoinAddress(keys.dogecoin), tron: tronAddress(keys.tron),
    sui: suiAddress(sui), aptos: aptosAddress(aptos), aptosPublicKey: bytesToHex(aptos), ...l1,
    bitcoincash: bitcoinCashAddress(keys.bitcoincash), dash: dashAddress(keys.dash), zcash: zcashAddress(keys.zcash), kaspa: kaspaAddress(keys.kaspa),
  }
  return { id: slot ? `${vault}:${slot}` : vault, vault, account, slot, mnemonic, root, addresses, activityKey }
}

/* Wallets added with their own phrase. Encrypted with a key from the vault phrase, so password changes and resets cover them too. */
const PHRASES_KEY = 'still.phrases.v1'
export const firstOwnPhraseSlot = 100

/** Hardware wallets, sealed the same way. Nothing secret is in there, but a copied browser profile shouldn't list your addresses either. */
const HARDWARE_KEY = 'still.hardware.v1'
type Sealed = { key: string; info: string }
const phrasesStore: Sealed = { key: PHRASES_KEY, info: 'still/phrases/1' }
const hardwareStore: Sealed = { key: HARDWARE_KEY, info: 'still/hardware/1' }

async function sealedKey(store: Sealed, root: string, vault: string) {
  const bytes = encoder.encode(root)
  try {
    const material = await crypto.subtle.importKey('raw', bytes, 'HKDF', false, ['deriveKey'])
    return await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: encoder.encode(vault), info: encoder.encode(store.info) },
      material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  } finally {
    bytes.fill(0)
  }
}

const sealedData = (store: Sealed, vault: string) => encoder.encode(`${store.info}/${vault}`)

async function readSealed<T>(store: Sealed, vault: string, root: string): Promise<Record<number, T>> {
  let stored: { vault?: string; iv?: string; data?: string } | null = null
  try { stored = JSON.parse(localStorage.getItem(store.key) ?? 'null') } catch { /* Treated as none. */ }
  if (!stored || stored.vault !== vault || !stored.iv || !stored.data) return {}
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode(stored.iv), additionalData: sealedData(store, vault) }, await sealedKey(store, root, vault), decode(stored.data)))
  try { return JSON.parse(new TextDecoder().decode(plain)) } finally { plain.fill(0) }
}

async function saveSealed(store: Sealed, vault: string, root: string, value: Record<number, unknown>) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const plain = encoder.encode(JSON.stringify(value))
  try {
    const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: sealedData(store, vault) }, await sealedKey(store, root, vault), plain))
    localStorage.setItem(store.key, JSON.stringify({ vault, iv: encode(iv), data: encode(data) }))
  } finally {
    plain.fill(0)
  }
}

const readPhrases = (vault: string, root: string) => readSealed<string>(phrasesStore, vault, root)
const savePhrases = (vault: string, root: string, phrases: Record<number, string>) => saveSealed(phrasesStore, vault, root, phrases)

async function readHardware(vault: string, root: string) {
  const saved = await readSealed<unknown>(hardwareStore, vault, root)
  return Object.fromEntries(Object.entries(saved).filter(([, entry]) => validHardware(entry))) as Record<number, Hardware>
}

/** A hardware wallet's session: its addresses, no phrase. Signing asks the device (src/hw/signer.ts). */
async function hardwareSession(vault: string, root: string, slot: number): Promise<Session | undefined> {
  const hardware = (await readHardware(vault, root).catch(() => ({} as Record<number, Hardware>)))[slot]
  if (!hardware) return undefined
  const addresses = { ...noAddresses(), bitcoin: hardware.bitcoin?.address ?? '', ethereum: hardware.ethereum ?? '', solana: hardware.solana ?? '' }
  return { id: `${vault}:${slot}`, vault, account: hardware.account, slot, mnemonic: '', root, addresses, activityKey: await deriveActivityKey(root, vault), hardware }
}

/** Session for a place on the Wallets list. On unlock a missing phrase falls back to the first wallet instead of locking you out. */
async function walletSession(vault: string, root: string, slot: number, fallback = false): Promise<Session> {
  if (slot < firstOwnPhraseSlot) return sessionFor(vault, root, slot, root, slot)
  if (slot >= firstHardwareSlot) {
    const session = await hardwareSession(vault, root, slot)
    if (session) return session
    if (fallback) return sessionFor(vault, root, 0)
    throw new Error('Still could not open this wallet.')
  }
  const phrase = await readPhrases(vault, root).then((phrases) => phrases[slot], () => undefined)
  if (phrase && validPhrase(phrase)) return sessionFor(vault, phrase, 0, root, slot)
  if (fallback) return sessionFor(vault, root, 0)
  throw new Error('Still could not open this wallet.')
}

/** Open another wallet from the unlocked vault, no password needed. */
export function accountSession(session: Session, slot: number) {
  return walletSession(session.vault, session.root, slot)
}

/** The phrase and derivation index behind a place on the Wallets list, so the keys can be made off the main thread. */
export async function walletSource(session: Session, slot: number) {
  if (slot < firstOwnPhraseSlot) return { mnemonic: session.root, account: slot }
  const phrase = await readPhrases(session.vault, session.root).then((phrases) => phrases[slot], () => undefined)
  if (phrase && validPhrase(phrase)) return { mnemonic: phrase, account: 0 }
  throw new Error('Still could not open this wallet.')
}

/** Save a wallet with its own phrase in a free slot. */
export async function addOwnPhrase(session: Session, phrase: string, slot: number) {
  assertSecure()
  const mnemonic = normalizePhrase(phrase)
  if (!validPhrase(mnemonic)) throw new Error('Enter a valid English BIP-39 recovery phrase.')
  if (!Number.isInteger(slot) || slot < firstOwnPhraseSlot || slot >= firstOwnPhraseSlot + 100) throw new Error('You can add up to 100 wallets.')
  const phrases = await readPhrases(session.vault, session.root)
  if (mnemonic === session.root || Object.values(phrases).includes(mnemonic)) throw new Error('This recovery phrase is already in Still Wallet.')
  await savePhrases(session.vault, session.root, { ...phrases, [slot]: mnemonic })
}

/** Save a hardware wallet in a free slot. */
export async function addHardware(session: Session, hardware: Hardware, slot: number) {
  assertSecure()
  if (!validHardware(hardware)) throw new Error('The device sent an answer Still can’t use. Nothing was signed.')
  if (!Number.isInteger(slot) || slot < firstHardwareSlot || slot >= firstHardwareSlot + 100) throw new Error('You can add up to 100 wallets.')
  const saved = await readHardware(session.vault, session.root)
  // An entry with no place on the Wallets list was left behind (a lock or a closed tab between the two saves, or a failed remove).
  // It shows nowhere and can't be deleted, so it doesn't count: the new one takes over.
  const listed = new Set(walletIds(session.vault).map((entry) => entry.account))
  for (const key of Object.keys(saved)) if (!listed.has(Number(key))) delete saved[Number(key)]
  const same = (entry: Hardware) => (!!hardware.ethereum && entry.ethereum === hardware.ethereum) || (!!hardware.solana && entry.solana === hardware.solana) ||
    (!!hardware.bitcoin && entry.bitcoin?.xpub === hardware.bitcoin.xpub)
  if (Object.values(saved).some(same)) throw new Error('This account of the device is already in Still Wallet.')
  await saveSealed(hardwareStore, session.vault, session.root, { ...saved, [slot]: hardware })
}

/** Drop a deleted hardware wallet's addresses from this device. */
export async function removeHardware(session: Session, slot: number) {
  const saved = await readHardware(session.vault, session.root)
  if (!(slot in saved)) return
  delete saved[slot]
  await saveSealed(hardwareStore, session.vault, session.root, saved)
  // The last BitBox02 is gone: its pairing keys go too.
  if (!Object.values(saved).some((entry) => entry.kind === 'bitbox')) forgetBitboxPairing()
}

/** Drop a deleted wallet's own phrase from this device. */
export async function removeOwnPhrase(session: Session, slot: number) {
  const phrases = await readPhrases(session.vault, session.root)
  if (!(slot in phrases)) return
  delete phrases[slot]
  await savePhrases(session.vault, session.root, phrases)
}

function associatedData(id: string, kdf?: Kdf) {
  return encoder.encode(kdf ? `still/vault/${version}/${id}/${kdf.name}/${kdf.m}/${kdf.t}` : `still/vault/${version}/${id}`)
}

/** One-way tag from the phrase and vault id. Only someone with the phrase can make it. */
async function phraseCheck(mnemonic: string, id: string, kind: 1 | 2 = 1) {
  const bytes = encoder.encode(mnemonic)
  try {
    const material = await crypto.subtle.importKey('raw', bytes, 'HKDF', false, ['deriveBits'])
    return encode(new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: encoder.encode(id), info: encoder.encode(`still/vault-check/${kind}`) }, material, 256)))
  } finally {
    bytes.fill(0)
  }
}

const sameText = (a: string, b: string) => a.length === b.length && [...a].every((character, index) => character === b[index])

/** Vaults made in this visit whose settings haven't been sealed yet. */
const born = new Set<string>()

/**
 * Has this vault's sealed settings copy (storage.ts) been made yet?
 * 'sealed': yes, so a missing copy means it was removed from outside the app.
 * 'new': the wallet was made in this visit and nothing is sealed yet.
 * 'first': not yet, this is the first open of a wallet saved before the sealed copy existed.
 * 'unknown': the vault has no readable check, which only very old vaults and changed files have.
 * The answer is the kind of check saved in the vault. Only the phrase can make either kind, so nobody without it can turn 'sealed' back into 'first'.
 * Someone who copied the vault while it still said 'first' can put that old vault back, so a first run is handled as untested
 * (useWallet.checkSettings), and it ends on the date below, when a wallet that's in use has long been opened. New wallets never say 'first' at all.
 */
export async function settingsMarker(id: string, root: string): Promise<'sealed' | 'new' | 'first' | 'unknown'> {
  let check: unknown
  try { const vault = JSON.parse(localStorage.getItem(VAULT_KEY) ?? 'null') as StoredVault | null; if (vault?.id === id) check = vault.check } catch { /* Unknown. */ }
  if (typeof check !== 'string' || !check) return 'unknown'
  if (sameText(check, await phraseCheck(root, id, 2))) return born.has(id) ? 'new' : 'sealed'
  if (!sameText(check, await phraseCheck(root, id, 1))) return 'unknown'
  return Date.now() < rewrapEveryone ? 'first' : 'sealed'
}

/** Until the date above a wallet from before settings were sealed in full may still turn up for its first open. */
export const firstRunsOpen = () => Date.now() < rewrapEveryone

/** The new wallet's settings are sealed and saved: from here on a missing copy means someone removed it. */
export function settingsSealed(id: string) {
  born.delete(id)
}

/** Call once the sealed settings copy is saved. */
export async function markSettingsSealed(id: string, root: string) {
  const check = await phraseCheck(root, id, 2)
  const save = () => {
    const raw = localStorage.getItem(VAULT_KEY)
    const vault = raw ? JSON.parse(raw) as StoredVault : undefined
    if (vault && vault.id === id && vault.check !== check) localStorage.setItem(VAULT_KEY, JSON.stringify({ ...vault, check }))
  }
  if (navigator.locks) await navigator.locks.request(VAULT_KEY, save)
  else save()
}

/** The 14 days give tabs still running an older Still time to be reloaded: they can't open an Argon2id vault and would count the right password as a wrong one. */
const rewrapEveryone = Date.UTC(2026, 11, 22)

/** What a vault saved now is locked with. With account protection on, an older tab would erase the wallet after five tries, so those stay on PBKDF2 until the date. */
async function newKdf() {
  return Date.now() < rewrapEveryone && (await import('./storage')).readPreferences().protect ? undefined : argon
}

/** After a password unlock: a vault still on PBKDF2 is saved again with Argon2id, same password. Skipped if the saved vault changed meanwhile. */
async function strengthen(vault: StoredVault, password: string, mnemonic: string) {
  try {
    if (vault.kdf || !(await newKdf())) return
    const salt = crypto.getRandomValues(new Uint8Array(16))
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const key = await deriveKey(password, salt, argon)
    const plaintext = encoder.encode(mnemonic)
    let data: Uint8Array<ArrayBuffer>
    try {
      data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: associatedData(vault.id, argon) }, key, plaintext))
      // Prove the new copy opens before touching the saved one.
      const check = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: associatedData(vault.id, argon) }, key, data))
      const same = check.length === plaintext.length && check.every((byte, index) => byte === plaintext[index])
      check.fill(0)
      if (!same) return
    } finally {
      plaintext.fill(0)
    }
    const save = () => {
      // Only the check may have changed meanwhile (markSettingsSealed), keep the newest one.
      const now = localStorage.getItem(VAULT_KEY)
      const saved = now ? JSON.parse(now) as StoredVault : undefined
      if (!saved || saved.id !== vault.id || saved.salt !== vault.salt || saved.iv !== vault.iv || saved.data !== vault.data || saved.kdf) return
      localStorage.setItem(VAULT_KEY, JSON.stringify({ version, id: vault.id, salt: encode(salt), iv: encode(iv), data: encode(data), kdf: argon, check: saved.check } satisfies StoredVault))
    }
    if (navigator.locks) await navigator.locks.request(VAULT_KEY, save)
    else save()
  } catch { /* Best effort, tried again next unlock. */ }
}

function readVault() {
  const raw = localStorage.getItem(VAULT_KEY)
  if (!raw) throw new Error('No wallet is saved in this browser.')
  const vault = JSON.parse(raw) as StoredVault
  if (vault.version !== version || !/^[\da-f-]{36}$/i.test(vault.id)) throw new Error('Unsupported vault.')
  return { raw, vault }
}

/** Does this phrase belong to the saved wallet? Uses the vault check, or for older vaults the encrypted contacts and history. */
async function phraseMatches(mnemonic: string, vault: StoredVault) {
  if (vault.check) {
    return sameText(vault.check, await phraseCheck(mnemonic, vault.id, 2)) || sameText(vault.check, await phraseCheck(mnemonic, vault.id, 1))
  }
  const { opensSavedData } = await import('./storage')
  const opens = await opensSavedData(vault.id, await deriveActivityKey(mnemonic, vault.id))
  if (opens === undefined) throw new Error('Still can’t check this phrase on this device yet. Delete the wallet and import it again instead.')
  return opens
}

/** Step 1 of a password reset: is the phrase valid and the one of this wallet. */
export async function checkRecoveryPhrase(phrase: string) {
  assertSecure()
  const mnemonic = normalizePhrase(phrase)
  if (!validPhrase(mnemonic)) throw new Error('Enter a valid English BIP-39 recovery phrase.')
  if (!(await phraseMatches(mnemonic, readVault().vault))) throw new Error('This recovery phrase doesn’t match this wallet.')
}

/** Forgot password: the phrase proves ownership, then the vault is encrypted again with a new password. Same id, so names, contacts, activity and settings stay. */
export async function resetPassword(phrase: string, next: string) {
  assertSecure()
  const missing = passwordRules.filter((rule) => !rule.test(next))
  if (missing.length) throw new Error('Your new password doesn’t meet all the requirements yet.')
  if (next.length > 256) throw new Error('Use a password of at most 256 characters.')
  const mnemonic = normalizePhrase(phrase)
  if (!validPhrase(mnemonic)) throw new Error('Enter a valid English BIP-39 recovery phrase.')
  const { raw, vault } = readVault()
  if (!(await phraseMatches(mnemonic, vault))) throw new Error('This recovery phrase doesn’t match this wallet.')
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const kdf = await newKdf()
  const key = await deriveKey(next, salt, kdf)
  const plaintext = encoder.encode(mnemonic)
  try {
    const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: associatedData(vault.id, kdf) }, key, plaintext))
    // The check stays as it is: its kind says whether the settings were sealed yet (settingsMarker).
    const updated: StoredVault = { version, id: vault.id, salt: encode(salt), iv: encode(iv), data: encode(data), kdf, check: vault.check }
    const save = () => {
      if (localStorage.getItem(VAULT_KEY) !== raw) throw new Error('The saved wallet changed. Try again.')
      localStorage.setItem(VAULT_KEY, JSON.stringify(updated))
    }
    if (navigator.locks) await navigator.locks.request(VAULT_KEY, save)
    else save()
  } finally {
    plaintext.fill(0)
  }
  return walletSession(vault.id, mnemonic, activeAccount(vault.id), true)
}

function sameVault(raw: string | null, id: string) {
  try { return !!raw && (JSON.parse(raw) as StoredVault).id === id } catch { return false }
}

/**
 * Asks the browser not to clear this site's storage by itself (low disk space, Safari's seven days without a visit).
 * The wallet only lives there. Browsers decide silently or ask once; a no changes nothing.
 */
function keepStorage() {
  try { void navigator.storage?.persist?.().catch(() => undefined) } catch { /* not offered here */ }
}

export async function createVault(phrase: string, password: string) {
  assertSecure()
  const mnemonic = normalizePhrase(phrase)
  if (!validPhrase(mnemonic)) throw new Error('Enter a valid English BIP-39 recovery phrase.')
  const missing = passwordRules.filter((rule) => !rule.test(password))
  if (missing.length) throw new Error(`Password needs: ${missing.map((rule) => rule.label.toLowerCase()).join(', ')}.`)
  if (password.length > 256) throw new Error('Use a password of at most 256 characters.')
  const id = crypto.randomUUID()
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const kdf = await newKdf()
  // The check says 'sealed' from the start (see settingsMarker), this visit remembers that the first sealing is still to come.
  const [key, session, check] = await Promise.all([deriveKey(password, salt, kdf), sessionFor(id, mnemonic), phraseCheck(mnemonic, id, 2)])
  const plaintext = encoder.encode(mnemonic)
  let data: ArrayBuffer
  try {
    data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: associatedData(id, kdf) }, key, plaintext)
  } finally {
    plaintext.fill(0)
  }
  const vault: StoredVault = { version, id, salt: encode(salt), iv: encode(iv), data: encode(new Uint8Array(data)), kdf, check }
  const save = () => {
    if (localStorage.getItem(VAULT_KEY)) throw new Error('A wallet is already saved in this browser.')
    localStorage.setItem(VAULT_KEY, JSON.stringify(vault))
  }
  if (navigator.locks) await navigator.locks.request(VAULT_KEY, save)
  else save()
  born.add(id)
  keepStorage()
  return session
}

export async function unlockVault(password: string) {
  assertSecure()
  const raw = localStorage.getItem(VAULT_KEY)
  if (!raw) throw new Error('No wallet is saved in this browser.')
  const { vault, phrase } = await openSaved(raw, password)
  const id = vault.id
  const session = await walletSession(id, phrase, activeAccount(id), true)
  // Still's own background saves (stronger copy, settings marker) rewrite the vault of the same wallet, that's fine. Another wallet in its place isn't.
  const now = localStorage.getItem(VAULT_KEY)
  if (now !== raw && !sameVault(now, id)) throw new Error('The saved wallet changed. Try again.')
  // In the background: the wallet opens now, the stronger copy is saved a moment later.
  void strengthen(vault, password, phrase)
  keepStorage()
  return session
}

/** The extension's side panel takes over the wallet the popup has open, so moving to the side doesn't ask for the password again.
 *  The phrase has to be the one of the wallet saved here, same as a recovery phrase. */
export async function resumeSession(id: string, root: string, slot: number) {
  assertSecure()
  const { vault } = readVault()
  if (vault.id !== id || !validPhrase(root) || !(await phraseMatches(root, vault))) throw new Error('Still could not open this wallet.')
  return walletSession(id, root, slot, true)
}

/** Re-encrypt the saved phrase with a new password. The old vault stays in place until the new one is built and checked, then one write swaps it. Same id, so names and activity keep working. */
export async function changePassword(vaultId: string, current: string, next: string) {
  assertSecure()
  const missing = passwordRules.filter((rule) => !rule.test(next))
  if (missing.length) throw new Error('Your new password doesn’t meet all the requirements yet.')
  if (next.length > 256) throw new Error('Use a password of at most 256 characters.')
  const raw = localStorage.getItem(VAULT_KEY)
  if (!raw) throw new Error('No wallet is saved in this browser.')
  const { vault, phrase } = await openSaved(raw, current)
  if (vault.id !== vaultId) throw new Error('The saved wallet changed. Try again.')
  const plaintext = encoder.encode(phrase)
  try {
    const salt = crypto.getRandomValues(new Uint8Array(16))
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const kdf = await newKdf()
    const key = await deriveKey(next, salt, kdf)
    const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: associatedData(vault.id, kdf) }, key, plaintext))
    // Prove the new copy opens before touching the saved one.
    const check = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: associatedData(vault.id, kdf) }, key, data))
    const same = check.length === plaintext.length && check.every((byte, index) => byte === plaintext[index])
    check.fill(0)
    if (!same) throw new Error('The password could not be changed. Nothing was changed.')
    const updated: StoredVault = { version, id: vault.id, salt: encode(salt), iv: encode(iv), data: encode(data), kdf, check: vault.check }
    const save = () => {
      if (localStorage.getItem(VAULT_KEY) !== raw) throw new Error('The saved wallet changed. Try again.')
      localStorage.setItem(VAULT_KEY, JSON.stringify(updated))
    }
    if (navigator.locks) await navigator.locks.request(VAULT_KEY, save)
    else save()
  } finally {
    plaintext.fill(0)
  }
}

export async function removeVault(walletId: string) {
  const remove = () => {
    const raw = localStorage.getItem(VAULT_KEY)
    if (!raw || JSON.parse(raw).id !== walletId) throw new Error('The saved wallet changed. Try again.')
    localStorage.removeItem(VAULT_KEY)
  }
  if (navigator.locks) await navigator.locks.request(VAULT_KEY, remove)
  else remove()
  void import('./storage').then((storage) => storage.forgetSealedSettings(walletId)).catch(() => undefined)
}
