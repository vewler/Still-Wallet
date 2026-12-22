import { address as solanaAddress, isOffCurveAddress } from '@solana/kit'
import { decodeAbiParameters, encodeAbiParameters, encodeFunctionData, erc20Abi, getAddress, hexToString, multicall3Abi, parseAbi, type Address, type Hex, type PublicClient } from 'viem'
import { api } from './api'
import { solanaCall } from './discover'
import type { DebugWallet } from './debug'
import { activeNetworks, addressFor, networks, type Addresses, type Network, type NetworkId } from './networks'
import { evmClient, multicallAddress, privateFetch } from './rpc'
import { checkSpender, isUnlimited, permit2On, type SpenderRisk } from './simulate'
import { appName, spendersOn } from './spenders'
import { cleanLabel, contractKey, knownToken, looksLikeSpam, tokens } from './tokens'

/** Something that may take coins or NFTs out of this wallet, as the network has it right now. */
export type Permission = {
  id: string
  network: NetworkId
  /** 'permit2': given through Uniswap's Permit2, which has its own list of limits. 'item': one NFT. 'all': a whole collection. */
  kind: 'token' | 'permit2' | 'item' | 'all'
  contract: string
  /** What the token or collection calls itself. */
  symbol: string
  decimals?: number
  /** Asset id of a token Still knows. Without one the name comes from the chain and can be faked. */
  asset?: string
  item?: string
  spender: string
  /** The app, when Still knows the address. */
  name?: string
  risk: SpenderRisk
  unlimited: boolean
  /** The limit in base units. Nothing for NFTs. */
  amount: bigint
  /** What this wallet has of it: base units, or a number of items. Unset where the contract doesn't say. */
  held?: bigint
  /** How much of a Permit2 limit the token itself lets through. */
  cap?: bigint
  /** Ends by itself, in milliseconds. */
  until?: number
  /** Solana keeps the permission on the token account. */
  account?: string
  program?: string
}
/** What to look at: found in the history, given inside Still, or found by the scan. */
export type Candidate = { kind: Permission['kind']; contract: string; spender: string; id?: string; hash?: string }
export type NetworkPermissions = { complete: boolean; list: Permission[] }

/** Networks where an app can be allowed to move someone's coins. */
export const permissionNetworks = () => activeNetworks('main').filter((network) => network.chainId !== undefined || network.chain === 'solana' || network.chain === 'tron')

export const permissionId = (network: NetworkId, kind: Permission['kind'], contract: string, spender: string, item = '') =>
  [network, kind, contractKey(network, contract), item, contractKey(network, spender)].join('|')

/**
 * Asks a token about many addresses inside one call. Never deployed: the node runs it as a contract being created and hands back what it returns.
 * Source: for every token and spender it reads allowance(owner, spender), and where Permit2 itself has an allowance, Permit2's own limit for each spender.
 * Answers in pairs: which token and spender (highest bit: through Permit2), and the amount.
 */
