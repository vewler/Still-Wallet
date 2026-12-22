/** Dash (Insight API), Zcash (Blockchair) and the backups for Dogecoin and Bitcoin Cash (Blockchair, Haskoin), answered in the Esplora shape the wallet reads for Bitcoin.
 *  The wallet checks what it can itself: Dash previous transactions against their txid, Zcash amounts are signed (ZIP 244). */

type Reply = { status: number; body: string; type?: string }
const json = (value: unknown): Reply => ({ status: 200, body: JSON.stringify(value) })
const text = (value: string): Reply => ({ status: 200, body: value, type: 'text/plain; charset=utf-8' })
const missing: Reply = { status: 404, body: '{"error":"Not found"}' }
/** Every provider turned a signed transaction away unread. The wallet knows this answer and marks the send as failed (`neverSent` in src/fees.ts). */
export const notSent: Reply = { status: 503, body: '{"error":"Not sent"}' }
const satoshis = (value: unknown) => {
  // Number(null) and Number('') are 0, which would pass a missing amount off as an empty wallet.
  const number = typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN
  return Number.isSafeInteger(number) ? number : undefined
}

function getter(request: typeof fetch, signal: AbortSignal) {
  return async (url: string) => {
    const response = await request(url, { redirect: 'error', signal, headers: { Accept: 'application/json' } })
    if (response.status === 404) { await response.body?.cancel(); return undefined }
    if (!response.ok) { await response.body?.cancel(); throw refusal(response.status) }
    return await response.json() as unknown
  }
}

export async function insightRoute(base: URL, suffix: string, method: string, body: string | undefined, request: typeof fetch, signal: AbortSignal): Promise<Reply> {
  const root = base.href.replace(/\/+$/, '')
  const get = getter(request, signal)
  let match: RegExpExecArray | null
  if (method === 'POST' && suffix === '/tx') {
    const response = await request(`${root}/tx/send`, { method: 'POST', redirect: 'error', signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rawtx: body }) })
    if (!response.ok) { await response.body?.cancel(); return rejected(response.status) }
    const reply = await response.json() as { txid?: unknown }
    return text(typeof reply.txid === 'string' ? reply.txid : '')
  }
  if (method !== 'GET') return { status: 405, body: '{"error":"Method not allowed"}' }
  if (suffix === '/block-height/0') {
    const block = await get(`${root}/block-index/0`) as { blockHash?: unknown } | undefined
    return typeof block?.blockHash === 'string' ? text(block.blockHash) : missing
  }
  if ((match = /^\/address\/([A-Za-z\d]{25,40})$/.exec(suffix))) {
    const data = await get(`${root}/addr/${match[1]}/?noTxList=1`) as { balanceSat?: unknown; unconfirmedBalanceSat?: unknown } | undefined
    const confirmed = satoshis(data?.balanceSat)
    const pending = satoshis(data?.unconfirmedBalanceSat)
    if (confirmed === undefined || pending === undefined) return { status: 502, body: '{"error":"Bad balance"}' }
    return json({
      chain_stats: { funded_txo_sum: confirmed, spent_txo_sum: 0 },
      mempool_stats: { funded_txo_sum: Math.max(0, pending), spent_txo_sum: Math.max(0, -pending) },
    })
  }
  if ((match = /^\/address\/([A-Za-z\d]{25,40})\/utxo$/.exec(suffix))) {
    const list = await get(`${root}/addr/${match[1]}/utxo`)
    if (!Array.isArray(list)) return { status: 502, body: '{"error":"Bad coins"}' }
    return json(list.flatMap((coin: { txid?: unknown; vout?: unknown; satoshis?: unknown; confirmations?: unknown; height?: unknown }) => {
      const value = satoshis(coin.satoshis)
      if (typeof coin.txid !== 'string' || typeof coin.vout !== 'number' || !value) return []
      return [{ txid: coin.txid, vout: coin.vout, value, status: { confirmed: Number(coin.confirmations) > 0 || Number(coin.height) > 0 } }]
    }))
  }
  if ((match = /^\/tx\/([a-f\d]{64})\/hex$/.exec(suffix))) {
    const data = await get(`${root}/rawtx/${match[1]}`) as { rawtx?: unknown } | undefined
    return typeof data?.rawtx === 'string' && /^[a-f\d]+$/i.test(data.rawtx) ? text(data.rawtx) : missing
  }
  if ((match = /^\/tx\/([a-f\d]{64})\/status$/.exec(suffix))) {
    const tx = await get(`${root}/tx/${match[1]}`) as { blockheight?: unknown; confirmations?: unknown } | undefined
    if (!tx) return missing
    return json({ confirmed: Number(tx.confirmations) > 0 || Number(tx.blockheight) > 0 })
  }
  return missing
}

