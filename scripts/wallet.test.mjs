import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { after, test } from 'node:test'
import { Transaction } from '@scure/btc-signer'
import { getCompiledTransactionMessageDecoder, getSignatureFromTransaction, getTransactionDecoder } from '@solana/kit'
import { decode, encodeForSigning } from 'ripple-binary-codec'
import { verify } from 'ripple-keypairs'
import { decodeFunctionData, encodeFunctionResult, erc20Abi, keccak256, parseAbi, parseTransaction, recoverTransactionAddress, toHex } from 'viem'
import { clientId, createGateway } from '../server/gateway.ts'
import { afterDebugTry, checkDebugCode, debugPublicKey, hashDebugCode } from '../server/debugAccess.ts'
import { createMarket } from '../server/market.ts'
import { networks } from '../src/networks.ts'

// Load extensionless TS imports in Node without a build step. Cloudflare's own modules only exist on Cloudflare: the worker test gets stand-ins.
const cloudflare = {
  'cloudflare:node': 'export const httpServerHandler = (server) => { globalThis.stillWorkerServer = server; return { fetch: async () => Response.json({ from: "gateway" }) } }',
  'cloudflare:workers': 'export const env = {}',
}
registerHooks({
  resolve(specifier, context, next) {
    if (Object.hasOwn(cloudflare, specifier)) return { url: 'data:text/javascript,' + encodeURIComponent(cloudflare[specifier]), shortCircuit: true }
    if (specifier.startsWith('.') && context.parentURL?.endsWith('.ts') && !/\.[a-z]+$/i.test(specifier)) {
      return next(specifier + '.ts', context)
    }
    return next(specifier, context)
  },
})
const { accountSession, newPhrase, solanaKeypair } = await import('../src/vault.ts')
const { checkTransaction, getBalance, quoteTransfer } = await import('../src/rpc.ts')
const { moneroSwapProgress, quoteCrossSwap, quoteMoneroSwap, quoteSwap } = await import('../src/swap.ts')
const { checkFee, checkQuoteFee, feeCeiling } = await import('../src/fees.ts')
const { authorities, guardCertificates, verifyConsensus } = await import('../src/torConsensus.ts')
const { tokens } = await import('../src/tokens.ts')
const phrase = newPhrase()
const source = await accountSession({ vault: 'fixture', root: phrase }, 0)
const recipient = await accountSession(source, 1)
const confirmed = new Set()
const lastSigned = new Map()
let allowance = 0n
let gasPrice = '0x3b9aca00'
// A test can answer EVM calls itself: return { result } to answer, nothing to fall through.
let evmNode
const contracts = parseAbi([
  'function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)',
  'function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable returns (uint256[] amounts)',
  'function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[] amounts)',
  'function getL1Fee(bytes) view returns (uint256)',
  'function getOperatorFee(uint256) view returns (uint256)',
])
const previous = new Transaction()
previous.addInput({ txid: '1'.repeat(64), index: 0 })
previous.addOutputAddress(source.addresses.bitcoin, 100_000n)
const funding = Transaction.fromRaw(previous.unsignedTx)
const blockContext = (value) => ({ context: { slot: 1000 }, value })
let marketRequests = 0
const gateway = createGateway({}, async (url, init) => {
  if (typeof url === 'string' && url.startsWith('https://api.coingecko.com/api/v3/')) {
    assert.equal(new Headers(init.headers).get('accept'), 'application/json')
    assert.equal(new Headers(init.headers).get('user-agent'), 'StillWallet/0.1')
    marketRequests++
    assert.match(url, /\/simple\/price\?ids=.*&vs_currencies=usd&include_24hr_change=true$/)
    return Response.json({ bitcoin: { usd: 50_000 } })
  }
  const id = Object.values(networks).find((network) => new URL(network.rpc).host === url.host)?.id
  assert.ok(id, 'Fixture gateway never calls an external provider')
  const network = networks[id]
  if (network.chain === 'bitcoin') {
    if (url.pathname.endsWith('/block-height/0')) return new Response('000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f')
    if (url.pathname.endsWith('/fee-estimates')) return Response.json({ 3: 2 })
    if (/\/address\/[^/]+$/.test(url.pathname)) return Response.json({ chain_stats: { funded_txo_sum: 100_000, spent_txo_sum: 0 }, mempool_stats: { funded_txo_sum: 0, spent_txo_sum: 0 } })
    if (url.pathname.endsWith('/utxo')) return Response.json([{ txid: funding.id, vout: 0, value: 100_000, status: { confirmed: true } }])
    if (url.pathname.endsWith(`/${funding.id}/hex`)) return new Response(funding.hex)
    if (url.pathname.endsWith('/status')) return Response.json({ confirmed: confirmed.has(url.pathname.split('/').at(-2)) })
    if (init.method === 'POST' && url.pathname.endsWith('/tx')) {
      const tx = Transaction.fromRaw(Buffer.from(init.body, 'hex'))
      lastSigned.set(id, tx)
      confirmed.add(tx.id)
      return new Response(tx.id)
    }
    assert.fail(`Unexpected fixture request: ${url.pathname}`)
  }
  const rpc = JSON.parse(init.body)
  const args = rpc.params ?? []
  const response = (result) => Response.json({ jsonrpc: '2.0', id: rpc.id, result })
  if (network.chain === 'xrp') {
    const xrp = (fields) => response({ status: 'success', ...fields })
    if (rpc.method === 'server_info') return xrp({ info: { network_id: 0, validated_ledger: { seq: 1000, reserve_base_xrp: 1, reserve_inc_xrp: 0.2 } } })
    if (rpc.method === 'account_info') return xrp({ account_data: { Balance: '25000000', Sequence: 5, OwnerCount: 0, Flags: 0x00020000 } })
    if (rpc.method === 'fee') return xrp({ drops: { open_ledger_fee: '12' } })
    if (rpc.method === 'submit') {
      const tx = decode(args[0].tx_blob)
      assert.equal(verify(encodeForSigning(tx), tx.TxnSignature, tx.SigningPubKey), true)
      lastSigned.set(id, tx)
      return xrp({ engine_result: 'tesSUCCESS', tx_json: { hash: fixtureXrpHash } })
    }
    if (rpc.method === 'tx') return xrp({ validated: true, meta: { TransactionResult: 'tesSUCCESS' } })
  } else if (network.chain === 'solana') {
    if (rpc.method === 'getGenesisHash') return response(network.genesis)
    if (rpc.method === 'getBalance') return response(blockContext(10_000_000_000))
    if (rpc.method === 'getLatestBlockhash') return response(blockContext({ blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 1100 }))
    if (rpc.method === 'getBlockHeight') return response(1000)
    if (rpc.method === 'getFeeForMessage') return response(blockContext(5000))
    if (rpc.method === 'getMinimumBalanceForRentExemption') return response(2039280)
    // The recipient check reads the recipient's own account; a plain wallet has none.
    if (rpc.method === 'getMultipleAccounts' && args[1]?.encoding === 'base64') return response(blockContext([null]))
    if (rpc.method === 'getMultipleAccounts') return response(blockContext([
      { owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data: { parsed: { info: { tokenAmount: { amount: '5000000' } } } } }, null,
    ]))
    if (rpc.method === 'sendTransaction') {
      const tx = getTransactionDecoder().decode(Buffer.from(args[0], 'base64'))
      const key = await solanaKeypair(source.mnemonic, source.account)
      assert.equal(await crypto.subtle.verify('Ed25519', key.keyPair.publicKey, tx.signatures[key.address], tx.messageBytes), true)
      lastSigned.set(id, getCompiledTransactionMessageDecoder().decode(tx.messageBytes))
      const signature = getSignatureFromTransaction(tx)
      confirmed.add(signature)
      return response(signature)
    }
    if (rpc.method === 'getSignatureStatuses') return response(blockContext([{ confirmationStatus: 'confirmed', err: null, slot: 1001, confirmations: 1 }]))
  } else {
    const own = evmNode?.(rpc.method, args)
    if (own) return response(own.result)
    if (rpc.method === 'eth_chainId') return response(toHex(network.chainId))
    if (rpc.method === 'eth_getBalance') return response(toHex(10n ** 19n))
    if (rpc.method === 'eth_getTransactionCount') return response('0x0')
    if (rpc.method === 'eth_gasPrice' || rpc.method === 'eth_maxPriorityFeePerGas') return response(gasPrice)
    if (rpc.method === 'eth_estimateGas') return response('0x186a0')
    if (rpc.method === 'eth_getBlockByNumber') return response({ number: '0x1000', baseFeePerGas: '0x3b9aca00', transactions: [] })
    if (rpc.method === 'eth_call') {
      const data = args[0].data
      if (data.startsWith('0x70a08231')) return response(toHex(10n ** 20n, { size: 32 }))
      if (data.startsWith('0xdd62ed3e')) return response(toHex(allowance, { size: 32 }))
      const call = decodeFunctionData({ abi: contracts, data })
      if (call.functionName === 'getAmountsOut') {
        const [input, path] = call.args
        const result = path.map((_, index) => index === 0 ? input : 2_000_000n)
        return response(encodeFunctionResult({ abi: contracts, functionName: call.functionName, result }))
      }
      if (call.functionName === 'getL1Fee' || call.functionName === 'getOperatorFee') return response(toHex(1000n, { size: 32 }))
    }
    if (rpc.method === 'eth_sendRawTransaction') {
      assert.equal(await recoverTransactionAddress({ serializedTransaction: args[0] }), source.addresses.ethereum)
      const tx = parseTransaction(args[0])
      lastSigned.set(id, tx)
      const transactionHash = keccak256(args[0])
      confirmed.add(transactionHash)
      return response(transactionHash)
    }
    if (rpc.method === 'eth_getTransactionReceipt') return response(confirmed.has(args[0]) ? { status: '0x1' } : null)
    // Test runs: nothing moves unless a test says so.
    if (rpc.method === 'eth_simulateV1') return response([{ calls: [{ status: '0x1', logs: [] }] }])
    if (rpc.method === 'eth_getCode') return response('0x')
  }
  assert.fail(`Unexpected fixture RPC: ${id} ${rpc.method}`)
})
const server = createServer((request, response) => { void gateway(request, response, () => response.writeHead(404).end()) })
server.listen(0, '127.0.0.1')
await once(server, 'listening')
after(() => server.close())
const origin = `http://127.0.0.1:${server.address().port}`
const endpoint = (id) => `${origin}/api/rpc/${id}`
const signal = new AbortController().signal
let fixtureXrpHash

async function signAndConfirm(review) {
  const signed = await review.sign(source)
  if (review.network.chain === 'xrp') fixtureXrpHash = signed.hash
  await signed.broadcast()
  const id = review.network.id
  assert.equal(await checkTransaction({ ...signed, status: 'submitted' }, networks[id], endpoint(id), signal), 'confirmed')
  return lastSigned.get(id)
}

test('derives Monero keys the way Trezor does and checks XMR addresses', async () => {
  const { moneroWallet } = await import('../src/vault.ts')
  const { validMoneroAddress } = await import('../src/monero.ts')
  // Trezor's MNEMONIC12 fixture and its device test vectors.
  const all = 'alcohol woman abuse must during monitor noble actual mixed trade anger aisle'
  const first = await moneroWallet(all, 0)
  assert.equal(first.address, '4Ahp23WfMrMFK3wYL2hLWQFGt87ZTeRkufS6JoQZu6MEFDokAQeGWmu9MA3GFq1yVLSJQbKJqVAn9F9DLYGpRzRAEXqAXKM')
  assert.equal((await moneroWallet(all, 1)).address, '44iAazhoAkv5a5RqLNVyh82a1n3ceNggmN4Ho7bUBJ14WkEVR8uFTe9f7v5rNnJ2kEbVXxfXiRzsD5Jtc6NvBi4D6WNHPie')
  assert.equal((await moneroWallet(all, 2)).address, '47ejhmbZ4wHUhXaqA4b7PN667oPMkokf4ZkNdWrMSPy9TNaLVr7vLqVUQHh2MnmaAEiyrvLsX8xUf99q3j1iAeMV8YvSFcH')
  assert.ok(validMoneroAddress(first.address))
  assert.ok(!validMoneroAddress(first.address.slice(0, -1) + 'T'))
  assert.ok(!validMoneroAddress('bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh'))
})
test('gateway rejects cross-origin, unsupported methods and credential-bearing XRP submits', async () => {
  assert.throws(() => createGateway({ STILL_RPC_ETHEREUM: 'malformed-fixture' }), { message: 'Invalid server RPC URL for Ethereum. Use an HTTPS URL.' })
  const health = await fetch(origin + '/api/health')
  assert.deepEqual(await health.json(), { ok: true })
  assert.equal(health.headers.get('cache-control'), 'no-store')
  const post = (network, body, headers = {}) => fetch(endpoint(network), {
    method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers },
  })
  assert.equal((await post('ethereum-main', { method: 'eth_chainId' }, { origin: 'https://example.com' })).status, 403)
  assert.equal((await post('ethereum-main', { method: 'personal_unlockAccount' })).status, 400)
  assert.equal((await post('xrp-main', { method: 'submit', params: [{ secret: 'fixture' }] })).status, 400)
  assert.equal((await post('solana-main', { method: 'getGenesisHash', params: [], oversized: 'a'.repeat(129 * 1024) })).status, 413)
  // Sui: an allowed name with a made up body is refused before any provider call.
  assert.equal((await post('sui-main', { query: 'query getBalance { epoch { epochId } }' })).status, 400)
  assert.equal((await post('sui-main', { query: 'mutation getBalance { x }' })).status, 400)
})

test('gateway rate-limits each client per minute', async () => {
  const limited = createGateway({ STILL_RATE_LIMIT: '2' }, async () => new Response('{}'))
  const small = createServer((request, response) => { void limited(request, response, () => response.writeHead(404).end()) })
  small.listen(0, '127.0.0.1')
  await once(small, 'listening')
  try {
    const url = `http://127.0.0.1:${small.address().port}/api/market/prices?currency=usd`
    const statuses = []
    for (let index = 0; index < 3; index++) statuses.push((await fetch(url)).status)
    assert.deepEqual(statuses.slice(0, 2).map((status) => status !== 429), [true, true])
    assert.equal(statuses[2], 429)
  } finally { small.close() }
})