const scanCode: Hex = '0x608060405234801561001057600080fd5b5060405161050838038061050883398101604081905261002f9161041a565b60008151835161003f91906104bb565b61004a9060026104bb565b905060006100598260026104bb565b6001600160401b038111156100705761007061035e565b604051908082528060200260200182016040528015610099578160200160208202803683370190505b5090506000805b85518110156102fd576000805b86518110156101f657600061014c8985815181106100cd576100cd6104d8565b602002602001015163dd62ed3e8d8b86815181106100ed576100ed6104d8565b602002602001015160405160240161011b9291906001600160a01b0392831681529116602082015260400190565b60408051808303601f1901815291905260208101805160e09390931b6001600160e01b039384161790529061031416565b90508060000361015c57506101ee565b608084901b8217868661016e816104ee565b975081518110610180576101806104d8565b6020908102919091010152808686610197816104ee565b9750815181106101a9576101a96104d8565b602002602001018181525050896001600160a01b03168883815181106101d1576101d16104d8565b60200260200101516001600160a01b0316036101ec57600192505b505b6001016100ad565b5080156102f45760005b86518110156102f25760006102798a63927da1058d8c8881518110610227576102276104d8565b60200260200101518c8781518110610241576102416104d8565b602002602001015160405160240161011b939291906001600160a01b0393841681529183166020830152909116604082015260600190565b90508060000361028957506102ea565b608084901b8217600160ff1b1786866102a1816104ee565b9750815181106102b3576102b36104d8565b60209081029190910101528086866102ca816104ee565b9750815181106102dc576102dc6104d8565b602002602001018181525050505b600101610200565b505b506001016100a0565b506020808303528082526020810260400160208303f35b60008060005260206000835160208501866201d4c0fa601f3d1181161561033b5760005191505b5092915050565b80516001600160a01b038116811461035957600080fd5b919050565b634e487b7160e01b600052604160045260246000fd5b600082601f83011261038557600080fd5b81516001600160401b0381111561039e5761039e61035e565b604051600582901b90603f8201601f191681016001600160401b03811182821017156103cc576103cc61035e565b6040529182526020818501810192908101868411156103ea57600080fd5b6020860192505b838310156104105761040283610342565b8152602092830192016103f1565b5095945050505050565b6000806000806080858703121561043057600080fd5b61043985610342565b935061044760208601610342565b60408601519093506001600160401b0381111561046357600080fd5b61046f87828801610374565b606087015190935090506001600160401b0381111561048d57600080fd5b61049987828801610374565b91505092959194509250565b634e487b7160e01b600052601160045260246000fd5b80820281158282048414176104d2576104d26104a5565b92915050565b634e487b7160e01b600052603260045260246000fd5b600060018201610500576105006104a5565b506001019056fe'
const scanPairs = 1200

/** Splits the work so that no call asks about more than scanPairs pairs. */
export function scanCalls(owner: Address, permit2: string, contracts: string[], spenders: string[]) {
  const perCall = Math.max(1, Math.floor(scanPairs / Math.max(1, spenders.length)))
  const calls: { contracts: string[]; data: Hex }[] = []
  for (let start = 0; start < contracts.length; start += perCall) {
    const part = contracts.slice(start, start + perCall)
    calls.push({ contracts: part, data: `${scanCode}${encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'address[]' }, { type: 'address[]' }], [owner, permit2 as Address, part as Address[], spenders as Address[]]).slice(2)}` })
  }
  return calls
}

export function readScan(result: Hex | undefined, contracts: string[], spenders: string[]): Candidate[] {
  if (!result) throw new Error('The RPC could not look for permissions.')
  const [words] = decodeAbiParameters([{ type: 'uint256[]' }], result)
  const found: Candidate[] = []
  for (let index = 0; index + 1 < words.length; index += 2) {
    const key = words[index]
    const contract = contracts[Number(key >> 128n & 0xffffffffn)]
    const spender = spenders[Number(key & 0xffffffffn)]
    if (contract && spender) found.push({ kind: key >> 255n ? 'permit2' : 'token', contract, spender })
  }
  return found
}

const nftAbi = parseAbi([
  'function isApprovedForAll(address owner, address operator) view returns (bool)',
  'function getApproved(uint256 id) view returns (address)',
  'function ownerOf(uint256 id) view returns (address)',
])
const permit2Abi = parseAbi(['function allowance(address owner, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)'])

/** A token from Still's own list. An imported one can be anything, so it's treated like one Still never heard of. */
const listed = (network: Network, contract: string) => { const token = knownToken(network.id, contract); return token?.user ? undefined : token }

/** `trusted`: a contract Still knows, read apart from the others. `needed`: without the answer a permission could go missing, so `always` means no answer is the node's fault. */
type Call = { to: string; data: Hex; trusted: boolean; needed: boolean | 'always' }
/** Contracts Still doesn't know get one more read of their own when they fail in a batch, up to this many. */
const mostRetries = 100
/**
 * Many reads in a few calls. Unknown contracts never share one with known ones: one that burns all the gas would take the others' answers with it.
 * What a contract refuses comes back undefined, a node that doesn't answer throws. `sure` is false when an unknown contract's answer stayed out for another reason.
 */
