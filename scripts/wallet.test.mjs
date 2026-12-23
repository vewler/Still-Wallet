import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { after, test } from 'node:test'
import { p2wpkh, Transaction } from '@scure/btc-signer'
import { HDKey } from '@scure/bip32'
import { mnemonicToSeedSync } from '@scure/bip39'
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
    if (specifier.startsWith('.') && /\.ts(\?.*)?$/.test(context.parentURL ?? '') && !/\.[a-z]+$/i.test(specifier)) {
      return next(specifier + '.ts', context)
    }
    return next(specifier, context)
  },
})
const { accountSession, newPhrase, solanaKeypair } = await import('../src/vault.ts')
const { checkTransaction, getBalance, quoteTransfer } = await import('../src/rpc.ts')
const { moneroSwapProgress, quoteCrossSwap, quoteMoneroSwap, quoteSwap } = await import('../src/swap.ts')
const { checkFee, checkQuoteFee, feeCeiling, neverSent } = await import('../src/fees.ts')
const { authorities, guardCertificates, verifyConsensus } = await import('../src/torConsensus.ts')
const { tokens } = await import('../src/tokens.ts')
const phrase = newPhrase()
const source = await accountSession({ vault: 'fixture', root: phrase }, 0)
const recipient = await accountSession(source, 1)
const confirmed = new Set()
const lastSigned = new Map()
let allowance = 0n
let gasPrice = '0x3b9aca00'
// A test can answer EVM calls itself: return { result } or { error } to answer, nothing to fall through.
let evmNode
const contracts = parseAbi([
  'function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)',
  'function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable returns (uint256[] amounts)',
  'function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[] amounts)',
  'function getL1Fee(bytes) view returns (uint256)',
  'function getOperatorFee(uint256) view returns (uint256)',
])
/** Address `index` of a wallet's Bitcoin account, worked out apart from the app: branch 0 receives, 1 takes change. */
const bitcoinAt = (session, branch, index) => p2wpkh(HDKey.fromMasterSeed(mnemonicToSeedSync(session.mnemonic)).derive(`m/84'/0'/${session.account}'/${branch}/${index}`).publicKey).address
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
    if (/\/address\/[^/]+$/.test(url.pathname)) {
      const paid = url.pathname.endsWith(`/${source.addresses.bitcoin}`)
      return Response.json({ chain_stats: { funded_txo_sum: paid ? 100_000 : 0, spent_txo_sum: 0, tx_count: paid ? 1 : 0 }, mempool_stats: { funded_txo_sum: 0, spent_txo_sum: 0, tx_count: 0 } })
    }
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
    if (own?.error) return Response.json({ jsonrpc: '2.0', id: rpc.id, error: { code: -32000, message: own.error } })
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
  let away = new Set()
  const local = createGateway({ STILL_TRUST_PROXY: '1' }, async (input, init = {}) => {
    const headers = Object.fromEntries(new Headers(init.headers))
    const body = typeof init.body === 'string' ? init.body : init.body ? Buffer.from(init.body).toString('latin1') : ''
    seen.push({ url: String(input), headers, body })
    const url = new URL(String(input))
    if (away.has(url.host)) return new Response('', { status: 403 })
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
    // The backups are asked with the same bare request.
    const before = seen.length
    away = new Set(['mempool.space', 'evm.cronos.org', 'algorand.drpc.org', 'api.bitcore.io'])
    await call(`/api/rpc/bitcoin-main/address/${source.addresses.bitcoin}`)
    await call('/api/rpc/cronos-main', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [address, 'latest'] }))
    await call(`/api/rpc/algorand-main/v2/accounts/${source.addresses.algorand}?exclude=all`)
    await call(`/api/rpc/dogecoin-main/address/${source.addresses.dogecoin}`)
    await call(`/api/rpc/bitcoincash-main/address/${source.addresses.bitcoincash.replace('bitcoincash:', '')}`)
    const spare = new Set(seen.slice(before).map((request) => new URL(request.url).host))
    for (const name of ['blockstream.info', 'cronos-evm-rpc.publicnode.com', 'mainnet-api.4160.nodely.dev', 'api.blockchair.com', 'api.haskoin.com']) assert.ok(spare.has(name), `${name} was asked`)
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
  // The change goes to the wallet's first change address, never back to the one that paid.
  assert.ok(outputs.get(bitcoinAt(source, 1, 0)) > 0n)
  assert.ok(!outputs.has(source.addresses.bitcoin))
  assert.equal(100_000n - tx.getOutput(0).amount - tx.getOutput(1).amount, BigInt(Math.round(Number(review.fee) * 1e8)))
})

/** A small Bitcoin chain for the many address tests: pay() puts coins on addresses, sent holds what was broadcast. */
function bitcoinChain() {
  const chain = { coins: [], used: new Set(), waiting: new Set(), txs: new Map(), sent: [], asked: [], broken: undefined }
  chain.pay = (address, amount, confirmed = true) => {
    const tx = new Transaction()
    tx.addInput({ txid: randomBytes(32), index: 0 })
    tx.addOutputAddress(address, BigInt(amount))
    const made = Transaction.fromRaw(tx.unsignedTx)
    chain.txs.set(made.id, made)
    ;(confirmed ? chain.used : chain.waiting).add(address)
    chain.coins.push({ address, txid: made.id, vout: 0, value: amount, confirmed })
  }
  chain.fetch = async (input, init) => {
    const { pathname } = new URL(input)
    if (pathname.endsWith('/block-height/0')) return new Response('000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f')
    if (pathname.endsWith('/fee-estimates')) return Response.json({ 3: 2 })
    if (init?.method === 'POST') {
      const tx = Transaction.fromRaw(Buffer.from(init.body, 'hex'))
      chain.sent.push(tx)
      return new Response(tx.id)
    }
    const tx = pathname.match(/\/tx\/([0-9a-f]{64})\/hex$/)?.[1]
    if (tx) return new Response(chain.txs.get(tx).hex)
    const [, address, list] = pathname.match(/\/address\/([a-z0-9]+)(\/utxo)?$/)
    if (chain.broken === address) return new Response('', { status: 502 })
    const mine = chain.coins.filter((coin) => coin.address === address)
    if (list) return Response.json(mine.map(({ txid, vout, value, confirmed }) => ({ txid, vout, value, status: { confirmed } })))
    chain.asked.push(address)
    const sums = (confirmed) => {
      const sum = mine.filter((coin) => coin.confirmed === confirmed).reduce((total, coin) => total + coin.value, 0)
      return { funded_txo_sum: sum, spent_txo_sum: 0, tx_count: (confirmed ? chain.used : chain.waiting).has(address) ? 1 : 0 }
    }
    return Response.json({ chain_stats: sums(true), mempool_stats: sums(false) })
  }
  return chain
}
const bitcoinWallet = async () => {
  const session = await accountSession({ vault: 'fixture', root: newPhrase() }, 0)
  return { session, account: session.addresses.bitcoinAccount, at: (branch, index) => bitcoinAt(session, branch, index) }
}
const esplora = 'https://esplora.test/api'

test('bitcoin: a restore finds the coins on every address, and Receive starts at one never paid', async () => {
  const btc = await import('../src/bitcoin.ts')
  const { session, account, at } = await bitcoinWallet()
  assert.equal(session.addresses.bitcoin, at(0, 0))
  assert.equal(btc.bitcoinReceiveAddress(account), at(0, 0))
  const chain = bitcoinChain()
  // 0/19 after nineteen empty ones, 0/39 only reachable from there, and change that another wallet app made.
  for (const [branch, index, amount] of [[0, 0, 1000], [0, 19, 2000], [0, 39, 3000], [1, 0, 4000], [1, 20, 5000]]) chain.pay(at(branch, index), amount)
  // Paid and emptied again: no coins, but never shown for a payment anymore.
  chain.used.add(at(0, 40))
  assert.equal(await btc.bitcoinAccountBalance(account, esplora, chain.fetch, signal), 15_000n)
  assert.equal(btc.bitcoinReceiveAddress(account), at(0, 41))
  assert.equal(btc.bitcoinChange(account).address, at(1, 21))
  // The next refresh doesn't repeat the full search.
  chain.asked = []
  assert.equal(await btc.bitcoinAccountBalance(account, esplora, chain.fetch, signal), 15_000n)
  assert.equal(new Set(chain.asked).size, chain.asked.length)
  // 0/1 to 0/10 are empty and far back, they're asked again after a while. The rest is, with the ones that may have been shown.
  assert.equal(chain.asked.length, 41 - 10 + btc.receiveWindow + 21 + 5)
  assert.ok([at(0, 0), at(0, 19), at(0, 50), at(1, 25)].every((address) => chain.asked.includes(address)))
  // An address that can't be read means no balance, not a smaller one.
  chain.broken = at(0, 19)
  await assert.rejects(btc.bitcoinAccountBalance(account, esplora, chain.fetch, signal), /unsuccessful response/)
})

test('bitcoin: Receive changes after a payment and never runs further ahead than a restore searches', async () => {
  const btc = await import('../src/bitcoin.ts')
  const { account, at } = await bitcoinWallet()
  const chain = bitcoinChain()
  const check = () => btc.checkBitcoinReceive(account, esplora, chain.fetch, signal)
  await check()
  assert.equal(btc.bitcoinReceiveAddress(account), at(0, 0))
  // Already while the payment waits for its first block.
  chain.pay(at(0, 0), 1000, false)
  await check()
  assert.equal(btc.bitcoinReceiveAddress(account), at(0, 1))
  assert.equal(await btc.bitcoinAccountBalance(account, esplora, chain.fetch, signal), 1000n)
  assert.equal(btc.bitcoinReceiveAddress(account), at(0, 1))
  // New address: unshown ones up to the window, then round to the ones shown before. The waiting payment moves nothing further out.
  const seen = [at(0, 1)]
  for (let tap = 0; tap < btc.receiveWindow - 2; tap++) {
    assert.equal(btc.nextBitcoinAddress(account), false)
    seen.push(btc.bitcoinReceiveAddress(account))
  }
  assert.deepEqual(seen, Array.from({ length: btc.receiveWindow - 1 }, (_, index) => at(0, index + 1)))
  for (let tap = 0; tap < 30; tap++) {
    assert.equal(btc.nextBitcoinAddress(account), true)
    assert.ok(seen.includes(btc.bitcoinReceiveAddress(account)))
  }
  // One of them gets paid for good: there's room for new ones again.
  chain.pay(at(0, 5), 2000)
  assert.equal(await btc.bitcoinAccountBalance(account, esplora, chain.fetch, signal), 3000n)
  assert.equal(btc.bitcoinReceiveAddress(account), at(0, 10))
  assert.equal(btc.nextBitcoinAddress(account), false)
  assert.equal(btc.bitcoinReceiveAddress(account), at(0, 11))
  // Seen as paid by the check alone, before the next scan: an unshown one comes right away.
  for (let index = 11; index < 16; index++) {
    chain.pay(at(0, index), 1000)
    await check()
    assert.equal(btc.bitcoinReceiveAddress(account), at(0, index + 1))
  }
  // Offline the known one stays.
  await assert.rejects(btc.checkBitcoinReceive(account, esplora, async () => { throw new Error('offline') }, signal))
  assert.equal(btc.bitcoinReceiveAddress(account), at(0, 16))
})

test('bitcoin: a server that lies about used addresses can’t send the wallet further than a restore searches', async () => {
  const btc = await import('../src/bitcoin.ts')
  const { account, at } = await bitcoinWallet()
  const chain = bitcoinChain()
  const near = Array.from({ length: btc.receiveWindow }, (_, index) => at(0, index))
  const refresh = (fetch = chain.fetch) => btc.bitcoinAccountBalance(account, esplora, fetch, signal)
  // The same answer to everything: found out with one made up address, before anything changes.
  let asked = 0
  await assert.rejects(refresh(async () => { asked++; return Response.json({ chain_stats: { tx_count: 1 }, mempool_stats: {} }) }), /did not return a balance/)
  assert.equal(asked, 1)
  assert.equal(btc.bitcoinReceiveAddress(account), at(0, 0))
  // The check when Receive opens never leaves the window on its own.
  await btc.checkBitcoinReceive(account, esplora, async () => Response.json({ chain_stats: { tx_count: 1 }, mempool_stats: {} }), signal)
  assert.ok(near.includes(btc.bitcoinReceiveAddress(account)))
  // A lie about real addresses holds until the next honest answer. What arrived out there meanwhile stays in the balance.
  const lies = new Set(Array.from({ length: 25 }, (_, index) => at(0, index)))
  await refresh((url, init) => lies.has(url.pathname.split('/').at(-1)) ? Response.json({ chain_stats: { tx_count: 1 }, mempool_stats: {} }) : chain.fetch(url, init))
  assert.equal(btc.bitcoinReceiveAddress(account), at(0, 25))
  chain.pay(at(0, 25), 7000)
  assert.equal(await refresh(), 7000n)
  assert.ok(near.includes(btc.bitcoinReceiveAddress(account)))
  assert.equal(await refresh(), 7000n)
})

test('bitcoin: overlapping scans, a send in between and a lock', async () => {
  const btc = await import('../src/bitcoin.ts')
  const { account, at } = await bitcoinWallet()
  const chain = bitcoinChain()
  chain.pay(at(0, 0), 1000)
  let saves = 0
  btc.openBitcoin(account, undefined, () => { saves++ })
  // Two at once end up with the same answer.
  assert.deepEqual(await Promise.all([1, 2].map(() => btc.bitcoinAccountBalance(account, esplora, chain.fetch, signal))), [1000n, 1000n])
  assert.equal(btc.bitcoinReceiveAddress(account), at(0, 1))
  // A send signed while a scan runs: the next send reads everything again.
  const running = btc.bitcoinAccountBalance(account, esplora, chain.fetch, signal)
  btc.takeBitcoinChange(account, 0)
  await running
  chain.pay(at(0, 1), 2000)
  assert.deepEqual((await btc.bitcoinSources(account, esplora, chain.fetch, signal)).map((source) => source.address).sort(), [at(0, 0), at(0, 1)].sort())
  assert.equal(btc.bitcoinChange(account).address, at(1, 1))
  // Locked while a scan runs: it writes nothing anymore.
  const late = btc.bitcoinAccountBalance(account, esplora, chain.fetch, signal)
  btc.closeBitcoin()
  const before = saves
  await late
  assert.equal(saves, before)
})

