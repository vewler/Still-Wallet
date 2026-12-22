import { getAddress, isAddressEqual, keccak256, parseTransaction, recoverTransactionAddress, serializeTransaction, type Address, type Hex, type TransactionSerialized } from 'viem'
import { broadcastEvm, checkEvm, checkGasPrice, evmClient, feeFields, layerFee, roomyGas, signEvm, type EvmClient, type EvmFees, type Found } from './rpc'
import { formatAmount, type Network } from './networks'
import { isOpen, sentTries } from './pending'
import type { ActivityItem, Try } from './storage'
import type { Session } from './vault'

/**
 * Speed up and cancel for a waiting EVM transaction. Both sign a new transaction with the SAME nonce and a higher fee:
 * speed up repeats the original to the last byte, cancel sends 0 to this wallet. A nonce can be used once, so whatever
 * happens only one of the versions lands. Nothing here ever picks a new nonce.
 */

/** Why an action isn't offered. `fails`: a test run of the original fails now. */
export type Blocked = 'funds' | 'deadline' | 'deposit' | 'earlier' | 'fails'
export type Replacement = {
  cancel: boolean
  network: Network
  /** The most the newest sent version can cost and the most this one can, in the network's coin. */
  before: string
  fee: string
  expires: number
  /** Set by the wallet, like on a normal send. */
  highFee?: boolean
  bigFee?: boolean
  /** How many versions there were when this was worked out. */
  versions: number
  sign: (session: Session) => Promise<{ hash: string; price: string; tip: string; raw: string; broadcast: () => Promise<void> }>
}
export type Options =
  | ({ state: 'settled' } & Found)
  | ({ state: 'waiting' } & Found & { speed: Replacement | Blocked; cancel: Replacement | Blocked })

/** Thrown when signing finds that a version landed already. */
export const landedMeanwhile = () => Object.assign(new Error('The network already took this transaction. Nothing new was sent.'), { landed: true })
const uncounted = 'The network already counted this transaction, but its result isn’t in yet. Try again in a moment.'

/**
 * Hands a signed version to the network. When the answer gets lost it looks for it and tries once more: the same bytes twice are one
 * transaction. Throws `refused` on a plain no and `lost` when it still isn't known whether it went out.
 */
async function deliver(client: EvmClient, raw: Hex, hash: Hex) {
  try { return await broadcastEvm(client, raw, hash) } catch (problem) { if ((problem as { refused?: boolean }).refused) throw problem }
  if (await client.request({ method: 'eth_getTransactionByHash', params: [hash] }).catch(() => null)) return
  try { await broadcastEvm(client, raw, hash) } catch (problem) {
    if ((problem as { refused?: boolean }).refused) throw problem
    throw Object.assign(new Error('The network didn’t answer, so the new transaction may not have gone out. Try again.'), { lost: true })
  }
}

/** A version that was signed and saved, but Still was closed or locked before a node took it. */
export async function deliverAgain(network: Network, endpoint: string, entry: Try, signal: AbortSignal) {
  if (!entry.raw || keccak256(entry.raw as Hex) !== entry.hash) return
  await deliver(await evmClient(network, endpoint, signal), entry.raw as Hex, entry.hash as Hex)
}

type Original = { to: Address; value: bigint; data?: Hex; gas: bigint; nonce: number; price: bigint; tip: bigint; type: 'legacy' | 'eip1559' }

/** Every node has asked for at least a tenth more than the version it holds. An eighth clears that everywhere. */
export const bumped = (value: bigint) => { const next = (value * 1125n + 999n) / 1000n; return next > value ? next : value + 1n }

/** Uniswap v2 swaps carry their deadline: the word after the path and the receiver, one later when a token is paid. */
function swapDeadline(data: Hex | undefined) {
  if (!data) return undefined
  const start = 10 + (data.startsWith('0x7ff36ab5') ? 3 : 4) * 64
  const word = data.slice(start, start + 64)
  return word.length === 64 ? Number(BigInt(`0x${word}`)) * 1000 : undefined
}
/** Time a swap still needs to get into a block. */
const swapRoom = 20_000
/** Deposits for swaps between networks: the address is good for 30 minutes. */
const depositLife = 25 * 60_000