test('debug mode passcode: only a salted hash is kept, a right one gets a signature for that wallet, 5 wrong block for 10 minutes', async () => {
  // A made up passcode for the test, never the real one.
  const passcode = `test-${randomBytes(6).toString('hex')}`
  const secret = await hashDebugCode(passcode)
  assert.ok(!secret.includes(passcode))
  assert.match(secret, /^pbkdf2-sha256\$20000\$[\w-]{22}\$[\w-]{43}$/)
  assert.notEqual(await hashDebugCode(passcode), secret, 'salted: the same passcode never gives the same secret')
  assert.equal(await checkDebugCode(secret, passcode), true)
  assert.equal(await checkDebugCode(secret, passcode + 'x'), false)
  assert.equal(await checkDebugCode(secret, ''), false)
  for (const broken of [undefined, '', passcode, 'pbkdf2-sha256$1$AAAAAAAAAAAAAAAAAAAAAA$' + 'A'.repeat(43), secret.replace('pbkdf2-sha256', 'sha1')]) assert.equal(await checkDebugCode(broken, passcode), undefined)
  const serve = async (env, locks) => {
    const local = createGateway(env, async () => assert.fail('The passcode check never calls a provider'), undefined, locks)
    const server = createServer((request, response) => { void local(request, response, () => response.writeHead(404).end()) })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const url = `http://127.0.0.1:${server.address().port}/api/debug/unlock`
    // Like the worker: it hands the gateway the same scrambled client ID every time.
    return { server, send: (body, method = 'POST') => fetch(url, { method, headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': 'client-1' }, body: method === 'POST' ? JSON.stringify(body) : undefined }) }
  }
  const { debugBinding, validDebugToken } = await import('../src/debugAccess.ts')
  const vault = crypto.randomUUID()
  const binding = debugBinding(vault)
  const key = debugPublicKey(secret)
  // Something that outlives the gateway (the worker's edge cache): a new gateway on the same store still knows the block.
  const kept = new Map()
  const store = { get: async (client) => kept.get(client), set: async (client, lock) => { if (lock) kept.set(client, lock); else kept.delete(client) } }
  const { server, send } = await serve({ STILL_DEBUG_CODE: secret, STILL_TRUST_PROXY: '1' }, store)
  try {
    const right = await send({ code: passcode, vault: binding })
    assert.equal(right.status, 200)
    const { ok, token } = await right.json()
    assert.equal(ok, true)
    // The answer only counts with the server's signature, and only for this wallet.
    assert.equal(validDebugToken(token, vault, key), true)
    assert.equal(validDebugToken(token, crypto.randomUUID(), key), false)
    assert.equal(validDebugToken(token, vault), false, 'a signature from another secret does not fit the real key')
    assert.equal(validDebugToken('A'.repeat(86), vault, key), false)
    assert.equal(validDebugToken('', vault, key), false)
    assert.notEqual(debugPublicKey(await hashDebugCode(passcode)), key, 'a new secret, even for the same passcode, is a new key')
    const wrong = await send({ code: 'nope', vault: binding })
    assert.equal(wrong.status, 401)
    assert.ok(!(await wrong.text()).includes(passcode))
    assert.equal((await send({}, 'GET')).status, 405)
    assert.equal((await send({ code: 7, vault: binding })).status, 400)
    assert.equal((await send({ code: passcode })).status, 400)
    assert.equal((await send({ code: passcode, vault: 'x' })).status, 400)
    assert.equal((await send({ code: 'x'.repeat(129), vault: binding })).status, 400)
    // A right one in between starts the count again.
    assert.equal((await send({ code: passcode, vault: binding })).status, 200)
    // 5 wrong in a row: the fifth still says wrong, then every try is "try again later" for 10 minutes, the right passcode too.
    for (let index = 0; index < 5; index++) assert.equal((await send({ code: 'nope', vault: binding })).status, 401)
    const blocked = await send({ code: passcode, vault: binding })
    assert.equal(blocked.status, 429)
    assert.equal(blocked.headers.get('retry-after'), '600')
    assert.ok(!(await blocked.text()).includes('token'))
  } finally { server.close() }
  // A restarted server on the same store keeps the block.
  const again = await serve({ STILL_DEBUG_CODE: secret, STILL_TRUST_PROXY: '1' }, store)
  try { assert.equal((await again.send({ code: passcode, vault: binding })).status, 429) } finally { again.server.close() }
  // After the 10 minutes it opens again.
  for (const lock of kept.values()) lock.until = Date.now() - 1
  const later = await serve({ STILL_DEBUG_CODE: secret, STILL_TRUST_PROXY: '1' }, store)
  try { assert.equal((await later.send({ code: passcode, vault: binding })).status, 200) } finally { later.server.close() }
  assert.equal(kept.size, 0, 'a right passcode clears the count')
  // The rules on their own: wrong tries further apart than the wait don't add up.
  let lock
  for (let index = 0; index < 4; index++) lock = afterDebugTry(lock, false, index * 1000)
  assert.equal(lock.wrong, 4)
  assert.deepEqual(afterDebugTry(lock, false, 3000 + 10 * 60_000), { wrong: 1, last: 3000 + 10 * 60_000, until: 0 })
  assert.equal(afterDebugTry(lock, false, 5000).until, 5000 + 10 * 60_000)
  assert.equal(afterDebugTry(lock, true, 5000), undefined)
  // No secret set: locked for everyone, the right passcode too.
  const unset = await serve({})
  try { assert.equal((await unset.send({ code: passcode, vault: binding })).status, 503) } finally { unset.server.close() }
})

test('gateway: providers get the request and nothing about who sent it', async () => {
  // Everything a browser or a proxy in front could attach about the sender.
  const sender = {
    'x-forwarded-for': '203.0.113.7', 'cf-connecting-ip': '203.0.113.7', 'x-real-ip': '203.0.113.7', 'true-client-ip': '203.0.113.7', forwarded: 'for=203.0.113.7',
    'cf-ipcountry': 'ZZ', 'user-agent': 'FixtureBrowser/9.9', 'accept-language': 'xx-fixture', cookie: 'fixture-cookie=1', referer: 'https://fixture.example/page',
    authorization: 'Bearer fixture-user-token', 'sec-ch-ua-platform': '"FixtureOS"', 'x-fixture-extra': 'fixture-extra',
  }
  const marks = ['203.0.113.7', 'FixtureBrowser', 'xx-fixture', 'fixture-cookie', 'fixture.example', 'fixture-user-token', 'FixtureOS', 'fixture-extra']
  // The only headers the gateway itself writes on a provider call.
  const own = new Set(['content-type', 'accept', 'user-agent'])
  const seen = []
  const local = createGateway({ STILL_TRUST_PROXY: '1' }, async (input, init = {}) => {
    const headers = Object.fromEntries(new Headers(init.headers))
    const body = typeof init.body === 'string' ? init.body : init.body ? Buffer.from(init.body).toString('latin1') : ''
    seen.push({ url: String(input), headers, body })
    const url = new URL(String(input))
    if (url.host === 'tokens.uniswap.org') return Response.json({ tokens: [] })
    if (url.pathname.endsWith('/token-balances')) return Response.json([])
    if (url.pathname.endsWith('/fee-estimates')) return Response.json({ 3: 2 })
    if (url.host === 'api.coingecko.com') return Response.json({ bitcoin: { usd: 1 } })
    if (url.host === '1click.chaindefuser.com') return Response.json({ status: 'PENDING_DEPOSIT' })
    return Response.json({ jsonrpc: '2.0', id: 1, result: '0x1' })
  })
  const host = createServer((request, response) => { void local(request, response, () => response.writeHead(404).end()) })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  try {
    const base = `http://127.0.0.1:${host.address().port}`
    const call = async (path, body) => {
      const reply = await fetch(base + path, { method: body ? 'POST' : 'GET', body, headers: { ...sender, ...(body ? { 'content-type': 'application/json' } : {}) } })
      await reply.arrayBuffer()
      return reply.status
    }
    const address = '0x' + 'a'.repeat(40)
    assert.equal(await call('/api/rpc/ethereum-main', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [address, 'latest'] })), 200)
    assert.equal(await call('/api/rpc/solana-main', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getBalance', params: ['11111111111111111111111111111111'] })), 200)
    assert.equal(await call('/api/rpc/bitcoin-main/fee-estimates'), 200)
    assert.equal(await call('/api/rpc/cosmos-main/cosmos/base/tendermint/v1beta1/node_info'), 200)
    assert.equal(await call(`/api/tokens/ethereum-main/${address}`), 200)
    assert.equal(await call('/api/market/prices?currency=usd'), 200)
    assert.equal(await call(`/api/swap/status?depositAddress=${address}`), 200)
    assert.equal(await call('/json_rpc', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'get_info' })), 200)
    assert.ok(seen.length >= 8, 'every route reached a provider')
    for (const request of seen) {
      for (const [name, value] of Object.entries(request.headers)) {
        assert.ok(own.has(name), `${name} sent to ${request.url}`)
        if (name === 'user-agent') assert.equal(value, 'StillWallet/0.1')
      }
      const all = JSON.stringify(request)
      for (const mark of marks) assert.ok(!all.includes(mark), `${mark} reached ${request.url}`)
    }
  } finally { host.close() }
})

test('rate limits count by a scrambled ID, never by the address itself', async () => {
  const key = Buffer.alloc(32, 7)
  const id = clientId('203.0.113.7', key)
  assert.match(id, /^[a-f\d]{32}$/)
  assert.equal(id, clientId(' 203.0.113.7 ', key))
  assert.notEqual(id, clientId('203.0.113.8', key))
  // Another key (another day, another server) gives the same address another ID.
  assert.notEqual(id, clientId('203.0.113.7', Buffer.alloc(32, 8)))
  // One IPv6 user owns a whole /64 and stays one client.
  assert.equal(clientId('2001:db8:1:2:aaaa::1', key), clientId('2001:0db8:0001:0002:bbbb::2', key))
  assert.notEqual(clientId('2001:db8:1:2::1', key), clientId('2001:db8:1:3::1', key))

  // The worker: Cloudflare's limiter and the gateway behind it only ever get the ID.
  const worker = await import('../server/cloudflare.mjs')
  const keys = []
  const env = { API_LIMIT: { limit: async ({ key: limited }) => { keys.push(limited); return { success: keys.length < 4 } } }, ASSETS: { fetch: async () => new Response('') } }
  const ask = (ip) => worker.default.fetch(new Request('https://stillwallet.net/api/rpc/ethereum-main', { method: 'POST', body: '{}', headers: { 'cf-connecting-ip': ip } }), env, { waitUntil() {} })
  assert.equal((await ask('203.0.113.7')).status, 200)
  assert.equal((await ask('203.0.113.7')).status, 200)
  assert.equal((await ask('198.51.100.9')).status, 200)
  assert.match(keys[0], /^[a-f\d]{32}$/)
  assert.equal(keys[0], keys[1])
  assert.notEqual(keys[0], keys[2])
  assert.ok(keys.every((entry) => !entry.includes('203.0.113') && !entry.includes('198.51.100')))
  // Over the limit still answers 429.
  assert.equal((await ask('203.0.113.7')).status, 429)
  // Rates and new swaps with Monero count on their own, tighter limit (each is a call to Exolix). Following a swap doesn't.
  const swapKeys = []
  env.XMR_SWAP_LIMIT = { limit: async ({ key: limited }) => { swapKeys.push(limited); return { success: swapKeys.length < 3 } } }
  env.API_LIMIT = { limit: async () => ({ success: true }) }
  const swap = (path) => worker.default.fetch(new Request(`https://stillwallet.net/api/swap/xmr/exolix/${path}`, { headers: { 'cf-connecting-ip': '203.0.113.7' } }), env, { waitUntil() {} })
  assert.equal((await swap('rate?coinFrom=BTC')).status, 200)
  assert.equal((await swap('trade?coinFrom=BTC')).status, 200)
  assert.equal((await swap('trade?coinFrom=BTC')).status, 429)
  assert.equal((await swap('rate?coinFrom=BTC')).status, 429)
  assert.equal((await swap('status?id=ab93061434dd0s')).status, 200)
  assert.equal((await swap('networks?coin=XMR')).status, 200)
  assert.deepEqual(swapKeys, [keys[0], keys[0], keys[0], keys[0]])

  // What the worker hands to the gateway code: the ID in place of the address, and no header that says where the request came from.
  const headers = { host: 'stillwallet.net', 'cf-connecting-ip': '203.0.113.7', 'x-real-ip': '203.0.113.7', 'true-client-ip': '203.0.113.7', 'cf-ipcountry': 'ZZ', 'cf-ipcity': 'Fixture City', 'x-forwarded-for': '203.0.113.7' }
  const request = { url: '/api/health', method: 'GET', headers, socket: {} }
  let body = ''
  const response = { setHeader() {}, end(text) { body = text }, writeHead() { return response } }
  globalThis.stillWorkerServer.emit('request', request, response)
  assert.equal(body, '{"ok":true}')
  assert.equal(headers['x-forwarded-for'], keys[0])
  assert.deepEqual(Object.keys(headers).sort(), ['host', 'x-forwarded-for'])
  assert.ok(!JSON.stringify(headers).includes('203.0.113'))
})

test('market queues bursts instead of rejecting them, and serves stale data when the provider throttles', async () => {
  let calls = 0
  let throttle = false
  const market = createMarket({}, async () => {
    calls++
    await new Promise((resolve) => setTimeout(resolve, 20))
    return throttle ? new Response('', { status: 429 }) : new Response('{"prices":[[0,1],[1,2]]}')
  })
  const ids = ['bitcoin', 'ethereum', 'solana', 'binancecoin', 'ripple', 'hyperliquid']
  const results = await Promise.all(ids.map((id) => market(`/api/market/history/${id}?currency=usd&days=1`, 'GET')))
  assert.deepEqual(results.map((result) => result.status), ids.map(() => 200))
  assert.equal(calls, ids.length)
  // Expire the cached entry, then make the provider rate-limit: the last good answer is served.
  const realNow = Date.now
  Date.now = () => realNow() + 10 * 60_000
  try {
    throttle = true
    const stale = await market('/api/market/history/bitcoin?currency=usd&days=1', 'GET')
    assert.equal(stale.status, 200)
    assert.equal(stale.body, '{"prices":[[0,1],[1,2]]}')
  } finally { Date.now = realNow }
})

test('market data uses canonical cache keys and rejects unsupported inputs', async () => {
  const price = origin + '/api/market/prices?currency=usd'
  const replies = await Promise.all([fetch(price), fetch(price + '&ignored=1')])
  for (const reply of replies) assert.deepEqual(await reply.json(), { bitcoin: { usd: 50_000 } })
  assert.deepEqual(await (await fetch(price)).json(), { bitcoin: { usd: 50_000 } })
  assert.equal(marketRequests, 1)
  assert.equal((await fetch(origin + '/api/market/prices?currency=invalid')).status, 400)
  assert.equal((await fetch(origin + '/api/market/history/bitcoin?currency=usd&days=10000')).status, 400)
  assert.equal((await fetch(origin + '/api/market/ohlc/bitcoin?currency=usd&days=10000')).status, 400)
  assert.equal((await fetch(origin + '/api/market/ohlc/notacoin?currency=usd&days=365')).status, 400)
})

test('signs and confirms native EVM sends across all four networks', async () => {
  for (const id of ['ethereum-main', 'base-main', 'bnb-main', 'hyperevm-main']) {
    const network = networks[id]
    assert.equal(await getBalance(network, endpoint(id), source.addresses, signal), 10n ** 19n)
    const review = await quoteTransfer(network, endpoint(id), source.addresses, recipient.addresses.ethereum, '1', signal)
    await assert.rejects(review.sign(recipient), /different wallet/)
    const tx = await signAndConfirm(review)
    assert.equal(tx.chainId, network.chainId)
    assert.equal(tx.to.toLowerCase(), recipient.addresses.ethereum.toLowerCase())
    assert.equal(tx.value, 10n ** 18n)
  }
})

test('signs ERC-20 sends with the token contract and recipient encoded locally', async () => {
  const network = networks['ethereum-main']
  const token = tokens.find((item) => item.id === 'ethereum-main:USDT')
  const review = await quoteTransfer(network, endpoint(network.id), source.addresses, recipient.addresses.ethereum, '1.25', signal, token.id)
  const tx = await signAndConfirm(review)
  const decoded = decodeFunctionData({ abi: erc20Abi, data: tx.data })
  assert.equal(tx.to.toLowerCase(), token.contract.toLowerCase())
  assert.equal(tx.value ?? 0n, 0n)
  assert.equal(decoded.functionName, 'transfer')
  assert.equal(decoded.args[0].toLowerCase(), recipient.addresses.ethereum.toLowerCase())
  assert.equal(decoded.args[1], 1_250_000n)
})

test('signs BTC only after matching the funding transaction and displays its fee', async () => {
  const id = 'bitcoin-main'
  const review = await quoteTransfer(networks[id], endpoint(id), source.addresses, recipient.addresses.bitcoin, '0.0005', signal)
  assert.ok(Number(review.fee) > 0)
  const tx = await signAndConfirm(review)
  assert.equal(tx.inputsLength, 1)
  assert.equal(tx.getInput(0).finalScriptWitness.length, 2)
  const outputs = new Map([0, 1].map((index) => [tx.getOutputAddress(index), tx.getOutput(index).amount]))
  assert.equal(outputs.get(recipient.addresses.bitcoin), 50_000n)
  assert.ok(outputs.get(source.addresses.bitcoin) > 0n)
  assert.equal(100_000n - tx.getOutput(0).amount - tx.getOutput(1).amount, BigInt(Math.round(Number(review.fee) * 1e8)))
})

test('signs XRP payments with the required tag, ledger deadline and reserve check', async () => {
  const id = 'xrp-main'
  const quote = (amount, tag) => quoteTransfer(networks[id], endpoint(id), source.addresses, recipient.addresses.xrp, amount, signal, undefined, tag)
  await assert.rejects(quote('2', ''), /requires a destination tag/)
  await assert.rejects(quote('24.5', '0'), /account reserve/)
  const review = await quote('2', '0')
  const tx = await signAndConfirm(review)
  assert.equal(tx.Destination, recipient.addresses.xrp)
  assert.equal(tx.DestinationTag, 0)
  assert.equal(tx.Amount, '2000000')
  assert.equal(tx.LastLedgerSequence, 1010)
})

test('signs SOL and SPL payments and accounts for recipient ATA rent', async () => {
  const id = 'solana-main'
  const quote = (asset) => quoteTransfer(networks[id], endpoint(id), source.addresses, recipient.addresses.solana, '1.25', signal, asset)
  const native = await signAndConfirm(await quote())
  assert.equal(native.instructions.length, 1)
  const review = await quote('solana-main:USDC')
  assert.equal(review.rent, '0.00203928')
  const token = await signAndConfirm(review)
  assert.equal(token.instructions.length, 2)
  assert.equal(token.instructions[1].data[0], 12)
  assert.equal(new DataView(token.instructions[1].data.buffer, token.instructions[1].data.byteOffset).getBigUint64(1, true), 1_250_000n)
})

test('Max sends everything but the fee, and the reserve where a chain keeps one', async () => {
  const { sendAll } = await import('../src/fees.ts')
  const { parseAmount } = await import('../src/networks.ts')
  const all = (id, to, tag, own) => quoteTransfer(networks[id], endpoint(id), source.addresses, to, sendAll, signal, undefined, tag, own)
  // EVM, Base with its L1 fee too: what's sent and the most the fee can be add up to the balance.
  for (const id of ['ethereum-main', 'base-main', 'bnb-main']) {
    const review = await all(id, recipient.addresses.ethereum)
    assert.equal(parseAmount(review.value, 18) + parseAmount(review.fee, 18), 10n ** 19n)
    const tx = await signAndConfirm(review)
    assert.equal(tx.value, parseAmount(review.value, 18))
  }
  // Bitcoin: every coin into one output, no change.
  const btc = await all('bitcoin-main', recipient.addresses.bitcoin)
  const tx = await signAndConfirm(btc)
  assert.equal(tx.outputsLength, 1)
  assert.equal(tx.getOutputAddress(0), recipient.addresses.bitcoin)
  assert.equal(tx.getOutput(0).amount + parseAmount(btc.fee, 8), 100_000n)
  assert.equal(parseAmount(btc.value, 8), tx.getOutput(0).amount)
  // XRP keeps its account reserve (1 XRP here) besides the fee.
  const xrp = await all('xrp-main', recipient.addresses.xrp, '0')
  assert.equal(xrp.value, '23.999988')
  assert.equal((await signAndConfirm(xrp)).Amount, '23999988')
  // Solana: all but the fee for the one signature.
  const sol = await all('solana-main', recipient.addresses.solana)
  assert.equal(sol.value, '9.999995')
  // Before there's a recipient Max is worked out against the wallet itself, which a real send never takes.
  await assert.rejects(all('ethereum-main', source.addresses.ethereum), /other than your own/)
  assert.equal((await all('ethereum-main', source.addresses.ethereum, '', true)).value, (await all('ethereum-main', recipient.addresses.ethereum)).value)
  // Tokens fill in their balance in the form, the fee is paid in the network's coin.
  await assert.rejects(quoteTransfer(networks['ethereum-main'], endpoint('ethereum-main'), source.addresses, recipient.addresses.ethereum, sendAll, signal, 'ethereum-main:USDT'), /Select an asset/)
  // Swapping all ETH on Uniswap leaves the swap's own fee, which is bigger than a send's.
  const { sendEverything, shortOf } = await import('../src/fees.ts')
  const swap = await sendEverything(10n ** 19n, 18, 'ETH', (value) => quoteSwap(networks['ethereum-main'], endpoint('ethereum-main'), source.addresses.ethereum, 'ethereum-main', 'ethereum-main:USDC', value, signal))
  assert.equal(parseAmount(swap.value, 18) + parseAmount(swap.fee, 18), 10n ** 19n)
  // A need that grows with the amount (a few more bytes) gets a second try with the new need, and never a third that sends more.
  const tries = []
  const grows = await sendEverything(1000n, 0, 'X', async (text) => {
    const value = BigInt(text)
    tries.push(value)
    const room = { balance: 1000n, need: value > 900n ? 20n : 10n }
    if (value + room.need > room.balance) throw shortOf('Insufficient X to cover the amount and network fee.', room)
    return { value: text, room }
  })
  assert.deepEqual(tries, [500n, 990n, 980n])
  assert.equal(grows.value, '980')
  await assert.rejects(sendEverything(5n, 0, 'X', async () => { throw shortOf('Insufficient X to cover the amount and network fee.', { balance: 5n, need: 9n }) }), /Insufficient X/)
})

test('reviews swaps, signs with a slippage floor and asks separately for exact allowance', async () => {
  for (const id of ['ethereum-main', 'base-main']) {
    const token = `${id}:USDC`
    const quote = (sell, buy, slippage = 100) => quoteSwap(networks[id], endpoint(id), source.addresses.ethereum, sell, buy, '1', signal, slippage)
    await assert.rejects(quote(id, id), /two different assets/)
    const buy = await quote(id, token)
    assert.equal(buy.kind, 'swap')
    assert.equal(buy.receive.minimum, '1.98')
    // The mock pool pays a flat amount, so the trade moves the price a lot and Auto widens to 2%.
    const auto = await quote(id, token, 0)
    assert.equal(auto.receive.auto, true)
    assert.equal(auto.receive.minimum, '1.96')
    const buyTx = await signAndConfirm(buy)
    const trade = decodeFunctionData({ abi: contracts, data: buyTx.data })
    assert.equal(trade.functionName, 'swapExactETHForTokens')
    assert.equal(trade.args[0], 1_980_000n)
    assert.equal(trade.args[2].toLowerCase(), source.addresses.ethereum.toLowerCase())
    const permission = await quote(token, id)
    assert.equal(permission.kind, 'approval')
    const approval = decodeFunctionData({ abi: erc20Abi, data: (await signAndConfirm(permission)).data })
    assert.equal(approval.functionName, 'approve')
    assert.equal(approval.args[0].toLowerCase(), permission.to.toLowerCase())
    assert.equal(approval.args[1], 1_000_000n)
    allowance = 1_000_000n
    const sell = await quote(token, id)
    assert.equal(sell.kind, 'swap')
    const sellTx = decodeFunctionData({ abi: contracts, data: (await signAndConfirm(sell)).data })
    assert.equal(sellTx.functionName, 'swapExactTokensForETH')
    allowance = 0n
  }
})

test('a send is only called failed on proof, and failed sends get another look', async (context) => {
  context.after(() => { evmNode = undefined })
  const hash = '0x' + 'ab'.repeat(32)
  // What the node says: a receipt, whether it still has the transaction, and how many sends the account has made.
  let node = { receipt: null, known: null, count: 5 }
  evmNode = (method) => method === 'eth_getTransactionReceipt' ? { result: node.receipt } : method === 'eth_getTransactionByHash' ? { result: node.known }
    : method === 'eth_getTransactionCount' ? { result: toHex(node.count) } : undefined
  const minutes = (age) => Date.now() - age * 60_000
  const look = (status, age, nonce = 5) => checkTransaction({ hash, network: 'ethereum-main', from: source.addresses.ethereum, to: recipient.addresses.ethereum, value: '1', nonce, status, created: minutes(age) },
    networks['ethereum-main'], endpoint('ethereum-main'), signal)
  const pending = { hash, blockNumber: null }

  // A node that is behind (or answers from two machines) says the account's count moved on but has no receipt yet.
  // Minutes after sending that's no proof: the send stays pending. Only after ten minutes it's called failed.
  node = { receipt: null, known: null, count: 6 }
  assert.equal(await look('submitted', 1), 'submitted')
  assert.equal(await look('submitted', 4), 'submitted')
  assert.equal(await look('submitted', 9), 'submitted')
  assert.equal(await look('submitted', 11), 'failed')
  // A row already marked failed is looked at again: a receipt or the transaction itself turns it around.
  node = { receipt: { status: '0x1' }, known: null, count: 6 }
  assert.equal(await look('failed', 20), 'confirmed')
  node = { receipt: null, known: pending, count: 5 }
  assert.equal(await look('failed', 20), 'submitted')
  // Nothing new: failed stays failed, it never slides to expired.
  node = { receipt: null, known: null, count: 5 }
  assert.equal(await look('failed', 20), 'failed')
  node = { receipt: null, known: null, count: 6 }
  assert.equal(await look('failed', 20), 'failed')
  node = { receipt: { status: '0x0' }, known: null, count: 6 }
  assert.equal(await look('submitted', 2), 'failed')
  // Its place in line is still free and no node has it: gone after ten minutes, and found again if a node turns out to have it.
  node = { receipt: null, known: null, count: 5 }
  assert.equal(await look('submitted', 4), 'submitted')
  assert.equal(await look('submitted', 11), 'expired')
  node = { receipt: null, known: pending, count: 5 }
  assert.equal(await look('expired', 30), 'submitted')
})

test('worker: a build file that is gone gets a 404, however its path is spelled, and never the home page', async () => {
  const worker = await import('../server/cloudflare.mjs')
  // Like Cloudflare's assets with the single page fallback: a file that exists comes back, anything else gets the home page.
  const files = new Set(['/assets/index-abc123.js', '/sw.js', '/favicon.svg'])
  const env = { ASSETS: { fetch: async (request) => files.has(new URL(request.url).pathname)
    ? new Response('1', { headers: { 'content-type': 'text/javascript' } }) : new Response('<!doctype html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }) } }
  const get = async (path, method = 'GET') => {
    const reply = await worker.default.fetch(new Request('https://stillwallet.net' + path, { method }), env, { waitUntil() {} })
    return `${reply.status} ${(reply.headers.get('content-type') ?? '').split(';')[0]}`
  }
  assert.equal(await get('/assets/index-abc123.js'), '200 text/javascript')
  assert.equal(await get('/sw.js'), '200 text/javascript')
  for (const path of ['/assets/old-1a2b3c.js', '/assets/old.css', '/assets/', '/assets', '/ASSETS/old.js', '/Assets/old.js', '//assets/old.js', '/assets//old.js', '/assets%2Fold.js', '/assets%2fold.js', '/%61ssets/old.js',
    '/assets/old.js?x=1', '/workbox-0ld.js', '/old.js', '/old.mjs', '/old.css', '/old.wasm', '/old.js.map', '/wallet/old.js', '/OLD.JS', '/assets/%E0%A4%A']) {
    assert.equal(await get(path), '404 text/plain', path)
    assert.equal(await get(path, 'HEAD'), '404 text/plain', path)
  }
  // Pages still get the app.
  for (const path of ['/', '/wallet', '/privacy', '/faq', '/some/page', '/assetsfoo', '/my-assets/list', '/js', '/wallet.json']) assert.equal(await get(path), '200 text/html', path)
  assert.equal(worker.isBuildFile('/assets/x'), true)
  assert.equal(worker.isBuildFile('/wallet'), false)
})

test('worker: search pages get their own title, description and canonical, wallet screens and unknown paths get noindex', async () => {
  const worker = await import('../server/cloudflare.mjs')
  const { pageHeads } = await import('../src/pageMeta.ts')
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
  const env = { ASSETS: { fetch: async () => new Response(index, { headers: { 'content-type': 'text/html; charset=utf-8' } }) } }
  const get = async (path) => {
    const reply = await worker.default.fetch(new Request('https://stillwallet.net' + path), env, { waitUntil() {} })
    const html = await reply.text()
    const pick = (pattern) => html.match(pattern)?.[1]
    return {
      robots: reply.headers.get('x-robots-tag'), noindex: html.includes('<meta name="robots" content="noindex" />'),
      title: pick(/<title>([^<]*)<\/title>/), canonical: pick(/<link rel="canonical" href="([^"]*)"/),
      description: pick(/<meta name="description" content="([^"]*)"/), og: pick(/<meta property="og:url" content="([^"]*)"/),
      ogDescription: pick(/<meta property="og:description" content="([^"]*)"/), twitter: pick(/<meta name="twitter:description" content="([^"]*)"/),
    }
  }
  // index.html ships the home page's head, the worker keeps it on / and the old /about.
  const home = await get('/')
  assert.deepEqual(home, { robots: null, noindex: false, title: 'Still Wallet', canonical: 'https://stillwallet.net/', description: pageHeads.landing.description, og: 'https://stillwallet.net/', ogDescription: pageHeads.landing.description, twitter: pageHeads.landing.description })
  assert.deepEqual(await get('/about'), home)
  for (const name of ['faq', 'privacy', 'terms', 'credits']) {
    const page = pageHeads[name]
    for (const path of [`/${name}`, `/${name}/`]) {
      assert.deepEqual(await get(path), { robots: null, noindex: false, title: page.title, canonical: `https://stillwallet.net/${name}`, description: page.description, og: `https://stillwallet.net/${name}`, ogDescription: page.description, twitter: page.description }, path)
    }
  }
  for (const path of ['/wallet', '/send', '/settings', '/some/page', '/__proto__', '/hasOwnProperty']) {
    const page = await get(path)
    assert.equal(page.robots, 'noindex', path)
    assert.equal(page.noindex, true, path)
  }
})

test('one address check for sending, the address book and debug mode', async () => {
  const { checkRecipient } = await import('../src/recipient.ts')
  const { addressFor } = await import('../src/networks.ts')
  // Every network takes the wallet's own address there, with spaces around it.
  const mainnets = Object.values(networks).filter((network) => network.id.endsWith('-main'))
  assert.ok(mainnets.length > 30)
  for (const network of mainnets) await checkRecipient(network, ` ${addressFor(network, source.addresses)} `).catch((problem) => assert.fail(`${network.id}: ${problem.message}`))
  const refused = async (id, address, why) => assert.rejects(checkRecipient(networks[id], address), Error, `${id} ${why}`)
  // Cardano: a full address is 103 characters. One cut at 100, or with one wrong character, is refused (the address book used to save both).
  const ada = source.addresses.cardano
  assert.equal(ada.length, 103)
  await refused('cardano-main', ada.slice(0, 100), 'cut')
  await refused('cardano-main', ada.slice(0, -1) + (ada.at(-1) === 'q' ? 'p' : 'q'), 'checksum')
  // One wrong character anywhere else too.
  const flip = (text, at = text.length - 3) => text.slice(0, at) + (text[at] === '2' ? '3' : '2') + text.slice(at + 1)
  for (const id of ['bitcoin-main', 'litecoin-main', 'dogecoin-main', 'xrp-main', 'tron-main', 'solana-main', 'monero-main', 'bitcoincash-main', 'zcash-main', 'kaspa-main', 'sui-main', 'aptos-main']) {
    if (!networks[id]) continue
    const own = addressFor(networks[id], source.addresses)
    await refused(id, own.slice(0, -4), 'cut')
    if (!['sui-main', 'aptos-main', 'solana-main'].includes(id)) await refused(id, flip(own), 'checksum')
  }
  // EVM: mixed case has to be the right checksum, all lower case is fine, the zero address isn't.
  const eth = source.addresses.ethereum
  await checkRecipient(networks['ethereum-main'], eth.toLowerCase())
  const wrongCase = eth.slice(0, 2) + [...eth.slice(2)].map((letter) => /[a-f]/.test(letter) ? letter.toUpperCase() : letter.toLowerCase()).join('')
  if (wrongCase !== eth && wrongCase !== eth.toLowerCase()) await refused('ethereum-main', wrongCase, 'checksum')
  await refused('ethereum-main', '0x' + '0'.repeat(40), 'zero')
  await refused('ethereum-main', eth.slice(0, -1), 'cut')
  await refused('base-main', source.addresses.solana, 'other chain')
  await refused('solana-main', eth, 'other chain')
  await refused('bitcoin-main', '', 'empty')
})

test('fees: a node can’t set a fee far above normal, on listed chains and on any EVM chain', async (context) => {
  for (const id of ['sui-main', 'aptos-main', 'filecoin-main', 'algorand-main', 'stacks-main', 'multiversx-main']) {
    const network = networks[id]
    const limit = feeCeiling(network)
    assert.ok(limit > 0n, id)
    checkFee(network, limit)
    assert.throws(() => checkFee(network, limit + 1n), /far above normal/)
  }
  // Chains with no line here keep working.
  assert.equal(feeCeiling(networks['bitcoin-main']), undefined)
  checkFee(networks['bitcoin-main'], 10n ** 30n)
  const sui = networks['sui-main']
  assert.equal(checkQuoteFee({ fee: '0.0021', network: sui }).fee, '0.0021')
  assert.throws(() => checkQuoteFee({ fee: '1.000000001', network: sui }), /far above normal/)
  assert.throws(() => checkQuoteFee({ fee: '25', network: sui }), /far above normal/)

  context.after(() => { gasPrice = '0x3b9aca00' })
  const send = (id) => quoteTransfer(networks[id], endpoint(id), source.addresses, recipient.addresses.ethereum, '1', signal)
  // 5,000 gwei: over Ethereum's and HyperEVM's ceilings.
  gasPrice = toHex(5_000n * 10n ** 9n)
  for (const id of ['ethereum-main', 'base-main', 'bnb-main', 'hyperevm-main']) await assert.rejects(send(id), /far above normal/, id)
  gasPrice = '0x3b9aca00'
  assert.equal((await send('hyperevm-main')).network.id, 'hyperevm-main')
})

test('swaps between networks: the answer has to match what was asked, and the rate is checked against Still’s prices', async (context) => {
  const realFetch = globalThis.fetch
  context.after(() => { globalThis.fetch = realFetch })
  const assets = [
    { assetId: 'nep141:eth.omft.near', blockchain: 'eth', symbol: 'ETH', decimals: 18 },
    { assetId: 'nep141:sol.omft.near', blockchain: 'sol', symbol: 'SOL', decimals: 9 },
  ]
  const deposit = '0x' + '5'.repeat(40)
  let change = (reply) => reply
  let asked
  const calls = []
  globalThis.fetch = async (input, init) => {
    if (typeof input !== 'string' || !input.startsWith('/api/swap/')) return realFetch(input, init)
    calls.push(input)
    if (input === '/api/swap/tokens') return Response.json(assets)
    if (input === '/api/swap/quote') {
      asked = JSON.parse(init.body)
      return Response.json(change({ quoteRequest: asked, quote: { depositAddress: deposit, amountOut: '20000000000', minAmountOut: '19800000000', amountInUsd: '3000', amountOutUsd: '2990', timeEstimate: 30 } }))
    }
    return new Response('{}', { status: 404 })
  }
  const sent = []
  const transfer = async (network, to, amount, asset, tag) => {
    sent.push({ network: network.id, to, amount, asset, tag })
    return { network, to, value: amount, fee: '0.001', sign: async () => ({ hash: '0x1', broadcast: async () => {} }) }
  }
  const quote = (prices) => quoteCrossSwap(source.addresses, 'ethereum-main', 'solana-main', '1', signal, 100, transfer, prices)
  const wrong = /doesn’t match what was asked/

  // A normal answer: sends to the deposit address, and with prices the rate is compared with the market.
  const good = await quote({ ethereum: 3000, solana: 150 })
  assert.equal(asked.recipient, source.addresses.solana)
  assert.equal(asked.refundTo, source.addresses.ethereum)
  assert.deepEqual(sent.at(-1), { network: 'ethereum-main', to: deposit, amount: '1', asset: undefined, tag: undefined })
  assert.equal(good.receive.amount, '20')
  assert.equal(good.receive.minimum, '19.8')
  assert.equal(good.receive.unchecked, false)
  assert.ok(Math.abs(good.receive.market) < 1e-9)
  assert.deepEqual(good.deposit, { memo: undefined })
  // Only the token list and the quote are asked for.
  assert.deepEqual([...new Set(calls)].sort(), ['/api/swap/quote', '/api/swap/tokens'])
  // No fresh prices: the swap still works, marked as not checked (red note and second tap on the review).
  const blind = await quote({})
  assert.equal(blind.receive.unchecked, true)
  assert.equal(blind.receive.market, undefined)
  // A bad rate against Still's own prices shows as a gap, whatever dollar figures the service sends along.
  change = (reply) => ({ ...reply, quote: { ...reply.quote, amountOut: '10000000000', minAmountOut: '9900000000', amountOutUsd: '3000' } })
  const bad = await quote({ ethereum: 3000, solana: 150 })
  assert.ok(bad.receive.market > 0.49 && bad.receive.market < 0.51)
  // An answer that pays far more than the market isn't believed: no rate is shown and the review asks for a second tap.
  change = (reply) => ({ ...reply, quote: { ...reply.quote, amountOut: '40000000000', minAmountOut: '39600000000' } })
  const rich = await quote({ ethereum: 3000, solana: 150 })
  assert.equal(rich.receive.unchecked, true)
  assert.equal(rich.receive.market, undefined)
  // A little better than the market is normal and stays checked.
  change = (reply) => ({ ...reply, quote: { ...reply.quote, amountOut: '21000000000', minAmountOut: '20790000000' } })
  const fine = await quote({ ethereum: 3000, solana: 150 })
  assert.equal(fine.receive.unchecked, false)
  assert.ok(fine.receive.market < 0 && fine.receive.market > -.06)

  // The service says it will pay someone else, refund someone else, or swap another amount or coin: nothing is built.
  const before = sent.length
  for (const field of ['recipient', 'refundTo', 'amount', 'originAsset', 'destinationAsset']) {
    change = (reply) => ({ ...reply, quoteRequest: { ...reply.quoteRequest, [field]: field === 'amount' ? '1' : 'someone-else' } })
    await assert.rejects(quote({}), wrong, field)
  }
  // An answer with no echo of the request, an empty or broken one, or one with a part left out or blanked, isn't trusted either.
  for (const echo of [undefined, null, 'yes', [], {}]) {
    change = (reply) => ({ ...reply, quoteRequest: echo })
    await assert.rejects(quote({}), wrong, JSON.stringify(echo) ?? 'no echo')
  }
  for (const field of ['recipient', 'refundTo', 'amount', 'originAsset', 'destinationAsset']) {
    for (const value of [undefined, null, 0, true, ['x']]) {
      change = (reply) => ({ ...reply, quoteRequest: { ...reply.quoteRequest, [field]: value } })
      await assert.rejects(quote({}), wrong, `${field} ${JSON.stringify(value)}`)
    }
  }
  // Amounts that are not plain whole numbers, a floor above the estimate, zero.
  for (const amounts of [{ amountOut: '1e9' }, { amountOut: '-5' }, { minAmountOut: '20000000001' }, { minAmountOut: '0' }, { amountOut: 20000000000 }, { amountOut: '0', minAmountOut: '0' }]) {
    change = (reply) => ({ ...reply, quote: { ...reply.quote, ...amounts } })
    await assert.rejects(quote({}), wrong, JSON.stringify(amounts))
  }
  change = () => ({})
  await assert.rejects(quote({}), wrong)
  change = (reply) => ({ ...reply, quote: { ...reply.quote, depositAddress: undefined } })
  await assert.rejects(quote({}), /deposit address/)
  assert.equal(sent.length, before)

  // Addresses written in another case by the service are the same address.
  change = (reply) => ({ ...reply, quoteRequest: { ...reply.quoteRequest, refundTo: reply.quoteRequest.refundTo.toLowerCase() } })
  assert.equal((await quote({})).receive.amount, '20')
  change = (reply) => reply
})

test('swap status lookups through the gateway carry only a deposit address and give back only the status', async () => {
  const seen = []
  const local = createGateway({}, async (url) => { seen.push(String(url)); return Response.json({ status: 'PENDING_DEPOSIT', quoteResponse: { quoteRequest: { recipient: 'someone' } }, swapDetails: {} }) })
  const host = createServer((request, response) => { void local(request, response, () => response.writeHead(404).end()) })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  try {
    const base = `http://127.0.0.1:${host.address().port}/api/swap/status`
    const address = '0x' + 'a'.repeat(40)
    const ok = await fetch(`${base}?depositAddress=${address}&depositMemo=12345`)
    assert.equal(ok.status, 200)
    assert.deepEqual(await ok.json(), { status: 'PENDING_DEPOSIT' })
    assert.deepEqual(seen, [`https://1click.chaindefuser.com/v0/status?depositAddress=${address}&depositMemo=12345`])
    for (const query of ['', '?depositAddress=', '?depositAddress=short', `?depositAddress=${'a'.repeat(18)}%2F..%2Fquote`, `?depositAddress=${address}&other=1`, `?depositAddress=${address}%26x%3D1`, `?depositAddress=${address}&depositMemo=%0A`, `?depositAddress=${'a'.repeat(201)}`]) {
      assert.equal((await fetch(base + query)).status, 400, query)
    }
    assert.equal((await fetch(`${base}?depositAddress=${address}`, { method: 'POST', body: '{}' })).status, 405)
    assert.equal(seen.length, 1)
  } finally {
    host.close()
  }
})

test('swaps with Monero go through Exolix: the right coin on the right network, a fixed rate, and the answer has to match what was asked', async (context) => {
  const realFetch = globalThis.fetch
  context.after(() => { globalThis.fetch = realFetch })
  const lists = {
    XMR: [{ network: 'XMR', memoNeeded: false, contract: null, precision: 8 }, { network: 'SOL', memoNeeded: false, contract: 'APneViWumWc8Ai3xy27s85BAtpDy48Tz7bhoNRnxqknJ', precision: 8 }],
    BTC: [{ network: 'BTC', memoNeeded: false, contract: null, precision: 8 }, { network: 'ETH', memoNeeded: false, contract: '0xc0bc84e95864bdfdcd1ccfb8a3aa522e79ca1410', precision: 8, blockExplorer: 'https://etherscan.io/tx/' }],
    ETH: [{ network: 'ETH', memoNeeded: false, contract: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', precision: 6, blockExplorer: 'https://etherscan.io/tx/' },
      { network: 'ARBITRUM', memoNeeded: false, contract: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', precision: 8, blockExplorer: 'https://arbiscan.io/tx/' },
      { network: 'OPTIMISM', memoNeeded: false, contract: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', precision: 8, blockExplorer: 'https://arbiscan.io/tx/' },
      { network: 'BASE', memoNeeded: false, contract: '0x4200000000000000000000000000000000000006', precision: 8, blockExplorer: 'https://basescan.org/tx/' }],
    USDT: [{ network: 'TRX', memoNeeded: false, contract: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', precision: 6, blockExplorer: 'https://tronscan.org/#/transaction/' }, { network: 'ETH', memoNeeded: false, contract: '0xdAC17F958D2ee523a2206206994597C13D831ec7', precision: 8, blockExplorer: 'https://etherscan.io/tx/' }],
    USDC: [{ network: 'MATIC', memoNeeded: false, contract: '0x2791bca1f2de4661ed88a30c99a7a9449aa84174', precision: 8, blockExplorer: 'https://polygonscan.com/tx/' }, { network: 'ARBITRUM', memoNeeded: false, contract: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', precision: 6, blockExplorer: 'https://arbiscan.io/tx/' }],
    // No memoNeeded flag: Still asks for the tag on XRP anyway.
    XRP: [{ network: 'XRP', contract: 'xrp', precision: 6 }],
  }
  const deposit = 'bc1q' + 'e'.repeat(38)
  let rateChange = (reply) => reply
  let tradeChange = (reply) => reply
  const calls = []
  globalThis.fetch = async (input, init) => {
    if (typeof input !== 'string' || !input.startsWith('/api/swap/xmr/')) return realFetch(input, init)
    const url = new URL(input, 'https://stillwallet.net')
    const query = Object.fromEntries(url.searchParams)
    calls.push({ path: url.pathname, query })
    if (url.pathname === '/api/swap/xmr/exolix/networks') return Response.json(lists[query.coin] ?? [])
    if (url.pathname === '/api/swap/xmr/exolix/rate') {
      return Response.json(rateChange({ fromAmount: Number(query.amount), toAmount: query.coinTo === 'XMR' ? Number(query.amount) * 176 : Number(query.amount) * 0.0057, minAmount: query.coinFrom === 'BTC' ? 0.001 : 0.1, maxAmount: query.coinFrom === 'BTC' ? 10 : 500, message: null }))
    }
    if (url.pathname === '/api/swap/xmr/exolix/trade') {
      return Response.json(tradeChange({ id: 'ab93061434dd0s', amount: Number(query.amount), amountTo: query.coinTo === 'XMR' ? Number(query.amount) * 176 : Number(query.amount) * 0.0057,
        coinFrom: { coinCode: query.coinFrom, network: query.networkFrom }, coinTo: { coinCode: query.coinTo, network: query.networkTo }, rateType: query.rateType, status: 'wait',
        depositAddress: query.coinFrom === 'BTC' ? deposit : query.coinFrom === 'XRP' ? 'rN7n7otQDd6FczFgLdSqtcsAUxDkw6fzRH' : '4' + '7'.repeat(94), depositExtraId: query.coinFrom === 'XRP' ? '987654' : null,
        withdrawalAddress: query.withdrawalAddress, withdrawalExtraId: null, refundAddress: query.refundAddress, refundExtraId: null }))
    }
    return new Response('{}', { status: 404 })
  }
  const sent = []
  const transfer = async (network, to, amount, asset, tag) => {
    sent.push({ network: network.id, to, amount, asset, tag })
    return { network, to, value: amount, fee: '0.0001', sign: async () => ({ hash: '0x1', broadcast: async () => {} }) }
  }
  const quote = (prices = { bitcoin: 60000, monero: 340 }, sell = 'bitcoin-main', buy = 'monero-main', amount = '0.01') => quoteMoneroSwap(source.addresses, sell, buy, amount, signal, transfer, prices)
  const wrong = /doesn’t match what was asked/

  const good = await quote()
  const trade = calls.find((call) => call.path === '/api/swap/xmr/exolix/trade')
  assert.deepEqual(trade.query, { coinFrom: 'BTC', networkFrom: 'BTC', coinTo: 'XMR', networkTo: 'XMR', amount: '0.01', rateType: 'fixed', withdrawalAddress: source.addresses.monero, refundAddress: source.addresses.bitcoin })
  assert.deepEqual(sent.at(-1), { network: 'bitcoin-main', to: deposit, amount: '0.01', asset: undefined, tag: undefined })
  assert.equal(good.via, 'Exolix deposit')
  assert.equal(good.receive.amount, '1.76')
  assert.equal(good.receive.exchange, 'Exolix')
  assert.equal(good.receive.floating, false)
  assert.equal(good.receive.unchecked, false)
  assert.deepEqual(good.deposit, { memo: undefined, trade: 'ab93061434dd0s' })
  // Monero back to a token, matched by its contract: the wallet's own addresses go the other way round.
  const back = await quote({ monero: 340, tether: 1 }, 'monero-main', 'tron-main:USDT', '1')
  const backTrade = calls.filter((call) => call.path === '/api/swap/xmr/exolix/trade').at(-1).query
  assert.equal(backTrade.withdrawalAddress, source.addresses.tron)
  assert.equal(backTrade.refundAddress, source.addresses.monero)
  assert.equal(backTrade.coinTo, 'USDT')
  assert.equal(backTrade.networkTo, 'TRX')
  assert.equal(back.network.id, 'monero-main')
  // Ether on a layer 2 is the real ether there: Exolix's explorer for the name is that chain's. A copy under another contract, a name with
  // another chain's explorer, or a dollar coin that's the bridged one, is refused.
  await quote({}, 'arbitrum-main', 'monero-main', '0.5')
  assert.equal(calls.filter((call) => call.path === '/api/swap/xmr/exolix/trade').at(-1).query.networkFrom, 'ARBITRUM')
  // Cut to the decimals Exolix keeps (6 for ETH, 8 for XMR): that much is asked for and that much is sent.
  await quote({}, 'ethereum-main', 'monero-main', '0.123456789012345678')
  assert.equal(calls.filter((call) => call.path === '/api/swap/xmr/exolix/trade').at(-1).query.amount, '0.123456')
  assert.equal(sent.at(-1).amount, '0.123456')
  await quote({}, 'monero-main', 'bitcoin-main', '1.123456789012')
  assert.equal(sent.at(-1).amount, '1.12345678')
  await assert.rejects(quote({}, 'ethereum-main', 'monero-main', '0.0000001'), /at least 0\.000001 ETH/)
  const before = sent.length
  await assert.rejects(quote({}, 'base-main', 'monero-main', '0.5'), /can't be swapped with Monero right now/)
  await assert.rejects(quote({}, 'polygon-main:USDC', 'monero-main', '10'), /can't be swapped with Monero right now/)
  await assert.rejects(quote({}, 'optimism-main', 'monero-main', '0.5'), /can't be swapped with Monero right now/)
  await assert.rejects(quote({}, 'ethereum-main:UNI', 'monero-main', '1'), /can't be swapped with Monero/)
  await assert.rejects(quote({}, 'stellar-main', 'monero-main', '100'), /can't be swapped with Monero/)
  // XRP needs the destination tag Exolix gives. Without one nothing is sent.
  const xrp = await quote({ ripple: 2, monero: 340 }, 'xrp-main', 'monero-main', '50')
  assert.equal(sent.at(-1).tag, '987654')
  assert.equal(xrp.deposit.memo, '987654')
  const tagged = sent.length
  for (const memo of [null, '', { tag: 1 }, 'a b', -1]) {
    tradeChange = (reply) => ({ ...reply, depositExtraId: memo })
    await assert.rejects(quote({ ripple: 2, monero: 340 }, 'xrp-main', 'monero-main', '50'), wrong, JSON.stringify(memo))
  }
  tradeChange = (reply) => ({ ...reply, depositExtraId: 987654 })
  await quote({ ripple: 2, monero: 340 }, 'xrp-main', 'monero-main', '50')
  assert.equal(sent.at(-1).tag, '987654')
  assert.equal(sent.length, tagged + 1)
  tradeChange = (reply) => reply
  // Limits come from the rate.
  await assert.rejects(quote({}, 'bitcoin-main', 'monero-main', '0.0001'), /at least 0\.001 BTC/)
  await assert.rejects(quote({}, 'bitcoin-main', 'monero-main', '25'), /at most 10 BTC/)
  rateChange = (reply) => ({ ...reply, toAmount: 0, message: 'Such exchange pair is not available' })
  await assert.rejects(quote(), /can't be swapped with Monero right now/)
  rateChange = (reply) => ({ ...reply, fromAmount: 1 })
  await assert.rejects(quote(), wrong)
  rateChange = (reply) => reply
  // Exolix says it will pay someone else, refund someone else, swap other coins or another amount, float the rate, or it's already moving: nothing is built.
  const sentBefore = sent.length
  for (const change of [{ withdrawalAddress: 'someone-else-entirely-here' }, { refundAddress: 'someone-else-entirely-here' }, { withdrawalExtraId: '5' }, { refundExtraId: '5' }, { amount: 0.02 }, { amount: 0.0100001 },
    { coinTo: { coinCode: 'BTC', network: 'XMR' } }, { coinFrom: { coinCode: 'BTC', network: 'BSC' } }, { coinFrom: undefined }, { rateType: 'float' }, { status: 'confirmation' }, { amountTo: 0 }, { amountTo: 1e-13 },
    { amountTo: '1e3' }, { withdrawalAddress: undefined }, { id: '../x' }, { id: undefined }, { depositAddress: source.addresses.bitcoin }]) {
    tradeChange = (reply) => ({ ...reply, ...change })
    await assert.rejects(quote(), wrong, JSON.stringify(change))
  }
  tradeChange = (reply) => ({ ...reply, depositAddress: undefined })
  await assert.rejects(quote(), /deposit address/)
  tradeChange = (reply) => reply
  assert.equal(sent.length, sentBefore)
  assert.equal(sent.length, before + 2)
  // A rate far above the market isn't believed; no prices means not checked.
  tradeChange = (reply) => ({ ...reply, amountTo: 5 })
  assert.equal((await quote()).receive.unchecked, true)
  tradeChange = (reply) => reply
  assert.equal((await quote({})).receive.unchecked, true)
  // Exolix's states map to Still's, and only the trade id is asked for.
  const asked = []
  let status = 'wait'
  globalThis.fetch = async (input) => { asked.push(input); return Response.json({ status }) }
  for (const [given, expected] of [['wait', 'pending'], ['confirmation', 'pending'], ['confirmed', 'pending'], ['exchanging', 'pending'], ['sending', 'pending'], ['refund', 'pending'],
    ['success', 'done'], ['refunded', 'refunded'], ['overdue', 'failed'], ['', 'pending']]) {
    status = given
    assert.equal(await moneroSwapProgress('ab93061434dd0s', signal), expected, given)
  }
  assert.equal(asked[0], '/api/swap/xmr/exolix/status?id=ab93061434dd0s')
})

test('Monero swaps through Exolix on the gateway: only Still’s fields, the key only when set, and nothing about the sender', async () => {
  const seen = []
  const answers = {
    '/api/v2/currencies/XMR/networks': [{ coinNetworkId: 851, network: 'XMR', name: 'Monero', memoNeeded: false, contract: null, precision: 8, blockExplorer: 'https://monerohash.com/explorer/search?value=', icon: 'x', addressRegex: '.*' }],
    '/api/v2/rate': { fromAmount: 0.01, toAmount: 1.37, rate: 137, message: null, minAmount: 0.001, withdrawMin: 0.0007, maxAmount: 10, priceImpact: '0' },
    '/api/v2/transactions': { id: 'ab93061434dd0s', amount: 0.01, amountTo: 1.37, coinFrom: { coinCode: 'BTC', coinName: 'Bitcoin', network: 'BTC', networkName: 'Bitcoin', icon: 'x' }, coinTo: { coinCode: 'XMR', network: 'XMR' },
      comment: 'x', createdAt: 'now', depositAddress: 'bc1qdeposit', depositExtraId: null, withdrawalAddress: '4abc', withdrawalExtraId: null, hashIn: { hash: null, link: null }, rate: 137, rateType: 'fixed', refundAddress: 'bc1qme', refundExtraId: null, status: 'wait', source: 'api' },
    '/api/v2/transactions/ab93061434dd0s': { id: 'ab93061434dd0s', status: 'exchanging', withdrawalAddress: '4abc', hashIn: { hash: 'x', link: 'y' } },
  }
  let reply = (path) => Response.json(answers[path])
  const handle = async (env) => {
    const local = createGateway(env, async (url, init) => {
      seen.push({ url: String(url), method: init.method, headers: init.headers, body: init.body })
      return reply(new URL(String(url)).pathname)
    })
    const host = createServer((request, response) => { void local(request, response, () => response.writeHead(404).end()) })
    host.listen(0, '127.0.0.1')
    await once(host, 'listening')
    return host
  }
  const host = await handle({})
  try {
    const base = `http://127.0.0.1:${host.address().port}/api/swap/xmr/exolix`
    const pair = 'coinFrom=BTC&networkFrom=BTC&coinTo=XMR&networkTo=XMR&amount=0.01&rateType=fixed'
    const networks = await fetch(`${base}/networks?coin=XMR`, { headers: { 'X-Forwarded-For': '203.0.113.9', 'User-Agent': 'mine', Cookie: 'a=b' } })
    assert.deepEqual(await networks.json(), [{ network: 'XMR', memoNeeded: false, contract: null, precision: 8, blockExplorer: 'https://monerohash.com/explorer/search?value=' }])
    // No key: no Authorization header, and nothing about the sender.
    assert.deepEqual(seen[0], { url: 'https://exolix.com/api/v2/currencies/XMR/networks', method: 'GET', headers: { accept: 'application/json' }, body: undefined })
    await fetch(`${base}/networks?coin=XMR`)
    assert.equal(seen.length, 1)
    const rate = await (await fetch(`${base}/rate?${pair}`)).json()
    assert.equal(seen[1].url, `https://exolix.com/api/v2/rate?${pair}`)
    assert.deepEqual(rate, { fromAmount: 0.01, toAmount: 1.37, minAmount: 0.001, maxAmount: 10, message: null })
    const address = '4'.repeat(95)
    const trade = await (await fetch(`${base}/trade?${pair}&withdrawalAddress=${address}&refundAddress=bc1q${'w'.repeat(38)}`)).json()
    assert.equal(seen[2].url, 'https://exolix.com/api/v2/transactions')
    assert.equal(seen[2].method, 'POST')
    assert.deepEqual(JSON.parse(seen[2].body), { coinFrom: 'BTC', networkFrom: 'BTC', coinTo: 'XMR', networkTo: 'XMR', amount: 0.01, rateType: 'fixed', withdrawalAddress: address, refundAddress: `bc1q${'w'.repeat(38)}` })
    assert.deepEqual(trade, { id: 'ab93061434dd0s', amount: 0.01, amountTo: 1.37, coinFrom: { coinCode: 'BTC', network: 'BTC' }, coinTo: { coinCode: 'XMR', network: 'XMR' }, rateType: 'fixed', status: 'wait',
      depositAddress: 'bc1qdeposit', depositExtraId: null, withdrawalAddress: '4abc', withdrawalExtraId: null, refundAddress: 'bc1qme', refundExtraId: null })
    assert.deepEqual(await (await fetch(`${base}/status?id=ab93061434dd0s`)).json(), { status: 'exchanging' })
    assert.equal(seen[3].url, 'https://exolix.com/api/v2/transactions/ab93061434dd0s')
    // Under the minimum, Exolix answers 422 with the limits. Still gets them; a pair it doesn't offer comes back as a reason.
    reply = () => Response.json({ fromAmount: 0.00001, toAmount: 0, message: 'Amount to exchange is below the possible min amount to exchange', minAmount: 0.001, maxAmount: 10 }, { status: 422 })
    assert.deepEqual(await (await fetch(`${base}/rate?${pair}`)).json(), { fromAmount: 0.00001, toAmount: 0, minAmount: 0.001, maxAmount: 10, message: 'Amount to exchange is below the possible min amount to exchange' })
    reply = () => Response.json({ error: 'Such exchange pair is not available' }, { status: 422 })
    assert.equal((await (await fetch(`${base}/rate?${pair}`)).json()).message, 'Such exchange pair is not available')
    const refused = await fetch(`${base}/trade?${pair}&withdrawalAddress=${address}&refundAddress=bc1q${'w'.repeat(38)}`)
    assert.equal(refused.status, 400)
    assert.deepEqual(await refused.json(), { message: 'Such exchange pair is not available' })
    reply = (path) => Response.json(answers[path])
    // Anything Still doesn't send is refused before it leaves.
    const count = seen.length
    for (const query of [`/rate?${pair}&slippage=5`, `/rate?${pair}&amount=1`, '/rate?coinFrom=BTC', `/rate?${pair.replace('0.01', '1e3')}`, `/rate?${pair.replace('fixed', 'other')}`,
      `/rate?${pair.replace('coinFrom=BTC', 'coinFrom=b%2Ftc')}`, `/trade?${pair}&withdrawalAddress=${address}`, `/trade?${pair}&withdrawalAddress=${address}&refundAddress=x`,
      `/trade?${pair}&withdrawalAddress=${address}&refundAddress=bc1q${'w'.repeat(38)}&webhook=https%3A%2F%2Fevil.example`, '/networks?coin=..%2Frate', '/networks', '/networks?coin=xmr', '/networks?coin=FOO', '/networks?coin=XLM',
      '/status?id=..%2Ftransactions', '/status', '/status?id=ab93061434dd0s&x=1']) {
      assert.equal((await fetch(base + query)).status, 400, query)
    }
    assert.equal((await fetch(`${base}/other`)).status, 404)
    // Trocador's old routes are gone.
    assert.equal((await fetch(`http://127.0.0.1:${host.address().port}/api/swap/xmr/coins`)).status, 404)
    assert.equal((await fetch(`${base}/status?id=ab93061434dd0s`, { method: 'POST', body: '{}' })).status, 405)
    assert.equal(seen.length, count)
  } finally {
    host.close()
  }
  // With a key set it goes in the Authorization header.
  const keyed = await handle({ STILL_EXOLIX_KEY: 'exolix-key' })
  try {
    await fetch(`http://127.0.0.1:${keyed.address().port}/api/swap/xmr/exolix/status?id=ab93061434dd0s`)
    assert.deepEqual(seen.at(-1).headers, { accept: 'application/json', Authorization: 'exolix-key' })
  } finally {
    keyed.close()
  }
})

test('Tor relay list: needs five different pinned authorities, their own certificates, and current dates', async () => {
  const now = Date.UTC(2026, 11, 8, 12)
  const pinned = [...authorities]
  const stamp = (time) => new Date(time).toISOString().replace('T', ' ').slice(0, 19)
  const certificateText = (published, expires) => `dir-key-certificate-version 3\ndir-key-published ${stamp(published)}\ndir-key-expires ${stamp(expires)}\n`
  const day = 86_400_000
  const fetches = []
  let serve = (fingerprint) => ({ fingerprint, preimage: certificateText(now - 30 * day, now + 30 * day) })
  let goodSignatures = new Set(pinned)
  const lib = {
    Certificate: { fetchOrThrow: async (circuit, fingerprint) => { fetches.push(fingerprint); return serve(fingerprint) } },
    // Stands in for the library: three valid signatures or it throws, repeats counted, certificates fetched through the hook.
    async verifyOrThrow(circuit, consensus) {
      let count = 0
      for (const signature of consensus.signatures) {
        if (signature.algorithm !== 'sha256') continue
        try { await lib.Certificate.fetchOrThrow(circuit, signature.identity) } catch { continue }
        if (goodSignatures.has(signature.identity) && signature.valid !== false) count++
      }
      if (count < 3) throw new Error('Not enough signatures')
      return true
    },
  }
  guardCertificates(lib, () => now)
  guardCertificates(lib, () => now)
  const list = (signers, after = now - 3_600_000, until = now + 2 * 3_600_000) => ({
    preimage: `network-status-version 3 microdesc\nvalid-after ${stamp(after)}\nfresh-until ${stamp(after + 3_600_000)}\nvalid-until ${stamp(until)}\ndirectory-signature `,
    signatures: signers.map((identity) => typeof identity === 'string' ? { algorithm: 'sha256', identity } : identity),
  })
  const check = (consensus) => verifyConsensus(lib, {}, consensus, undefined, now)
  const few = /enough directory authorities/

  await check(list(pinned))
  await check(list(pinned.slice(0, 5)))
  // One certificate fetch per authority, however often it's needed.
  assert.equal(fetches.length, new Set(fetches).size)
  // Four is not a majority. The same authority many times is one. Unknown signers and sha1 signatures don't count.
  await assert.rejects(check(list(pinned.slice(0, 4))), few)
  await assert.rejects(check(list(Array(9).fill(pinned[0]))), few)
  await assert.rejects(check(list([...pinned.slice(0, 4), 'A'.repeat(40), 'B'.repeat(40)])), few)
  await assert.rejects(check(list([...pinned.slice(0, 4), { algorithm: 'sha1', identity: pinned[4] }])), few)
  // A signature that doesn't verify isn't carried by the valid ones next to it.
  await assert.rejects(check(list([...pinned.slice(0, 4), { algorithm: 'sha256', identity: pinned[4], valid: false }])), few)
  goodSignatures = new Set(pinned.slice(0, 4))
  await assert.rejects(check(list(pinned)), few)
  goodSignatures = new Set(pinned)
  // Old or not yet valid lists, in UTC.
  await assert.rejects(check(list(pinned, now - 5 * day, now - 4 * day)), /out of date/)
  await assert.rejects(check(list(pinned, now + 3 * 3_600_000, now + 6 * 3_600_000)), /out of date/)
  await assert.rejects(check({ preimage: 'no dates\n', signatures: list(pinned).signatures }), /out of date/)
  await check(list(pinned, now - 3 * 3_600_000, now - 3_600_000))

  // Certificates: only for pinned authorities, only the one asked for, only in date.
  await assert.rejects(lib.Certificate.fetchOrThrow({}, 'A'.repeat(40)), /Not a directory authority/)
  const fresh = {
    Certificate: { fetchOrThrow: async (circuit, fingerprint) => serve(fingerprint) },
    verifyOrThrow: lib.verifyOrThrow,
  }
  guardCertificates(fresh, () => now)
  serve = () => ({ fingerprint: pinned[1], preimage: certificateText(now - 30 * day, now + 30 * day) })
  await assert.rejects(fresh.Certificate.fetchOrThrow({}, pinned[0]), /another certificate/)
  serve = (fingerprint) => ({ fingerprint, preimage: certificateText(now - 400 * day, now - 30 * day) })
  await assert.rejects(fresh.Certificate.fetchOrThrow({}, pinned[0]), /out of date/)
  serve = (fingerprint) => ({ fingerprint, preimage: 'dir-key-certificate-version 3\n' })
  await assert.rejects(fresh.Certificate.fetchOrThrow({}, pinned[0]), /out of date/)
  // A refused certificate isn't kept: the next good one is taken.
  serve = (fingerprint) => ({ fingerprint: fingerprint.toLowerCase(), preimage: certificateText(now - 30 * day, now + 30 * day) })
  assert.equal((await fresh.Certificate.fetchOrThrow({}, pinned[0])).fingerprint, pinned[0].toLowerCase())
})

test('stores activity encrypted and ignores plain history put in from outside', async () => {
  const store = new Map()
  globalThis.localStorage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, String(value)), removeItem: (key) => store.delete(key) }
  const { activitySaved, forgetActivity, loadActivity, readActivity, saveActivity } = await import('../src/storage.ts')
  const item = { hash: 'abc', network: 'ethereum-main', to: '0xRecipient', value: '1.5', created: 1, status: 'submitted' }
  store.set('still.activity.v1.w', JSON.stringify([{ ...item, hash: 'fake' }]))
  assert.deepEqual(await loadActivity('w', source.activityKey), [])
  saveActivity('w', item)
  await activitySaved()
  assert.ok(!store.get('still.activity.v1.w').includes('0xRecipient'))
  saveActivity('w', { ...item, hash: 'def', created: 2 })
  await activitySaved()
  forgetActivity()
  assert.deepEqual(readActivity('w'), [])
  assert.deepEqual((await loadActivity('w', source.activityKey)).map((entry) => entry.hash), ['def', 'abc'])
  // A full history is far past the argument limit of one fromCharCode call.
  for (let index = 0; index < 200; index++) saveActivity('w', { ...item, hash: `${index}`.padEnd(900, 'x'), created: 3 + index })
  await activitySaved()
  forgetActivity()
  assert.equal((await loadActivity('w', source.activityKey)).length, 200)
  const stranger = await accountSession({ vault: 'other', root: newPhrase() }, 0)
  assert.deepEqual(await loadActivity('w', stranger.activityKey), [])
})

test('settings changed while locked are caught after unlock, and the sealed copy only comes from the wallet key', async () => {
  const store = new Map()
  globalThis.localStorage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, String(value)), removeItem: (key) => store.delete(key) }
  const { isGuardKey, openGuard, forgetWalletData, readPreferences, refreshPreferences, sameSettings, savePreferences, sealGuard, walletDataSaved } = await import('../src/storage.ts')
  const mine = { rpc: { 'ethereum-main': 'https://eth.example.com/' }, offline: false, tor: true, slippage: 0, autoLock: 5, protect: true, hide: false, hideAddresses: true, debug: false, debugToken: '' }
  // Nothing sealed yet, and sealing before the copy was opened does nothing.
  sealGuard('v', mine)
  await walletDataSaved()
  assert.equal(store.size, 0)
  assert.equal(await openGuard('v', source.activityKey, mine), undefined)
  sealGuard('v', mine)
  await walletDataSaved()
  assert.ok(!store.get('still.guard.v1.v').includes('eth.example.com'))
  forgetWalletData()
  // Locked: someone points Ethereum at their own node, turns Tor, hiding and protection off, opens slippage wide and stops auto-lock.
  const changed = { rpc: { 'ethereum-main': 'https://evil.example.com/' }, offline: true, tor: false, slippage: 5000, autoLock: 30, protect: false, hide: false, hideAddresses: false, debug: false, debugToken: '' }
  const sealed = await openGuard('v', source.activityKey, changed)
  assert.deepEqual(sealed, { ...mine, partial: false })
  assert.ok(!sameSettings(sealed, changed))
  assert.ok(sameSettings(sealed, mine))
  for (const key of ['slippage', 'autoLock', 'protect', 'hideAddresses']) assert.ok(!sameSettings(mine, { ...mine, [key]: changed[key] }), key)
  // Sealing while locked does nothing.
  forgetWalletData()
  sealGuard('v', changed)
  await walletDataSaved()
  assert.deepEqual(await openGuard('v', source.activityKey, changed), { ...mine, partial: false })
  // Debug mode is only on when the sealed copy says so.
  sealGuard('v', { ...mine, debug: true })
  await walletDataSaved()
  forgetWalletData()
  const withDebug = await openGuard('v', source.activityKey, changed)
  assert.equal(withDebug.debug, true)
  // Debug mode that was on before the passcode came counts as unlocked.
  // Debug mode on is not access: only a server signature is, and the app checks it (validDebugToken).
  assert.equal(withDebug.debugToken, '')
  // The signature is only what the sealed copy says, too.
  sealGuard('v', { ...mine, debugToken: 'signed' })
  await walletDataSaved()
  forgetWalletData()
  const unlocked = await openGuard('v', source.activityKey, changed)
  assert.deepEqual([unlocked.debug, unlocked.debugToken], [false, 'signed'])
  sealGuard('v', mine)
  await walletDataSaved()
  forgetWalletData()
  assert.equal((await openGuard('v', source.activityKey, changed)).debugToken, '')
  forgetWalletData()
  // A plain copy written from outside, or one sealed with another wallet's key, counts as none.
  const real = store.get('still.guard.v1.v')
  store.set('still.guard.v1.v', JSON.stringify({ ...changed, debug: true }))
  assert.equal(await openGuard('v', source.activityKey, changed), undefined)
  forgetWalletData()
  store.set('still.guard.v1.v', real)
  const stranger = await accountSession({ vault: 'v', root: newPhrase() }, 0)
  assert.equal(await openGuard('v', stranger.activityKey, changed), undefined)
  forgetWalletData()
  // A copy from another vault doesn't open here either.
  store.set('still.guard.v1.w', real)
  assert.equal(await openGuard('w', source.activityKey, changed), undefined)
  forgetWalletData()
  // Removed: nothing to compare with, the caller treats that by what the vault says (settingsMarker).
  store.delete('still.guard.v1.v')
  assert.equal(await openGuard('v', source.activityKey, changed), undefined)

  // A copy sealed by an older Still holds the network settings only. On a wallet's first run the plain settings fill in the rest, and `partial` says so.
  sealGuard('v', { rpc: mine.rpc, offline: false, tor: true })
  await walletDataSaved()
  const short = store.get('still.guard.v1.v')
  forgetWalletData()
  const plain = { ...changed, slippage: 300, autoLock: 30, protect: true, hide: true, hideAddresses: true }
  assert.deepEqual(await openGuard('v', source.activityKey, plain), { rpc: mine.rpc, offline: false, tor: true, slippage: 300, autoLock: 30, protect: true, hide: true, hideAddresses: true, debug: false, debugToken: '', partial: true })
  // Once a full copy was sealed, a short one can only be an old one put back from outside: what it leaves out comes back on the safe side,
  // never from the plain settings.
  forgetWalletData()
  assert.deepEqual(await openGuard('v', source.activityKey, plain, false), { rpc: mine.rpc, offline: false, tor: true, slippage: 0, autoLock: 5, protect: false, hide: false, hideAddresses: false, debug: false, debugToken: '', partial: true })
  forgetWalletData()
  assert.equal((await openGuard('v', source.activityKey, { ...plain, autoLock: 1 }, false)).autoLock, 1)
  // Another tab sealed a copy meanwhile: `fresh` reads storage again instead of what this tab opened before.
  sealGuard('v', mine)
  await walletDataSaved()
  store.set('still.guard.v1.v', short)
  assert.equal((await openGuard('v', source.activityKey, plain, false)).partial, false)
  assert.equal((await openGuard('v', source.activityKey, plain, false, true)).partial, true)
  store.set('still.guard.v1.v', JSON.stringify({ ...changed, debug: true }))
  assert.equal(await openGuard('v', source.activityKey, plain, false, true), undefined)
  forgetWalletData()
  assert.ok(isGuardKey('still.guard.v1.v', 'v'))
  assert.ok(!isGuardKey('still.guard.v1.w', 'v'))
  assert.ok(!isGuardKey('still.preferences.v1', 'v'))
  assert.ok(!isGuardKey(null, 'v'))

  // Account protection is saved as 1. A tab still running a Still from before Argon2id reads that as off, so it can't count the right
  // password as a wrong one and erase the wallet. Settings an older Still saved are written again in that form.
  savePreferences({ ...readPreferences(), protect: true })
  assert.equal(JSON.parse(store.get('still.preferences.v1')).protect, 1)
  assert.equal(readPreferences().protect, true)
  store.set('still.preferences.v1', JSON.stringify({ protect: true, autoLock: 15 }))
  assert.equal(readPreferences().protect, true)
  refreshPreferences()
  assert.equal(JSON.parse(store.get('still.preferences.v1')).protect, 1)
  assert.equal(readPreferences().autoLock, 15)
  for (const value of [0, 2, '1', 'true', null, {}]) {
    store.set('still.preferences.v1', JSON.stringify({ protect: value }))
    assert.equal(readPreferences().protect, false, JSON.stringify(value))
    refreshPreferences()
    assert.deepEqual(JSON.parse(store.get('still.preferences.v1')), { protect: value })
  }
  savePreferences({ ...readPreferences(), protect: false })
  assert.equal(JSON.parse(store.get('still.preferences.v1')).protect, false)
})

test('debug money is sealed with the wallet key: plain or foreign data never opens', async () => {
  const store = new Map()
  globalThis.localStorage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, String(value)), removeItem: (key) => store.delete(key) }
  const { clearDebugData, forgetWalletData, openDebugData, saveDebugData, walletDataSaved } = await import('../src/storage.ts')
  const fake = { wallets: { v: { balances: { 'bitcoin-main': '50000000' }, activity: [] } } }
  // What an outsider can do: write plain JSON under the old and the new name.
  store.set('still.debug.v1', JSON.stringify(fake))
  store.set('still.debug.v2.v', JSON.stringify(fake))
  assert.equal(await openDebugData('v', source.activityKey), null)
  saveDebugData('v', fake)
  await walletDataSaved()
  assert.ok(!store.get('still.debug.v2.v').includes('bitcoin'))
  forgetWalletData()
  assert.deepEqual(await openDebugData('v', source.activityKey), fake)
  forgetWalletData()
  const stranger = await accountSession({ vault: 'v', root: newPhrase() }, 0)
  assert.equal(await openDebugData('v', stranger.activityKey), null)
  forgetWalletData()
  // Off deletes it, also when a write was still queued.
  await openDebugData('v', source.activityKey)
  saveDebugData('v', fake)
  clearDebugData('v')
  await walletDataSaved()
  assert.equal(store.has('still.debug.v2.v'), false)
})

test('vault: Argon2id for new and reopened wallets, old ones still open, and the settings marker can’t be turned back', async (context) => {
  const store = new Map()
  globalThis.localStorage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, String(value)), removeItem: (key) => store.delete(key) }
  globalThis.isSecureContext = true
  const { changePassword, createVault, markSettingsSealed, resetPassword, settingsMarker, settingsSealed, unlockVault } = await import('../src/vault.ts')
  const saved = () => JSON.parse(store.get('still.vault.v1'))
  const settle = async (done) => { for (let tries = 0; tries < 400 && !done(); tries++) await new Promise((next) => setTimeout(next, 25)) }
  const words = newPhrase()
  await assert.rejects(createVault(words, 'Shrt1!p'), /Password needs/)
  const session = await createVault(words, 'Long-enough-1!')
  assert.deepEqual(saved().kdf, { name: 'argon2id', m: 65536, t: 3 })
  // "Incorrect password" is the one error account protection counts towards erasing the wallet. It has to be exactly that.
  const incorrect = { message: 'Incorrect password' }
  await assert.rejects(unlockVault('Long-enough-2!'), incorrect)
  assert.equal((await unlockVault('Long-enough-1!')).addresses.ethereum, session.addresses.ethereum)
  // The work settings are part of what's encrypted: changing them in the file doesn't make guessing cheaper, it just stops opening.
  store.set('still.vault.v1', JSON.stringify({ ...saved(), kdf: { name: 'argon2id', m: 19456, t: 1 } }))
  await assert.rejects(unlockVault('Long-enough-1!'), incorrect)
  store.set('still.vault.v1', JSON.stringify({ ...saved(), kdf: { name: 'argon2id', m: 65536, t: 3 } }))

  // A saved wallet this build can't read (a tab left open over an update, a damaged file) is never called a wrong password,
  // whatever is typed: with account protection on that would erase the wallet after five right passwords.
  const intact = store.get('still.vault.v1')
  const unreadable = { message: /can’t read the saved wallet/ }
  for (const broken of ['{', 'null', '[]', '7', JSON.stringify({ ...saved(), version: 2 }), JSON.stringify({ ...saved(), id: 'x' }),
    JSON.stringify({ ...saved(), kdf: { name: 'argon2id', m: 8, t: 1 } }), JSON.stringify({ ...saved(), kdf: { name: 'scrypt', m: 65536, t: 3 } }), JSON.stringify({ ...saved(), kdf: 'argon2id' }),
    JSON.stringify({ ...saved(), salt: 'AAAA' }), JSON.stringify({ ...saved(), iv: '!' }), JSON.stringify({ ...saved(), data: '' }), JSON.stringify({ ...saved(), data: undefined })]) {
    store.set('still.vault.v1', broken)
    await assert.rejects(unlockVault('Long-enough-1!'), unreadable, broken.slice(0, 60))
    await assert.rejects(unlockVault('Long-enough-2!'), unreadable, broken.slice(0, 60))
    await assert.rejects(changePassword(session.vault, 'Long-enough-1!', 'Long-enough-9!'), unreadable, broken.slice(0, 60))
  }
  store.set('still.vault.v1', intact)
  // The code that turns the password into the key fails (a file that didn't load, no memory): not a wrong password either.
  const notLoaded = { message: /Part of Still didn’t load/ }
  const stuck = context.mock.method(crypto.subtle, 'importKey', async () => { throw new TypeError('Failed to fetch dynamically imported module') })
  await assert.rejects(unlockVault('Long-enough-1!'), notLoaded)
  await assert.rejects(unlockVault('Long-enough-2!'), notLoaded)
  stuck.mock.restore()
  // The vault opens to something that isn't a recovery phrase: the password was right, so that isn't counted either.
  const opened = context.mock.method(crypto.subtle, 'decrypt', async () => new TextEncoder().encode('not a recovery phrase').buffer)
  await assert.rejects(unlockVault('Long-enough-1!'), unreadable)
  opened.mock.restore()
  // Decrypting fails for another reason than a key that doesn't fit.
  const odd = context.mock.method(crypto.subtle, 'decrypt', async () => { throw new TypeError('not supported') })
  await assert.rejects(unlockVault('Long-enough-1!'), notLoaded)
  odd.mock.restore()
  assert.equal((await unlockVault('Long-enough-1!')).addresses.ethereum, session.addresses.ethereum)
  await assert.rejects(unlockVault('Long-enough-2!'), incorrect)

  // Marker: a wallet made in this visit says 'new' until its settings are sealed, and never 'first'. Its check is the sealed kind from
  // the start, so a copy of the vault from any moment can't make it look like a first run later.
  const kind = async (number) => {
    const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(words), 'HKDF', false, ['deriveBits'])
    const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode(session.vault), info: new TextEncoder().encode(`still/vault-check/${number}`) }, material, 256)
    return btoa(String.fromCharCode(...new Uint8Array(bits)))
  }
  assert.equal(await settingsMarker(session.vault, words), 'new')
  assert.equal(saved().check, await kind(2))
  settingsSealed(session.vault)
  assert.equal(await settingsMarker(session.vault, words), 'sealed')
  await markSettingsSealed(session.vault, words)
  assert.equal(saved().check, await kind(2))
  // A wallet saved before settings were sealed carries the first kind of check: its first open is a first run. Someone who kept a copy of
  // that vault can put it back, so first runs end on a date (and until then count as untested, see useWallet.checkSettings).
  store.set('still.vault.v1', JSON.stringify({ ...saved(), check: await kind(1) }))
  context.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 21, 23, 59) })
  assert.equal(await settingsMarker(session.vault, words), 'first')
  context.mock.timers.setTime(Date.UTC(2026, 11, 22))
  assert.equal(await settingsMarker(session.vault, words), 'sealed')
  context.mock.timers.setTime(Date.UTC(2026, 11, 21))
  // Once marked, nobody without the phrase gets it back to 'first'.
  await markSettingsSealed(session.vault, words)
  assert.equal(await settingsMarker(session.vault, words), 'sealed')
  assert.equal(saved().check, await kind(2))
  context.mock.timers.reset()
  const { check, ...bare } = saved()
  store.set('still.vault.v1', JSON.stringify(bare))
  assert.equal(await settingsMarker(session.vault, words), 'unknown')
  store.set('still.vault.v1', JSON.stringify({ ...bare, check: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' }))
  assert.equal(await settingsMarker(session.vault, words), 'unknown')
  store.set('still.vault.v1', JSON.stringify({ ...bare, check }))
  // Password changes and resets keep the marker.
  await changePassword(session.vault, 'Long-enough-1!', 'Long-enough-3!')
  assert.equal(await settingsMarker(session.vault, words), 'sealed')
  await resetPassword(words, 'Long-enough-4!')
  assert.equal(await settingsMarker(session.vault, words), 'sealed')
  assert.equal(saved().kdf.name, 'argon2id')
  await unlockVault('Long-enough-4!')

  // A vault saved by an older Still (PBKDF2, 8 character password): opens, then is saved again with Argon2id in the background.
  const old = async (password) => {
    const id = crypto.randomUUID()
    const salt = crypto.getRandomValues(new Uint8Array(16))
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey'])
    const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 600_000, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt'])
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(`still/vault/1/${id}`) }, key, new TextEncoder().encode(words))
    const text = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
    store.set('still.vault.v1', JSON.stringify({ version: 1, id, salt: text(salt), iv: text(iv), data: text(data) }))
    return id
  }
  const oldId = await old('Passw0rd!')
  assert.equal((await unlockVault('Passw0rd!')).addresses.ethereum, session.addresses.ethereum)
  await settle(() => saved().kdf)
  assert.equal(saved().kdf.name, 'argon2id')
  assert.equal(saved().id, oldId)
  assert.equal((await unlockVault('Passw0rd!')).addresses.ethereum, session.addresses.ethereum)
  assert.equal(await settingsMarker(oldId, words), 'unknown')

  // With account protection on, a tab still running an older Still would count the right password as wrong, so those wait until the date.
  context.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 10) })
  await old('Passw0rd!')
  // The key code gives wrong keys in this browser: every password would look wrong, so none is called wrong.
  // A small run with a known answer finds that out before a failed unlock is called a wrong password.
  const realBits = crypto.subtle.deriveBits.bind(crypto.subtle)
  const skewed = context.mock.method(crypto.subtle, 'deriveBits', async (algorithm, ...rest) => algorithm.name === 'PBKDF2' ? new ArrayBuffer(32) : realBits(algorithm, ...rest))
  await assert.rejects(unlockVault('Wrong-pass1!'), { message: /Part of Still didn’t load/ })
  skewed.mock.restore()
  await assert.rejects(unlockVault('Wrong-pass1!'), { message: 'Incorrect password' })
  store.set('still.preferences.v1', JSON.stringify({ protect: true }))
  await unlockVault('Passw0rd!')
  await new Promise((next) => setImmediate(next))
  await new Promise((next) => setImmediate(next))
  assert.equal(saved().kdf, undefined)
  context.mock.timers.setTime(Date.UTC(2026, 11, 23))
  await unlockVault('Passw0rd!')
  context.mock.timers.reset()
  await settle(() => saved().kdf)
  assert.equal(saved().kdf.name, 'argon2id')
})