async function readAll(client: PublicClient, network: Network, calls: Call[]): Promise<{ values: (Hex | undefined)[]; sure: boolean }> {
  const values: (Hex | undefined)[] = calls.map(() => undefined)
  if (!calls.length) return { values, sure: true }
  let answered = false
  const ask = async (part: number[]) => {
    const replies = await client.readContract({
      address: multicallAddress(network), abi: multicall3Abi, functionName: 'aggregate3',
      args: [part.map((index) => ({ target: getAddress(calls[index].to), allowFailure: true, callData: calls[index].data }))],
    })
    answered = true
    replies.forEach(({ success, returnData }, index) => { if (success && returnData !== '0x') values[part[index]] = returnData })
  }
  const askAll = (list: number[]) => {
    const parts: number[][] = []
    for (let start = 0; start < list.length; start += 120) parts.push(list.slice(start, start + 120))
    return parts.map(ask)
  }
  const order = calls.map((_, index) => index)
  await Promise.all([
    Promise.allSettled(askAll(order.filter((index) => !calls[index].trusted))),
    Promise.all(askAll(order.filter((index) => calls[index].trusted))),
  ])
  const missing = order.filter((index) => calls[index].needed && values[index] === undefined).sort((a, b) => Number(calls[b].trusted) - Number(calls[a].trusted))
  let sure = missing.length <= mostRetries
  await Promise.all(missing.slice(0, mostRetries).map((index) => ask([index]).catch((error) => { if (calls[index].trusted) throw error; sure = false })))
  if (!answered || missing.some((index) => calls[index].needed === 'always' && values[index] === undefined)) throw new Error('The RPC could not look for permissions.')
  return { values, sure }
}
const number = (data: Hex | undefined, word = 0) => data && data.length >= 66 + word * 64 ? BigInt(`0x${data.slice(2 + word * 64, 66 + word * 64)}`) : undefined
function text(data: Hex | undefined) {
  try {
    if (!data) return ''
    // Old tokens return bytes32 instead of a string.
    if (data.length === 66) return hexToString(data, { size: 32 }).replace(/\0+$/, '')
    return decodeAbiParameters([{ type: 'string' }], data)[0]
  } catch { return '' }
}

const mostTokens = 400
const mostChecks = 200

/** Permissions from the history, read by Still's server so no provider sees who asks. */
async function history(network: Network, owner: string, signal: AbortSignal): Promise<{ complete: boolean; list: Candidate[] }> {
  try {
    const response = await privateFetch(signal)(api(`/api/permissions/${network.id}/${owner}`))
    if (!response.ok) throw new Error('No history.')
    const data = await response.json() as { complete?: unknown; list?: unknown }
    const shape = network.chain === 'tron' ? /^T[1-9A-HJ-NP-Za-km-z]{33}$/ : /^0x[\da-f]{40}$/i
    const list = (Array.isArray(data.list) ? data.list as Partial<Candidate>[] : []).filter((entry): entry is Candidate => ['token', 'item', 'all', 'permit2'].includes(entry?.kind as string)
      && shape.test(String(entry.contract)) && shape.test(String(entry.spender)) && (entry.kind !== 'item' || /^\d{1,78}$/.test(String(entry.id))))
    return { complete: data.complete === true, list }
  } catch (error) {
    if (signal.aborted) throw error
    return { complete: false, list: [] }
  }
}

