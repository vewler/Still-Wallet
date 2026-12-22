import { erc20Abi, getAddress, keccak256, toHex, type Address, type Hex, type PublicClient } from 'viem'
import { formatAmount, networks, type Network } from './networks'
import { cleanLabel, tokens } from './tokens'

/**
 * Networks whose RPC can test-run a transaction with eth_simulateV1 and report every coin and token that moves
 * (checked on the providers the gateway uses, 2026-12-08). The others still get the gas estimate as a pass or fail.
 */
export const simulationChains = new Set<Network['chain']>(['ethereum', 'bnb', 'base', 'arbitrum', 'optimism', 'polygon', 'sonic', 'cronos', 'mantle', 'hyperevm'])

/** eth_simulateV1 reports coin moves as Transfer logs from this made up address. */
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925'
const APPROVAL_FOR_ALL = '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31'
const TRANSFER_SINGLE = '0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62'
const TRANSFER_BATCH = '0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb'
const PERMIT2_APPROVAL = keccak256(toHex('Approval(address,address,address,uint160,uint48)'))
export const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3'
/** ZKsync has its own, everywhere else it's the same address. */
export const permit2On = (network: Network) => network.chain === 'zksync' ? '0x0000000000225e31d15943971f47ad3022f714fa' : PERMIT2

/** Spenders every big wallet sees daily. Anything else gets named as one Still doesn't know. Same address on every chain they run on. */
export const knownSpenders = new Map<string, string>([
  [PERMIT2, 'Uniswap Permit2'],
  ['0x7a250d5630b4cf539739df2c5dacb4c659f2488d', 'Uniswap v2 router'],
  ['0x4752ba5dbc23f44d87826276bf6fd6b1c372ad24', 'Uniswap v2 router'],
  ['0x3fc91a3afd70395cd496c647d5a6cc9d4b2b7fad', 'Uniswap router'],
  ['0x66a9893cc07d91d95644aedd05d03f95e1dba8af', 'Uniswap router'],
  ['0x111111125421ca6dc452d289314280a0f8842a65', '1inch router'],
  ['0xdef1c0ded9bec7f1a1670819833240f027b25eff', '0x exchange'],
  ['0x1e0049783f008a0085193e00003d00cd54003c71', 'OpenSea'],
  ['0x00000000000000adc04c56bf30ac9d3c0aaf14dc', 'OpenSea Seaport'],
  ['0x0000000000000068f116a894984e2db1123eb395', 'OpenSea Seaport'],
])
export const spenderName = (spender: string) => knownSpenders.get(spender.toLowerCase())

export type Change = { text: string; out: boolean; contract?: string; known: boolean }
export type Grant = {
  kind: 'token' | 'item' | 'all'
  contract: string
  /** Token symbol when Still knows the token, else the short contract. */
  asset: string
  spender: Address
  amount: string
  unlimited: boolean
  removed: boolean
  /** Filled in by checkSpender. */
  risk?: SpenderRisk
}
export type SpenderRisk = 'known' | 'contract' | 'personal'
/** `native`: the net change of the network's own coin in the run (negative = left the wallet). */
export type Simulation = { failed: boolean; changes: Change[]; grants: Grant[]; native: bigint }

type Log = { address: string; topics: string[]; data: string }
type SimulatedCall = { status?: string; logs?: Log[]; error?: unknown }

const short = (value: string) => `${value.slice(0, 6)}…${value.slice(-4)}`
const word = (data: string, index: number) => BigInt('0x' + (data.slice(2 + index * 64, 2 + (index + 1) * 64) || '0'))
const topicAddress = (topic?: string) => topic && topic.length === 66 ? ('0x' + topic.slice(26)).toLowerCase() : ''

function knownToken(chainId: number, contract: string) {
  const address = contract.toLowerCase()
  return tokens.find((token) => !token.user && token.contract.toLowerCase() === address && networks[token.network]?.chainId === chainId)
}

/** Amounts this big mean no limit: uint256 max, or uint160 max for Permit2. */
export function isUnlimited(amount: bigint, bits = 256) {
  return amount >= (1n << BigInt(bits - 1))
}

