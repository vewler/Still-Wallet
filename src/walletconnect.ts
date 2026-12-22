import type { IWalletKit, WalletKitTypes } from '@reown/walletkit'
import type { SessionTypes } from '@walletconnect/types'
import { api } from './api'
import { networks, type Addresses, type Network } from './networks'
import { isSpare, vaultKey } from './scope'

/** Set while sessions exist, so the client reconnects on unlock without loading WalletConnect for everyone. */
const USED_KEY = 'still.walletconnect.v1'
export const solanaChain = `solana:${networks['solana-main'].genesis!.slice(0, 32)}`
export const evmMethods = ['eth_sendTransaction', 'personal_sign', 'eth_signTypedData', 'eth_signTypedData_v4', 'wallet_switchEthereumChain', 'wallet_addEthereumChain']
export const solanaMethods = ['solana_signMessage', 'solana_signTransaction', 'solana_signAndSendTransaction', 'solana_signAllTransactions']

export type Proposal = WalletKitTypes.SessionProposal
export type Request = WalletKitTypes.SessionRequest
export type Prompt = { kind: 'proposal'; event: Proposal } | { kind: 'request'; event: Request }
export type AppSession = SessionTypes.Struct

/** Every EVM network Still has, keyed by chain id. */
export const evmNetworks = new Map(Object.values(networks).filter((network) => network.chainId).map((network) => [network.chainId!, network]))
export function networkForChain(chain: string): Network | undefined {
  if (chain === solanaChain || chain === 'solana:mainnet') return networks['solana-main']
  const match = /^eip155:(\d+)$/.exec(chain)
  return match ? evmNetworks.get(Number(match[1])) : undefined
}

export function walletConnectUsed() {
  try { return localStorage.getItem(vaultKey(USED_KEY, owner)) === '1' } catch { return false }
}
function markUsed(used: boolean, vault: string) {
  const key = vaultKey(USED_KEY, vault)
  try { if (used) localStorage.setItem(key, '1'); else localStorage.removeItem(key) } catch { /* Reconnects on next open. */ }
}

/** One vault's connected apps. A decoy has its own client with its own saved data, so neither shows the other's apps or requests. */
type Apps = { prompts: Prompt[]; sessions: AppSession[]; client?: Promise<IWalletKit> }
const none: Apps = { prompts: [], sessions: [] }
/** The vault whose apps are shown. '' is the first one, a decoy goes by its ID. */
let owner = ''
const byVault = new Map<string, Apps>()
const appsOf = (vault: string) => {
  let apps = byVault.get(vault)
  if (!apps) { apps = { ...none }; byVault.set(vault, apps) }
  return apps
}
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((listener) => listener())
export function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
export const currentPrompts = () => (byVault.get(owner) ?? none).prompts
export const currentSessions = () => (byVault.get(owner) ?? none).sessions

/** A wallet opened: show its vault's apps. The other vault's connection closes and stays closed until that one is open again. */
export function showApps(vault: string) {
  const next = isSpare(vault) ? vault : ''
  if (next === owner) return
  void byVault.get(owner)?.client?.then((kit) => kit.core.relayer.transportClose()).catch(() => {})
  owner = next
  emit()
}

function refreshSessions(kit: IWalletKit, vault: string) {
  const apps = appsOf(vault)
  apps.sessions = Object.values(kit.getActiveSessions())
  markUsed(apps.sessions.length > 0, vault)
  emit()
}