/** Everything that can move this wallet's coins on one network. Throws when the network can't be read. */
export async function readPermissions(network: Network, endpoint: string, addresses: Addresses, given: Candidate[], signal: AbortSignal): Promise<NetworkPermissions> {
  const owner = addressFor(network, addresses)
  if (network.chain === 'solana') return { complete: true, list: await solanaPermissions(network, endpoint, owner, signal) }
  const past = await history(network, owner, signal)
  if (network.chain === 'tron') return tronPermissions(network, endpoint, owner, past, given, signal)
  return evmPermissions(network, endpoint, getAddress(owner), past, given, signal)
}

async function evmPermissions(network: Network, endpoint: string, owner: Address, past: { complete: boolean; list: Candidate[] }, given: Candidate[], signal: AbortSignal): Promise<NetworkPermissions> {
  const client = await evmClient(network, endpoint, signal) as PublicClient
  const permit2 = permit2On(network)
  let complete = past.complete
  const found = new Map<string, Candidate>()
  const add = (entry: Candidate) => {
    const id = permissionId(network.id, entry.kind, entry.contract, entry.kind === 'item' ? '' : entry.spender, entry.id)
    // One given inside Still needs no look at who sent it.
    if (!found.has(id)) found.set(id, { ...entry, contract: entry.contract.toLowerCase(), spender: entry.spender.toLowerCase() })
  }
  given.forEach(add)
  past.list.forEach(add)
  if (!complete) {
    const all = tokens.filter((token) => token.network === network.id).slice(0, mostTokens)
    const own = all.filter((token) => !token.user).map((token) => token.contract.toLowerCase())
    const imported = all.filter((token) => token.user).map((token) => token.contract.toLowerCase())
    const spenders = [...new Set([permit2, ...spendersOn(network.chain), ...given.map((entry) => entry.spender.toLowerCase())])]
    const scan = (contracts: string[]) => scanCalls(owner, permit2, contracts, spenders).map(async (call) => {
      const { data } = await client.call({ data: call.data })
      readScan(data, call.contracts, spenders).forEach(add)
    })
    // An imported token can be made to break the look at the others, so it gets its own.
    await Promise.all([...scan(own), ...imported.flatMap((contract) => scan([contract])).map((task) => task.catch(() => {}))])
  }

  const all = [...found.values()]
  const calls: Call[] = []
  const ask = (to: string, data: Hex, always = false) => calls.push({ to, data, trusted: to === permit2 || !!listed(network, to), needed: always && listed(network, to) ? 'always' : true }) - 1
  const plans = all.map((entry) => {
    const to = entry.contract
    const token = entry.kind === 'token' || entry.kind === 'permit2'
    const spender = getAddress(entry.spender)
    return {
      entry,
      state: entry.kind === 'token' ? ask(to, encodeFunctionData({ abi: erc20Abi, functionName: 'allowance', args: [owner, spender] }), true)
        : entry.kind === 'permit2' ? ask(permit2, encodeFunctionData({ abi: permit2Abi, functionName: 'allowance', args: [owner, getAddress(to), spender] }))
        : entry.kind === 'all' ? ask(to, encodeFunctionData({ abi: nftAbi, functionName: 'isApprovedForAll', args: [owner, spender] }))
        : ask(to, encodeFunctionData({ abi: nftAbi, functionName: 'getApproved', args: [BigInt(entry.id!)] })),
      cap: entry.kind === 'permit2' ? ask(to, encodeFunctionData({ abi: erc20Abi, functionName: 'allowance', args: [owner, getAddress(permit2)] }), true) : -1,
      holder: entry.kind === 'item' ? ask(to, encodeFunctionData({ abi: nftAbi, functionName: 'ownerOf', args: [BigInt(entry.id!)] })) : -1,
      token,
    }
  })
  const { values: states, sure } = await readAll(client, network, calls)
  if (!sure) complete = false
  const now = Date.now()
  const live = plans.flatMap(({ entry, state, cap, holder, token }) => {
    const value = number(states[state])
    if (!value) return []
    if (entry.kind === 'item') {
      const spender = `0x${value.toString(16).padStart(40, '0')}`
      return number(states[holder]) === BigInt(owner) && spender.length === 42 ? [{ ...entry, spender, token, amount: 0n, cap: undefined, until: undefined }] : []
    }
    const until = entry.kind === 'permit2' ? Number(number(states[state], 1) ?? 0n) * 1000 : undefined
    if (until !== undefined && until <= now) return []
    return [{ ...entry, token, amount: token ? value : 0n, cap: cap < 0 ? undefined : number(states[cap]) ?? 0n, until }]
  })

  // Names, decimals and what this wallet holds, once per contract.
  const contracts = [...new Set(live.map((entry) => entry.contract))]
  const { values: facts, sure: held } = await readAll(client, network, contracts.flatMap((to) => [
    encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [owner] }),
    encodeFunctionData({ abi: erc20Abi, functionName: 'symbol' }),
    encodeFunctionData({ abi: erc20Abi, functionName: 'name' }),
    encodeFunctionData({ abi: erc20Abi, functionName: 'decimals' }),
  ].map((data, index) => ({ to, data, trusted: !!listed(network, to), needed: index === 0 && (listed(network, to) ? 'always' : true) }))))
  if (!held) complete = false
  const about = new Map(contracts.map((contract, index) => [contract, { held: number(facts[index * 4]), symbol: text(facts[index * 4 + 1]), name: text(facts[index * 4 + 2]), decimals: number(facts[index * 4 + 3]) }]))

  // Anyone can make a token that claims this wallet gave a permission, to lure it into a transaction. For contracts Still
  // doesn't know, one counts when this wallet sent the transaction itself, or when it holds some of it: a signed permit is
  // put on chain by the one who got it, and that's how most of them get stolen.
  const doubtful = live.filter((entry) => !listed(network, entry.contract) && !given.some((own) => own.contract.toLowerCase() === entry.contract))
  const hashes = [...new Set(doubtful.flatMap((entry) => entry.hash ?? []))]
  if (hashes.length > mostChecks) complete = false
  const mine = new Set<string>()
  const lost = new Set<string>()
  await Promise.all(hashes.slice(0, mostChecks).map(async (hash) => {
    const sent = await client.request({ method: 'eth_getTransactionByHash', params: [hash as Hex] }) as { from?: string } | null
    if (sent?.from?.toLowerCase() === owner.toLowerCase()) mine.add(hash)
    // The node no longer has it, so nobody can say who sent it.
    else if (!sent?.from) lost.add(hash)
  }))
  const kept = live.filter((entry) => {
    if (!doubtful.includes(entry) || (entry.hash && mine.has(entry.hash))) return true
    const { held, name, symbol } = about.get(entry.contract)!
    if (entry.kind === 'item' || held) return !looksLikeSpam(name, symbol)
    if (!entry.hash || lost.has(entry.hash)) complete = false
    return false
  })

  const risks = new Map<string, SpenderRisk>()
  await Promise.all([...new Set(kept.map((entry) => entry.spender))].map(async (spender) => {
    risks.set(spender, appName(network.chain, spender) ? 'known' : await checkSpender(client, spender))
  }))
  return {
    complete,
    list: kept.map((entry): Permission => {
      const known = listed(network, entry.contract)
      const fact = about.get(entry.contract)!
      const decimals = known?.decimals ?? (fact.decimals !== undefined && fact.decimals <= 36n ? Number(fact.decimals) : undefined)
      return {
        id: permissionId(network.id, entry.kind, entry.contract, entry.spender, entry.id), network: network.id, kind: entry.kind, contract: getAddress(entry.contract),
        symbol: known?.symbol ?? ((entry.token ? cleanLabel(fact.symbol, 12) || cleanLabel(fact.name, 12) : cleanLabel(fact.name, 40) || cleanLabel(fact.symbol, 12))), decimals: entry.token ? decimals : undefined,
        asset: entry.token ? known?.id : undefined, item: entry.id, spender: getAddress(entry.spender), name: appName(network.chain, entry.spender), risk: risks.get(entry.spender)!,
        unlimited: entry.kind === 'all' || (entry.token && noLimit(entry.amount, entry.kind)), amount: entry.amount, held: entry.kind === 'item' ? 1n : fact.held, cap: entry.cap, until: longGone(entry.until),
      }
    }),
  }
}