test('bitcoin: what a device remembers is saved, read back as untrusted and gone from memory on lock', async () => {
  const btc = await import('../src/bitcoin.ts')
  const { account, at } = await bitcoinWallet()
  let saved
  btc.openBitcoin(account, undefined, (state) => { saved = structuredClone(state) })
  btc.nextBitcoinAddress(account)
  btc.nextBitcoinAddress(account)
  btc.closeBitcoin()
  assert.equal(btc.bitcoinReceiveAddress(account), at(0, 0))
  btc.closeBitcoin()
  btc.openBitcoin(account, saved, () => {})
  assert.equal(btc.bitcoinReceiveAddress(account), at(0, 2))
  btc.closeBitcoin()
  // Left over from another wallet in the same place: not this one's.
  const other = await bitcoinWallet()
  btc.openBitcoin(other.account, saved, () => {})
  assert.equal(btc.bitcoinReceiveAddress(other.account), other.at(0, 0))
  btc.closeBitcoin()
  for (const bad of [null, 'x', {}, { ...saved, receive: { ...saved.receive, next: -1 } }, { ...saved, change: { ...saved.change, paid: 1e9 } }, { ...saved, receive: { ...saved.receive, taken: ['1'] } }]) {
    btc.openBitcoin(account, bad, () => {})
    assert.equal(btc.bitcoinReceiveAddress(account), at(0, 0))
    btc.closeBitcoin()
  }
  // Far ahead of what was paid: only an address a restore would find gets shown.
  btc.openBitcoin(account, { ...saved, receive: { paid: 0, taken: [], next: 500, top: 500 } }, () => {})
  assert.ok(Array.from({ length: btc.receiveWindow }, (_, index) => at(0, index)).includes(btc.bitcoinReceiveAddress(account)))
  btc.closeBitcoin()
})

