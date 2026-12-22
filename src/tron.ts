import { hex } from '@scure/base'
import { sha256 } from '@noble/hashes/sha2.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { tronAddressBytes, tronDecode, tronEncode, tronKey } from './keys'
import { formatAmount, parseAmount, type Network } from './networks'
import type { ActivityItem } from './storage'
import type { Quote } from './rpc'
import { shortOf } from './fees'
import type { Token } from './tokens'

const genesis = '00000000000000001ebf88508a03865c71d452e25f4d51194196a1d22b6653dc'
const hashPattern = /^[a-f\d]{64}$/i
const sun = 1_000_000n

/** Tron's HTTP API (java-tron /wallet/*), through the Still gateway by default. */
export async function tronRequest<T = Record<string, unknown>>(endpoint: string, path: string, body: unknown, fetcher: typeof fetch): Promise<T> {
  const url = new URL(endpoint)
  url.pathname = url.pathname.replace(/\/+$/, '') + path
  const response = await fetcher(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  if (!response.ok) throw new Error('The Tron provider returned an unsuccessful response.')
  return await response.json() as T
}

export async function checkTron(endpoint: string, fetcher: typeof fetch) {
  const block = await tronRequest<{ blockID?: string }>(endpoint, '/wallet/getblockbynum', { num: 0 }, fetcher)
  if (block.blockID !== genesis) throw new Error('The provider is connected to a different Tron network.')
}

export async function tronBalance(endpoint: string, owner: string, fetcher: typeof fetch) {
  const account = await tronRequest<{ balance?: number; address?: string }>(endpoint, '/wallet/getaccount', { address: owner, visible: true }, fetcher)
  // A new address has no account yet: empty reply.
  return BigInt(account.balance ?? 0)
}

const word = (bytes: Uint8Array) => hex.encode(bytes).padStart(64, '0')

type ConstantReply = { result?: { result?: boolean; code?: string; message?: string }; constant_result?: string[]; energy_used?: number; energy_penalty?: number; transaction?: { ret?: { ret?: string; contractRet?: string }[] } }
function constantCall(endpoint: string, owner: string, contract: string, selector: string, parameter: string, fetcher: typeof fetch) {
  return tronRequest<ConstantReply>(endpoint, '/wallet/triggerconstantcontract', {
    owner_address: owner, contract_address: contract, function_selector: selector, parameter, visible: true,
  }, fetcher)
}

async function tokenCall(endpoint: string, owner: string, contract: string, selector: string, parameter: string, fetcher: typeof fetch) {
  const reply = await constantCall(endpoint, owner, contract, selector, parameter, fetcher)
  if (!reply.result?.result || !reply.constant_result?.[0] || !/^[a-f\d]{64}$/i.test(reply.constant_result[0])) throw new Error('The Tron provider could not read the token.')
  return reply
}

/**
 * Test run of a token call. Only a revert counts as a failure: Tron USDT's transfer
 * returns false (or nothing) even when it works, so the return value is ignored.
 */
async function tokenTest(endpoint: string, owner: string, contract: string, selector: string, parameter: string, fetcher: typeof fetch) {
  const reply = await constantCall(endpoint, owner, contract, selector, parameter, fetcher)
  const reverted = !reply.result?.result || Boolean(reply.result.code) || /^08c379a0/i.test(reply.constant_result?.[0] ?? '')
    || Boolean(reply.transaction?.ret?.some((entry) => entry.ret === 'FAILED' || (entry.contractRet !== undefined && entry.contractRet !== 'SUCCESS')))
  if (reverted) throw new Error('The network rejected this transaction in a test run. Check the amount and balances, then try again.')
  return reply
}

export async function tronTokenBalances(endpoint: string, owner: string, list: Pick<Token, 'id' | 'contract'>[], fetcher: typeof fetch) {
  const result: Record<string, bigint> = {}
  const holder = word(tronDecode(owner).subarray(1))
  for (const token of list) {
    const reply = await tokenCall(endpoint, owner, token.contract, 'balanceOf(address)', holder, fetcher)
    result[token.id] = BigInt('0x' + reply.constant_result![0])
  }
  return result
}

/** How much of a token `spender` may take. */
export async function tronAllowance(endpoint: string, owner: string, contract: string, spender: string, fetcher: typeof fetch) {
  const reply = await tokenCall(endpoint, owner, contract, 'allowance(address,address)', [owner, spender].map((address) => word(tronDecode(address).subarray(1))).join(''), fetcher)
  return BigInt('0x' + reply.constant_result![0])
}

export async function tronIsContract(endpoint: string, address: string, fetcher: typeof fetch) {
  const account = await tronRequest<{ type?: string }>(endpoint, '/wallet/getaccount', { address, visible: true }, fetcher)
  return account.type === 'Contract'
}

// Minimal protobuf writer for the two transaction types Still sends.
function varint(value: bigint | number) {
  let rest = BigInt(value)
  const out: number[] = []
  do {
    const byte = Number(rest & 0x7fn)
    rest >>= 7n
    out.push(rest ? byte | 0x80 : byte)
  } while (rest)
  return out
}
const bytesField = (no: number, data: Uint8Array) => [...varint(no << 3 | 2), ...varint(data.length), ...data]
const intField = (no: number, value: bigint | number) => [...varint(no << 3), ...varint(value)]

function contract(type: 1 | 31, name: string, value: number[]) {
  const any = [...bytesField(1, new TextEncoder().encode(`type.googleapis.com/protocol.${name}`)), ...bytesField(2, Uint8Array.from(value))]
  return [...intField(1, type), ...bytesField(2, Uint8Array.from(any))]
}

type RawParams = { refBytes: Uint8Array; refHash: Uint8Array; expiration: number; timestamp: number; feeLimit?: bigint; contract: number[] }

export function encodeRaw(params: RawParams) {
  return Uint8Array.from([
    ...bytesField(1, params.refBytes), ...bytesField(4, params.refHash), ...intField(8, params.expiration),
    ...bytesField(11, Uint8Array.from(params.contract)), ...intField(14, params.timestamp),
    ...(params.feeLimit ? intField(18, params.feeLimit) : []),
  ])
}

export function transferContract(owner: Uint8Array, to: Uint8Array, amount: bigint) {
  return contract(1, 'TransferContract', [...bytesField(1, owner), ...bytesField(2, to), ...intField(3, amount)])
}

export function triggerContract(owner: Uint8Array, target: Uint8Array, data: Uint8Array) {
  return contract(31, 'TriggerSmartContract', [...bytesField(1, owner), ...bytesField(2, target), ...bytesField(4, data)])
}

function recipientBytes(recipient: string) {
  try { return tronDecode(recipient.trim()) } catch { throw new Error('Enter a valid Tron address (starts with T).') }
}

type Resources = { freeNetLimit?: number; freeNetUsed?: number; NetLimit?: number; NetUsed?: number; EnergyLimit?: number; EnergyUsed?: number }
type ChainParameters = { chainParameter?: { key: string; value?: number }[] }

/** What every Tron transaction needs to know first: the block it refers to, the balance, and what fees cost this account right now. */
async function chainState(endpoint: string, from: string, fetcher: typeof fetch) {
  const [block, balance, resources, parameters] = await Promise.all([
    tronRequest<{ blockID?: string; block_header?: { raw_data?: { number?: number; timestamp?: number } } }>(endpoint, '/wallet/getnowblock', {}, fetcher),
    tronBalance(endpoint, from, fetcher),
    tronRequest<Resources>(endpoint, '/wallet/getaccountresource', { address: from, visible: true }, fetcher),
    tronRequest<ChainParameters>(endpoint, '/wallet/getchainparameters', {}, fetcher),
  ])
  const head = block.block_header?.raw_data
  if (!block.blockID || !/^[a-f\d]{64}$/i.test(block.blockID) || !head?.number || !head.timestamp) throw new Error('The Tron provider could not prepare this transfer.')
  const parameter = (key: string) => {
    const found = parameters.chainParameter?.find((entry) => entry.key === key)?.value
    if (typeof found !== 'number' || found < 0) throw new Error('Tron network fees are currently unavailable.')
    return BigInt(found)
  }
  const bandwidthPrice = parameter('getTransactionFee')
  const energyPrice = parameter('getEnergyFee')
  const height = new Uint8Array(8)
  new DataView(height.buffer).setBigUint64(0, BigInt(head.number))
  return {
    balance, parameter,
    reference: { refBytes: height.slice(6, 8), refHash: hex.decode(block.blockID).slice(8, 16), timestamp: Date.now(), expiration: head.timestamp + 5 * 60_000 },
    /** What a contract call costs and the most it may burn, from its test run. */
    energy(test: ConstantReply) {
      const used = BigInt(test.energy_used ?? 0)
      if (used <= 0n) throw new Error('Tron network fees are currently unavailable.')
      const spare = BigInt(Math.max(0, (resources.EnergyLimit ?? 0) - (resources.EnergyUsed ?? 0)))
      // The cap covers some swing in energy use, unused fee is never charged.
      const cap = used * energyPrice * 3n / 2n
      return { fee: used > spare ? (used - spare) * energyPrice : 0n, limit: cap < 10n * sun ? 10n * sun : cap > 300n * sun ? 300n * sun : cap }
    },
    bandwidth(raw: Uint8Array) {
      const size = BigInt(raw.length + 70)
      const free = BigInt(Math.max(0, (resources.freeNetLimit ?? 0) - (resources.freeNetUsed ?? 0)) + Math.max(0, (resources.NetLimit ?? 0) - (resources.NetUsed ?? 0)))
      return free >= size ? 0n : size * bandwidthPrice
    },
  }
}

/** Signs a built transaction with this wallet's Tron key. */
function signRaw(raw: Uint8Array, from: string, expires: number, endpoint: string, fetcher: typeof fetch): Quote['sign'] {
  const hash = hex.encode(sha256(raw))
  return async (session) => {
    if (Date.now() > expires) throw new Error('The fee quote expired. Request another quote.')
    const key = await tronKey(session.mnemonic, session.account)
    try {
      if (tronEncode(tronAddressBytes(key.publicKey!)) !== from) throw new Error('This quote belongs to a different wallet.')
      const signature = secp256k1.Signature.fromBytes(secp256k1.sign(sha256(raw), key.privateKey!, { prehash: false, format: 'recovered' }), 'recovered')
      const signed = Uint8Array.from([...signature.toBytes('compact'), 27 + signature.recovery!])
      const transaction = hex.encode(Uint8Array.from([...bytesField(1, raw), ...bytesField(2, signed)]))
      return { hash, async broadcast() {
        const reply = await tronRequest<{ result?: boolean; txid?: string; code?: string }>(endpoint, '/wallet/broadcasthex', { transaction }, fetcher)
        if (reply.result !== true || String(reply.txid).toLowerCase() !== hash) throw new Error('Tron submission is unverified.')
      } }
    } finally {
      key.wipePrivateData()
    }
  }
}

export async function quoteTron(network: Network, endpoint: string, from: string, recipient: string, amount: string, token: Token | undefined, fetcher: typeof fetch, own = false): Promise<Quote> {
  const to = recipientBytes(recipient)
  const owner = tronDecode(from)
  const toText = tronEncode(to)
  if (toText === from && !own) throw new Error('Enter an address other than your own.')
  if (token && toText === token.contract) throw new Error(`That is the ${token.symbol} contract itself. Tokens sent there are lost; use the recipient's wallet address.`)
  const decimals = token?.decimals ?? network.decimals
  const value = parseAmount(amount, decimals)
  if (value >= 2n ** 63n) throw new Error('Enter a smaller amount.')
  await checkTron(endpoint, fetcher)
  const [{ balance, parameter, energy, bandwidth, reference }, target] = await Promise.all([
    chainState(endpoint, from, fetcher),
    tronRequest<{ address?: string }>(endpoint, '/wallet/getaccount', { address: toText, visible: true }, fetcher),
  ])
  const exists = Boolean(target.address)

  let body: number[]
  let feeLimit: bigint | undefined
  let energyFee = 0n
  if (token) {
    const data = hex.decode('a9059cbb' + word(to.subarray(1)) + value.toString(16).padStart(64, '0'))
    const [held, test] = await Promise.all([
      tronTokenBalances(endpoint, from, [token], fetcher).then((result) => result[token.id]),
      tokenTest(endpoint, from, token.contract, 'transfer(address,uint256)', hex.encode(data.subarray(4)), fetcher),
    ])
    if (held < value) throw new Error(`Insufficient ${token.symbol} to cover this transfer.`)
    const cost = energy(test)
    energyFee = cost.fee
    feeLimit = cost.limit
    body = triggerContract(owner, tronDecode(token.contract), data)
  } else {
    if (value < 1n) throw new Error('Enter an amount greater than zero.')
    body = transferContract(owner, to, value)
  }
  const raw = encodeRaw({ ...reference, feeLimit, contract: body })
  // A transfer that creates the recipient's account burns bandwidth plus a creation fee.
  const activation = !token && !exists ? parameter('getCreateNewAccountFeeInSystemContract') + parameter('getCreateAccountFee') : 0n
  const bandwidthFee = activation ? 0n : bandwidth(raw)
  const fee = bandwidthFee + energyFee + activation
  // Room for Max: the coin itself only. A few more bytes for a bigger amount can add a little bandwidth fee, the second try covers it.
  const room = token ? undefined : { balance, need: fee }
  if (balance < (token ? 0n : value) + fee) throw room ? shortOf('Insufficient TRX to cover the amount and network fee.', room) : new Error('Insufficient TRX to cover the network fee.')
  const expires = Date.now() + 45_000
  return {
    to: toText, value: formatAmount(value, decimals), fee: formatAmount(fee, 6), network, expires, asset: token?.id, room,
    sign: signRaw(raw, from, expires, endpoint, fetcher),
  }
}

/** Takes a token permission back: the limit goes to zero. */
export async function quoteTronRevoke(network: Network, endpoint: string, from: string, contract: string, spender: string, fetcher: typeof fetch): Promise<Omit<Quote, 'to' | 'value'>> {
  const target = tronDecode(contract)
  const data = hex.decode('095ea7b3' + word(tronDecode(spender).subarray(1)) + '0'.repeat(64))
  await checkTron(endpoint, fetcher)
  const [state, test] = await Promise.all([
    chainState(endpoint, from, fetcher),
    tokenTest(endpoint, from, contract, 'approve(address,uint256)', hex.encode(data.subarray(4)), fetcher),
  ])
  const cost = state.energy(test)
  const raw = encodeRaw({ ...state.reference, feeLimit: cost.limit, contract: triggerContract(tronDecode(from), target, data) })
  const fee = cost.fee + state.bandwidth(raw)
  if (state.balance < fee) throw shortOf('Insufficient TRX to cover the network fee.', { balance: state.balance, need: fee })
  const expires = Date.now() + 45_000
  return { fee: formatAmount(fee, 6), network, expires, sign: signRaw(raw, from, expires, endpoint, fetcher) }
}

export async function tronStatus(item: ActivityItem, endpoint: string, fetcher: typeof fetch): Promise<ActivityItem['status']> {
  if (!hashPattern.test(item.hash)) throw new Error('Invalid transaction ID.')
  const info = await tronRequest<{ blockNumber?: number; result?: string; receipt?: { result?: string } }>(endpoint, '/wallet/gettransactioninfobyid', { value: item.hash }, fetcher)
  if (!info.blockNumber) return item.status
  if (info.result === 'FAILED' || (info.receipt?.result && info.receipt.result !== 'SUCCESS')) return 'failed'
  return 'confirmed'
}

/** Name, symbol and decimals of a TRC-20 contract, for imports. */
export async function tronTokenInfo(endpoint: string, contract: string, fetcher: typeof fetch) {
  const { decodeAbiParameters, hexToString } = await import('viem')
  const read = async (selector: string) => {
    const reply = await tronRequest<{ result?: { result?: boolean }; constant_result?: string[] }>(endpoint, '/wallet/triggerconstantcontract', {
      owner_address: contract, contract_address: contract, function_selector: selector, parameter: '', visible: true,
    }, fetcher)
    const result = reply.constant_result?.[0]
    if (!reply.result?.result || !result || !/^[a-f\d]+$/i.test(result)) return undefined
    return `0x${result}` as const
  }
  const text = async (selector: string) => {
    const result = await read(selector).catch(() => undefined)
    if (!result || result === '0x') return ''
    try {
      if (result.length === 66) return hexToString(result, { size: 32 }).replace(/\0+$/, '')
      return decodeAbiParameters([{ type: 'string' }], result)[0]
    } catch { return '' }
  }
  const [decimals, symbol, name] = await Promise.all([read('decimals()').catch(() => undefined), text('symbol()'), text('name()')])
  return { decimals: decimals && decimals.length === 66 ? Number(BigInt(decimals)) : undefined, symbol, name }
}