test('app signing: Solana messages must be text, risky EVM calls and typed data are called out', async () => {
  const { appendTransactionMessageInstruction, compileTransaction, createNoopSigner, createTransactionMessage, getBase64EncodedWireTransaction, pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash } = await import('@solana/kit')
  const { getTransferSolInstruction } = await import('@solana-program/system')
  const { getApproveInstruction } = await import('@solana-program/token')
  const { base58 } = await import('@scure/base')
  const dapps = await import('../src/dapps.ts')
  const signer = await solanaKeypair(source.mnemonic, 0)
  const lifetime = { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 1n }
  const build = (instruction) => compileTransaction(pipe(createTransactionMessage({ version: 0 }), (message) => setTransactionMessageFeePayer(signer.address, message),
    (message) => setTransactionMessageLifetimeUsingBlockhash(lifetime, message), (message) => appendTransactionMessageInstruction(instruction, message)))
  const transfer = build(getTransferSolInstruction({ source: createNoopSigner(signer.address), destination: recipient.addresses.solana, amount: 1n }))
  assert.throws(() => dapps.solanaMessage({ message: base58.encode(new Uint8Array(transfer.messageBytes)) }), /hidden transaction/)
  assert.equal(dapps.solanaMessage({ message: base58.encode(new TextEncoder().encode('Sign in to example.com\nNonce: 1')) }).text, 'Sign in to example.com\nNonce: 1')
  // Off-chain messages show the text inside, and anything that doesn't parse is refused.
  const offchain = (text, extra = []) => {
    const body = new TextEncoder().encode(text)
    return base58.encode(Uint8Array.from([0xff, ...new TextEncoder().encode('solana offchain'), 0, ...new Uint8Array(32), 0, 1, ...new Uint8Array(32), body.length & 255, body.length >> 8, ...body, ...extra]))
  }
  assert.equal(dapps.solanaMessage({ message: offchain('Log in to example.com') }).text, 'Log in to example.com')
  assert.throws(() => dapps.solanaMessage({ message: offchain('Log in', [1]) }), /readable/)
  assert.throws(() => dapps.solanaMessage({ message: offchain('a\u0000b') }), /readable/)
  await assert.rejects(dapps.signSolanaMessage(source, { message: base58.encode(new Uint8Array(transfer.messageBytes)) }), /hidden transaction/)

  const approve = build(getApproveInstruction({ source: recipient.addresses.solana, delegate: recipient.addresses.solana, owner: createNoopSigner(signer.address), amount: 5n }))
  const solana = (calls) => async (_url, init) => {
    const { method } = JSON.parse(init.body)
    calls.push(method)
    const value = method === 'getBalance' ? { value: 1_000_000 } : method === 'getTokenAccountsByOwner' ? { value: [] }
      : { value: { err: null, accounts: [{ lamports: 995_000, owner: '11111111111111111111111111111111', data: ['', 'base64'] }] } }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: value }))
  }
  const realFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = solana(calls)
  try {
    const plain = await dapps.previewSolana(signer.address, 'https://rpc.test/', [getBase64EncodedWireTransaction(transfer)], AbortSignal.timeout(5000))
    assert.equal(plain.change, -5000n)
    assert.equal(plain.approve, false)
    const both = await dapps.previewSolana(signer.address, 'https://rpc.test/', [getBase64EncodedWireTransaction(transfer), getBase64EncodedWireTransaction(approve)], AbortSignal.timeout(5000))
    assert.equal(both.approve, true)
    assert.equal(calls.filter((name) => name === 'simulateTransaction').length, 3)
  } finally { globalThis.fetch = realFetch }

  const usdc = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
  const pad = (value) => value.toString(16).padStart(64, '0')
  const spender = '0'.repeat(24) + 'ab'.repeat(20)
  const increase = dapps.describeCall({ from: source.addresses.ethereum, to: usdc, data: `0x39509351${spender}${pad(2n ** 256n - 1n)}` }, 1)
  assert.equal(increase.kind, 'approve')
  assert.equal(increase.amount, 'Unlimited')
  const permit2 = dapps.describeCall({ from: source.addresses.ethereum, to: '0x000000000022D473030F116dDEE9F6B43aC78BA3', data: `0x87517c45${'0'.repeat(24)}${usdc.slice(2).toLowerCase()}${spender}${pad(2n ** 160n - 1n)}${pad(0)}` }, 1)
  assert.equal(permit2.kind, 'approve')
  assert.equal(permit2.token, 'USDC')
  assert.equal(permit2.amount, 'Unlimited')
  const nft = dapps.describeCall({ from: source.addresses.ethereum, to: '0x' + '12'.repeat(20), data: `0x42842e0e${spender}${spender}${pad(7n)}` }, 1)
  assert.deepEqual([nft.kind, nft.amount], ['transfer', '#7'])
  const odd = dapps.describeCall({ from: source.addresses.ethereum, to: usdc, data: '0xdeadbeef' }, 1)
  assert.deepEqual([odd.kind, odd.selector, odd.onToken], ['call', '0xdeadbeef', true])

  const order = { domain: { name: 'Seaport', chainId: 1 }, primaryType: 'OrderComponents', types: { OrderComponents: [{ name: 'offerer', type: 'address' }, { name: 'offer', type: 'OfferItem[]' }] }, message: {} }
  assert.equal(dapps.grantsRights(order), true)
  assert.throws(() => dapps.checkTypedChain(order, 8453), /different network/)
  assert.doesNotThrow(() => dapps.checkTypedChain(order, 1))

  // Sign-in messages name the site they sign in to. The request sheet compares that with the site that asks.
  const signIn = (site, kind = 'Ethereum') => `${site} wants you to sign in with your ${kind} account:\n${source.addresses.ethereum}\n\nSign in\n\nURI: https://${site}\nVersion: 1\nChain ID: 1\nNonce: abcdefgh\nIssued At: 2026-12-08T10:00:00Z`
  assert.equal(dapps.signInHost(signIn('app.example.org')), 'app.example.org')
  assert.equal(dapps.signInHost(signIn('https://App.Example.org')), 'app.example.org')
  assert.equal(dapps.signInHost(signIn('app.example.org:8443')), 'app.example.org')
  assert.equal(dapps.signInHost(signIn('good.example@evil.example')), 'evil.example')
  assert.equal(dapps.signInHost(signIn('app.example.org', 'Solana')), 'app.example.org')
  assert.equal(dapps.signInHost(toHex(signIn('bank.example'))), 'bank.example')
  // Hidden characters make the sheet show hex. The site is still read from what gets signed.
  assert.equal(dapps.signInHost(toHex(signIn('bank.example') + '\u202e')), 'bank.example')
  assert.match(dapps.readableMessage(toHex(signIn('bank.example') + '\u202e')), /^0x/)
  for (const other of ['Hello', '', 'I agree to the terms of app.example.org', ' app.example.org wants you to sign in with your Ethereum account:', 'wants you to sign in with your Ethereum account:', '0x1234']) assert.equal(dapps.signInHost(other), undefined, other)
})