/**
 * The transaction as it was signed. From this device when it was kept, else from the node. A node could answer with anything,
 * so what it says is put back together and has to give the hash saved when it was sent.
 */
async function readOriginal(client: EvmClient, item: ActivityItem, from: Address): Promise<Original> {
  let raw = item.raw as Hex | undefined
  if (!raw || keccak256(raw) !== item.hash) {
    const known = await client.getTransaction({ hash: item.hash as Hex })
    const shared = { chainId: client.chain.id, nonce: known.nonce, to: known.to, value: known.value, gas: known.gas, data: known.input }
    raw = known.type === 'eip1559'
      ? serializeTransaction({ ...shared, type: 'eip1559', maxFeePerGas: known.maxFeePerGas, maxPriorityFeePerGas: known.maxPriorityFeePerGas, accessList: known.accessList }, { r: known.r, s: known.s, yParity: known.yParity })
      : serializeTransaction({ ...shared, type: 'legacy', gasPrice: known.gasPrice }, { r: known.r, s: known.s, v: known.v })
  }
  const wrong = () => new Error('The RPC’s answer doesn’t match the transaction Still sent. Nothing was signed.')
  if (keccak256(raw) !== item.hash) throw wrong()
  const tx = parseTransaction(raw)
  const signer = await recoverTransactionAddress({ serializedTransaction: raw as TransactionSerialized })
  if (!tx.to || tx.gas === undefined || tx.chainId !== client.chain.id || !isAddressEqual(signer, from) || (tx.nonce ?? 0) !== item.nonce || (tx.type !== 'legacy' && tx.type !== 'eip1559') || tx.accessList?.length) throw wrong()
  const price = tx.type === 'legacy' ? tx.gasPrice : tx.maxFeePerGas
  if (!price) throw wrong()
  return { to: getAddress(tx.to), value: tx.value ?? 0n, data: tx.data && tx.data !== '0x' ? tx.data : undefined, gas: tx.gas, nonce: item.nonce, price, tip: tx.type === 'legacy' ? price : tx.maxPriorityFeePerGas ?? 0n, type: tx.type }
}

/** A fee every node takes over the version it has, and high enough for the next blocks as they are now. */
function raisedFees(type: Original['type'], price: bigint, tip: bigint, now: EvmFees): { price: bigint; tip: bigint; fees: EvmFees } {
  if (type === 'legacy' || now.type === 'legacy') {
    const going = now.type === 'legacy' ? now.gasPrice : now.maxFeePerGas
    const next = bumped(price) > going ? bumped(price) : going
    return { price: next, tip: next, fees: { type: 'legacy', gasPrice: next } }
  }
  const nextTip = bumped(tip) > now.maxPriorityFeePerGas ? bumped(tip) : now.maxPriorityFeePerGas
  // viem's figure leaves 1.2x the base fee. This one is stuck already, so it gets 1.5x. What isn't needed isn't charged.
  const going = (now.maxFeePerGas - now.maxPriorityFeePerGas) * 5n / 4n + nextTip
  const next = bumped(price) > going ? bumped(price) : going
  return { price: next, tip: nextTip, fees: { type: 'eip1559', maxFeePerGas: next, maxPriorityFeePerGas: nextTip } }
}

/** Sending 0 to yourself takes 21000 gas, so a node asking for far more is wrong. Mantle counts in much bigger numbers. */
const cancelLimit = (network: Network, gas: bigint) => network.chain !== 'mantle' && gas > 100_000n ? 100_000n : gas