/** Some tokens (UNI, COMP) store limits in 96 bits, so "no limit" reads as the most that fits. */
const noLimit = (amount: bigint, kind: Permission['kind']) => isUnlimited(amount, kind === 'permit2' ? 160 : 256) || amount === (1n << 96n) - 1n
/** An end date more than 50 years away means none. */
const longGone = (until?: number) => until !== undefined && until < Date.now() + 50 * 365 * 86_400_000 ? until : undefined

const splPrograms = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']
type SplAccount = { pubkey?: string; account?: { data?: { parsed?: { info?: { mint?: string; delegate?: string; delegatedAmount?: { amount?: string }; tokenAmount?: { amount?: string; decimals?: number } } } } } }

/** On Solana every token account names the one address that may spend from it, so reading the accounts shows all of them. */
async function solanaPermissions(network: Network, endpoint: string, owner: string, signal: AbortSignal): Promise<Permission[]> {
  const accounts = await Promise.all(splPrograms.map(async (programId) => {
    const { value } = await solanaCall<{ value?: SplAccount[] }>(endpoint, 'getTokenAccountsByOwner', [owner, { programId }, { encoding: 'jsonParsed', commitment: 'confirmed' }], signal)
    if (!Array.isArray(value)) throw new Error('The Solana RPC could not read the token accounts.')
    return value.map((entry) => ({ programId, entry }))
  }))
  return Promise.all(accounts.flat().flatMap(({ programId, entry }) => {
    const info = entry.account?.data?.parsed?.info
    const amount = BigInt(info?.delegatedAmount?.amount ?? '0')
    return info?.delegate && info.mint && entry.pubkey && amount > 0n ? [{ programId, account: entry.pubkey, info, mint: info.mint, delegate: info.delegate, amount }] : []
  }).map(async ({ programId, account, info, mint, delegate, amount }): Promise<Permission> => {
    const known = listed(network, mint)
    const asset = known ? undefined : await solanaCall<{ content?: { metadata?: { symbol?: string } } }>(endpoint, 'getAsset', { id: mint }, signal).catch(() => undefined)
    return {
      id: permissionId(network.id, 'token', account, delegate), network: network.id, kind: 'token', contract: mint, account, program: programId,
      symbol: known?.symbol ?? cleanLabel(asset?.content?.metadata?.symbol, 12), decimals: info.tokenAmount?.decimals, asset: known?.id,
      // An address no key belongs to is run by a program.
      spender: delegate, risk: isOffCurveAddress(solanaAddress(delegate)) ? 'contract' : 'personal',
      unlimited: amount >= (1n << 63n), amount, held: BigInt(info.tokenAmount?.amount ?? '0'),
    }
  }))
}