test('keeps token lists and Home layouts encrypted and ignores plain ones put in from outside', async () => {
  const store = new Map()
  globalThis.localStorage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, String(value)), removeItem: (key) => store.delete(key) }
  globalThis.document ??= { documentElement: { dataset: { layout: 'phone' } } }
  const { forgetWalletData, openWalletData, readAssetLayout, readUserTokens, saveUserTokens, walletDataSaved } = await import('../src/storage.ts')
  const token = { network: 'ethereum-main', contract: '0x' + '11'.repeat(20), symbol: 'SECRET', name: 'Secret', decimals: 18, user: 'found', verified: false }
  // A fake "USDC" marked verified, written straight into storage.
  store.set('still.tokens.v1.w', JSON.stringify([{ ...token, symbol: 'USDC', verified: true }]))
  store.set('still.assets.v1.phone.w', JSON.stringify({ order: ['ethereum-main:0x' + '11'.repeat(20)], shown: [] }))
  await openWalletData('w', source.activityKey)
  assert.deepEqual(readUserTokens('w'), [])
  assert.deepEqual(readAssetLayout('w', { order: [], shown: [] }).order, [])
  saveUserTokens('w', [token, { ...token, contract: '0x' + '22'.repeat(20), symbol: 'MORE' }])
  await walletDataSaved()
  forgetWalletData()
  assert.deepEqual(readUserTokens('w'), [])
  await openWalletData('w', source.activityKey)
  assert.deepEqual(readUserTokens('w').map((entry) => entry.symbol), ['SECRET', 'MORE'])
  forgetWalletData()
  const stranger = await accountSession({ vault: 'other', root: newPhrase() }, 0)
  await openWalletData('w', stranger.activityKey)
  assert.deepEqual(readUserTokens('w'), [])
})

