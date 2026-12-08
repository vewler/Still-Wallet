/** Toncenter (keyless) rate limits shared Cloudflare IPs hard. Balance lookups get a short cache and TonAPI as a second provider. */
const walletPath = /^\/v2\/getWalletInformation\?address=([A-Za-z\d_-]{48})$/
const fresh = 8_000
const keep = 10 * 60_000
const saved = new Map<string, { body: string; time: number }>()

export const tonWalletAddress = (path: string) => walletPath.exec(path)?.[1]

/** The mainnet zerostate never changes, so the network check is answered without a provider call. */
export const tonMasterchainInfo = JSON.stringify({ ok: true, result: { init: { root_hash: 'F6OpKZKqvqeFp6CQmFomXNMfMj2EnaUSOXN+Mh+wVWk=' } } })

export function tonCached(address: string, stale = false) {
  const entry = saved.get(address)
  return entry && Date.now() - entry.time < (stale ? keep : fresh) ? entry.body : undefined
}

export function tonSave(address: string, body: string) {
  if (saved.size >= 2_000) for (const [key, entry] of saved) if (Date.now() - entry.time >= keep || saved.size >= 2_000) saved.delete(key)
  saved.set(address, { body, time: Date.now() })
}

/** Same answer shape as toncenter's getWalletInformation, built from TonAPI. */
export async function tonapiWallet(address: string, request: typeof fetch, signal: AbortSignal) {
  const get = async (path: string) => {
    const response = await request(`https://tonapi.io/v2${path}`, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]), headers: { Accept: 'application/json' } })
    if (!response.ok) { await response.body?.cancel(); throw new Error('TonAPI unavailable') }
    const text = await response.text()
    if (text.length > 64 * 1024) throw new Error('TonAPI unavailable')
    return JSON.parse(text) as Record<string, unknown>
  }
  const account = await get(`/accounts/${address}`)
  const balance = account.balance
  if (typeof balance !== 'number' && typeof balance !== 'string') throw new Error('TonAPI unavailable')
  const state = account.status === 'active' ? 'active' : account.status === 'frozen' ? 'frozen' : 'uninitialized'
  const kind = (Array.isArray(account.interfaces) ? account.interfaces : []).map((name) => /^wallet_v(\d)r(\d)$/.exec(String(name))).find(Boolean)
  const result: Record<string, unknown> = { balance: String(balance), account_state: state, wallet: Boolean(kind) }
  if (kind) result.wallet_type = `wallet v${kind[1]} r${kind[2]}`
  if (state === 'active' && kind) {
    const seqno = (await get(`/wallet/${address}/seqno`)).seqno
    if (typeof seqno !== 'number') throw new Error('TonAPI unavailable')
    result.seqno = seqno
  }
  return JSON.stringify({ ok: true, result })
}