test('bitcoin: sends spend from every address, link as few as they can and take a new change address each time', async () => {
  const btc = await import('../src/bitcoin.ts')
  const { quoteBitcoin } = await import('../src/ledgerTransfers.ts')
  const { session, account, at } = await bitcoinWallet()
  const chain = bitcoinChain()
  chain.pay(at(0, 0), 30_000)
  chain.pay(at(0, 3), 60_000)
  chain.pay(at(1, 1), 90_000)
  chain.pay(at(0, 4), 500_000, false)
  const quote = (amount, to = recipient.addresses.bitcoin, own) => quoteBitcoin(networks['bitcoin-main'], esplora, session.addresses.bitcoin, to, amount, chain.fetch, own, account)
  const spent = (tx) => Array.from({ length: tx.inputsLength }, (_, index) => chain.coins.find((coin) => coin.txid === Buffer.from(tx.getInput(index).txid).toString('hex')).address).sort()
  const paidTo = (tx) => new Map(Array.from({ length: tx.outputsLength }, (_, index) => [tx.getOutputAddress(index), tx.getOutput(index).amount]))
  const send = async (review) => {
    const signed = await review.sign(session)
    await signed.broadcast()
    return chain.sent.at(-1)
  }
  // The smallest address that covers it alone.
  let tx = await send(await quote('0.0002'))
  assert.deepEqual(spent(tx), [at(0, 0)])
  assert.ok(paidTo(tx).has(at(1, 2)))
  tx = await send(await quote('0.0005'))
  assert.deepEqual(spent(tx), [at(0, 3)])
  // The change address of the last send isn't used again, even though nothing confirmed yet.
  assert.ok(paidTo(tx).has(at(1, 3)))
  // Too much for one: the biggest two.
  tx = await send(await quote('0.0012'))
  assert.deepEqual(spent(tx), [at(0, 3), at(1, 1)].sort())
  assert.equal(paidTo(tx).get(recipient.addresses.bitcoin), 120_000n)
  const outputs = [...paidTo(tx).values()].reduce((sum, value) => sum + value, 0n)
  assert.ok(outputs < 150_000n && outputs > 148_000n)
  for (let index = 0; index < tx.inputsLength; index++) assert.equal(tx.getInput(index).finalScriptWitness.length, 2)
  // Max: all confirmed coins of all addresses, one output, nothing left behind.
  const { sendEverything } = await import('../src/fees.ts')
  const max = await sendEverything(180_000n, 8, 'BTC', (value) => quote(value))
  tx = await send(max)
  assert.deepEqual(spent(tx), [at(0, 0), at(0, 3), at(1, 1)].sort())
  assert.equal(tx.outputsLength, 1)
  await assert.rejects(quote('0.0019'), /Insufficient confirmed BTC/)
  // None of the wallet's own addresses is a recipient, used or not.
  for (const own of [at(0, 0), at(0, 4), at(0, 12), at(1, 0)]) await assert.rejects(quote('0.0002', own), /other than your own/)
  assert.ok(await quote('0.0002', at(0, 0), true))
  // Another wallet can't sign it.
  await assert.rejects((await quote('0.0002')).sign(recipient), /different wallet/)
  // Turned away unread by every provider is a clear no. Any other failure stays open until it's looked up.
  for (const [status, body, refused] of [[503, '{"error":"Not sent"}', true], [503, '{"error":"Chain provider unavailable"}', undefined], [502, '', undefined]]) {
    const failing = async (url, init) => init?.method === 'POST' ? new Response(body, { status }) : chain.fetch(url, init)
    const signed = await (await quoteBitcoin(networks['bitcoin-main'], esplora, session.addresses.bitcoin, recipient.addresses.bitcoin, '0.0002', failing, undefined, account)).sign(session)
    await assert.rejects(signed.broadcast(), (problem) => problem.refused === refused)
  }
  const empty = await bitcoinWallet()
  await assert.rejects(quoteBitcoin(networks['bitcoin-main'], esplora, empty.session.addresses.bitcoin, recipient.addresses.bitcoin, '0.0002', chain.fetch, false, empty.account), /no confirmed BTC to spend yet/)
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

/** A node with a pool for one account: `count` landed so far, `pool` waits, a replacement needs a tenth more than what it replaces. */
function poolNode({ count = 7, balance = 10n ** 19n } = {}) {
  const node = { count, balance, block: 0x1000, pool: new Map(), receipts: new Map(), sent: [], estimate: '0x186a0' }
  const price = (tx) => tx.gasPrice ?? tx.maxFeePerGas
  const tip = (tx) => tx.gasPrice ?? tx.maxPriorityFeePerGas ?? 0n
  node.mine = (hash, status = '0x1') => {
    node.block++
    node.receipts.set(hash, { status, blockNumber: toHex(node.block) })
    node.count++
    node.pool.clear()
  }
  node.answer = (method, args) => {
    if (method === 'eth_getTransactionCount') return { result: toHex(node.count + (args[1] === 'pending' ? node.pool.size : 0)) }
    if (method === 'eth_getBalance') return { result: toHex(node.balance) }
    if (method === 'eth_estimateGas') return { result: args[0].to?.toLowerCase() === source.addresses.ethereum.toLowerCase() && !args[0].data ? '0x5208' : node.estimate, error: node.estimate ? undefined : 'execution reverted' }
    if (method === 'eth_getBlockByNumber') return { result: { number: toHex(node.block), baseFeePerGas: '0x3b9aca00', transactions: [] } }
    if (method === 'eth_getTransactionReceipt') return { result: node.receipts.get(args[0]) ?? null }
    if (method === 'eth_getTransactionByHash') return { result: node.known?.(args[0]) ?? ([...node.pool.values()].some(({ hash }) => hash === args[0]) ? { hash: args[0], blockNumber: null } : null) }
    if (method !== 'eth_sendRawTransaction') return undefined
    const tx = parseTransaction(args[0])
    const held = node.pool.get(tx.nonce)
    if (tx.nonce < node.count) return { error: 'nonce too low' }
    if (held && (price(tx) * 10n < price(held.tx) * 11n || tip(tx) * 10n < tip(held.tx) * 11n)) return { error: 'replacement transaction underpriced' }
    const hash = keccak256(args[0])
    node.pool.set(tx.nonce, { hash, tx })
    node.sent.push({ hash, tx })
    return { result: hash }
  }
  evmNode = node.answer
  return node
}
/** A send as the wallet saves it in Activity. */
async function sendItem(id, asset, amount = '0.25') {
  const quote = await quoteTransfer(networks[id], endpoint(id), source.addresses, recipient.addresses.ethereum, amount, signal, asset)
  const signed = await quote.sign(source)
  await signed.broadcast()
  return { hash: signed.hash, network: id, to: quote.to, value: quote.value, created: Date.now(), status: 'submitted', from: signed.from, asset: quote.asset, kind: quote.kind, nonce: signed.nonce, raw: signed.raw }
}
const openReplace = async (item) => (await import('../src/replace.ts')).openReplacement(networks[item.network], endpoint(item.network), item, source.addresses.ethereum, signal)
const checkItem = async (item) => (await import('../src/rpc.ts')).checkEvm(item, networks[item.network], endpoint(item.network), signal)
/** Signs and sends one, and adds it to the row like the wallet does. */
async function sendTry(item, option) {
  const { broadcast, ...signed } = await option.sign(source)
  const next = { ...item, tries: [...item.tries ?? [], { ...signed, cancel: option.cancel || undefined, fee: option.fee, created: Date.now() }] }
  await broadcast()
  return next
}

test('speed up and cancel take the same nonce, so only one version can ever pay', async (context) => {
  context.after(() => { evmNode = undefined })
  for (const [id, asset, amount] of [['ethereum-main', undefined, '0.25'], ['ethereum-main', 'ethereum-main:USDT', '5'], ['bnb-main', undefined, '0.25'], ['base-main', undefined, '0.25'], ['polygon-main', undefined, '0.25']]) {
    const node = poolNode()
    let item = await sendItem(id, asset, amount)
    const first = node.sent[0].tx
    const options = await openReplace(item)
    assert.equal(options.state, 'waiting')
    assert.ok(Number(options.speed.fee) > Number(options.speed.before), `${id} costs more`)
    // The same payment to the last byte, just a higher fee.
    item = await sendTry(item, options.speed)
    const faster = node.sent[1].tx
    for (const field of ['nonce', 'to', 'value', 'data', 'gas', 'chainId', 'type']) assert.deepEqual(faster[field], first[field], `${id} ${field}`)
    assert.equal(node.pool.size, 1)
    // A cancel pays nobody: 0 to this wallet, over the sped up one.
    const again = await openReplace(item)
    assert.equal(again.cancel.before, options.speed.fee)
    item = await sendTry(item, again.cancel)
    const cancel = node.sent[2].tx
    assert.equal(cancel.nonce, first.nonce)
    assert.equal(cancel.to.toLowerCase(), source.addresses.ethereum.toLowerCase())
    assert.equal(cancel.value ?? 0n, 0n)
    assert.equal(cancel.data, undefined)
    assert.equal(cancel.gas, 21_000n)
    assert.equal(node.pool.size, 1)
    // And a second, higher cancel over the first.
    item = await sendTry(item, (await openReplace(item)).cancel)
    assert.equal(new Set(node.sent.map(({ tx }) => tx.nonce)).size, 1)
    assert.equal(new Set(node.sent.map(({ hash }) => hash)).size, 4)
  }
})

test('activity goes by the version that landed: sped up, cancelled only once it’s final, or not cancelled at all', async (context) => {
  context.after(() => { evmNode = undefined })
  const { lostCancel, shownHash, statusLabel } = await import('../src/pending.ts')
  const id = 'ethereum-main'
  const start = async (...kinds) => {
    const node = poolNode()
    let item = await sendItem(id)
    for (const kind of kinds) item = await sendTry(item, (await openReplace(item))[kind])
    return { node, item, look: async () => ({ ...item, ...await checkItem(item) }) }
  }
  {
    const { node, item, look } = await start('speed')
    assert.equal(statusLabel(item), 'Speeding up')
    node.mine(item.tries[0].hash)
    const done = await look()
    assert.deepEqual([done.status, done.landed, statusLabel(done), shownHash(done)], ['confirmed', item.tries[0].hash, 'Confirmed', item.tries[0].hash])
  }
  {
    // The first one won although it was sped up.
    const { node, item, look } = await start('speed')
    node.mine(item.hash)
    assert.deepEqual([(await look()).status, (await look()).landed], ['confirmed', item.hash])
  }
  {
    const { node, item, look } = await start('cancel')
    assert.equal(statusLabel(item), 'Cancelling')
    node.mine(item.tries[0].hash)
    // In a block, but a reshuffle could still let the payment in: not called cancelled yet.
    assert.equal(statusLabel(await look()), 'Cancelling')
    node.block += 1
    assert.equal(statusLabel(await look()), 'Cancelling')
    node.block += 1
    assert.deepEqual([(await look()).status, statusLabel(await look()), lostCancel(await look())], ['cancelled', 'Cancelled', false])
  }
  {
    // Too late: the payment went through, and that's what it says.
    const { node, item, look } = await start('cancel')
    node.mine(item.hash)
    // A reshuffle could still put the cancel there instead.
    assert.equal(statusLabel(await look()), 'Cancelling')
    node.block += 2
    const done = await look()
    assert.deepEqual([done.status, statusLabel(done), lostCancel(done), shownHash(done)], ['confirmed', 'Confirmed', true, item.hash])
  }
  {
    const { node, item, look } = await start('speed')
    node.mine(item.tries[0].hash, '0x0')
    assert.equal((await look()).status, 'failed')
  }
})

test('nothing new gets signed once a version landed', async (context) => {
  context.after(() => { evmNode = undefined })
  const node = poolNode()
  const item = await sendItem('ethereum-main')
  const { speed, cancel } = await openReplace(item)
  node.mine(item.hash)
  // Landed between the review and the tap.
  await assert.rejects(speed.sign(source), (problem) => problem.landed === true)
  await assert.rejects(cancel.sign(source), (problem) => problem.landed === true)
  assert.deepEqual(await openReplace(item), { state: 'settled', status: 'confirmed', landed: item.hash })
  // The node counted it but has no receipt yet: no offer, and no guess.
  node.receipts.clear()
  await assert.rejects(openReplace(item), /already counted/)
  assert.equal(node.sent.length, 1)
})

test('a waiting transaction read back from a node has to be the one that was sent', async (context) => {
  context.after(() => { evmNode = undefined })
  const node = poolNode()
  const item = await sendItem('ethereum-main')
  const tx = node.sent[0].tx
  // Sent before Still kept the signed transaction.
  const { raw, ...old } = item
  const known = { type: '0x2', chainId: toHex(tx.chainId), nonce: toHex(tx.nonce), to: tx.to, from: item.from, value: toHex(tx.value), gas: toHex(tx.gas), input: '0x', hash: item.hash,
    maxFeePerGas: toHex(tx.maxFeePerGas), maxPriorityFeePerGas: toHex(tx.maxPriorityFeePerGas), accessList: [], r: tx.r, s: tx.s, yParity: toHex(tx.yParity), v: toHex(tx.yParity), blockHash: null, blockNumber: null, transactionIndex: null }
  node.known = (hash) => hash === item.hash ? known : undefined
  await sendTry(old, (await openReplace(old)).speed)
  assert.equal(node.sent[1].tx.to, tx.to)
  assert.equal(node.sent[1].tx.value, tx.value)
  for (const change of [{ to: '0x1111111111111111111111111111111111111111' }, { value: toHex(tx.value * 2n) }, { nonce: toHex(tx.nonce + 1) }, { input: '0x1234' }]) {
    node.known = (hash) => hash === item.hash ? { ...known, ...change } : undefined
    await assert.rejects(openReplace(old), /doesn’t match the transaction Still sent/)
  }
  // Another wallet can't touch it, and neither can a changed copy on this device.
  await assert.rejects((async () => (await import('../src/replace.ts')).openReplacement(networks['ethereum-main'], endpoint('ethereum-main'), item, recipient.addresses.ethereum, signal))(), /different wallet/)
  await assert.rejects(openReplace({ ...item, nonce: item.nonce + 1 }), /doesn’t match the transaction Still sent/)
  assert.equal(node.sent.length, 2)
})

test('speed up is only offered when it can work, and says why not', async (context) => {
  context.after(() => { evmNode = undefined; gasPrice = '0x3b9aca00'; allowance = 0n })
  const node = poolNode()
  const item = await sendItem('ethereum-main')
  const look = async (change = {}) => { const { speed, cancel } = await openReplace({ ...item, ...change }); return [speed, cancel].map((option) => typeof option === 'string' ? option : 'ok') }
  assert.deepEqual(await look(), ['ok', 'ok'])
  // The amount itself uses up the balance, a cancel sends nothing and still works.
  node.balance = 251n * 10n ** 15n
  assert.deepEqual(await look(), ['ok', 'ok'])
  node.balance = 25n * 10n ** 16n
  assert.deepEqual(await look(), ['funds', 'ok'])
  node.balance = 1000n
  assert.deepEqual(await look(), ['funds', 'funds'])
  node.balance = 10n ** 19n
  // Swaps: a deposit address runs out, and an old swap would only fail.
  assert.deepEqual(await look({ kind: 'swap', swap: { state: 'pending' }, created: Date.now() - 26 * 60_000 }), ['deposit', 'ok'])
  assert.deepEqual(await look({ kind: 'swap', swap: { state: 'pending' } }), ['ok', 'ok'])
  // A swap on one network carries its deadline: past it there's nothing to speed up.
  allowance = 1_000_000n
  for (const [sell, buy] of [['ethereum-main', 'ethereum-main:USDC'], ['ethereum-main:USDC', 'ethereum-main']]) {
    poolNode()
    const swap = await quoteSwap(networks['ethereum-main'], endpoint('ethereum-main'), source.addresses.ethereum, sell, buy, '1', signal, 100)
    const signed = await swap.sign(source)
    await signed.broadcast()
    const row = { hash: signed.hash, nonce: signed.nonce, raw: signed.raw, to: swap.to, value: swap.value, asset: swap.asset, kind: 'swap' }
    assert.deepEqual(await look(row), ['ok', 'ok'])
    const now = Date.now
    Date.now = () => now() + 105_000
    try { assert.deepEqual(await look({ ...row, created: Date.now() - 105_000 }), ['deadline', 'ok']) } finally { Date.now = now }
  }
  evmNode = node.answer
  // It would fail on chain by now.
  node.estimate = undefined
  assert.deepEqual(await look(), ['fails', 'ok'])
  node.estimate = '0x186a0'
  // One before it is stuck: paying more for this one changes nothing.
  node.count = 6
  assert.deepEqual(await look(), ['earlier', 'ok'])
  node.count = 7
  // A bad node can't make it cost a fortune.
  gasPrice = toHex(10n ** 15n)
  await assert.rejects(openReplace(item), /fee/)
})

test('a replacement the node refuses is still looked for, and the next one pays more', async (context) => {
  context.after(() => { evmNode = undefined })
  const node = poolNode()
  let item = await sendItem('ethereum-main')
  const { speed } = await openReplace(item)
  const { broadcast, ...signed } = await speed.sign(source)
  // Someone else's copy is in the way with a higher fee.
  const held = node.pool.get(7).tx
  node.pool.set(7, { hash: item.hash, tx: { ...held, maxFeePerGas: held.maxFeePerGas * 11n / 10n, maxPriorityFeePerGas: held.maxPriorityFeePerGas * 11n / 10n } })
  await assert.rejects(broadcast(), (problem) => problem.refused === true && problem.low === true)
  item = { ...item, tries: [{ ...signed, fee: speed.fee, created: Date.now(), refused: 'low' }] }
  const next = await openReplace(item)
  await sendTry(item, next.speed)
  assert.ok(node.sent.at(-1).tx.maxPriorityFeePerGas > held.maxPriorityFeePerGas * 11n / 10n)
  // It went out after all, through another node.
  node.mine(signed.hash)
  assert.deepEqual(await checkItem(item), { status: 'confirmed', landed: signed.hash })
})

test('a send no node lists can still be replaced, and isn’t called gone while something waits in its place', async (context) => {
  context.after(() => { evmNode = undefined })
  const { canReplace, placeTaken, statusLabel } = await import('../src/pending.ts')
  const old = (item, minutes = 11) => ({ ...item, created: Date.now() - minutes * 60_000, ...(item.tries && { tries: item.tries.map((entry) => ({ ...entry, created: Date.now() - minutes * 60_000 })) }) })
  const node = poolNode()
  const item = await sendItem('ethereum-main')
  const cancelled = await sendTry(item, (await openReplace(item)).cancel)
  // Lookups come from a machine that knows nothing, the count from one that has it.
  node.known = () => null
  evmNode = (method, args) => method === 'eth_getTransactionByHash' ? { result: null } : node.answer(method, args)
  assert.equal(statusLabel({ ...cancelled, ...await checkItem(old(cancelled)) }), 'Cancelling')
  // Gone from the count too: expired. The signed copy still speeds it up or cancels it, in the same place.
  node.pool.clear()
  const gone = { ...old(item), ...await checkItem(old(item)) }
  assert.equal(gone.status, 'expired')
  assert.equal(canReplace(gone), true)
  assert.equal(canReplace({ ...gone, raw: undefined }), false)
  // Once a newer send took that place, replacing the old one would push the new one out.
  assert.equal(placeTaken(gone, [gone, { ...item, hash: '0x' + 'ee'.repeat(32), created: Date.now() }]), true)
  assert.equal(placeTaken(gone, [gone]), false)
  const options = await openReplace(gone)
  assert.equal(options.state, 'waiting')
  await sendTry(gone, options.speed)
  assert.equal(node.sent.at(-1).tx.nonce, item.nonce)
  // Something Still doesn't know landed there: it says so instead of plain Failed.
  node.mine('0x' + 'ff'.repeat(32))
  assert.equal(statusLabel({ ...old(item), ...await checkItem(old(item)) }), 'Replaced')
})

test('a speed up or cancel whose answer got lost is looked for and sent once more, else it says it may not be out', async (context) => {
  context.after(() => { evmNode = undefined })
  const { cancelSent, statusLabel } = await import('../src/pending.ts')
  const { deliverAgain } = await import('../src/replace.ts')
  const node = poolNode()
  const item = await sendItem('ethereum-main')
  let calls = 0, breaks = 1, late = false
  evmNode = (method, args) => {
    if (method !== 'eth_sendRawTransaction') return node.answer(method, args)
    if (++calls > breaks) return node.answer(method, args)
    if (late) node.answer(method, args)
    return { error: 'internal error: upstream connect error' }
  }
  // It never arrived: the second try gets it there.
  const first = await (await openReplace(item)).cancel.sign(source)
  await first.broadcast()
  assert.deepEqual([calls, node.sent.at(-1).hash], [2, first.hash])
  // It arrived, only the answer broke: nothing is sent again.
  let row = { ...item, tries: [{ ...first, cancel: true, fee: '0', created: Date.now(), seen: true }] }
  calls = 0; late = true
  const second = await (await openReplace(row)).cancel.sign(source)
  await second.broadcast()
  assert.deepEqual([calls, node.sent.at(-1).hash], [1, second.hash])
  // Nobody answers at all.
  row = { ...row, tries: [...row.tries, { ...second, cancel: true, fee: '0', created: Date.now(), seen: true }] }
  calls = 0; late = false; breaks = 99
  const third = await (await openReplace(row)).cancel.sign(source)
  const count = node.sent.length
  await assert.rejects(third.broadcast(), (problem) => problem.lost === true && !problem.refused)
  assert.equal(node.sent.length, count)
  // Not shown as cancelling, unless a node turns out to have it.
  const unsure = { ...item, tries: [{ ...third, cancel: true, fee: '0', created: Date.now(), refused: 'lost' }] }
  assert.deepEqual([cancelSent(unsure), statusLabel(unsure)], [false, 'Pending'])
  assert.equal(cancelSent({ ...unsure, tries: [{ ...unsure.tries[0], seen: true }] }), true)
  // Closed before it was sent: the saved copy goes out later, but only when it is that very transaction.
  breaks = 0
  await deliverAgain(networks['ethereum-main'], endpoint('ethereum-main'), { ...third, raw: second.raw }, signal)
  assert.equal(node.sent.length, count)
  await deliverAgain(networks['ethereum-main'], endpoint('ethereum-main'), third, signal)
  assert.equal(node.sent.at(-1).hash, third.hash)
  assert.deepEqual((await checkItem({ ...item, tries: unsure.tries })).seen, [third.hash])
})

test('a node can’t blow up a cancel’s gas, and slow chains wait longer before a cancel is called done', async (context) => {
  context.after(() => { evmNode = undefined })
  const node = poolNode()
  const item = await sendItem('ethereum-main')
  evmNode = (method, args) => method === 'eth_estimateGas' ? { result: toHex(25_000_000n) } : node.answer(method, args)
  await sendTry(item, (await openReplace(item)).cancel)
  assert.equal(node.sent.at(-1).tx.gas, 100_000n)
  for (const [id, depth] of [['polygon-main', 16], ['ethereumclassic-main', 60]]) {
    const pool = poolNode()
    let row = await sendItem(id)
    row = await sendTry(row, (await openReplace(row)).cancel)
    pool.mine(row.tries[0].hash)
    pool.block += depth - 1
    assert.equal((await checkItem(row)).status, 'submitted')
    pool.block += 1
    assert.equal((await checkItem(row)).status, 'cancelled')
  }
  // A cancel the network turned down can't land, so the original doesn't wait for it. One that got no answer still can.
  const pool = poolNode()
  const row = await sendItem('ethereumclassic-main')
  pool.mine(row.hash)
  const cancel = { hash: '0x' + 'cc'.repeat(32), created: Date.now(), fee: '0.001', cancel: true }
  const status = async (mark) => (await checkItem({ ...row, tries: [{ ...cancel, ...mark }] })).status
  assert.equal(await status({ refused: 'no' }), 'confirmed')
  assert.equal(await status({ refused: 'low' }), 'confirmed')
  for (const mark of [{}, { refused: 'lost' }, { refused: 'no', seen: true }]) assert.equal(await status(mark), 'submitted')
})

test('two tabs: a version one of them knows is never lost, whoever saves last', async (context) => {
  const store = new Map()
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  let writes = 0
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => { writes++; store.set(key, String(value)) }, removeItem: (key) => store.delete(key) } })
  context.after(() => { if (before) Object.defineProperty(globalThis, 'localStorage', before); else delete globalThis.localStorage })
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const [a, b, c] = await Promise.all(['a', 'b', 'c'].map((tab) => import(`../src/storage.ts?tab=${tab}`)))
  const now = Date.now()
  const row = { hash: '0x' + 'aa'.repeat(32), network: 'ethereum-main', to: recipient.addresses.ethereum, value: '0.25', created: now, status: 'submitted', from: source.addresses.ethereum, nonce: 7 }
  const other = { ...row, hash: '0x' + 'bb'.repeat(32), nonce: 3, created: now - 1000 }
  const version = (letter, created, more) => ({ hash: '0x' + letter.repeat(64), price: '2', tip: '2', fee: '0.001', created, ...more })
  const find = (tab) => tab.readActivity('w').find((entry) => entry.hash === row.hash)
  const follow = async (tab) => { await new Promise((done) => tab.followActivity('w', done)); await new Promise((done) => setTimeout(done, 20)) }
  await a.loadActivity('w', key)
  a.saveActivity('w', row); a.saveActivity('w', other); await a.activitySaved()
  await b.loadActivity('w', key)
  // Tab A speeds up, tab B is asleep and then saves something else.
  a.changeActivity('w', row, (item) => ({ ...item, tries: [version('c', now + 1, { raw: '0x01' })] })); await a.activitySaved()
  b.changeActivity('w', other, (item) => ({ ...item, status: 'confirmed' })); await b.activitySaved()
  assert.equal((await c.loadActivity('w', key)).find((entry) => entry.hash === row.hash).tries.length, 1)
  // A tab from before this was built writes its whole old list: the one that knows more puts it back.
  const oldTab = async (items) => {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode('still/activity/1/w') }, key, new TextEncoder().encode(JSON.stringify(items)))
    store.set([...store.keys()][0], JSON.stringify({ iv: Buffer.from(iv).toString('base64'), data: Buffer.from(data).toString('base64') }))
  }
  await oldTab([{ ...row, status: 'failed' }, { ...other, status: 'confirmed' }])
  await follow(a)
  assert.deepEqual([find(a).status, find(a).tries.length], ['submitted', 1])
  assert.equal((await c.loadActivity('w', key)).find((entry) => entry.hash === row.hash).tries.length, 1)
  // Both add one: both stay. What is known about one (sent, no signed copy needed) comes along.
  b.changeActivity('w', row, (item) => ({ ...item, tries: [version('d', now + 2)] })); await b.activitySaved()
  a.changeActivity('w', row, (item) => ({ ...item, tries: item.tries.map(({ raw, ...entry }) => ({ ...entry, seen: true })) })); await a.activitySaved()
  await follow(b)
  for (const tab of [a, b]) assert.deepEqual(find(tab).tries.map((entry) => [entry.hash[2], entry.seen, entry.raw]), [['c', true, undefined], ['d', undefined, undefined]])
  // A result isn't undone by an older copy, and tabs that agree stop writing.
  a.changeActivity('w', row, (item) => ({ ...item, status: 'confirmed', landed: item.tries[0].hash })); await a.activitySaved()
  b.changeActivity('w', other, (item) => ({ ...item, value: '1' })); await b.activitySaved()
  assert.equal(find(b).status, 'confirmed')
  await follow(a)
  const settled = writes
  await follow(b); await follow(a)
  assert.equal(writes, settled)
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
  for (const broken of ['{', 'null', '[]', '7', JSON.stringify({ ...saved(), version: 3 }), JSON.stringify({ ...saved(), id: 'x' }),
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

test('gateway: a provider that turns Still away or is busy is replaced by the next one, with the same request', async () => {
  let answer
  let seen = []
  const local = createGateway({}, async (url, init) => { seen.push([String(url), init.method, init.body]); return answer(new URL(url), init) })
  const server = createServer((request, response) => { void local(request, response, () => response.writeHead(404).end()) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const ask = async (path, body, type = 'application/json') => {
    seen = []
    const reply = await fetch(`http://127.0.0.1:${server.address().port}/api/rpc/${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': type }, body })
    return { status: reply.status, text: await reply.text(), hosts: seen.map(([url]) => new URL(url).host) }
  }
  const rpc = (method, params = []) => JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  const no = (status) => new Response('{"message":"no"}', { status })
  try {
    // Algorand: over the daily quota (403). The backup gets the whole path and query.
    const algo = '/v2/accounts/EP2D7TV7IAFANZHK3B6QLKB53N5UTD7RARVXZTWCPCRQQBKYVGM2XIMT2Q?exclude=all'
    answer = (url) => url.host === 'algorand.drpc.org' ? no(403) : Response.json({ amount: 400_000 })
    let got = await ask('algorand-main' + algo)
    assert.deepEqual([got.status, JSON.parse(got.text).amount, got.hosts], [200, 400_000, ['algorand.drpc.org', 'mainnet-api.4160.nodely.dev']])
    assert.equal(seen[1][0], 'https://mainnet-api.4160.nodely.dev' + algo)
    // An answer about the address itself stays one, no second provider is asked.
    answer = () => no(404)
    got = await ask('algorand-main' + algo)
    assert.deepEqual([got.status, got.hosts.length], [404, 1])

    // JSON-RPC: paid only (400 or 403) moves on at once, busy (429) tries the backups before asking again.
    answer = (url) => url.host === 'rpc.etcmc.xyz' ? no(400) : Response.json({ jsonrpc: '2.0', id: 1, result: '0x1' })
    got = await ask('ethereumclassic-main', rpc('eth_getBalance', ['0x' + '11'.repeat(20), 'latest']))
    assert.deepEqual([got.status, got.hosts], [200, ['rpc.etcmc.xyz', 'etc.etcdesktop.com']])
    assert.equal(seen[0][2], seen[1][2])
    let busy = 0
    answer = (url) => url.host === 'evm.cronos.org' && busy++ ? Response.json({ jsonrpc: '2.0', id: 1, result: '0x2' }) : no(429)
    got = await ask('cronos-main', rpc('eth_getBalance', ['0x' + '11'.repeat(20), 'latest']))
    assert.deepEqual([got.status, got.hosts], [200, ['evm.cronos.org', 'cronos-evm-rpc.publicnode.com', 'cronos.drpc.org', 'evm.cronos.org']])
    answer = () => no(429)
    assert.equal((await ask('cronos-main', rpc('eth_chainId'))).status, 429)

    // Bitcoin: the backup speaks the same API.
    const btc = `/address/${source.addresses.bitcoin}`
    answer = (url) => url.host === 'mempool.space' ? no(429) : Response.json({ chain_stats: {}, mempool_stats: {} })
    got = await ask('bitcoin-main' + btc)
    assert.equal(got.status, 200)
    assert.equal(seen[1][0], 'https://blockstream.info/api' + btc)

    // Bitcoin Cash: Bitcore away, Haskoin's answers come in the same shape. Coins that carry a token are left out.
    const bch = source.addresses.bitcoincash.replace('bitcoincash:', '')
    const id = 'ab'.repeat(32)
    answer = (url) => {
      if (url.host === 'api.bitcore.io') return no(403)
      assert.equal(url.host, 'api.haskoin.com')
      if (url.pathname === `/bch/address/bitcoincash:${bch}/balance`) return Response.json({ confirmed: 900, unconfirmed: -100 })
      if (url.pathname === `/bch/address/bitcoincash:${bch}/unspent`) return Response.json([
        { txid: id, index: 0, value: 700, block: { height: 5, position: 1 }, token: null }, { txid: id, index: 1, value: 100, block: { mempool: 1 }, token: null }, { txid: id, index: 2, value: 100, block: { height: 5 }, token: { category: 'cd' } },
      ])
      if (url.pathname === '/bch/block/height/0') return Response.json([{ hash: '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f' }])
      if (url.pathname === `/bch/transaction/${id}`) return Response.json({ block: { height: 5 }, deleted: false })
      if (url.pathname === '/bch/transactions') return Response.json({ txid: id })
      assert.fail(url.pathname)
    }
    got = await ask(`bitcoincash-main/address/${bch}`)
    assert.deepEqual(got.hosts, ['api.bitcore.io', 'api.haskoin.com'])
    assert.deepEqual(JSON.parse(got.text), { chain_stats: { funded_txo_sum: 900, spent_txo_sum: 0 }, mempool_stats: { funded_txo_sum: 0, spent_txo_sum: 100 } })
    assert.deepEqual(JSON.parse((await ask(`bitcoincash-main/address/${bch}/utxo`)).text).map((coin) => [coin.vout, coin.value, coin.status.confirmed]), [[0, 700, true], [1, 100, false]])
    assert.match((await ask('bitcoincash-main/block-height/0')).text, /^000000000019d668/)
    assert.deepEqual(JSON.parse((await ask(`bitcoincash-main/tx/${id}/status`)).text), { confirmed: true })
    assert.equal((await ask('bitcoincash-main/tx', 'abcd', 'text/plain')).text, id)

    // Dogecoin: Blockchair steps in, and only counts when it answers for this address.
    const doge = source.addresses.dogecoin
    answer = (url) => url.host === 'api.bitcore.io' ? no(503) : Response.json({ data: { [doge]: { address: { balance: 1234 }, utxo: [{ transaction_hash: id, index: 3, value: 1234, block_id: 9 }] } } })
    got = await ask(`dogecoin-main/address/${doge}`)
    assert.deepEqual(got.hosts, ['api.bitcore.io', 'api.bitcore.io', 'api.blockchair.com'])
    assert.equal(JSON.parse(got.text).chain_stats.funded_txo_sum, 1234)
    assert.equal(JSON.parse((await ask(`dogecoin-main/address/${doge}/utxo`)).text)[0].vout, 3)
    answer = (url) => url.host === 'api.bitcore.io' ? no(403) : Response.json({ data: null })
    assert.equal((await ask(`dogecoin-main/address/${doge}`)).status, 502)

    // Zcash has one provider: a hiccup gets a second try, a refusal doesn't.
    const zec = source.addresses.zcash
    let tries = 0
    answer = () => tries++ ? Response.json({ data: { [zec]: { address: { balance: 55 } } } }) : no(503)
    got = await ask(`zcash-main/address/${zec}`)
    assert.deepEqual([got.status, JSON.parse(got.text).chain_stats.funded_txo_sum, got.hosts.length], [200, 55, 2])
    answer = () => no(430)
    got = await ask(`zcash-main/address/${zec}`)
    assert.deepEqual([got.status, got.hosts.length], [502, 1])

    // A 200 without an amount in it is no answer, never an empty wallet: the backup is asked.
    answer = (url) => url.host === 'api.bitcore.io' ? Response.json({ error: 'maintenance' }) : Response.json({ data: { [doge]: { address: { balance: 77 }, utxo: [{ transaction_hash: id, index: 1, value: 77, block_id: 9 }] } } })
    assert.equal(JSON.parse((await ask(`dogecoin-main/address/${doge}`)).text).chain_stats.funded_txo_sum, 77)
    assert.equal(JSON.parse((await ask(`dogecoin-main/address/${doge}/utxo`)).text).length, 1)
    for (const reply of [{ error: 'maintenance' }, { balanceSat: null, unconfirmedBalanceSat: 0 }]) {
      answer = () => Response.json(reply)
      assert.equal((await ask(`dash-main/address/${source.addresses.dash}`)).status, 502)
      assert.equal((await ask(`dash-main/address/${source.addresses.dash}/utxo`)).status, 502)
    }

    // A signed transaction: refused as bad stays refused, and one that may be out already goes nowhere else.
    answer = () => no(400)
    got = await ask('dogecoin-main/tx', 'abcd', 'text/plain')
    assert.deepEqual([got.status, got.hosts], [400, ['api.bitcore.io']])
    for (const [chain, host] of [['dogecoin', 'api.bitcore.io'], ['bitcoincash', 'api.bitcore.io'], ['dash', 'insight.dash.org'], ['zcash', 'api.blockchair.com']]) {
      for (const broken of [() => no(500), () => no(504), () => { throw new Error('cut off') }]) {
        answer = broken
        got = await ask(`${chain}-main/tx`, 'abcd', 'text/plain')
        assert.deepEqual([got.status, got.hosts], [502, [host]], chain)
      }
      // Turned away unread everywhere: the answer the wallet marks as failed.
      answer = () => no(429)
      got = await ask(`${chain}-main/tx`, 'abcd', 'text/plain')
      assert.equal(neverSent(got.status, got.text), true, chain)
    }
    answer = (url) => url.host === 'api.bitcore.io' ? no(429) : Response.json({ data: { transaction_hash: id } })
    assert.equal((await ask('dogecoin-main/tx', 'abcd', 'text/plain')).text, id)
    answer = () => no(403)
    got = await ask('bitcoin-main/tx', 'abcd', 'text/plain')
    assert.equal(neverSent(got.status, got.text), true)
    answer = (url) => url.host === 'mempool.space' ? no(503) : no(429)
    got = await ask('bitcoin-main/tx', 'abcd', 'text/plain')
    assert.equal(neverSent(got.status, got.text), false)

    // A provider that takes a send and says so late is waited for (the read limit is 3 seconds).
    answer = (_url, init) => new Promise((done, fail) => {
      const timer = setTimeout(() => done(Response.json({ txid: id })), 3_300)
      init.signal.addEventListener('abort', () => { clearTimeout(timer); fail(init.signal.reason) }, { once: true })
    })
    got = await ask('dogecoin-main/tx', 'abcd', 'text/plain')
    assert.deepEqual([got.status, got.text, got.hosts.length], [200, id, 1])

    // EVM and Solana: the first node may have taken it before going quiet, so the next one's no isn't passed on as final. "Already known" is a yes.
    for (const [path, method, message, status] of [
      ['cronos-main', 'eth_sendRawTransaction', 'nonce too low: next nonce 6, tx nonce 5', 502], ['cronos-main', 'eth_sendRawTransaction', 'already known', 200],
      ['cronos-main', 'eth_call', 'execution reverted', 200], ['solana-main', 'sendTransaction', 'Blockhash not found', 502],
    ]) {
      let calls = 0
      answer = () => { if (!calls++) throw new Error('stalled'); return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message } }) }
      got = await ask(path, rpc(method, ['0xabcd']))
      assert.deepEqual([got.status, got.hosts.length], [status, 2], message)
    }
    // The same after any answer that isn't a turn-away. After a 429 or 403 nobody else had it, so the next node's no counts.
    for (const [first, status] of [[408, 502], [499, 502], [400, 502], [503, 502], [429, 200], [403, 200]]) {
      let calls = 0
      answer = () => calls++ ? Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'nonce too low' } }) : no(first)
      assert.equal((await ask('cronos-main', rpc('eth_sendRawTransaction', ['0xabcd']))).status, status, String(first))
    }
    // Without a lost try the node's own no still gets through.
    answer = () => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'nonce too low' } })
    assert.equal((await ask('cronos-main', rpc('eth_sendRawTransaction', ['0xabcd']))).status, 200)
  } finally { server.close() }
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
  // It stays on that one address.
  assert.equal(opened.addresses.bitcoinAccount, '')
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

/** Storage like a browser's: the saved keys are its own properties, so Object.keys works too. */
function browserStorage(saved = {}) {
  return Object.assign(Object.create({
    getItem(key) { return Object.hasOwn(this, key) ? this[key] : null },
    setItem(key, value) { this[key] = String(value) },
    removeItem(key) { delete this[key] },
  }), saved)
}

/** Stands in for the key worker: the same Argon2id, but a password already worked out isn't worked out again. These tests unlock a lot. */
function rememberKeys() {
  const known = new Map()
  globalThis.Worker = class {
    async postMessage({ id, password, salt, m, t }) {
      const name = JSON.stringify([[...password], [...salt], m, t])
      const { argon2id } = await import('@noble/hashes/argon2.js')
      if (!known.has(name)) known.set(name, argon2id(password, salt, { m, t, p: 1, dkLen: 32 }))
      this.onmessage({ data: { id, key: new Uint8Array(known.get(name)) } })
    }
    terminate() {}
  }
}

const decoyStart = (change = {}) => {
  const preferences = { currency: 'eur', hide: false, hideAddresses: false, offline: false, environment: 'main', autoLock: 5, rpc: {}, protect: false, ...change }
  const { currency: _currency, environment: _environment, ...sealed } = preferences
  return { preferences, settings: { ...sealed, tor: false, slippage: 0, debug: false, debugToken: '' }, torKey: 'still.tor.v1' }
}

test('decoy: a second password opens a wallet of its own, and nothing done with it touches the first vault', async (context) => {
  globalThis.localStorage = browserStorage()
  rememberKeys()
  context.after(() => { delete globalThis.Worker })
  globalThis.isSecureContext = true
  const vault = await import('../src/vault.ts')
  const storage = await import('../src/storage.ts')
  const { settingsOf } = await import('../src/scope.ts')
  settingsOf()
  const [real, fake, third] = ['Real-pass-1!', 'Decoy-pass-1!', 'Third-pass-1!']
  const session = await vault.createVault(newPhrase(), real)
  storage.savePreferences(decoyStart().preferences)
  storage.saveWalletName(session.id, 'Savings')
  storage.saveAccounts(session.vault, { count: 3, order: [0, 1, 2], active: 2 })
  const first = localStorage.getItem('still.vault.v1')
  const names = Object.keys(localStorage).filter((key) => key !== 'still.walletNames.v1')
  const kept = Object.fromEntries(names.map((key) => [key, localStorage[key]]))
  // While there's a decoy the first vault carries another label, so tabs from before decoys ask for a reload instead of judging passwords. The rest is the same.
  const untouched = () => { for (const key of names) assert.equal(key === 'still.vault.v1' ? localStorage[key].replace('"version":2', '"version":1') : localStorage[key], kept[key], key) }

  await assert.rejects(vault.createDecoy(session, 'Wrong-pass-1!', fake, decoyStart()), /^Error: Incorrect password$/)
  await assert.rejects(vault.createDecoy(session, real, real, decoyStart()), /different from your current/)
  await assert.rejects(vault.createDecoy(session, real, 'short', decoyStart()), /requirements/)
  assert.equal(localStorage.getItem('still.vaults.v1'), null)
  assert.equal(await vault.hasDecoy(session), false)

  const phrase = await vault.createDecoy(session, real, fake, decoyStart())
  assert.equal(phrase.split(' ').length, 12)
  assert.equal(await vault.hasDecoy(session), true)
  untouched()
  assert.equal(JSON.parse(localStorage.getItem('still.vault.v1')).version, 2)
  // Its words and the first wallet's words are nowhere in plain storage.
  const all = JSON.stringify(localStorage)
  assert.ok(!all.includes(phrase) && !all.includes(session.mnemonic))
  await assert.rejects(vault.createDecoy(session, real, third, decoyStart()), /saved wallet changed/)

  const decoy = await vault.unlockVault(fake)
  assert.equal(decoy.mnemonic, phrase)
  assert.notEqual(decoy.vault, session.vault)
  assert.notEqual(decoy.addresses.ethereum, session.addresses.ethereum)
  assert.equal(decoy.slot, 0)
  const opened = await vault.unlockVault(real)
  assert.equal(opened.vault, session.vault)
  assert.equal(opened.root, session.root)
  assert.equal(opened.slot, 2)
  await assert.rejects(vault.unlockVault('Nobody-pass-1!'), /^Error: Incorrect password$/)

  // Both vaults share the salt and the settings of the slow part, so any password takes one run of it.
  const [a, b] = [JSON.parse(first), JSON.parse(localStorage.getItem('still.vaults.v1'))[0]]
  assert.equal(a.salt, b.salt)
  assert.deepEqual(a.kdf, b.kdf)
  assert.notEqual(a.iv, b.iv)

  // The decoy knows of no other wallet, name or decoy.
  assert.equal(await vault.hasDecoy(decoy), false)
  assert.equal(storage.mayHaveDecoy(decoy.vault), false)
  assert.equal(storage.mayHaveDecoy(session.vault), true)
  assert.equal(storage.walletName(decoy.id), 'Wallet 1')
  assert.deepEqual(storage.walletIds(decoy.vault).map((entry) => entry.account), [0])
  storage.saveAccounts(decoy.vault, { count: 2, order: [1, 0], active: 1 })
  assert.deepEqual(storage.walletIds(session.vault).map((entry) => entry.account), [0, 1, 2])
  assert.equal((await vault.unlockVault(fake)).slot, 1)
  untouched()

  // Settings changed in the decoy stay in the decoy.
  assert.equal(settingsOf(decoy.vault), true)
  assert.equal(storage.readPreferences().currency, 'eur')
  storage.savePreferences({ ...storage.readPreferences(), currency: 'usd', hide: true })
  assert.equal(settingsOf(), true)
  assert.deepEqual([storage.readPreferences().currency, storage.readPreferences().hide], ['eur', false])
  untouched()

  // A wallet with its own phrase, added in the decoy.
  const extra = newPhrase()
  await vault.addOwnPhrase(decoy, extra, 100)
  assert.equal((await vault.walletSource(decoy, 100)).mnemonic, extra)
  untouched()

  // Showing words or deleting takes the open wallet's own password. The other one is simply wrong.
  await vault.checkPassword(decoy.vault, fake)
  await vault.checkPassword(session.vault, real)
  await assert.rejects(vault.checkPassword(decoy.vault, real), /^Error: Incorrect password$/)
  await assert.rejects(vault.checkPassword(session.vault, fake), /^Error: Incorrect password$/)
  await assert.rejects(vault.deleteWallet(decoy, real), /^Error: Incorrect password$/)
  untouched()

  // A handed over session (side panel) works for both, and only with the phrase of that vault.
  assert.equal((await vault.resumeSession(decoy.vault, decoy.root, 0)).vault, decoy.vault)
  assert.equal((await vault.resumeSession(session.vault, session.root, 0)).vault, session.vault)
  await assert.rejects(vault.resumeSession(session.vault, decoy.root, 0))
  await assert.rejects(vault.resumeSession(decoy.vault, session.root, 0))

  // Passwords: the first wallet can't take the decoy's, the decoy's can be changed from the first wallet and from the decoy.
  await assert.rejects(vault.changePassword(session.vault, real, fake), /That is your decoy password/)
  untouched()
  await vault.changeDecoyPassword(session, real, third)
  await assert.rejects(vault.unlockVault(fake), /^Error: Incorrect password$/)
  assert.equal((await vault.unlockVault(third)).vault, decoy.vault)
  await vault.changePassword(decoy.vault, third, fake)
  assert.equal((await vault.unlockVault(fake)).vault, decoy.vault)
  untouched()

  // The decoy takes the first wallet's password without a word (it can't know), and the first wallet still wins. It never gets locked out.
  await vault.changePassword(decoy.vault, fake, real)
  assert.equal((await vault.unlockVault(real)).vault, session.vault)
  await vault.changeDecoyPassword(session, real, fake)
  assert.equal((await vault.unlockVault(fake)).vault, decoy.vault)

  // Forgot password: each phrase resets its own wallet.
  await vault.checkRecoveryPhrase(phrase)
  assert.equal((await vault.resetPassword(phrase, third)).vault, decoy.vault)
  assert.equal((await vault.unlockVault(third)).vault, decoy.vault)
  untouched()
  assert.equal((await vault.resetPassword(session.root, 'New-real-1!')).vault, session.vault)
  assert.equal((await vault.unlockVault('New-real-1!')).root, session.root)
  assert.equal((await vault.unlockVault(third)).vault, decoy.vault)
  await assert.rejects(vault.checkRecoveryPhrase(newPhrase()))

  // Removed from the first wallet: nothing with its ID stays behind.
  await vault.removeDecoy(session, 'New-real-1!')
  assert.equal(await vault.hasDecoy(session), false)
  assert.ok(!JSON.stringify(localStorage).includes(decoy.vault))
  assert.equal(localStorage.getItem('still.vaults.v1'), null)
  assert.equal(localStorage.getItem('still.decoy.v1'), null)
  assert.equal(JSON.parse(localStorage.getItem('still.vault.v1')).version, 1)
  await assert.rejects(vault.unlockVault(third), /^Error: Incorrect password$/)
  assert.equal((await vault.unlockVault('New-real-1!')).root, session.root)
  assert.equal(storage.walletName(session.id), 'Savings')
})

test('decoy: deleting it, five wrong passwords, damaged data and full storage never cost the first wallet', async (context) => {
  globalThis.localStorage = browserStorage()
  rememberKeys()
  context.after(() => { delete globalThis.Worker })
  globalThis.isSecureContext = true
  const vault = await import('../src/vault.ts')
  const storage = await import('../src/storage.ts')
  const { isEmptied, setEmptied, settingsOf } = await import('../src/scope.ts')
  settingsOf()
  setEmptied(false)
  const [real, fake] = ['Real-pass-1!', 'Decoy-pass-1!']
  const session = await vault.createVault(newPhrase(), real)
  storage.savePreferences(decoyStart().preferences)
  const first = localStorage.getItem('still.vault.v1')
  const phrase = await vault.createDecoy(session, real, fake, decoyStart())
  const both = { ...localStorage }

  // Delete wallet in the decoy: the decoy goes, the app shows no wallet for this visit, the first vault stays as it was.
  const decoy = await vault.unlockVault(fake)
  await vault.createDecoy(decoy, fake, 'Nested-pass-1!', decoyStart())
  assert.equal((await vault.unlockVault('Nested-pass-1!')).slot, 0)
  await vault.deleteWallet(decoy, fake)
  assert.equal(localStorage.getItem('still.vault.v1'), first)
  assert.equal(localStorage.getItem('still.vaults.v1'), null)
  assert.ok(!JSON.stringify({ ...localStorage, 'still.decoy.v1': '' }).includes(decoy.vault))
  assert.equal(storage.walletSaved(), false)
  // A wallet made right after goes next to the first one, not over it.
  const fresh = await vault.createVault(newPhrase(), 'Fresh-pass-1!')
  assert.equal(isEmptied(), false)
  assert.equal(localStorage.getItem('still.vault.v1').replace('"version":2', '"version":1'), first)
  assert.equal((await vault.unlockVault('Fresh-pass-1!')).vault, fresh.vault)
  assert.equal((await vault.unlockVault(real)).root, session.root)
  assert.equal(await vault.hasDecoy(session), false)

  // Account protection on in the decoy only: five wrong tries take the decoy.
  const protectedDecoy = () => {
    globalThis.localStorage = browserStorage(both)
    storage.savePreferences(decoyStart().preferences)
    settingsOf(decoy.vault)
    storage.savePreferences({ ...storage.readPreferences(), protect: true })
    settingsOf()
  }
  protectedDecoy()
  assert.deepEqual(storage.protectedVaults(), [decoy.vault])
  assert.equal(storage.lockProtected(), true)
  await vault.eraseLocked(session.vault)
  assert.equal(localStorage.getItem('still.vault.v1'), first)
  assert.equal(localStorage.getItem('still.vaults.v1'), null)
  assert.equal(storage.walletSaved(), false)
  setEmptied(false)
  assert.equal((await vault.unlockVault(real)).root, session.root)

  // Off everywhere: nothing is erased.
  globalThis.localStorage = browserStorage(both)
  assert.equal(storage.lockProtected(), false)
  await vault.eraseLocked(session.vault)
  assert.deepEqual({ ...localStorage }, both)

  // On in the first wallet: everything goes, as before. 
  storage.savePreferences(decoyStart({ protect: true }).preferences)
  assert.equal(storage.readPreferences().protect, true)
  assert.equal(storage.protectedVaults(), 'all')
  await vault.eraseLocked(session.vault)
  assert.equal(Object.keys(localStorage).length, 0)

  // Deleting the first wallet takes the decoy with it.
  globalThis.localStorage = browserStorage(both)
  await vault.deleteWallet(session, real)
  assert.equal(Object.keys(localStorage).length, 0)

  // Two tabs make a decoy at once: one of them gets it, and it can be removed.
  globalThis.localStorage = browserStorage(both)
  await vault.removeDecoy(session, real)
  assert.equal(localStorage.getItem('still.vault.v1'), first)
  const both2 = await Promise.allSettled([fake, 'Other-pass-1!'].map((password) => vault.createDecoy(session, real, password, decoyStart())))
  assert.deepEqual(both2.map((entry) => entry.status).sort(), ['fulfilled', 'rejected'])
  assert.equal(JSON.parse(localStorage.getItem('still.vaults.v1')).length, 1)
  await vault.removeDecoy(session, real)
  assert.equal(localStorage.getItem('still.vault.v1'), first)
  assert.equal(localStorage.getItem('still.vaults.v1'), null)

  // The first vault has another salt (an old tab saved it): the next unlock evens it out, same password, still one slow run for both.
  globalThis.localStorage = browserStorage(both)
  const spares = localStorage.getItem('still.vaults.v1')
  localStorage.removeItem('still.vaults.v1')
  await vault.changePassword(session.vault, real, 'Moved-real-1!')
  localStorage.setItem('still.vaults.v1', spares)
  assert.notEqual(JSON.parse(localStorage.getItem('still.vault.v1')).salt, JSON.parse(spares)[0].salt)
  assert.equal((await vault.unlockVault(fake)).mnemonic, phrase)
  assert.equal((await vault.unlockVault('Moved-real-1!')).root, session.root)
  for (let wait = 0; wait < 100 && JSON.parse(localStorage.getItem('still.vault.v1')).salt !== JSON.parse(spares)[0].salt; wait++) await new Promise((done) => setTimeout(done, 50))
  assert.equal(JSON.parse(localStorage.getItem('still.vault.v1')).salt, JSON.parse(spares)[0].salt)
  assert.equal(JSON.parse(localStorage.getItem('still.vault.v1')).version, 2)
  assert.equal((await vault.unlockVault('Moved-real-1!')).root, session.root)
  assert.equal(localStorage.getItem('still.vaults.v1'), spares)

  // Account protection switched in the first wallet is switched in the decoy too, in its sealed copy as well.
  globalThis.localStorage = browserStorage(both)
  storage.savePreferences({ ...storage.readPreferences(), protect: true })
  await vault.matchProtection(session)
  settingsOf(decoy.vault)
  assert.deepEqual([storage.readPreferences().protect, storage.readPreferences().currency], [true, 'eur'])
  storage.forgetWalletData()
  const copied = await storage.openGuard(decoy.vault, decoy.activityKey, decoyStart().settings, true, true)
  assert.deepEqual([copied.protect, copied.autoLock], [true, 5])
  storage.savePreferences({ ...storage.readPreferences(), protect: false })
  settingsOf()
  assert.equal(storage.lockProtected(), true)

  // Damaged decoy data: the first wallet opens, and no try counts as a wrong password.
  for (const damaged of ['nonsense', '{}', '[null]', '[{"version":1}]', '["x"]', '']) {
    globalThis.localStorage = browserStorage({ ...both, 'still.vaults.v1': damaged })
    assert.equal((await vault.unlockVault(real)).root, session.root, damaged)
    await assert.rejects(vault.unlockVault(fake), (problem) => problem.message !== 'Incorrect password', damaged)
  }
  // Damaged first vault: the decoy still opens, a wrong password isn't called one.
  globalThis.localStorage = browserStorage({ ...both, 'still.vault.v1': 'nonsense' })
  await assert.rejects(vault.unlockVault('Nobody-pass-1!'), (problem) => problem.message !== 'Incorrect password')

  // Storage that fills up at any write while the decoy is made: no decoy, no leftovers, first wallet as it was.
  globalThis.localStorage = browserStorage(both)
  await vault.removeDecoy(session, real)
  const before = { ...localStorage }
  for (let writes = 0; ; writes++) {
    globalThis.localStorage = browserStorage(before)
    let left = writes
    Object.getPrototypeOf(localStorage).setItem = function (key, value) { if (!left--) throw new Error('QuotaExceededError'); this[key] = String(value) }
    const made = await vault.createDecoy(session, real, fake, decoyStart()).then(() => true, (problem) => { assert.match(problem.message, /could not save the new wallet/); return false })
    if (made) { assert.ok(writes >= 3); break }
    assert.ok(writes < 20)
    assert.deepEqual({ ...localStorage }, before)
  }

  // The settings a decoy starts with open with its key, so its first unlock doesn't say they were changed.
  globalThis.localStorage = browserStorage(both)
  const reopened = await vault.unlockVault(fake)
  assert.equal(reopened.mnemonic, phrase)
  assert.equal(await vault.settingsMarker(reopened.vault, reopened.root), 'sealed')
  const guard = await storage.openGuard(reopened.vault, reopened.activityKey, decoyStart().settings, true, false)
  assert.equal(guard.settings?.autoLock ?? guard.autoLock, 5)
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

test('watched wallets: a pasted address is matched to its network, and secrets are never taken for one', async () => {
  const { readAddress } = await import('../src/readAddress.ts')
  const { watchHolds, watchName } = await import('../src/watch.ts')
  const { addressFor } = await import('../src/networks.ts')
  // Every network's own address is recognized, on that network. Monero is told apart and refused.
  for (const network of Object.values(networks)) {
    const read = await readAddress(` ${addressFor(network, source.addresses)}\n`)
    if (network.chain === 'monero') assert.deepEqual(read, { matches: [], keyLike: false, refused: 'monero' })
    else assert.ok(read.matches.some((entry) => watchHolds(entry, network)), network.id)
  }
  const only = async (text) => { const { matches, refused } = await readAddress(text); assert.equal(refused, undefined, text); assert.equal(matches.length, 1, text); return matches[0] }
  assert.deepEqual(await only('0xd8da6bf26964af9d7eed9e03e53415d37aa96045'), { network: 'ethereum-main', address: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045' })
  assert.equal((await only('1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa')).network, 'bitcoin-main')
  assert.equal((await only('bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr')).network, 'bitcoin-main')
  assert.equal((await only('qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a')).address, 'bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a')
  assert.equal((await only('EQCD39VS5jcptHL8vMjEXrzGaRcCVYto7HUn4bpAOg8xqB2N')).address, (await only('0:83dfd552e63729b472fcbcc8c45ebcc6691702558b68ec7527e1ba403a0f31a8')).address)
  // Typos, sentences, links and the zero address are nothing.
  for (const text of ['', '0x123', '0xD8dA6BF26964aF9D7eEd9e03E53415D37aA96045', '0x' + '0'.repeat(40), 'https://stillwallet.net', 'bc1qt3tm4p8nqtv3vaw7va557ddazaxj58zprd3jff']) assert.deepEqual((await readAddress(text)).matches, [], text)
  // Secrets, in the shapes wallets show them.
  const words = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
  for (const text of [words, words.replaceAll(' ', '\n'), words.split(' ').map((word, index) => `${index + 1}. ${word}`).join(' '), newPhrase()]) assert.equal((await readAddress(text)).refused, 'phrase', text)
  for (const text of ['KwDiBf89QgGbjEhKnhXJuH7LrciVrZi3qYjgd9M7rFU73sVHnoWn', '5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ', 'sn3nxiW7v8KXzPzAqzyHXbSSKNuN9', '[' + Array(64).fill(7).join(',') + ']', '1'.repeat(88)]) assert.equal((await readAddress(text)).refused, 'key', text)
  assert.equal((await readAddress('xpub6DUYn4moKgHkK2d7bXX3mHTPb6XQwRVFRMdZ6ZwLS5u3nonGVpJiFeZiQkHutwdFqxKP75jex8gvVm7ed4euYeDtMnoiF1Cz1z4CeBJYWin')).refused, 'xpub')
  assert.equal((await readAddress('zs1z7rejlpsa98s2rrrfkwmaxu53e4ue0ulcrw0h4x5g8jl04tak0d3mm47vdtahatqrlkngh9sly')).refused, 'shielded')
  // 64 hex characters can be an address or an Ethereum private key: flagged, so the user has to say which network first.
  assert.equal((await readAddress('0x' + 'ab'.repeat(32))).keyLike, true)
  assert.equal((await readAddress('ab'.repeat(32))).keyLike, true)
  assert.equal(watchName('bitcoin-main', [{ id: '1', name: 'Bitcoin', network: 'bitcoin-main', address: 'x' }]), 'Bitcoin 2')
})

test('watched wallets: saved sealed, read without any key, and out of reach of everything that signs', async () => {
  const store = new Map()
  globalThis.localStorage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, String(value)), removeItem: (key) => store.delete(key) }
  const { loadWatched, saveWatched } = await import('../src/storage.ts')
  const entry = { id: 'a', name: 'Cold', network: 'ethereum-main', address: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045' }
  await saveWatched('v', source.activityKey, [entry, { ...entry, id: 'b', address: '0x12' }, { ...entry, id: 'c', network: 'monero-main' }])
  assert.ok(![...store.values()].some((value) => /d8dA6BF|Cold/i.test(value)))
  // Entries that aren't an address of their network are dropped, another wallet's key opens nothing.
  assert.deepEqual(await loadWatched('v', source.activityKey), [entry])
  assert.deepEqual(await loadWatched('other', source.activityKey), [])
  await assert.rejects(loadWatched('v', (await accountSession({ vault: 'v', root: newPhrase() }, 0)).activityKey))

  // Balances: only the watched address is asked for. One network is down, one coin and one token are there.
  const { watchedBalance, watchedNetworks } = await import('../src/watchBalances.ts')
  const { setUserTokens } = await import('../src/tokens.ts')
  const usdc = tokens.find((token) => token.id === 'ethereum-main:USDC')
  setUserTokens([{ network: 'ethereum-main', contract: '0x' + '77'.repeat(20), symbol: 'MINE', name: 'Mine', decimals: 18, user: 'custom', verified: true }])
  const { fetch: before, location: place } = globalThis
  globalThis.location = { origin: 'https://still.test', protocol: 'https:', href: 'https://still.test/' }
  const bodies = []
  const word = (value) => value.toString(16).padStart(64, '0')
  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input?.url ?? input), 'https://still.test').pathname
    const network = networks[path.split('/')[3]]
    if (path.startsWith('/api/tokens/')) return Response.json([])
    if (!network || network.id === 'base-main' || network.chain === 'hypercore') return Response.json({}, { status: 503 })
    const body = String(init?.body ?? await input.text())
    bodies.push(body)
    const answer = ({ id, method, params }) => {
      if (method === 'eth_chainId') return { jsonrpc: '2.0', id, result: toHex(network.chainId) }
      if (method === 'eth_getBalance') return { jsonrpc: '2.0', id, result: network.id === 'ethereum-main' ? toHex(2n * 10n ** 18n) : '0x0' }
      // aggregate3: one (true, amount) per call.
      const { args } = decodeFunctionData({ abi: aggregate, data: params[0].data })
      return { jsonrpc: '2.0', id, result: encodeFunctionResult({ abi: aggregate, result: args[0].map(([target]) => [true, `0x${word(target.toLowerCase() === usdc.contract.toLowerCase() ? 5_000_000n : 0n)}`]) }) }
    }
    const calls = JSON.parse(body)
    return Response.json(Array.isArray(calls) ? calls.map(answer) : answer(calls))
  }
  const aggregate = [{ type: 'function', name: 'aggregate3', stateMutability: 'payable',
    inputs: [{ name: 'calls', type: 'tuple[]', components: [{ type: 'address' }, { type: 'bool' }, { type: 'bytes' }] }],
    outputs: [{ type: 'tuple[]', components: [{ type: 'bool' }, { type: 'bytes' }] }] }]
  try {
    const result = await watchedBalance(entry, {}, 'usd', new AbortController().signal)
    assert.deepEqual(result.holdings.map(({ id, amount }) => [id, amount]), [['ethereum-main', 2n * 10n ** 18n], ['ethereum-main:USDC', 5_000_000n]])
    assert.deepEqual(result.failed.sort(), ['base-main', 'hypercore-main'])
    assert.equal(result.unavailable, false)
    assert.ok(bodies.every((body) => !body.toLowerCase().includes(source.addresses.ethereum.slice(2).toLowerCase()) && !body.includes('77'.repeat(20))))
    assert.deepEqual(watchedNetworks({ network: 'bitcoin-main', address: '' }).map((network) => network.id), ['bitcoin-main'])
  } finally { globalThis.fetch = before; globalThis.location = place; setUserTokens([]) }

  // A watched wallet is never the open one. These files don't even load the code that holds keys, signs or sends.
  for (const file of ['watch.ts', 'readAddress.ts', 'watchBalances.ts', 'useWatched.ts', 'components/Watched.tsx']) {
    const code = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
    for (const [line] of code.matchAll(/^import (?!type ).*$|import\('.*?'\)/gm)) assert.doesNotMatch(line, /vault|derive|dapps|walletconnect|\/hw\/|swap|useWallet|Transfer|ledgerTransfers|quote|sign/i, file)
  }
})

test('permissions: the history is read by the server, every permission once, and nothing about who asks', async () => {
  const { readGiven, givenPermissions } = await import('../server/permissions.ts')
  const me = source.addresses.ethereum.toLowerCase()
  const topic = (address) => '0x' + address.toLowerCase().replace(/^0x/, '').padStart(64, '0')
  const pad = (value) => '0x' + value.toString(16).padStart(64, '0')
  const [token, app, other, permit2] = ['0x' + 'aa'.repeat(20), '0x' + 'bb'.repeat(20), '0x' + 'cc'.repeat(20), '0x000000000022d473030f116ddee9f6b43ac78ba3']
  const approval = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925'
  const all = '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31'
  const limit = keccak256(toHex('Approval(address,address,address,uint160,uint48)'))
  const hash = '0x' + '12'.repeat(32)
  const log = (address, topics, data = '0x') => ({ address, topics, data, transactionHash: hash })
  const logs = [
    log(token, [approval, topic(me), topic(app)], pad(5n)),
    log(token, [approval, topic(me), topic(other)], pad(7n)),
    // Taken back later (the app reads from the chain what stands), and another wallet's.
    log(token, [approval, topic(me), topic(other)], pad(0n)),
    log(token, [approval, topic(other), topic(app)], pad(9n)),
    log(app, [approval, topic(me), topic(other), pad(42n)]),
    log(app, [approval, topic(me), topic(other), pad(43n)]),
    log(app, [approval, topic(me), pad(0n), pad(43n)]),
    log(app, [all, topic(me), topic(other)], pad(1n)),
    log(permit2, [limit, topic(me), topic(token), topic(app)], pad(8n) + pad(9n).slice(2)),
    // Any contract can log what Permit2 logs.
    log(other, [limit, topic(me), topic(token), topic(other)], pad(8n) + pad(9n).slice(2)),
    log('nonsense', [approval, topic(me), topic(app)], pad(5n)),
    log(token, [approval, topic(me)], pad(5n)),
  ]
  const expected = [
    { kind: 'token', contract: token, spender: app, hash }, { kind: 'token', contract: token, spender: other, hash },
    { kind: 'item', contract: app, spender: other, id: '42', hash }, { kind: 'item', contract: app, spender: other, id: '43', hash },
    { kind: 'all', contract: app, spender: other, hash }, { kind: 'permit2', contract: token, spender: app, hash },
  ]
  assert.deepEqual(readGiven(logs, source.addresses.ethereum), expected)

  const seen = []
  let away = new Set()
  const local = createGateway({ STILL_TRUST_PROXY: '1' }, async (url, init) => {
    seen.push([String(url), init])
    if (String(url).includes('trongrid')) return Response.json({ data: [
      { type: 'Approval', from: 'TJRabPrwbZy45sbavfcjinPJC18kjpRTv8', to: 'TTJxU3P8rHycAyFY4kVtGNfmnMH4ezcuM9', value: '5', transaction_id: '34'.repeat(32), token_info: { address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t' } },
      { type: 'Transfer', from: 'TJRabPrwbZy45sbavfcjinPJC18kjpRTv8', to: 'TTJxU3P8rHycAyFY4kVtGNfmnMH4ezcuM9', value: '5', token_info: { address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t' } },
      { type: 'Approval', from: 'TJRabPrwbZy45sbavfcjinPJC18kjpRTv8', to: 'TXtEs6t2oUWQsNos7m68gbHdE9Q5n6x2oN', value: '0', token_info: { address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t' } },
      { type: 'Approval', from: 'TJRabPrwbZy45sbavfcjinPJC18kjpRTv8', to: 'TXtEs6t2oUWQsNos7m68gbHdE9Q5n6x2oN', value: '9', token_info: { address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t' } },
    ], meta: {} })
    return init.body ? Response.json({ jsonrpc: '2.0', id: 1, result: logs }) : Response.json({ message: 'No records found', result: null })
  })
  const server = createServer((request, response) => { void local(request, response, () => response.writeHead(404).end()) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const at = `http://127.0.0.1:${server.address().port}/api/permissions/`
    const read = (path) => fetch(at + path, { headers: { 'x-forwarded-for': 'client-1', 'user-agent': 'Someone', cookie: 'a=b' } })
    assert.deepEqual(await (await read(`sonic-main/${me}`)).json(), { complete: true, list: expected })
    // The history of the big networks can't be read without a key: said as it is, no provider is asked.
    assert.deepEqual(await (await read(`ethereum-main/${me}`)).json(), { complete: false, list: [] })
    assert.deepEqual(await (await read('tron-main/TJRabPrwbZy45sbavfcjinPJC18kjpRTv8')).json(), { complete: true, list: [
      { kind: 'token', contract: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', spender: 'TTJxU3P8rHycAyFY4kVtGNfmnMH4ezcuM9', hash: '34'.repeat(32) },
      { kind: 'token', contract: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', spender: 'TXtEs6t2oUWQsNos7m68gbHdE9Q5n6x2oN' } ] })
    // No explorer learns the address on the way.
    for (const id of ['ethereumclassic-main', 'flare-main']) assert.deepEqual(await (await read(`${id}/${me}`)).json(), { complete: false, list: [] })
    for (const path of ['bitcoin-main/' + me, 'sonic-main/nope', 'tron-main/' + me, 'constructor/' + me]) assert.equal((await read(path)).status, 404)
    assert.equal((await fetch(at + `sonic-main/${me}`, { method: 'POST' })).status, 405)
    assert.deepEqual(seen.map(([url]) => new URL(url).host).filter((host) => host !== 'api.trongrid.io').length, 1)
    assert.equal(seen.length, 2)
    for (const [, init] of seen) assert.deepEqual(Object.keys(init.headers).sort(), init.body ? ['Accept', 'Content-Type', 'User-Agent'] : ['Accept', 'User-Agent'])
  } finally { server.close() }
  // A provider that fails, or a history too long to read, is never passed off as everything.
  const failing = async () => new Response('', { status: 500 })
  assert.deepEqual(await givenPermissions('sonic-main', me, 'https://rpc.example', failing), { complete: false, list: [] })
  const endless = async () => Response.json({ jsonrpc: '2.0', id: 1, result: Array.from({ length: 2001 }, (_, index) => ({ ...logs[0], address: toHex(index + 1, { size: 20 }) })) })
  assert.equal((await givenPermissions('sonic-main', me, 'https://rpc.example', endless)).complete, false)
})

test('permissions: what still stands is read from the network, fakes are left out, and removing builds the right call', async (context) => {
  const { readPermissions, readScan, scanCalls, permissionId } = await import('../src/permissions.ts')
  const { takable } = await import('../src/takable.ts')
  const { spendersOn, appName } = await import('../src/spenders.ts')
  const { quoteRevoke, revokeCall } = await import('../src/rpc.ts')
  const { multicall3Abi, decodeAbiParameters, encodeAbiParameters, getAddress } = await import('viem')
  const me = source.addresses.ethereum
  const usdc = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
  const usdt = '0xdac17f958d2ee523a2206206994597c13d831ec7'
  const permit2 = '0x000000000022d473030f116ddee9f6b43ac78ba3'
  const router = '0x111111125421ca6dc452d289314280a0f8842a65'
  const [odd, fake, gift, bait, nfts, person, shop] = ['cd', 'fa', '61', 'ba', '4f', 'ab', '5c'].map((byte) => '0x' + byte.repeat(20))
  const max = 2n ** 256n - 1n
  const word = (value) => toHex(value, { size: 32 })
  const text = (value) => encodeAbiParameters([{ type: 'string' }], [value])
  const soon = BigInt(Math.floor(Date.now() / 1000) + 86_400)
  const mine = '0x' + '01'.repeat(32)
  const theirs = '0x' + '02'.repeat(32)
  let past = { complete: false, list: [] }
  const abi = parseAbi(['function allowance(address,address) view returns (uint256)', 'function isApprovedForAll(address,address) view returns (bool)', 'function getApproved(uint256) view returns (address)', 'function ownerOf(uint256) view returns (address)',
    'function balanceOf(address) view returns (uint256)', 'function symbol() view returns (string)', 'function name() view returns (string)', 'function decimals() view returns (uint8)'])
  const limits = parseAbi(['function allowance(address,address,address) view returns (uint160,uint48,uint48)'])
  const answer = (to, data) => {
    if (to === permit2) {
      const [, token, spender] = decodeFunctionData({ abi: limits, data }).args
      // One limit that ended yesterday, one that still runs.
      return token.toLowerCase() !== usdc ? undefined : spender.toLowerCase() === router ? `${word(9_000_000n)}${word(soon).slice(2)}${word(3n).slice(2)}` : `${word(9n)}${word(soon - 172_800n).slice(2)}${word(3n).slice(2)}`
    }
    const { functionName, args = [] } = decodeFunctionData({ abi, data })
    if (functionName === 'allowance') return to === usdc && [permit2, person].includes(args[1].toLowerCase()) ? word(max) : to === usdc && args[1].toLowerCase() === router ? word(1_500_000n) : [odd, fake, gift, bait].includes(to) ? word(4n) : word(0n)
    if (functionName === 'isApprovedForAll') return to === usdt ? undefined : word(to === nfts ? 1n : 0n)
    if (functionName === 'getApproved') return word(BigInt(shop))
    if (functionName === 'ownerOf') return args[0] === 7n ? word(BigInt(me)) : word(BigInt(person))
    if (functionName === 'balanceOf') return word(to === nfts ? 3n : to === fake ? 0n : 5_000_000n)
    if (functionName === 'decimals') return to === nfts ? undefined : word(6n)
    if (to === bait) return text('claim at bait.com')
    return text(functionName === 'symbol' ? 'ODD' : 'Odd things')
  }
  const scans = []
  const batches = []
  const bomb = '0x' + 'b0'.repeat(20)
  evmNode = (method, args) => {
    if (method === 'eth_getTransactionByHash') return { result: { from: args[0] === mine ? me : person } }
    if (method === 'eth_getCode') return { result: [person].includes(args[0].toLowerCase()) ? '0x' : '0x6080' }
    if (method !== 'eth_call') return undefined
    if (!args[0].to) {
      const [owner, limitsAt, contracts, spenders] = decodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'address[]' }, { type: 'address[]' }], '0x' + args[0].data.slice(-(args[0].data.length - 2 - scanLength)))
      scans.push(contracts.length * spenders.length)
      assert.equal(owner, me)
      assert.equal(limitsAt.toLowerCase(), permit2)
      const t = BigInt(contracts.findIndex((entry) => entry.toLowerCase() === usdc))
      const s = (address) => BigInt(spenders.findIndex((entry) => entry.toLowerCase() === address))
      return { result: encodeAbiParameters([{ type: 'uint256[]' }], [t < 0n ? [] : [t << 128n | s(permit2), max, t << 128n | s(router), 1_500_000n, 1n << 255n | t << 128n | s(router), 9_000_000n]]) }
    }
    if (args[0].data.startsWith('0x6352211e')) return { error: { code: 3, message: 'execution reverted', data: '0x' } }
    if (args[0].to.toLowerCase() !== '0xca11bde05977b3631167028862be2a173976ca11') return undefined
    const [calls] = decodeFunctionData({ abi: multicall3Abi, data: args[0].data }).args
    batches.push(calls.map(({ target }) => target.toLowerCase()))
    // One contract that burns the whole call down, whatever else is in it.
    if (calls.some(({ target }) => target.toLowerCase() === bomb)) return { error: { code: -32000, message: 'out of gas' } }
    return { result: encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: calls.map(({ target, callData }) => { const data = answer(target.toLowerCase(), callData); return { success: data !== undefined, returnData: data ?? '0x' } }) }) }
  }
  const scanLength = scanCalls(me, permit2, [usdc], [router])[0].data.length - 2 - 8 * 64
  const real = globalThis.fetch
  context.mock.method(globalThis, 'fetch', (url, init) => String(url).includes('/api/permissions/') ? Promise.resolve(Response.json(past)) : real(url, init))
  const read = (id, given = []) => readPermissions(networks[id], endpoint(id), source.addresses, given, signal)
  try {
    // No history here: known tokens against known apps, plus what was given inside Still.
    const found = await read('ethereum-main', [{ kind: 'token', contract: usdc, spender: person }, { kind: 'token', contract: odd, spender: shop }])
    assert.equal(found.complete, false)
    assert.ok(scans.length && scans.every((pairs) => pairs <= 1200))
    const rows = found.list.map((entry) => [entry.kind, entry.symbol, entry.name, entry.risk, entry.unlimited, takable(entry), entry.asset]).sort((a, b) => a[0] + a[2] < b[0] + b[2] ? -1 : 1)
    assert.deepEqual(rows, [
      ['permit2', 'USDC', '1inch router', 'known', false, 5_000_000n, 'ethereum-main:USDC'],
      ['token', 'USDC', '1inch router', 'known', false, 1_500_000n, 'ethereum-main:USDC'],
      ['token', 'USDC', 'Uniswap Permit2', 'known', true, 5_000_000n, 'ethereum-main:USDC'],
      ['token', 'USDC', undefined, 'personal', true, 5_000_000n, 'ethereum-main:USDC'],
      ['token', 'ODD', undefined, 'contract', false, 4n, undefined],
    ].sort((a, b) => a[0] + a[2] < b[0] + b[2] ? -1 : 1))

    // With the whole history nothing is guessed. A token Still doesn't know only counts when this wallet sent the transaction itself.
    scans.length = 0
    past = { complete: true, list: [
      { kind: 'token', contract: odd, spender: shop, hash: mine }, { kind: 'token', contract: fake, spender: shop, hash: theirs },
      { kind: 'all', contract: nfts, spender: shop, hash: mine }, { kind: 'item', contract: nfts, spender: person, id: '7', hash: mine }, { kind: 'item', contract: nfts, spender: person, id: '8', hash: mine },
      { kind: 'token', contract: 'nonsense', spender: shop }, { kind: 'odd', contract: odd, spender: shop },
    ] }
    const whole = await read('sonic-main')
    assert.equal(whole.complete, true)
    assert.equal(scans.length, 0)
    assert.deepEqual(whole.list.map((entry) => [entry.kind, entry.contract.toLowerCase(), entry.symbol, entry.spender.toLowerCase(), entry.item, takable(entry)]), [
      ['token', odd, 'ODD', shop, undefined, 4n], ['all', nfts, 'Odd things', shop, undefined, 3n], ['item', nfts, 'Odd things', shop, '7', 1n]])
    const node = evmNode
    // Put on chain by someone else (a signed permit): counts for something this wallet holds, unless the name is bait.
    past = { complete: true, list: [gift, bait, fake].map((contract) => ({ kind: 'token', contract, spender: shop, hash: theirs })) }
    const relayed = await read('sonic-main')
    assert.deepEqual([relayed.complete, relayed.list.map((entry) => entry.contract.toLowerCase())], [true, [gift]])
    // One contract that takes the whole call down can't hide the others, and then this isn't everything.
    batches.length = 0
    past = { complete: true, list: [bomb, odd].map((contract) => ({ kind: 'token', contract, spender: shop, hash: mine })) }
    const blown = await read('sonic-main')
    assert.deepEqual([blown.complete, blown.list.map((entry) => entry.contract.toLowerCase())], [false, [odd]])
    past = { complete: false, list: past.list }
    assert.equal((await read('ethereum-main')).list.length, 4)
    assert.ok(batches.some((batch) => batch.includes(usdc)) && !batches.some((batch) => batch.includes(usdc) && batch.includes(bomb)))
    // Nobody can say who sent it anymore: left out, but said.
    evmNode = (method, args) => method === 'eth_getTransactionByHash' ? { result: null } : node(method, args)
    past = { complete: true, list: [{ kind: 'token', contract: fake, spender: shop, hash: theirs }] }
    assert.deepEqual(await read('sonic-main'), { complete: false, list: [] })
    // Something a known token can't do, asked for by an app and remembered, doesn't stop the network from being read.
    past = { complete: true, list: [] }
    assert.deepEqual((await read('ethereum-main', [{ kind: 'all', contract: usdt, spender: shop }])), { complete: true, list: [] })
    // A node that stops answering is an error, never an empty list.
    past = { complete: true, list: [{ kind: 'token', contract: odd, spender: shop, hash: mine }] }
    evmNode = (method, args) => method === 'eth_call' ? { result: '0x' } : node(method, args)
    await assert.rejects(read('sonic-main'))
    evmNode = node

    // Removing: exactly one call that sets the permission to nothing, signed for the right network.
    const [token, all, item] = whole.list
    const calls = parseAbi(['function approve(address,uint256)', 'function setApprovalForAll(address,bool)'])
    const signed = async (permission) => signAndConfirm(await quoteRevoke(networks[permission.network], endpoint(permission.network), source.addresses, permission, signal))
    for (const [permission, name, args] of [[token, 'approve', [getAddress(shop), 0n]], [all, 'setApprovalForAll', [getAddress(shop), false]], [item, 'approve', ['0x' + '0'.repeat(40), 7n]]]) {
      const tx = await signed(permission)
      const call = decodeFunctionData({ abi: calls, data: tx.data })
      assert.deepEqual([tx.to.toLowerCase(), tx.value ?? 0n, tx.chainId, call.functionName, call.args], [permission.contract.toLowerCase(), 0n, 146, name, args])
    }
    const inner = found.list.find((entry) => entry.kind === 'permit2')
    const tx = await signed(inner)
    assert.equal(tx.to.toLowerCase(), permit2)
    assert.deepEqual(decodeFunctionData({ abi: parseAbi(['function approve(address,address,uint160,uint48)']), data: tx.data }).args, [getAddress(usdc), getAddress(router), 0n, 0])
    assert.equal(revokeCall(networks['zksync-main'], inner).to, '0x0000000000225e31D15943971F47aD3022F714Fa')
    const quote = await quoteRevoke(networks['ethereum-main'], endpoint('ethereum-main'), source.addresses, inner, signal)
    assert.deepEqual([quote.kind, quote.to, quote.value, quote.permission], ['revoke', inner.spender, '0', { id: permissionId('ethereum-main', 'permit2', usdc, router), symbol: 'USDC', spender: '1inch router' }])
    await assert.rejects(quoteRevoke(networks['base-main'], endpoint('base-main'), source.addresses, inner, signal))

    // On an NFT contract a limit of 0 would hand out item 0, so for a token this wallet's item 0 stops it.
    evmNode = (method, args) => method === 'eth_call' && args[0].to?.toLowerCase() === odd && args[0].data.startsWith('0x6352211e') ? { result: word(BigInt(me)) } : node(method, args)
    await assert.rejects(quoteRevoke(networks['sonic-main'], endpoint('sonic-main'), source.addresses, token, signal), /does more than remove/)
    // And when the node can't be asked about it, nothing is offered to sign.
    evmNode = (method, args) => method === 'eth_call' && args[0].data.startsWith('0x6352211e') ? undefined : node(method, args)
    await assert.rejects(quoteRevoke(networks['sonic-main'], endpoint('sonic-main'), source.addresses, token, signal))
    evmNode = node

    // A contract that takes something, or hands out another permission, when asked to remove one.
    const topic = (address) => '0x' + address.toLowerCase().slice(2).padStart(64, '0')
    const transfer = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
    const approval = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925'
    for (const [logs, refused] of [[[{ address: odd, topics: [transfer, topic(me), topic(person)], data: word(1n) }], true], [[{ address: usdc, topics: [approval, topic(me), topic(person)], data: word(9n) }], true], [[{ address: odd, topics: [approval, topic(me), topic(shop)], data: word(0n) }], false]]) {
      evmNode = (method, args) => method === 'eth_simulateV1' ? { result: [{ calls: [{ status: '0x1', logs }] }] } : node(method, args)
      const attempt = quoteRevoke(networks['sonic-main'], endpoint('sonic-main'), source.addresses, token, signal)
      if (refused) await assert.rejects(attempt, /does more than remove/)
      else assert.equal((await attempt).simulation.grants[0].removed, true)
    }
    // Nothing to pay the fee with: said about the fee, with what it would be.
    evmNode = (method, args) => method === 'eth_getBalance' ? { result: '0x1' } : node(method, args)
    await assert.rejects(quoteRevoke(networks['sonic-main'], endpoint('sonic-main'), source.addresses, token, signal), (problem) => problem.message === 'Insufficient S to cover the network fee.' && problem.room.need > 0n)
  } finally { evmNode = undefined }

  // Every address in the lists is a real one, once per network.
  for (const network of Object.values(networks).filter((entry) => entry.chainId)) for (const spender of spendersOn(network.chain)) assert.match(spender, /^0x[\da-f]{40}$/)
  assert.equal(appName('tron', 'TTJxU3P8rHycAyFY4kVtGNfmnMH4ezcuM9'), 'SUN Permit2')
  assert.throws(() => readScan(undefined, [], []))
})

test('permissions on Solana and Tron: found on the accounts themselves, and removed with a single instruction', async (context) => {
  const { readPermissions } = await import('../src/permissions.ts')
  const { takable } = await import('../src/takable.ts')
  const { quoteRevoke } = await import('../src/rpc.ts')
  const mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
  const account = 'So11111111111111111111111111111111111111112'
  const person = recipient.addresses.solana
  const real = globalThis.fetch
  const tron = source.addresses.tron
  const spender = recipient.addresses.tron
  const usdt = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'
  let sent
  const held = (delegate, amount) => ({ pubkey: account, account: { data: { parsed: { info: { mint, tokenAmount: { amount: '4000000', decimals: 6 }, ...(delegate ? { delegate, delegatedAmount: { amount } } : {}) } } } } })
  context.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = new URL(String(url), origin).pathname
    const body = init?.body ? JSON.parse(init.body) : undefined
    if (path.startsWith('/api/permissions/tron-main/')) return Response.json({ complete: true, list: [{ kind: 'token', contract: usdt, spender }] })
    if (body?.method === 'getTokenAccountsByOwner') return Response.json({ jsonrpc: '2.0', id: 1, result: { value: body.params[1].programId.startsWith('Tokenkeg') ? [held(person, '9000000'), held()] : [] } })
    const wallet = path.split('/wallet/')[1]
    if (!wallet) return real(url, init)
    if (wallet === 'getblockbynum') return Response.json({ blockID: '00000000000000001ebf88508a03865c71d452e25f4d51194196a1d22b6653dc' })
    if (wallet === 'getnowblock') return Response.json({ blockID: '0'.repeat(8) + 'ab'.repeat(28), block_header: { raw_data: { number: 66_000_000, timestamp: Date.now() } } })
    if (wallet === 'getaccount') return Response.json(body.address === tron ? { balance: 50_000_000, address: tron } : {})
    if (wallet === 'getaccountresource') return Response.json({ freeNetLimit: 600 })
    if (wallet === 'getchainparameters') return Response.json({ chainParameter: [{ key: 'getTransactionFee', value: 1000 }, { key: 'getEnergyFee', value: 100 }] })
    if (wallet === 'triggerconstantcontract') {
      if (body.function_selector.startsWith('approve')) { sent = body; return Response.json({ result: { result: true }, energy_used: 20_000, constant_result: [''], transaction: { ret: [{}] } }) }
      return Response.json({ result: { result: true }, constant_result: [(body.function_selector.startsWith('allowance') ? 'f'.repeat(64) : (3_000_000).toString(16).padStart(64, '0'))] })
    }
    assert.fail(`Unexpected Tron request: ${wallet}`)
  })
  const solana = await readPermissions(networks['solana-main'], endpoint('solana-main'), source.addresses, [], signal)
  assert.equal(solana.complete, true)
  assert.deepEqual(solana.list.map((entry) => [entry.symbol, entry.spender, entry.risk, takable(entry), entry.account]), [['USDC', person, 'personal', 4_000_000n, account]])
  const message = await signAndConfirm(await quoteRevoke(networks['solana-main'], endpoint('solana-main'), source.addresses, solana.list[0], signal))
  assert.equal(message.instructions.length, 1)
  assert.deepEqual([...message.instructions[0].data], [5])
  assert.deepEqual(message.instructions[0].accountIndices.map((index) => message.staticAccounts[index]), [account, source.addresses.solana])

  const { list, complete } = await readPermissions(networks['tron-main'], endpoint('tron-main'), source.addresses, [], signal)
  assert.equal(complete, true)
  assert.deepEqual(list.map((entry) => [entry.symbol, entry.spender, entry.risk, entry.unlimited, takable(entry)]), [['USDT', spender, 'personal', true, 3_000_000n]])
  const quote = await quoteRevoke(networks['tron-main'], endpoint('tron-main'), source.addresses, list[0], signal)
  assert.deepEqual([sent.function_selector, sent.contract_address, sent.parameter.length, BigInt('0x' + sent.parameter.slice(64))], ['approve(address,uint256)', usdt, 128, 0n])
  assert.equal(quote.fee, '2')
  assert.match((await quote.sign(source)).hash, /^[\da-f]{64}$/)
})

test('permissions given inside Still are saved sealed, each one once', async () => {
  const saved = new Map()
  const before = globalThis.localStorage
  globalThis.localStorage = new Proxy({ getItem: (key) => saved.get(key) ?? null, setItem: (key, value) => { saved.set(key, value) }, removeItem: (key) => { saved.delete(key) } }, { ownKeys: () => [...saved.keys()], getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }) })
  const { forgetWalletData, openWalletData, readGiven, saveGiven, walletDataSaved } = await import('../src/storage.ts')
  try {
    const entry = { network: 'base-main', kind: 'token', contract: '0x' + 'aa'.repeat(20), spender: '0x' + 'bb'.repeat(20) }
    // Before the wallet is open there's nothing to add to.
    saveGiven('w1', [entry])
    assert.deepEqual(readGiven('w1'), [])
    await openWalletData('w1', source.activityKey)
    saveGiven('w1', [entry])
    saveGiven('w1', [{ ...entry, kind: 'item', id: '7' }, { ...entry, spender: entry.spender.toUpperCase().replace('0X', '0x') }])
    await walletDataSaved()
    assert.deepEqual(readGiven('w1').map((given) => given.kind), ['item', 'token'])
    assert.ok(![...saved.values()].some((value) => value.includes('aaaa')))
    forgetWalletData()
    assert.deepEqual(readGiven('w1'), [])
    await openWalletData('w1', source.activityKey)
    assert.equal(readGiven('w1').length, 2)
  } finally {
    forgetWalletData()
    globalThis.localStorage = before
  }
})

test('arrivals: only money that is really new counts', async () => {
  const { watchArrivals } = await import('../src/arrivals.ts')
  const minute = 60_000
  const watch = watchArrivals()
  assert.deepEqual(watch.note('a', { eth: 10n, btc: 0n }, false, 0), [], 'the first look only sets the start')
  assert.deepEqual(watch.note('a', { eth: 10n, btc: 5n }, false, minute), ['btc'])
  // Sent 3, then a node that's behind still shows the old balance.
  assert.deepEqual(watch.note('a', { eth: 7n, btc: 5n }, false, 10 * minute), [])
  assert.deepEqual(watch.note('a', { eth: 10n }, false, 10 * minute + 5_000), [])
  assert.deepEqual(watch.note('a', { eth: 7n }, false, 10 * minute + 9_000), [])
  assert.deepEqual(watch.note('a', { eth: 8n }, false, 20 * minute), ['eth'], 'later on a rise is new money again')
  assert.deepEqual(watch.note('b', { eth: 50n }, false, 20 * minute), [], 'another wallet starts on its own')
  assert.deepEqual(watch.note('a', { usdc: 4n }, true, 21 * minute), ['usdc'], 'a token that was looked for before and not there')
  watch.clear()
  assert.deepEqual(watch.note('a', { eth: 99n }, false, 22 * minute), [])
})