let paused: false | 'offline' | 'tor' = false
export function walletKit() {
  // Paused: nothing may open the relay again, not even answering a prompt that was already on screen.
  if (paused) return Promise.reject(new Error(paused === 'tor' ? 'Connected apps are paused while Tor is on. Turn Tor off in Settings to connect apps.' : 'Network requests are paused. Turn them back on in Settings to connect apps.'))
  const vault = owner
  const apps = appsOf(vault)
  const client = apps.client ??= (async () => {
    const response = await fetch(api('/api/walletconnect'), { credentials: 'omit', cache: 'no-store' }).catch(() => undefined)
    const { projectId } = (response?.ok ? await response.json() : {}) as { projectId?: string }
    if (!projectId) throw new Error('Connecting to apps isn’t available yet. Check back soon.')
    const [{ Core }, { WalletKit }] = await Promise.all([import('@walletconnect/core'), import('@reown/walletkit')])
    // No analytics events to WalletConnect.
    const core = new Core({ projectId, telemetryEnabled: false, ...(vault ? { customStoragePrefix: vault } : {}) })
    const kit = await WalletKit.init({
      core,
      metadata: { name: 'Still Wallet', description: 'A privacy-first multi-chain wallet by ow2', url: 'https://stillwallet.net', icons: ['https://stillwallet.net/icons/still-mark-white-192.png'] },
    })
    kit.on('session_proposal', (event) => { apps.prompts = [...apps.prompts, { kind: 'proposal', event }]; emit() })
    kit.on('session_request', (event) => { apps.prompts = [...apps.prompts, { kind: 'request', event }]; emit() })
    kit.on('proposal_expire', ({ id }) => { apps.prompts = apps.prompts.filter((prompt) => prompt.kind !== 'proposal' || prompt.event.id !== id); emit() })
    kit.on('session_request_expire', ({ id }) => { apps.prompts = apps.prompts.filter((prompt) => prompt.kind !== 'request' || prompt.event.id !== id); emit() })
    kit.on('session_delete', ({ topic }) => {
      apps.prompts = apps.prompts.filter((prompt) => prompt.kind !== 'request' || prompt.event.topic !== topic)
      refreshSessions(kit, vault)
    })
    refreshSessions(kit, vault)
    return kit
  })()
  client.catch(() => { if (apps.client === client) apps.client = undefined })
  return client.then(async (kit) => { if (owner === vault) await resumeApps(kit).catch(() => {}); return kit })
}

/** Requests paused or Tor on: close the relay connection and keep it closed until both are back. */
export function pauseApps(on: false | 'offline' | 'tor') {
  paused = on
  if (on) for (const { client } of byVault.values()) void client?.then((kit) => kit.core.relayer.transportClose()).catch(() => {})
}
async function resumeApps(kit: IWalletKit) {
  if (kit.core.relayer.transportExplicitlyClosed) await kit.core.relayer.transportOpen()
}

/** Connect from a wc: link (pasted, scanned or opened from another app). */
export async function pair(uri: string) {
  const value = uri.trim()
  if (!/^wc:[\da-f]{64}@2\?/i.test(value)) throw new Error('That isn’t a WalletConnect link. It starts with wc: and comes from the app’s Connect wallet menu.')
  const kit = await walletKit()
  try {
    await kit.pair({ uri: value })
  } catch (problem) {
    const message = problem instanceof Error ? problem.message : ''
    if (/exist|expired/i.test(message)) throw new Error('This link was already used or expired. Get a fresh one from the app.')
    throw new Error('Couldn’t reach the app. Check your connection and try again.')
  }
}

/** Take a prompt off the queue once its sheet has slid away. */
export function dismiss(prompt: Prompt) {
  for (const apps of byVault.values()) apps.prompts = apps.prompts.filter((entry) => entry !== prompt)
  emit()
}

export async function approve(prompt: Prompt & { kind: 'proposal' }, addresses: Addresses) {
  const vault = owner
  const [kit, { buildApprovedNamespaces }] = await Promise.all([walletKit(), import('@walletconnect/utils')])
  const evmChains = [...evmNetworks.keys()].map((id) => `eip155:${id}`)
  const requested = { ...prompt.event.params.optionalNamespaces, ...prompt.event.params.requiredNamespaces }
  // A hardware wallet may have been added without an Ethereum or a Solana address: it only offers what it has.
  const supportedNamespaces = {
    ...(addresses.ethereum ? { eip155: { chains: evmChains, methods: evmMethods, events: ['chainChanged', 'accountsChanged'], accounts: evmChains.map((chain) => `${chain}:${addresses.ethereum}`) } } : {}),
    ...('solana' in requested && addresses.solana ? { solana: { chains: [solanaChain], methods: solanaMethods, events: [], accounts: [`${solanaChain}:${addresses.solana}`] } } : {}),
  }
  let namespaces
  try {
    namespaces = buildApprovedNamespaces({ proposal: prompt.event.params, supportedNamespaces })
  } catch {
    throw new Error('This app needs a network Still doesn’t support yet.')
  }
  await kit.approveSession({ id: prompt.event.id, namespaces })
  refreshSessions(kit, vault)
}