test('test runs: what moves and what gets handed out is read from the run, risky permissions are called out', async () => {
  const { readSimulation, checkSpender, PERMIT2 } = await import('../src/simulate.ts')
  const dapps = await import('../src/dapps.ts')
  const me = source.addresses.ethereum.toLowerCase()
  const topic = (address) => '0x' + address.toLowerCase().replace(/^0x/, '').padStart(64, '0')
  const pad = (value) => value.toString(16).padStart(64, '0')
  const usdc = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
  const other = '0x' + 'ab'.repeat(20)
  const odd = '0x' + 'cd'.repeat(20)
  const transfer = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
  const approval = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925'
  const all = '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31'
  const permit2Approval = keccak256(toHex('Approval(address,address,address,uint160,uint48)'))
  const call = { status: '0x1', logs: [
    { address: '0x' + 'ee'.repeat(20), topics: [transfer, topic(me), topic(other)], data: '0x' + pad(10n ** 18n) },
    { address: usdc, topics: [transfer, topic(other), topic(me)], data: '0x' + pad(2_500_000n) },
    { address: odd, topics: [transfer, topic(me), topic(other)], data: '0x' + pad(7n) },
    { address: odd, topics: [transfer, topic(me), topic(other), '0x' + pad(42n)], data: '0x' },
    { address: usdc, topics: [approval, topic(me), topic(other)], data: '0x' + pad(2n ** 256n - 1n) },
    { address: usdc, topics: [approval, topic(other), topic(me)], data: '0x' + pad(1n) },
    { address: odd, topics: [all, topic(me), topic(other)], data: '0x' + pad(1n) },
    { address: PERMIT2, topics: [permit2Approval, topic(me), topic(usdc), topic(other)], data: '0x' + pad(5_000_000n) + pad(0n) },
  ] }
  const result = readSimulation(call, source.addresses.ethereum, 1, 'ETH', 18, new Map([[odd, { symbol: 'ODD', decimals: 0 }]]))
  assert.equal(result.failed, false)
  assert.deepEqual(result.changes.map((change) => [change.out, change.text]), [[true, '1 ETH'], [false, '2.5 USDC'], [true, '7 ODD (0xcdcd…cdcd)'], [true, '#42 · 0xcdcd…cdcd']])
  assert.deepEqual(result.grants.map((grant) => [grant.kind, grant.asset, grant.amount, grant.unlimited]), [['token', 'USDC', 'Unlimited', true], ['all', '0xcdcd…cdcd', 'All items', true], ['token', 'USDC', '5 USDC', false]])
  // A failed run shows no changes, only that it failed.
  assert.deepEqual(readSimulation({ status: '0x0', logs: call.logs }, me, 1, 'ETH', 18, new Map()), { failed: true, changes: [], grants: [], native: 0n })
  assert.equal(result.native, -(10n ** 18n))
  // A contract that pays the coins back only inside the run (it sees a base fee of 0 there) nets to no change: the review compares
  // that with what the transaction itself sends and warns, instead of saying nothing moves.
  const back = readSimulation({ status: '0x1', logs: [call.logs[0], { address: '0x' + 'ee'.repeat(20), topics: [transfer, topic(other), topic(me)], data: '0x' + pad(10n ** 18n) }] }, me, 1, 'ETH', 18, new Map())
  assert.deepEqual([back.changes, back.native], [[], 0n])
  assert.equal(dapps.describeCall({ to: usdc, data: '0x23b872dd' + topic(other).slice(2) + topic(me).slice(2) + pad(5n) }, 1)?.from?.toLowerCase(), other)

  // Spenders: known names, contracts, and personal addresses (no code, or only an EIP-7702 delegation).
  const code = (value) => ({ getCode: async () => value })
  assert.equal(await checkSpender(code('0x'), PERMIT2), 'known')
  assert.equal(await checkSpender(code(undefined), other), 'personal')
  assert.equal(await checkSpender(code('0xef0100' + 'ab'.repeat(20)), other), 'personal')
  assert.equal(await checkSpender(code('0x6080'), other), 'contract')

  // Permits: EIP-2612, DAI style, Permit2 allowance and one-time transfer.
  const plain = dapps.readPermit({ domain: { verifyingContract: usdc, chainId: 1 }, primaryType: 'Permit', types: {}, message: { owner: me, spender: other, value: (2n ** 256n - 1n).toString(), nonce: '0', deadline: '1900000000' } })
  assert.deepEqual(plain.map((entry) => [entry.token, entry.spender, entry.unlimited, entry.until, entry.once]), [[usdc, other, true, 1900000000, false]])
  const dai = dapps.readPermit({ domain: { verifyingContract: usdc }, primaryType: 'Permit', types: {}, message: { holder: me, spender: other, nonce: 0, expiry: 0, allowed: true } })
  assert.deepEqual(dai.map((entry) => [entry.unlimited, entry.until]), [[true, undefined]])
  const single = dapps.readPermit({ domain: { verifyingContract: PERMIT2 }, primaryType: 'PermitSingle', types: {}, message: { details: { token: usdc, amount: (2n ** 160n - 1n).toString(), expiration: '1800000000', nonce: '0' }, spender: other, sigDeadline: '1700000000' } })
  assert.deepEqual(single.map((entry) => [entry.token, entry.unlimited, entry.until, entry.once]), [[usdc, true, 1800000000, false]])
  const once = dapps.readPermit({ domain: { verifyingContract: PERMIT2 }, primaryType: 'PermitBatchTransferFrom', types: {}, message: { permitted: [{ token: usdc, amount: '5' }, { token: odd, amount: '6' }], spender: other, nonce: '1', deadline: '1700000000' } })
  assert.deepEqual(once.map((entry) => [entry.token, entry.amount, entry.once, entry.until]), [[usdc, 5n, true, 1700000000], [odd, 6n, true, 1700000000]])
  assert.deepEqual(dapps.readPermit({ domain: {}, primaryType: 'Mail', types: {}, message: { spender: 'nope' } }), [])

  // A dapp transaction on a network that can test-run carries what the run showed, read through the gateway.
  const { quoteDapp } = await import('../src/rpc.ts')
  evmNode = (method) => method === 'eth_simulateV1' ? { result: [{ calls: [{ status: '0x1', logs: [call.logs[0], call.logs[4]] }] }] } : undefined
  try {
    const quote = await quoteDapp(networks['ethereum-main'], endpoint('ethereum-main'), source.addresses.ethereum, { to: usdc, data: '0x095ea7b3' + topic(other).slice(2) + pad(2n ** 256n - 1n), value: '0x0' }, 'Fixture', signal)
    assert.deepEqual(quote.simulation.changes.map((change) => change.text), ['1 ETH'])
    assert.deepEqual(quote.simulation.grants.map((grant) => [grant.asset, grant.unlimited, grant.risk]), [['USDC', true, 'personal']])
  } finally { evmNode = undefined }
  // A network whose node can't test-run gets no simulation and no extra call.
  const quiet = await quoteDapp(networks['avalanche-main'], endpoint('avalanche-main'), source.addresses.ethereum, { to: other, value: '0x1' }, 'Fixture', signal)
  assert.equal(quiet.simulation, undefined)
})