/** Looks at the transaction and works out both ways to replace it, with their fees. */
export async function openReplacement(network: Network, endpoint: string, item: ActivityItem, address: string, signal: AbortSignal): Promise<Options> {
  const from = getAddress(address)
  if (item.nonce === undefined || !item.from || getAddress(item.from) !== from) throw new Error('This quote belongs to a different wallet.')
  const now = await checkEvm(item, network, endpoint, signal)
  if (!isOpen({ ...item, status: now.status })) return { state: 'settled', ...now }
  const client = await evmClient(network, endpoint, signal)
  const count = await client.getTransactionCount({ address: from, blockTag: 'latest' })
  if (count > item.nonce) {
    // Landed between the two looks, or the node that has the receipt is a bit behind.
    const again = await checkEvm(item, network, endpoint, signal)
    if (!isOpen({ ...item, status: again.status })) return { state: 'settled', ...again }
    throw new Error(uncounted)
  }
  const original = await readOriginal(client, item, from)
  const { to, value, data } = original
  const speedBody = { to, value, data }
  const cancelBody = { to: from, value: 0n, data: undefined }
  const [current, balance, tested, cancelGas, speedLayer, cancelLayer] = await Promise.all([
    feeFields(network, client),
    client.getBalance({ address: from, blockTag: 'latest' }),
    // On the latest block: a node that counts waiting transactions in would see this very one as already paid.
    client.estimateGas({ account: from, ...speedBody, blockTag: 'latest' }).then(() => true, (problem: unknown) => { if (signal.aborted) throw problem; return false }),
    client.estimateGas({ account: from, ...cancelBody, blockTag: 'latest' }).then((estimate) => cancelLimit(network, roomyGas(estimate)), (problem: unknown) => { if (signal.aborted) throw problem; return 21_000n }),
    layerFee(network, client, from, speedBody),
    layerFee(network, client, from, cancelBody),
  ])
  // Over every version a node may be holding, not just the newest.
  const held = [original, ...(item.tries ?? []).filter((entry) => entry.refused !== 'no').map((entry) => ({ price: BigInt(entry.price), tip: BigInt(entry.tip) }))]
  const most = (list: bigint[]) => list.reduce((top, entry) => entry > top ? entry : top, 0n)
  const next = raisedFees(original.type, most(held.map((entry) => entry.price)), most(held.map((entry) => entry.tip)), current)
  checkGasPrice(network, next.price, next.tip)
  const text = (amount: bigint) => formatAmount(amount, network.decimals)
  const before = sentTries(item).at(-1)?.fee ?? text(original.gas * original.price + speedLayer)
  const expires = Date.now() + 45_000

  const option = (cancel: boolean): Replacement | Blocked => {
    const body = cancel ? cancelBody : speedBody
    const gas = cancel ? cancelGas : original.gas
    const fee = gas * next.price + (cancel ? cancelLayer : speedLayer)
    if (!cancel) {
      if (item.kind === 'swap' && item.swap && Date.now() - item.created > depositLife) return 'deposit'
      if (item.kind === 'swap' && !item.swap && (swapDeadline(data) ?? 0) < Date.now() + swapRoom) return 'deadline'
      if (count < original.nonce) return 'earlier'
    }
    if (balance < body.value + fee) return 'funds'
    if (!cancel && !tested) return 'fails'
    return {
      cancel, network, before, fee: text(fee), expires, versions: item.tries?.length ?? 0,
      async sign(session) {
        if (await client.getTransactionCount({ address: from, blockTag: 'latest' }) > original.nonce) throw landedMeanwhile()
        if (Date.now() > expires) throw new Error('The fee quote expired. Request another quote.')
        const signed = await signEvm(session, from, { ...body, ...next.fees, chainId: client.chain.id, nonce: original.nonce, gas })
        const hash = keccak256(signed)
        return { hash, price: next.price.toString(), tip: next.tip.toString(), raw: signed, broadcast: () => deliver(client, signed, hash) }
      },
    }
  }
  return { state: 'waiting', status: now.status, seen: now.seen, speed: option(false), cancel: option(true) }
}