async function tronPermissions(network: Network, endpoint: string, owner: string, past: { complete: boolean; list: Candidate[] }, given: Candidate[], signal: AbortSignal): Promise<NetworkPermissions> {
  const { tronAllowance, tronIsContract, tronTokenBalances, tronTokenInfo } = await import('./tron')
  const fetcher = privateFetch(signal)
  const found = new Map<string, Candidate>()
  for (const entry of [...given, ...past.list]) {
    const id = permissionId(network.id, 'token', entry.contract, entry.spender)
    if (entry.kind === 'token' && !found.has(id)) found.set(id, entry)
  }
  let complete = past.complete
  if (!complete) {
    // Like on the other networks without a history: what this wallet holds against the apps Still knows.
    const own = tokens.filter((token) => token.network === network.id && !token.user)
    const amounts = await tronTokenBalances(endpoint, owner, own, fetcher)
    for (const { id: asset, contract } of own) if (amounts[asset]) for (const spender of spendersOn('tron')) {
      const id = permissionId(network.id, 'token', contract, spender)
      if (!found.has(id)) found.set(id, { kind: 'token', contract, spender })
    }
  }
  const list: Permission[] = []
  // One at a time: the free Tron API turns away bursts.
  for (const [id, { contract, spender }] of [...found].slice(0, mostChecks)) {
    const known = listed(network, contract)
    let amount: bigint | undefined
    try { amount = await tronAllowance(endpoint, owner, contract, spender, fetcher) } catch (error) {
      if (known || signal.aborted) throw error
      // A made up token can refuse to answer. It doesn't get to hide the others.
      if (!(error instanceof Error && error.message === 'The Tron provider could not read the token.')) complete = false
    }
    if (!amount) continue
    const held = await tronTokenBalances(endpoint, owner, [{ id: contract, contract }], fetcher).then((result) => result[contract], (error) => { if (known) throw error; return 0n })
    const info = known ?? await tronTokenInfo(endpoint, contract, fetcher)
    // Fake tokens log permissions nobody gave. One Still doesn't know only shows when this wallet has some of it.
    if (!known && (!held || looksLikeSpam(info.name, info.symbol))) continue
    const name = appName('tron', spender)
    list.push({
      id, network: network.id, kind: 'token', contract, symbol: known?.symbol ?? cleanLabel(info.symbol, 12), decimals: info.decimals, asset: known?.id,
      spender, name, risk: name ? 'known' : await tronIsContract(endpoint, spender, fetcher) ? 'contract' : 'personal', unlimited: isUnlimited(amount), amount, held,
    })
  }
  return { complete: complete && found.size <= mostChecks, list }
}