test('gateway: test runs are one block of plain calls, and go to a provider that can run them', async () => {
  const seen = []
  const local = createGateway({}, async (url, init) => { seen.push([String(url), JSON.parse(init.body).method]); return Response.json({ jsonrpc: '2.0', id: 1, result: [] }) })
  const server = createServer((request, response) => { void local(request, response, () => response.writeHead(404).end()) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const at = `http://127.0.0.1:${server.address().port}/api/rpc/`
    const run = (network, options, tag = 'latest') => fetch(at + network, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_simulateV1', params: [options, tag] }) })
    const good = { blockStateCalls: [{ calls: [{ from: '0x' + '11'.repeat(20), to: '0x' + '22'.repeat(20), value: '0x1', data: '0x095ea7b3' }] }], traceTransfers: true, validation: false }
    assert.equal((await run('ethereum-main', good)).status, 200)
    assert.equal((await run('polygon-main', good)).status, 200)
    assert.deepEqual(seen.map(([url]) => new URL(url).host), ['ethereum-rpc.publicnode.com', 'polygon.drpc.org'])
    // Anything that rewrites state, adds blocks, validates or runs on an old block is refused before any provider call.
    assert.equal((await run('ethereum-main', { ...good, blockStateCalls: [{ ...good.blockStateCalls[0], stateOverrides: { ['0x' + '11'.repeat(20)]: { balance: '0x1' } } }] })).status, 400)
    assert.equal((await run('ethereum-main', { ...good, blockStateCalls: [good.blockStateCalls[0], good.blockStateCalls[0]] })).status, 400)
    assert.equal((await run('ethereum-main', { ...good, validation: true })).status, 400)
    assert.equal((await run('ethereum-main', { ...good, returnFullTransactions: true })).status, 400)
    assert.equal((await run('ethereum-main', good, '0x1')).status, 400)
    assert.equal((await run('ethereum-main', { ...good, blockStateCalls: [{ calls: Array(5).fill(good.blockStateCalls[0].calls[0]) }] })).status, 400)
    assert.equal((await run('ethereum-main', { ...good, blockStateCalls: [{ calls: [{ ...good.blockStateCalls[0].calls[0], code: '0x60' }] }] })).status, 400)
    assert.equal(seen.length, 2)
  } finally { server.close() }
})

test('hardware wallets: saved sealed, opened without keys, and only their own networks are listed', async () => {
  const store = new Map()
  globalThis.localStorage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, String(value)), removeItem: (key) => store.delete(key) }
  globalThis.isSecureContext = true
  const { addHardware, createVault, removeHardware, unlockVault } = await import('../src/vault.ts')
  const { nextHardwareSlot, saveAccounts, walletIds } = await import('../src/storage.ts')
  const { activeNetworks, holdOnly } = await import('../src/networks.ts')
  const { tokensFor } = await import('../src/tokens.ts')
  const { hardwareHolds } = await import('../src/hw/hardware.ts')
  const session = await createVault(newPhrase(), 'Long-enough-1!')
  const device = {
    kind: 'ledger', account: 0, ethereum: '0xDad77910DbDFdE764fC21FCD4E74D71bBACA6D8D',
    bitcoin: { xpub: 'xpub6DUYn4moKgHkK2d7bXX3mHTPb6XQwRVFRMdZ6ZwLS5u3nonGVpJiFeZiQkHutwdFqxKP75jex8gvVm7ed4euYeDtMnoiF1Cz1z4CeBJYWin', fingerprint: 'f5acc2fd', address: 'bc1qqtl9jlrwcr3fsfcjj2du7pu6fcgaxl5dsw2vyg' },
  }
  const slot = nextHardwareSlot(session.vault)
  assert.equal(slot, 200)
  await addHardware(session, device, slot)
  saveAccounts(session.vault, { order: [0, slot], active: slot })
  assert.deepEqual(walletIds(session.vault).map((entry) => entry.account), [0, 200])
  assert.equal(nextHardwareSlot(session.vault), 201)
  // Even the addresses aren't readable in the saved file.
  assert.ok(!store.get('still.hardware.v1').includes('Dad77910') && !store.get('still.hardware.v1').includes('xpub'))

  const opened = await accountSession(session, slot)
  assert.equal(opened.mnemonic, '')
  assert.equal(opened.id, `${session.vault}:200`)
  assert.deepEqual(opened.hardware, device)
  assert.equal(opened.addresses.ethereum, device.ethereum)
  assert.equal(opened.addresses.bitcoin, device.bitcoin.address)
  assert.equal(opened.addresses.solana, '')
  assert.equal(opened.addresses.monero, '')
  // It was the open wallet when Still was locked, so unlocking opens it again.
  assert.deepEqual((await unlockVault('Long-enough-1!')).hardware, device)

  // The same account twice, nothing read at all, or something that isn't an address: refused.
  await assert.rejects(addHardware(session, device, 201), /already in Still Wallet/)
  await assert.rejects(addHardware(session, { kind: 'ledger', account: 0 }, 201))
  await assert.rejects(addHardware(session, { kind: 'ledger', account: 0, ethereum: '0x12' }, 201))
  await assert.rejects(addHardware(session, { kind: 'ledger', account: 0, solana: '2SjBBhnRiESRWYPqSti1mM2u47aBa6vBg2YHVqcEmTKH' }, 5))

  // While it's open, the lists to hold, send and swap on only have Bitcoin and the EVM networks. Solana wasn't read.
  holdOnly((network) => hardwareHolds(opened.hardware, network))
  try {
    const listed = activeNetworks('main').map((network) => network.chain)
    assert.ok(listed.includes('bitcoin') && listed.includes('ethereum') && listed.includes('base') && listed.includes('bnb'))
    for (const chain of ['solana', 'litecoin', 'monero', 'tron', 'xrp', 'hypercore', 'cardano', 'dogecoin']) assert.ok(!listed.includes(chain), chain)
    assert.ok(tokensFor('main').length > 0 && tokensFor('main').every((token) => networks[token.network].chainId !== undefined))
    assert.ok(activeNetworks('main', true).some((network) => network.chain === 'monero'))
    // A swap can't be pointed at a network the wallet has no address on.
    await assert.rejects(quoteCrossSwap(opened.addresses, 'bitcoin-main', 'solana-main', '0.01', new AbortController().signal, 100, async () => { throw new Error('no transfer') }), /no address on that network/)
  } finally { holdOnly() }
  assert.ok(activeNetworks('main').some((network) => network.chain === 'monero'))

  await removeHardware(session, slot)
  await assert.rejects(accountSession(session, slot), /could not open this wallet/)
  // Unlock falls back to the first wallet instead of locking you out.
  assert.equal((await unlockVault('Long-enough-1!')).slot, 0)
})