/** Asks the providers in order until one answers. One that turned us away isn't asked twice. A signed transaction only goes
 *  to the next one when the last can't have sent it, so "already sent" never comes back as a refusal, and a slow yes is waited for. */
export async function firstAnswer(urls: URL[], sending: boolean, signal: AbortSignal, ask: (url: URL, signal: AbortSignal) => Promise<Reply>): Promise<Reply> {
  let failed: Reply = { status: 502, body: '{"error":"Chain provider unavailable"}' }
  let away: URL | undefined
  for (const [index, url] of urls.entries()) {
    if (url === away) continue
    signal.throwIfAborted()
    try {
      const reply = await ask(url, sending || index === urls.length - 1 ? signal : AbortSignal.any([signal, AbortSignal.timeout(3_000)]))
      if (sending || (reply.status !== 429 && reply.status !== 502)) return reply
      failed = reply
      if (reply.status === 429) away = url
    } catch (error) {
      const { status, refused } = error as { status?: number; refused?: boolean }
      if (sending && !refused) throw error
      if (status === 429) failed = { status: 429, body: '{"error":"RPC request rejected"}' }
      if (refused) away = url
    }
  }
  return sending ? notSent : failed
}

/** The provider's reply when it turned the request away unread (blocked, over a limit, 430 and up are Blockchair's own), as an error the next provider can step in for. */
export function refusal(status: number) {
  return Object.assign(new Error('upstream'), { status: status === 429 ? 429 : 502, refused: [401, 402, 403, 429].includes(status) || (status >= 430 && status <= 437) })
}

/** A provider's no to a signed transaction. Only a 4xx is about the transaction: behind a 5xx it may have gone out anyway. */
export function rejected(status: number): Reply {
  const problem = refusal(status)
  if (problem.refused || status >= 500) throw problem
  return { status: 400, body: '{"error":"Rejected"}' }
}

/** Genesis blocks for Blockchair's chains, by the name in its URL. */
const genesis: Record<string, string> = {
  zcash: '00040fe8ec8471911baa1db1266ea15dd06b4a8a5c453883c000b031973dce08',
  dogecoin: '1a91e3dace36e2be3bf030a65679fe821aa1d6ef92e7c9902eb318182c355691',
}

export async function blockchairRoute(base: URL, suffix: string, method: string, body: string | undefined, request: typeof fetch, signal: AbortSignal, key?: string): Promise<Reply> {
  const root = base.href.replace(/\/+$/, '')
  const get = getter(request, signal)
  const chain = root.split('/').at(-1)!
  const withKey = (url: string) => key ? `${url}${url.includes('?') ? '&' : '?'}key=${encodeURIComponent(key)}` : url
  let match: RegExpExecArray | null
  if (method === 'POST' && suffix === '/tx') {
    const response = await request(withKey(`${root}/push/transaction`), {
      method: 'POST', redirect: 'error', signal, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ data: body ?? '' }).toString(),
    })
    if (!response.ok) { await response.body?.cancel(); return rejected(response.status) }
    const reply = await response.json() as { data?: { transaction_hash?: unknown } }
    return text(typeof reply.data?.transaction_hash === 'string' ? reply.data.transaction_hash : '')
  }
  if (method !== 'GET') return { status: 405, body: '{"error":"Method not allowed"}' }
  // Genesis never changes and Blockchair has no cheap route for it, so a working stats call stands in as the check.
  if (suffix === '/block-height/0' || suffix === '/blocks/tip/height') {
    const stats = await get(withKey(`${root}/stats`)) as { data?: { best_block_height?: unknown } } | undefined
    const height = satoshis(stats?.data?.best_block_height)
    if (!height) return { status: 502, body: '{"error":"Chain provider unavailable"}' }
    return text(suffix === '/block-height/0' ? genesis[chain] : String(height))
  }
  if ((match = (chain === 'zcash' ? /^\/address\/(t[13][A-Za-z\d]{33})(\/utxo)?$/ : /^\/address\/([A-Za-z\d]{25,60})(\/utxo)?$/).exec(suffix))) {
    const data = await get(withKey(`${root}/dashboards/address/${match[1]}?limit=0,100`)) as {
      data?: Record<string, { address?: { balance?: unknown; unconfirmed_balance?: unknown }; utxo?: { transaction_hash?: unknown; index?: unknown; value?: unknown; block_id?: unknown }[] }>
    } | undefined
    const entry = data?.data?.[match[1]]
    // As a backup it may only answer for this very address, never "nothing here" because the reply looks different.
    if (chain !== 'zcash' && !entry?.address) return { status: 502, body: '{"error":"Bad balance"}' }
    if (match[2]) {
      return json((entry?.utxo ?? []).flatMap((coin) => {
        const value = satoshis(coin.value)
        if (typeof coin.transaction_hash !== 'string' || typeof coin.index !== 'number' || !value) return []
        return [{ txid: coin.transaction_hash, vout: coin.index, value, status: { confirmed: Number(coin.block_id) > 0 } }]
      }))
    }
    const balance = satoshis(entry?.address?.balance ?? 0)
    if (balance === undefined) return { status: 502, body: '{"error":"Bad balance"}' }
    return json({ chain_stats: { funded_txo_sum: balance, spent_txo_sum: 0 }, mempool_stats: { funded_txo_sum: 0, spent_txo_sum: 0 } })
  }
  if (chain === 'dogecoin' && (match = /^\/tx\/([a-f\d]{64})\/hex$/.exec(suffix))) {
    const data = await get(withKey(`${root}/raw/transaction/${match[1]}`)) as { data?: Record<string, { raw_transaction?: unknown }> } | undefined
    const raw = data?.data?.[match[1]]?.raw_transaction
    return typeof raw === 'string' && /^[a-f\d]+$/i.test(raw) ? text(raw) : missing
  }
  if ((match = /^\/tx\/([a-f\d]{64})\/status$/.exec(suffix))) {
    const data = await get(withKey(`${root}/dashboards/transaction/${match[1]}`)) as { data?: Record<string, { transaction?: { block_id?: unknown } }> } | undefined
    const tx = data?.data?.[match[1]]?.transaction
    if (!tx) return missing
    return json({ confirmed: Number(tx.block_id) > 0 })
  }
  return missing
}