/**
 * Reads what a test run did to this wallet: coins and tokens in and out, items moved, and permissions handed out.
 * Pure, so it can be tested without a node. Token names come from `names` (contract → symbol and decimals).
 */
export function readSimulation(call: SimulatedCall, owner: string, chainId: number, symbol: string, decimals: number, names: Map<string, { symbol: string; decimals?: number }>): Simulation {
  const me = owner.toLowerCase()
  const failed = call.status !== '0x1'
  const coins = new Map<string, bigint>()
  const items = new Map<string, bigint>()
  const grants: Grant[] = []
  const add = (map: Map<string, bigint>, key: string, from: string, to: string, value: bigint) => {
    if (from === to) return
    if (from === me) map.set(key, (map.get(key) ?? 0n) - value)
    if (to === me) map.set(key, (map.get(key) ?? 0n) + value)
  }
  const assetName = (contract: string) => knownToken(chainId, contract)?.symbol ?? names.get(contract)?.symbol ?? short(contract)
  for (const log of failed ? [] : call.logs ?? []) {
    const contract = String(log.address).toLowerCase()
    const [topic, one, two, three] = log.topics ?? []
    const data = String(log.data ?? '0x')
    if (topic === TRANSFER && log.topics.length === 3) {
      add(coins, contract === NATIVE ? 'native' : contract, topicAddress(one), topicAddress(two), word(data, 0))
    } else if (topic === TRANSFER && log.topics.length === 4) {
      add(items, `${contract}#${BigInt(three)}`, topicAddress(one), topicAddress(two), 1n)
    } else if (topic === TRANSFER_SINGLE) {
      add(items, `${contract}#${word(data, 0)}`, topicAddress(two), topicAddress(three), word(data, 1))
    } else if (topic === TRANSFER_BATCH) {
      // Several ids at once: counted as one line per collection.
      add(items, `${contract}#*`, topicAddress(two), topicAddress(three), 1n)
    } else if (topic === APPROVAL && log.topics.length === 3 && topicAddress(one) === me) {
      const amount = word(data, 0)
      const known = knownToken(chainId, contract) ?? names.get(contract)
      grants.push({
        kind: 'token', contract, asset: assetName(contract), spender: getAddress(topicAddress(two)), unlimited: isUnlimited(amount), removed: amount === 0n,
        amount: isUnlimited(amount) ? 'Unlimited' : known?.decimals !== undefined ? `${formatAmount(amount, known.decimals)} ${assetName(contract)}` : amount.toString(),
      })
    } else if (topic === APPROVAL && log.topics.length === 4 && topicAddress(one) === me) {
      const spender = topicAddress(two)
      if (BigInt(spender || '0x0') !== 0n) grants.push({ kind: 'item', contract, asset: short(contract), spender: getAddress(spender), unlimited: false, removed: false, amount: `#${BigInt(three)}` })
    } else if (topic === APPROVAL_FOR_ALL && topicAddress(one) === me) {
      const on = word(data, 0) !== 0n
      grants.push({ kind: 'all', contract, asset: short(contract), spender: getAddress(topicAddress(two)), unlimited: on, removed: !on, amount: on ? 'All items' : 'Removed' })
    } else if (topic === PERMIT2_APPROVAL && contract === PERMIT2 && topicAddress(one) === me) {
      const token = topicAddress(two)
      const amount = word(data, 0)
      const known = knownToken(chainId, token) ?? names.get(token)
      grants.push({
        kind: 'token', contract: token, asset: assetName(token), spender: getAddress(topicAddress(three)), unlimited: isUnlimited(amount, 160), removed: amount === 0n,
        amount: isUnlimited(amount, 160) ? 'Unlimited' : known?.decimals !== undefined ? `${formatAmount(amount, known.decimals)} ${assetName(token)}` : amount.toString(),
      })
    }
  }
  const changes: Change[] = []
  for (const [key, value] of coins) {
    if (!value) continue
    const out = value < 0n
    const size = out ? -value : value
    if (key === 'native') { changes.unshift({ text: `${formatAmount(size, decimals)} ${symbol}`, out, known: true }); continue }
    const known = knownToken(chainId, key)
    const named = names.get(key)
    const places = known?.decimals ?? named?.decimals
    const label = known?.symbol ?? (named?.symbol ? `${named.symbol} (${short(key)})` : short(key))
    changes.push({ text: `${places === undefined ? size.toString() : formatAmount(size, places)} ${label}`, out, contract: key, known: Boolean(known) })
  }
  for (const [key, value] of items) {
    if (!value) continue
    const [contract, id] = key.split('#')
    const size = value < 0n ? -value : value
    changes.push({ text: id === '*' ? `${short(contract)} · several items` : `${size > 1n ? `${size} × ` : ''}#${id.length > 12 ? short(id) : id} · ${short(contract)}`, out: value < 0n, contract, known: false })
  }
  return { failed, changes, grants, native: coins.get('native') ?? 0n }
}