test('ledger: commands split into USB packets and join back, and bitcoin merkle proofs lead to the root', async () => {
  const { collect, packets, path, pathBytes } = await import('../src/hw/ledger.ts')
  const { proof, root, varint } = await import('../src/hw/ledgerBitcoin.ts')
  const { sha256 } = await import('@noble/hashes/sha2.js')
  for (const size of [1, 5, 57, 58, 59, 116, 117, 260]) {
    const apdu = Uint8Array.from({ length: size }, (_, index) => (index * 7) & 0xff)
    const sent = packets(apdu)
    assert.ok(sent.every((packet) => packet.length === 64))
    assert.equal(sent.length, Math.ceil((size + 2) / 59))
    assert.equal(collect(sent.slice(0, -1)), undefined)
    assert.deepEqual(collect(sent), apdu)
  }
  assert.throws(() => collect([Uint8Array.of(1, 1, 5, 0, 1, 0, 2, 9, 9)]))
  assert.deepEqual(path("m/84'/0'/2'/0/5"), [0x80000054, 0x80000000, 0x80000002, 0, 5])
  assert.deepEqual([...pathBytes([0x8000002c, 1])], [2, 0x80, 0, 0, 0x2c, 0, 0, 0, 1])
  assert.deepEqual([...varint(252)], [252])
  assert.deepEqual([...varint(253)], [253, 253, 0])
  assert.deepEqual([...varint(70_000)], [254, 0x70, 0x11, 1, 0])
  const same = (a, b) => Buffer.from(a).equals(Buffer.from(b))
  for (const count of [1, 2, 3, 5, 8, 13]) {
    const leaves = Array.from({ length: count }, (_, index) => sha256(Uint8Array.of(0, index)))
    const top = root(leaves)
    leaves.forEach((leaf, index) => {
      // Walk up from the leaf: which side the neighbour is on comes from the index, as the device works it out.
      const climb = (node, at, size, steps) => {
        if (size === 1) return node
        let left = 1
        while (left * 2 < size) left *= 2
        const side = steps[steps.length - 1]
        const rest = steps.slice(0, -1)
        return at < left ? sha256(Uint8Array.of(1, ...climb(node, at, left, rest), ...side)) : sha256(Uint8Array.of(1, ...side, ...climb(node, at - left, size - left, rest)))
      }
      assert.ok(same(climb(leaf, index, count, proof(leaves, index)), top), `${count} leaves, leaf ${index}`)
    })
  }
})