/** Networks whose whole history can be read, see server/permissions.ts. The others only count as complete when the server says so. */
const wholeHistory = new Set<Network['chain']>(['sonic', 'scroll', 'zksync', 'solana', 'tron'])

/** Made up letters and digits, the same ones every time for the same text. */
function madeUp(seed: string) {
  let hash = 2166136261
  let text = ''
  for (let round = 0; text.length < 64; round++) {
    for (const char of `${seed}/${round}`) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0
    text += hash.toString(16).padStart(8, '0')
  }
  return text
}

/** Debug mode: permissions on the made up tokens, nothing is asked of any network. The first token also has a personal address on it, the second an unknown contract. */
export function debugPermissions(network: Network, wallet: DebugWallet): NetworkPermissions {
  const removed = new Set(wallet.activity.filter((item) => item.kind === 'revoke' && item.status === 'confirmed').map((item) => item.permission?.id))
  const held = tokens.filter((token) => networks[token.network].chainId !== undefined && BigInt(wallet.balances[token.id] ?? '0') > 0n)
  const list = held.flatMap((token, index): Permission[] => {
    if (token.network !== network.id) return []
    const seed = madeUp(token.id)
    const apps = spendersOn(network.chain).filter((spender) => appName(network.chain, spender))
    const entry = (spender: string, risk: SpenderRisk, amount: bigint): Permission => ({
      id: permissionId(network.id, 'token', token.contract, spender), network: network.id, kind: 'token', contract: token.contract, symbol: token.symbol, decimals: token.decimals, asset: token.id,
      held: BigInt(wallet.balances[token.id]), spender: getAddress(spender), name: appName(network.chain, spender), risk, amount, unlimited: isUnlimited(amount),
    })
    return [
      entry(apps[parseInt(seed.slice(0, 6), 16) % apps.length], 'known', (1n << 256n) - 1n),
      ...(index === 0 ? [entry(`0x${seed.slice(8, 48)}`, 'personal', (1n << 256n) - 1n)] : []),
      ...(index === 1 ? [entry(`0x${seed.slice(16, 56)}`, 'contract', 250n * 10n ** BigInt(token.decimals))] : []),
    ]
  })
  return { complete: wholeHistory.has(network.chain), list: list.filter((entry) => !removed.has(entry.id)) }
}