/** Token contracts in the logs that Still doesn't know, so their symbol and decimals can be read from the chain. */
function unknownTokens(call: SimulatedCall, chainId: number) {
  const found = new Set<string>()
  for (const log of call.logs ?? []) {
    const contract = String(log.address).toLowerCase()
    const topic = log.topics?.[0]
    if (contract === NATIVE) continue
    if ((topic === TRANSFER || topic === APPROVAL) && log.topics.length === 3 && !knownToken(chainId, contract)) found.add(contract)
    if (topic === PERMIT2_APPROVAL && contract === PERMIT2 && log.topics[2] && !knownToken(chainId, topicAddress(log.topics[2]))) found.add(topicAddress(log.topics[2]))
  }
  return [...found].slice(0, 6)
}

/** Whether a spender is a name Still knows, some contract, or a plain personal address (no code, or only an EIP-7702 delegation). */
export async function checkSpender(client: Pick<PublicClient, 'getCode'>, spender: string, own: string[] = []): Promise<SpenderRisk> {
  if (spenderName(spender) || own.some((entry) => entry.toLowerCase() === spender.toLowerCase())) return 'known'
  const code = await client.getCode({ address: getAddress(spender) })
  return !code || code === '0x' || code.toLowerCase().startsWith('0xef0100') ? 'personal' : 'contract'
}

/**
 * Test-runs a transaction on the network's own RPC (eth_simulateV1, through the gateway like every other call) and reads what it changes
 * for this wallet. Undefined when the network or node can't test-run, the caller then shows what it showed before.
 */
export async function simulateEvm(network: Network, client: PublicClient, from: Address, transaction: { to: Address; value: bigint; data?: Hex }, own: string[] = []): Promise<Simulation | undefined> {
  if (!network.chainId || !simulationChains.has(network.chain)) return undefined
  const reply = await client.request({
    method: 'eth_simulateV1',
    params: [{ blockStateCalls: [{ calls: [{ from, to: transaction.to, value: toHex(transaction.value), ...(transaction.data ? { data: transaction.data } : {}) }] }], traceTransfers: true, validation: false }, 'latest'],
  } as never) as { calls?: SimulatedCall[] }[] | undefined
  const call = Array.isArray(reply) ? reply[0]?.calls?.[0] : undefined
  if (!call || typeof call !== 'object') return undefined
  const names = new Map<string, { symbol: string; decimals?: number }>()
  await Promise.all(unknownTokens(call, network.chainId).map(async (contract) => {
    const address = getAddress(contract)
    const [symbol, decimals] = await Promise.all([
      client.readContract({ address, abi: erc20Abi, functionName: 'symbol' }).catch(() => ''),
      client.readContract({ address, abi: erc20Abi, functionName: 'decimals' }).catch(() => undefined),
    ])
    const label = cleanLabel(symbol, 12)
    names.set(contract, { symbol: label, decimals: decimals !== undefined && decimals <= 36 ? Number(decimals) : undefined })
  }))
  const result = readSimulation(call, from, network.chainId, network.symbol, network.decimals, names)
  await Promise.all(result.grants.filter((grant) => !grant.removed).map(async (grant) => { grant.risk = await checkSpender(client, grant.spender, own).catch(() => undefined) }))
  return result
}