export async function reject(prompt: Prompt) {
  const kit = await walletKit().catch(() => undefined)
  if (!kit) return
  if (prompt.kind === 'proposal') await kit.rejectSession({ id: prompt.event.id, reason: { code: 5000, message: 'User rejected.' } }).catch(() => {})
  else await kit.respondSessionRequest({ topic: prompt.event.topic, response: { id: prompt.event.id, jsonrpc: '2.0', error: { code: 5000, message: 'User rejected.' } } }).catch(() => {})
}

export async function respond(prompt: Prompt & { kind: 'request' }, result: unknown) {
  const kit = await walletKit()
  await kit.respondSessionRequest({ topic: prompt.event.topic, response: { id: prompt.event.id, jsonrpc: '2.0', result } })
}

export async function fail(prompt: Prompt & { kind: 'request' }, code: number, message: string) {
  const kit = await walletKit()
  dismiss(prompt)
  await kit.respondSessionRequest({ topic: prompt.event.topic, response: { id: prompt.event.id, jsonrpc: '2.0', error: { code, message } } }).catch(() => {})
}

export async function disconnect(topic: string) {
  const vault = owner
  const kit = await walletKit()
  try { await kit.disconnectSession({ topic, reason: { code: 6000, message: 'User disconnected.' } }) } finally { refreshSessions(kit, vault) }
}

/** The address this session approved for a chain. */
export function sessionAccount(topic: string, chain: string) {
  const session = currentSessions().find((entry) => entry.topic === topic)
  const accounts = Object.values(session?.namespaces ?? {}).flatMap((namespace) => namespace.accounts)
  return accounts.find((account) => account.startsWith(`${chain}:`))?.slice(chain.length + 1)
    ?? accounts.find((account) => account.startsWith(`${chain.split(':')[0]}:`))?.split(':')[2]
}

/** Readable host for a dapp url, never trust the name alone. */
export function hostOf(url: string) {
  try { return new URL(url).host } catch { return url }
}

/**
 * Wallet deleted or erased: end every app session and drop WalletConnect's saved data,
 * so the next wallet in this browser starts with no connected apps. With a decoy's ID only that decoy's.
 */
export async function forgetApps(decoy?: string) {
  const gone = decoy === undefined ? [...byVault] : [...byVault].filter(([vault]) => vault === decoy)
  for (const [vault] of gone) byVault.delete(vault)
  markUsed(false, decoy ?? '')
  emit()
  const kits = (await Promise.all(gone.map(([, apps]) => apps.client?.catch(() => undefined)))).filter((kit) => !!kit)
  // An open client keeps the database busy, so it removes its own sessions and pairings.
  const reason = { code: 6000, message: 'User disconnected.' }
  const ending = Promise.allSettled(kits.flatMap((kit) => [
    ...Object.keys(kit.getActiveSessions()).map((topic) => kit.disconnectSession({ topic, reason })),
    ...kit.core.pairing.getPairings().map((pairing) => kit.core.pairing.disconnect({ topic: pairing.topic })),
  ]))
  if (kits.length) await Promise.race([ending, new Promise((done) => setTimeout(done, 4000))])
  if (decoy !== undefined) { forgetAppData((key) => key.includes(decoy)); return }
  // Decoys that weren't open in this visit have no client to do it.
  if (kits.length) { forgetAppData((key) => /:[\da-f]{8}-[\da-f-]{27}\/\//i.test(key)); return }
  try { for (const key of Object.keys(localStorage)) if (key.startsWith('wc@2')) localStorage.removeItem(key) } catch { /* Nothing saved. */ }
  try { indexedDB.deleteDatabase('WALLET_CONNECT_V2_INDEXED_DB') } catch { /* Nothing saved. */ }
}

/** Removes the matching keys from WalletConnect's database. Only opened when it exists: opening makes it. */
function forgetAppData(match: (key: string) => boolean) {
  try {
    const open = indexedDB.open('WALLET_CONNECT_V2_INDEXED_DB')
    open.onupgradeneeded = () => open.transaction?.abort()
    open.onsuccess = () => {
      const database = open.result
      try {
        for (const name of database.objectStoreNames) {
          const store = database.transaction(name, 'readwrite').objectStore(name)
          const keys = store.getAllKeys()
          keys.onsuccess = () => { for (const key of keys.result) if (match(String(key))) store.delete(key) }
        }
      } catch { /* Nothing saved. */ }
      database.close()
    }
  } catch { /* Nothing saved. */ }
}
