import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { registerHooks } from 'node:module'
import { after, test } from 'node:test'
import { Transaction } from '@scure/btc-signer'
import { getCompiledTransactionMessageDecoder, getSignatureFromTransaction, getTransactionDecoder } from '@solana/kit'
import { decode, encodeForSigning } from 'ripple-binary-codec'
import { verify } from 'ripple-keypairs'
import { decodeFunctionData, encodeFunctionResult, erc20Abi, keccak256, parseAbi, parseTransaction, recoverTransactionAddress, toHex } from 'viem'
import { createGateway } from '../server/gateway.ts'
import { createMarket } from '../server/market.ts'
import { networks } from '../src/networks.ts'

// Load extensionless TS imports in Node without a build step.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && context.parentURL?.endsWith('.ts') && !/\.[a-z]+$/i.test(specifier)) {
      return next(specifier + '.ts', context)
    }
    return next(specifier, context)
  },
})
const { accountSession, newPhrase, solanaKeypair } = await import('../src/vault.ts')
const { checkTransaction, getBalance, quoteTransfer } = await import('../src/rpc.ts')
const { quoteCrossSwap, quoteSwap } = await import('../src/swap.ts')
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

  // The service says it will pay someone else, refund someone else, or swap another amount or coin: nothing is built.
  const before = sent.length
  for (const field of ['recipient', 'refundTo', 'amount', 'originAsset', 'destinationAsset']) {
    change = (reply) => ({ ...reply, quoteRequest: { ...reply.quoteRequest, [field]: field === 'amount' ? '1' : 'someone-else' } })
    await assert.rejects(quote({}), wrong, field)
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
  const { openGuard, forgetWalletData, sameSettings, sealGuard, walletDataSaved } = await import('../src/storage.ts')
  const mine = { rpc: { 'ethereum-main': 'https://eth.example.com/' }, offline: false, tor: true, slippage: 0, autoLock: 5, protect: true, hide: false, hideAddresses: true, debug: false }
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
  const changed = { rpc: { 'ethereum-main': 'https://evil.example.com/' }, offline: true, tor: false, slippage: 5000, autoLock: 30, protect: false, hide: false, hideAddresses: false, debug: false }
  const sealed = await openGuard('v', source.activityKey, changed)
  assert.deepEqual(sealed, mine)
  assert.ok(!sameSettings(sealed, changed))
  assert.ok(sameSettings(sealed, mine))
  for (const key of ['slippage', 'autoLock', 'protect', 'hideAddresses']) assert.ok(!sameSettings(mine, { ...mine, [key]: changed[key] }), key)
  // Sealing while locked does nothing.
  forgetWalletData()
  sealGuard('v', changed)
  await walletDataSaved()
  assert.deepEqual(await openGuard('v', source.activityKey, changed), mine)
  // Debug mode is only on when the sealed copy says so.
  sealGuard('v', { ...mine, debug: true })
  await walletDataSaved()
  forgetWalletData()
  assert.equal((await openGuard('v', source.activityKey, changed)).debug, true)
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
  const { changePassword, createVault, markSettingsSealed, resetPassword, settingsMarker, unlockVault } = await import('../src/vault.ts')
  const saved = () => JSON.parse(store.get('still.vault.v1'))
  const settle = async (done) => { for (let tries = 0; tries < 400 && !done(); tries++) await new Promise((next) => setTimeout(next, 25)) }
  const words = newPhrase()
  await assert.rejects(createVault(words, 'Short1!pass'), /Password needs/)
  const session = await createVault(words, 'Long-enough-1!')
  assert.deepEqual(saved().kdf, { name: 'argon2id', m: 65536, t: 3 })
  await assert.rejects(unlockVault('Long-enough-2!'), /Incorrect password/)
  assert.equal((await unlockVault('Long-enough-1!')).addresses.ethereum, session.addresses.ethereum)
  // The work settings are part of what's encrypted: changing them in the file doesn't make guessing cheaper, it just stops opening.
  store.set('still.vault.v1', JSON.stringify({ ...saved(), kdf: { name: 'argon2id', m: 19456, t: 1 } }))
  await assert.rejects(unlockVault('Long-enough-1!'), /Incorrect password/)
  store.set('still.vault.v1', JSON.stringify({ ...saved(), kdf: { name: 'argon2id', m: 8, t: 1 } }))
  await assert.rejects(unlockVault('Long-enough-1!'), /Incorrect password/)
  store.set('still.vault.v1', JSON.stringify({ ...saved(), kdf: { name: 'argon2id', m: 65536, t: 3 } }))

  // Marker: a new wallet starts as 'first', and once marked nobody without the phrase gets it back to 'first'.
  assert.equal(await settingsMarker(session.vault, words), 'first')
  const firstCheck = saved().check
  await markSettingsSealed(session.vault, words)
  assert.equal(await settingsMarker(session.vault, words), 'sealed')
  assert.notEqual(saved().check, firstCheck)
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