/** Bitcoin Cash through a Haskoin Store. */
export async function haskoinRoute(base: URL, suffix: string, method: string, body: string | undefined, request: typeof fetch, signal: AbortSignal): Promise<Reply> {
  const root = base.href.replace(/\/+$/, '')
  const get = getter(request, signal)
  let match: RegExpExecArray | null
  if (method === 'POST' && suffix === '/tx') {
    const response = await request(`${root}/transactions`, { method: 'POST', redirect: 'error', signal, headers: { 'Content-Type': 'text/plain', Accept: 'application/json' }, body })
    if (!response.ok) { await response.body?.cancel(); return rejected(response.status) }
    const reply = await response.json() as { txid?: unknown }
    return text(typeof reply.txid === 'string' ? reply.txid : '')
  }
  if (method !== 'GET') return { status: 405, body: '{"error":"Method not allowed"}' }
  if (suffix === '/block-height/0') {
    const blocks = await get(`${root}/block/height/0?notx=true`)
    const hash = Array.isArray(blocks) ? (blocks[0] as { hash?: unknown } | undefined)?.hash : undefined
    return typeof hash === 'string' ? text(hash) : missing
  }
  if ((match = /^\/address\/([a-z\d]{42})(\/utxo)?$/.exec(suffix))) {
    const address = `${root}/address/bitcoincash:${match[1]}`
    if (match[2]) {
      const list = await get(`${address}/unspent?limit=200`)
      if (!Array.isArray(list)) return { status: 502, body: '{"error":"Bad coins"}' }
      return json(list.flatMap((coin: { txid?: unknown; index?: unknown; value?: unknown; block?: { height?: unknown }; token?: unknown }) => {
        const value = satoshis(coin.value)
        // A coin that carries a token stays out: spending it as plain Bitcoin Cash would burn the token.
        if (typeof coin.txid !== 'string' || typeof coin.index !== 'number' || !value || coin.token) return []
        return [{ txid: coin.txid, vout: coin.index, value, status: { confirmed: Number(coin.block?.height) > 0 } }]
      }))
    }
    const balance = await get(`${address}/balance`) as { confirmed?: unknown; unconfirmed?: unknown } | undefined
    const confirmed = satoshis(balance?.confirmed)
    const pending = satoshis(balance?.unconfirmed)
    if (confirmed === undefined || pending === undefined) return { status: 502, body: '{"error":"Bad balance"}' }
    return json({
      chain_stats: { funded_txo_sum: confirmed, spent_txo_sum: 0 },
      mempool_stats: { funded_txo_sum: Math.max(0, pending), spent_txo_sum: Math.max(0, -pending) },
    })
  }
  if ((match = /^\/tx\/([a-f\d]{64})\/status$/.exec(suffix))) {
    const tx = await get(`${root}/transaction/${match[1]}`) as { block?: { height?: unknown }; deleted?: unknown } | undefined
    if (!tx || tx.deleted === true) return missing
    return json({ confirmed: Number(tx.block?.height) > 0 })
  }
  return missing
}

/** Kaspa REST (kaspa-rest-server) paths the wallet uses. */
export const kaspaPath = /^\/(?:info\/blockdag|info\/fee-estimate|addresses\/kaspa:[a-z\d]{61,63}\/(?:balance|utxos)|transactions\/[a-f\d]{64})$/