test('ledger: a session recorded from the device emulator replays through the signer, and a changed transaction doesn’t', async (context) => {
  const { readFileSync } = await import('node:fs')
  const { HDKey } = await import('@scure/bip32')
  const { mnemonicToSeedSync } = await import('@scure/bip39')
  const { NETWORK, p2wpkh } = await import('@scure/btc-signer')
  const { ed25519 } = await import('@noble/curves/ed25519.js')
  const { sha256 } = await import('@noble/hashes/sha2.js')
  const { base58, hex } = await import('@scure/base')
  const { mnemonicToAccount } = await import('viem/accounts')
  const { parseGwei, recoverMessageAddress } = await import('viem')
  const signer = await import('../src/hw/signer.ts')
  // Every command Still sent to a Ledger (Speculos, apps Bitcoin 2.6, Ethereum 1.24, Solana 1.18) and what it answered, in order.
  const recorded = JSON.parse(readFileSync(new URL('./ledger-replay.json', import.meta.url), 'utf8'))
  let at = 0
  const listeners = new Set()
  let parts = []
  const device = {
    vendorId: 0x2c97, productName: 'Nano S Plus', collections: [{ usagePage: 0xffa0 }], opened: false,
    async open() { device.opened = true },
    async close() { device.opened = false },
    addEventListener(type, listener) { listeners.add(listener) },
    removeEventListener(type, listener) { listeners.delete(listener) },
    async sendReport(id, packet) {
      parts.push(packet)
      const length = (parts[0][5] << 8) | parts[0][6]
      const body = parts.flatMap((part, index) => [...part.subarray(index ? 5 : 7)])
      if (body.length < length) return
      parts = []
      const command = Buffer.from(body.slice(0, length)).toString('hex')
      const [expected, reply] = recorded[at] ?? []
      // A command the device never got in the recording is answered like a real one answers nonsense.
      const bytes = [...Buffer.from(command === expected ? reply : '6a80', 'hex')]
      if (command === expected) at++
      const whole = [bytes.length >> 8, bytes.length & 0xff, ...bytes]
      queueMicrotask(() => {
        for (let start = 0, count = 0; start < whole.length; start += 59, count++) {
          const out = new Uint8Array(64)
          out.set([1, 1, 5, count >> 8, count & 0xff])
          out.set(whole.slice(start, start + 59), 5)
          for (const listener of [...listeners]) listener({ data: new DataView(out.buffer) })
        }
      })
    },
  }
  const real = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { hid: { getDevices: async () => [device], requestDevice: async () => [device], addEventListener() {}, removeEventListener() {} } } })
  context.after(() => { if (real) Object.defineProperty(globalThis, 'navigator', real); else delete globalThis.navigator })

  // The emulator's seed is public, so what the device said can be checked against keys made here.
  const seed = 'glory promote mansion idle axis finger extra february uncover one trip resource lawn turtle enact monster seven myth punch hobby comfort wild raise skin'
  const master = HDKey.fromMasterSeed(mnemonicToSeedSync(seed))
  const hardware = { kind: 'ledger', account: 0 }
  for (const coin of ['bitcoin', 'ethereum', 'solana']) Object.assign(hardware, await signer.readDevice('ledger', coin, 0))
  const account = master.derive("m/84'/0'/0'")
  assert.deepEqual(hardware.bitcoin, { xpub: account.publicExtendedKey, fingerprint: master.fingerprint.toString(16).padStart(8, '0'), address: p2wpkh(account.deriveChild(0).deriveChild(0).publicKey, NETWORK).address })
  assert.equal(hardware.ethereum, mnemonicToAccount(seed, { path: "m/44'/60'/0'/0/0" }).address)
  assert.equal(hardware.solana, '2SjBBhnRiESRWYPqSti1mM2u47aBa6vBg2YHVqcEmTKH')
  const session = { id: 'v:200', vault: 'v', account: 0, slot: 200, mnemonic: '', root: '', addresses: {}, hardware }

  const modern = { type: 'eip1559', chainId: 1, nonce: 3, to: '0x1111111111111111111111111111111111111111', value: 1234500000000000n, gas: 21000n, maxFeePerGas: parseGwei('30'), maxPriorityFeePerGas: parseGwei('1') }
  const signedModern = await signer.signEvmTransaction(session, modern)
  assert.equal(await recoverTransactionAddress({ serializedTransaction: signedModern }), hardware.ethereum)
  assert.equal(parseTransaction(signedModern).value, modern.value)
  const signedOld = await signer.signEvmTransaction(session, { type: 'legacy', chainId: 56, nonce: 9, to: '0x1111111111111111111111111111111111111111', value: 10n ** 15n, gas: 21000n, gasPrice: parseGwei('3') })
  assert.equal(await recoverTransactionAddress({ serializedTransaction: signedOld }), hardware.ethereum)
  assert.equal(parseTransaction(signedOld).chainId, 56)
  assert.equal(await recoverMessageAddress({ message: 'Sign in to Example', signature: await signer.signEvmMessage(session, 'Sign in to Example') }), hardware.ethereum)

  const transfer = new Uint8Array(12)
  new DataView(transfer.buffer).setUint32(0, 2, true)
  new DataView(transfer.buffer).setBigUint64(4, 1_500_000n, true)
  const message = Uint8Array.of(1, 0, 1, 3, ...base58.decode(hardware.solana), ...base58.decode('11111111111111111111111111111112'), ...new Uint8Array(32), ...sha256(Uint8Array.of(7)), 1, 2, 2, 0, 1, 12, ...transfer)
  assert.ok(ed25519.verify(await signer.signSolana(session, message), message, base58.decode(hardware.solana)))

  const key = account.deriveChild(0).deriveChild(0).publicKey
  const mine = p2wpkh(key, NETWORK)
  const u64 = (value) => { const out = new Uint8Array(8); new DataView(out.buffer).setBigUint64(0, value, true); return out }
  const input = Uint8Array.of(...sha256(Uint8Array.of(1)), 0, 0, 0, 0, 0, 253, 255, 255, 255)
  const outputs = Uint8Array.of(2, ...u64(1000n), mine.script.length, ...mine.script, ...u64(70_000n), mine.script.length, ...mine.script)
  // The previous transaction comes with witness data, as explorers return it. The device gets it without.
  const previous = Uint8Array.of(2, 0, 0, 0, 0, 1, 1, ...input, ...outputs, 2, 2, 0xaa, 0xbb, 3, 1, 2, 3, 0, 0, 0, 0)
  const txid = hex.encode(sha256(sha256(Uint8Array.of(2, 0, 0, 0, 1, ...input, ...outputs, 0, 0, 0, 0))).reverse())
  const build = (amount) => {
    const tx = new Transaction()
    tx.addInput({ txid, index: 1, witnessUtxo: { script: mine.script, amount: 70_000n }, nonWitnessUtxo: previous })
    tx.addOutputAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', amount, NETWORK)
    tx.addOutputAddress(mine.address, 39_000n, NETWORK)
    return tx
  }
  const tx = build(30_000n)
  await signer.signBitcoin(session, tx, mine.address)
  tx.finalize()
  assert.equal(tx.id, 'f7f4df4b67d9886374b09a3998233132d7cf04dd5d4111dc72ce94c023550f05')
  assert.equal(Transaction.fromRaw(tx.extract()).outputsLength, 2)
  assert.equal(at, recorded.length)

  // Anything else than what was recorded isn't what the device confirmed: no signature comes out of it.
  at = recorded.findIndex(([command]) => command.startsWith('e104'))
  await assert.rejects(signer.signBitcoin(session, build(30_001n), mine.address))
  await assert.rejects(signer.signBitcoin(session, build(30_000n), 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'), /different wallet/)
})

test('trezor: messages cross USB in packets, and another model, another seed or a signature by another key is turned away', async (context) => {
  const { mnemonicToAccount } = await import('viem/accounts')
  const { recoverMessageAddress } = await import('viem')
  const { hex } = await import('@scure/base')
  const wire = await import('../src/hw/trezorWire.ts')
  const signer = await import('../src/hw/signer.ts')
  const { validHardware } = await import('../src/hw/hardware.ts')
  const owner = mnemonicToAccount('test test test test test test test test test test test junk')
  const stranger = mnemonicToAccount('test test test test test test test test test test test junk', { addressIndex: 1 })
  // A stand-in Trezor: it answers the three messages this test sends, from whichever key and model it is told to be.
  const plugged = { model: 'T', shows: owner, signs: owner }
  const asked = []
  const answers = []
  const waiting = []
  const answer = (type, payload) => { for (const packet of wire.packets(type, payload)) { const next = waiting.shift(); if (next) next(packet); else answers.push(packet) } }
  let parts = []
  const device = {
    vendorId: 0x1209, productId: 0x53c1, opened: false, configuration: null,
    async open() { device.opened = true },
    async close() { device.opened = false },
    async selectConfiguration() { device.configuration = {} },
    async claimInterface() {},
    async releaseInterface() {},
    async transferOut(endpoint, packet) {
      assert.equal(endpoint, 1)
      assert.equal(packet.length, 64)
      assert.equal(packet[0], 0x3f)
      parts.push(...packet.subarray(1))
      const view = new DataView(Uint8Array.from(parts.slice(0, 8)).buffer)
      if (parts.length < 8 + view.getUint32(4)) return
      const type = view.getUint16(2)
      const fields = wire.reader(wire.decode(Uint8Array.from(parts.slice(8, 8 + view.getUint32(4)))))
      parts = []
      asked.push(type)
      if (type === 0) answer(17, wire.encode(wire.field(2, 2), wire.field(12, true), wire.field(21, plugged.model)))
      else if (type === 56) {
        assert.deepEqual(fields.numbers(1), [0x8000002c, 0x8000003c, 0x80000000, 0, 0])
        answer(57, wire.encode(wire.field(2, plugged.shows.address)))
      } else if (type === 64) answer(66, wire.encode(wire.field(2, hex.decode((await plugged.signs.signMessage({ message: { raw: fields.bytes(2) } })).slice(2))), wire.field(3, plugged.shows.address)))
      else answer(3, wire.encode(wire.field(1, 1)))
    },
    transferIn: async () => ({ data: new DataView((await new Promise((done) => { const packet = answers.shift(); if (packet) done(packet); else waiting.push(done) })).buffer) }),
  }
  const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { value: { usb: { getDevices: async () => [device], requestDevice: async () => device } }, configurable: true })
  context.after(() => { if (before) Object.defineProperty(globalThis, 'navigator', before); else delete globalThis.navigator })

  const hardware = { kind: 'trezor', account: 0, ...await signer.readDevice('trezor', 'ethereum', 0) }
  assert.equal(hardware.ethereum, owner.address)
  assert.ok(validHardware(hardware))
  assert.ok(!validHardware({ kind: 'bitbox', account: 0, solana: '2SjBBhnRiESRWYPqSti1mM2u47aBa6vBg2YHVqcEmTKH' }))
  const session = { id: 'v:200', vault: 'v', account: 0, slot: 200, mnemonic: '', root: '', addresses: {}, hardware }
  // 300 bytes don't fit one packet.
  const long = 'x'.repeat(300)
  assert.equal(await recoverMessageAddress({ message: long, signature: await signer.signEvmMessage(session, long) }), owner.address)
  assert.equal(device.opened, false)

  // The same Trezor with another seed (or passphrase) on it: nothing is asked to be signed.
  plugged.shows = plugged.signs = stranger
  asked.length = 0
  await assert.rejects(signer.signEvmMessage(session, 'hi'), /different device or account/)
  assert.ok(!asked.includes(64))
  // It names the right address but the signature is by another key.
  plugged.shows = owner
  await assert.rejects(signer.signEvmMessage(session, 'hi'))
  // The Model One asks for its PIN on the computer, which Still never does.
  plugged.signs = owner
  plugged.model = '1'
  await assert.rejects(signer.signEvmMessage(session, 'hi'), /Trezor model isn’t supported/)
  plugged.model = 'T'
  assert.equal(await recoverMessageAddress({ message: 'hi', signature: await signer.signEvmMessage(session, 'hi') }), owner.address)
})
